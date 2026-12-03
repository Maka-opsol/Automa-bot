'use strict';

// ─── Ollama Provider (the trusted primary local provider) ───────────────────
//
// Ollama runs locally on http://127.0.0.1:11434 — no API key, no cloud
// dependency. This makes it the bot's trusted primary provider (the user's
// directive: "Ollama is our first and last resort... we never stop using it.
// provider is down (OpenRouter, Groq, z.ai, etc.). Per the design principle:
// "worst case scenario, just rely on the bot's internal systems and what it
// can control." Ollama IS an internal system — it runs on the same host.
//
// SAME INFORMATION AS CLOUD PROVIDERS:
//   The tribunal (providers-tribunal.ts:461) flattens the system prompt +
//   URL hint + UI map + math context (problem type, OCR text, cached/Wolfram
//   solutions) + user instruction into a single `prompt` string, then passes
//   it as the 2nd argument to EVERY provider. This provider passes that
//   `prompt` straight through to callChatCompletionWithRollback, so Ollama
//   receives EXACTLY the same context as OpenRouter, Groq, z.ai, etc.
//   No special handling, no reduced context — first-class treatment.
//
// OpenAI-compatible endpoint:
//   Ollama exposes http://127.0.0.1:11434/v1/chat/completions (OpenAI format).
//   callChatCompletionWithRollback already handles this format, including the
//   multipart image_url content for vision. Ollama accepts any bearer token
//   (or none) — we pass a dummy 'ollama' to satisfy the Authorization header.
//
// REACHABILITY GATING (auto-detection, no env var required):
//   The factory must return synchronously (null = provider skipped, or a
//   function = provider active). We do a cached synchronous reachability
//   probe via curl (connect-timeout 1s) — if Ollama is running, the factory
//   returns the provider function; if not, it returns null and the registry
//   skips Ollama cleanly. The probe result is cached for 30 seconds so we
//   don't shell out on every getAvailableProviders() call. If curl isn't
//   available, fall back to the OLLAMA_ENABLED env var.
//
//   This means: start Ollama on the host, and within 30 seconds the bot
//   auto-detects it and adds it to the tribunal pool + model_registry
//   fallback. Stop Ollama, and the bot stops trying to use it (no wasted
//   cycles hitting a dead localhost).
//
// VISION MODEL REQUIREMENT:
//   The tribunal sends a base64 screenshot with every call. The default model
//   MUST be vision-capable. Default: qwen2.5vl:7b (vision-capable, runs on
//   modest hardware). Override with OLLAMA_MODEL env var (e.g. 'llama3.2-vision:11b',
//   'qwen2.5vl:32b', 'minicpm-v:8b'). The user must `ollama pull <model>` first.
//
// TOLERANT PARSING (for small models):
//   A 7B local model is more likely than a frontier cloud model to produce
//   slightly malformed JSON or miss fields. We tolerate missing actionType /
//   currentState (default to 'wait' / 'unknown') rather than discarding the
//   response — same pattern as providers-agnes.ts.

const { extractJSON, validateActionResponse, callChatCompletionWithRollback, getProviderConfig, retryWithBackoff } = require('./providers-base');

// ─── Reachability probe (cached, synchronous via curl) ─────────────────────
// 2026-12-03: default to 127.0.0.1 (IPv4) instead of localhost. Node's undici
// fetch resolves `localhost` to ::1 (IPv6) first; Ollama's `ollama serve` binds
// 127.0.0.1 (IPv4) by default. The IPv6-first fetch → ECONNREFUSED → "fetch
// failed" even when Ollama IS running (the curl probe, which tries IPv4 first,
// would pass). 127.0.0.1 forces IPv4 + matches Ollama's bind. The OLLAMA_BASE_URL
// env override is still respected.
const OLLAMA_BASE_URL = process.env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434';
const OLLAMA_HEALTH_URL = OLLAMA_BASE_URL + '/api/tags'; // native list-models endpoint
const PROBE_CACHE_TTL_MS = 30 * 1000; // 30 seconds

let _probeCache: { reachable: boolean; probedAt: number } | null = null;

/**
 * Synchronous reachability probe for the local Ollama server.
 * Uses curl with a 1s connect timeout (available on Linux/macOS).
 * Returns true if Ollama responded, false otherwise. Cached for 30s.
 *
 * If curl isn't available, falls back to the OLLAMA_ENABLED env var
 * (set OLLAMA_ENABLED=1 to force-enable without a probe).
 */
function _probeReachability(): boolean {
  // Force-enable via env (skip the probe entirely)
  if (process.env.OLLAMA_ENABLED === '1' || process.env.OLLAMA_ENABLED === 'true') {
    return true;
  }

  // Return cached result if fresh
  const now = Date.now();
  if (_probeCache && (now - _probeCache.probedAt) < PROBE_CACHE_TTL_MS) {
    return _probeCache.reachable;
  }

  // Synchronous probe via curl (1s connect timeout, 2s total timeout)
  let reachable = false;
  try {
    const { execSync } = require('child_process');
    const result = execSync(
      `curl -s -o /dev/null -w "%{http_code}" --connect-timeout 1 --max-time 2 "${OLLAMA_HEALTH_URL}"`,
      { encoding: 'utf8', timeout: 3000, stdio: ['pipe', 'pipe', 'pipe'] }
    ).trim();
    // Ollama returns 200 on /api/tags when running. Accept any 2xx.
    reachable = /^2\d\d$/.test(result);
  } catch {
    // curl not available, or Ollama not running, or timeout — not reachable
    reachable = false;
  }

  _probeCache = { reachable, probedAt: now };
  return reachable;
}

/**
 * Force-refresh the reachability cache. Used by the smoke test and by
 * the health monitor to re-probe after Ollama starts/stops.
 */
function _refreshReachability(): boolean {
  _probeCache = null;
  return _probeReachability();
}

/**
 * Get the current cached reachability state (without re-probing).
 * Used for diagnostics / getStatus.
 */
function _getReachabilityState(): { reachable: boolean; probedAt: number | null; cacheAgeMs: number } {
  if (!_probeCache) {
    return { reachable: false, probedAt: null, cacheAgeMs: -1 };
  }
  return {
    reachable: _probeCache.reachable,
    probedAt: _probeCache.probedAt,
    cacheAgeMs: Date.now() - _probeCache.probedAt,
  };
}

// ─── Auto-start + auto-pull (2026-12-03) ────────────────────────────────────
//
// User directive: "Ollama is our first and last resort as it is our local model
// so we never stop using it. Never. If Ollama fails that means we fucked up. So
// now we need to unfuck up and make Ollama work as it is the only provider we
// can actually trust."
//
// The old factory just probed + returned null when Ollama wasn't reachable —
// abandoning the trusted provider + falling back to untrusted cloud ones. Now
// the factory calls ensureOllamaRunning() FIRST: if the probe fails, it spawns
// `ollama serve` (detached, fire-and-forget) + waits briefly for it to come up;
// if the vision model isn't pulled, it spawns `ollama pull <model>` in the
// background. Only if the binary isn't installed / Ollama truly can't start does
// the factory return null. Ollama is never abandoned for a transient failure.

const _DEFAULT_OLLAMA_MODEL = 'qwen2.5vl:7b';
let _ollamaServeSpawned = false;
let _modelPullSpawned = false;
// 2026-12-03: per-codegen-model pull tracker (so `ollama pull qwen2.5-coder:7b`
// fires once per model, not once per call). Keyed by model name.
const _modelPullSpawnedFor: Record<string, boolean> = {};

function _logSafe(msg: string, level: string, mod: string): void {
  try { require('./logger').log(msg, level, mod); } catch { /* logger unavailable in tests */ }
}

/** Synchronous sleep (blocks the event loop). Used only for the brief auto-start wait. */
function _syncSleepMs(ms: number): void {
  try {
    // Atomics.wait on the main thread is allowed in Node.js (not blocked like in browsers).
    const buf = new Int32Array(new SharedArrayBuffer(4));
    Atomics.wait(buf, 0, 0, ms);
  } catch {
    try { require('child_process').execSync(`sleep ${Math.max(1, Math.round(ms / 1000))}`); } catch { /* give up */ }
  }
}

/** List installed Ollama models via /api/tags (sync curl). Empty array if unavailable. */
function _listOllamaModels(): string[] {
  try {
    const { execSync } = require('child_process');
    const out = execSync(
      `curl -s --connect-timeout 2 --max-time 4 "${OLLAMA_HEALTH_URL}"`,
      { encoding: 'utf8', timeout: 6000, stdio: ['pipe', 'pipe', 'pipe'] }
    ).trim();
    const parsed = JSON.parse(out);
    return (parsed.models || []).map((m: any) => m.name || m.model || '').filter(Boolean);
  } catch { return []; }
}

/**
 * Ensure Ollama is running + the vision model is available. Sync (blocks up to
 * ~5s when Ollama isn't already running — rare after the first start). Called
 * from the synchronous OllamaProvider() factory so the registry path auto-starts
 * Ollama instead of skipping it. Exported so the vision pipeline / codegen
 * tribunal can call it when they detect Ollama failing.
 *
 * Returns true if Ollama is reachable (the model may still be pulling in the
 * background — the chat call will 404 until it's done, but Ollama IS up).
 */
function ensureOllamaRunning(): boolean {
  // Fast path: already reachable (probe is cached 30s, so this is instant after
  // the first success). Still check the model is available (cheap once Ollama is up).
  if (_probeReachability()) {
    const model = process.env.OLLAMA_MODEL || _DEFAULT_OLLAMA_MODEL;
    const models = _listOllamaModels();
    if (models.length > 0 && !models.some((m: string) => m === model || m.startsWith(model + ':'))) {
      if (!_modelPullSpawned) {
        _modelPullSpawned = true;
        try {
          const { spawn } = require('child_process');
          const child = spawn('ollama', ['pull', model], { stdio: 'ignore', detached: true, windowsHide: true });
          child.unref();
          _logSafe(`Ollama model '${model}' not found — spawned 'ollama pull ${model}' in the background (first pull downloads GBs, may take minutes). Subsequent calls will find the model ready.`, 'WARN', 'ollama');
        } catch (e: any) {
          _modelPullSpawned = false;
          _logSafe(`Could not spawn 'ollama pull ${model}' (${e?.message || e}). Pull it manually.`, 'ERROR', 'ollama');
        }
      }
    }
    return true;
  }

  // Not reachable — try to start `ollama serve` (detached, fire-and-forget).
  if (!_ollamaServeSpawned) {
    _ollamaServeSpawned = true;
    try {
      const { spawn } = require('child_process');
      const child = spawn('ollama', ['serve'], { stdio: 'ignore', detached: true, windowsHide: true });
      child.unref();
      _logSafe('Ollama not reachable — spawned `ollama serve` (detached). Waiting up to 5s for it to come up...', 'WARN', 'ollama');
    } catch (e: any) {
      _ollamaServeSpawned = false;
      _logSafe(`Could not spawn 'ollama serve' (${e?.message || e}). Is the ollama binary installed + on PATH? This is the trusted primary provider — install Ollama to restore it.`, 'ERROR', 'ollama');
      return false;
    }
  } else {
    // Already spawned in a prior call but still not reachable — don't block again;
    // let the 30s probe cache re-check on the next cycle.
    return false;
  }

  // Short sync wait (poll up to 5s, 500ms intervals) for Ollama to come up.
  // `ollama serve` typically listens within 1-2s on a system where it's installed.
  _probeCache = null;
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    _syncSleepMs(500);
    _probeCache = null;
    if (_probeReachability()) {
      _logSafe('Ollama came up after auto-start.', 'INFO', 'ollama');
      _ollamaServeSpawned = false; // reset so a future restart (if Ollama dies) can fire again
      return ensureOllamaRunning(); // recurse once to handle the model check
    }
  }
  _logSafe('Ollama did not come up within 5s after `ollama serve`. Will retry on the next probe cycle (cache TTL 30s).', 'WARN', 'ollama');
  return false;
}

// ─── Provider factory ──────────────────────────────────────────────────────

function OllamaProvider() {
  // 2026-12-03: Ollama is the trusted primary local provider — "we never stop
  // using it. Never." If the probe fails, DON'T just return null (the old
  // behavior abandoned Ollama + fell back to untrusted cloud providers). Instead
  // auto-start `ollama serve` + wait briefly for it to come up. Only return null
  // if the binary isn't installed / Ollama truly can't start.
  ensureOllamaRunning();
  if (!_probeReachability()) {
    return null;
  }

  // Ollama needs no API key — pass a dummy to satisfy the Authorization
  // header that callChatCompletionWithRollback always sends.
  const apiKey = process.env.OLLAMA_API_KEY || 'ollama';

  return async (base64Image: any, prompt: any, signal: any, options: any = {}) => {
    const config = getProviderConfig('Ollama');
    // 2026-12-03: allow the caller to override the model via options.model. The
    // vision pipeline uses the default OLLAMA_MODEL (qwen2.5vl:7b — vision-capable),
    // but the CODEGEN tribunal MUST use a CODE model (qwen2.5-coder:7b) — a VL
    // model is trained on image+text, not structured JSON code generation, so it
    // returns prose that fails validateFixArray → "0 valid fixes" (the live logs:
    // Ollama 461754ms, 2818 chars, 0 fixes). The tribunal passes options.model =
    // OLLAMA_CODEGEN_MODEL || 'qwen2.5-coder:7b'. If the overridden model isn't
    // pulled yet, spawn `ollama pull` in the background (same auto-pull as the
    // default model) + fall back to the default for THIS call (the pull completes
    // in the background; subsequent calls find it ready).
    let model = process.env.OLLAMA_MODEL || config.model;
    if (options && typeof options.model === 'string' && options.model) {
      const _codeModel = options.model;
      try {
        const _models = _listOllamaModels();
        if (_models.length > 0 && _models.some((m: string) => m === _codeModel || m.startsWith(_codeModel + ':'))) {
          model = _codeModel; // code model is present — use it
        } else {
          // Not pulled yet — spawn the pull (background) + fall back to the default
          // model for THIS call (don't block). Subsequent calls will find it ready.
          if (!_modelPullSpawnedFor[_codeModel]) {
            _modelPullSpawnedFor[_codeModel] = true;
            try {
              const { spawn } = require('child_process');
              const child = spawn('ollama', ['pull', _codeModel], { stdio: 'ignore', detached: true, windowsHide: true });
              child.unref();
              _logSafe(`Ollama codegen model '${_codeModel}' not found — spawned 'ollama pull ${_codeModel}' in the background (first pull downloads GBs, may take minutes). Falling back to '${model}' for this call; subsequent codegen calls will use '${_codeModel}' once the pull completes.`, 'WARN', 'ollama');
            } catch (e: any) {
              _logSafe(`Could not spawn 'ollama pull ${_codeModel}' (${e?.message || e}). Set OLLAMA_CODEGEN_MODEL to a pulled model, or pull it manually.`, 'ERROR', 'ollama');
            }
          }
          // Fall back to the default model for this call (better a VL model than
          // a 404; the pull is in flight).
        }
      } catch { /* _listOllamaModels unavailable — use the default */ }
    }

    // Pass the SAME prompt that every cloud provider receives — the tribunal
    // has already flattened system prompt + URL + UI map + math context into
    // this single string. No reduced context, no special handling.
    // format:json — Ollama maps response_format {type:'json_object'} to
    // format:json, forcing valid JSON output instead of prose (the vision prompts
    // already contain the word JSON which Ollama requires). If the model rejects
    // it, callChatCompletionWithRollback 422 handler retries without it — no regression.
    const rawContent = await retryWithBackoff(
      () => callChatCompletionWithRollback(
        config.endpoint, apiKey, model, base64Image, prompt, 'Ollama',
        { signal, maxTokens: options.maxTokens, temperature: options.temperature ?? 0.1, timeoutMs: 0, responseFormat: { type: 'json_object' } }
      ),
      { providerName: 'Ollama', signal, maxRetries: options.maxRetries ?? 8, baseDelay: 2000 }
      // ^ maxRetries 8 (was 2) — Ollama is LOCAL (127.0.0.1:11434), free, and the
      // bot's primary vision/code-review provider. Giving up after 2 retries
      // (the old default) meant a transient local hiccup → "Retry exhausted for
      // Ollama" → the vision tribunal + codegen fallback lost their most
      // reliable provider. 8 retries × ~2s base ≈ 20s of tolerance for a local
      // model that's just loading/warming. User directive: "We have Ollama so
      // there is no reason for it to fail."
    );

    if (options.validate === false) return rawContent;

    // Tolerant parsing — small local models may miss fields or produce
    // slightly malformed JSON. Don't discard the response; default missing
    // fields rather than throwing. Same pattern as providers-agnes.ts.
    const parsed = extractJSON(rawContent, 'Ollama');
    if (!parsed || typeof parsed !== 'object') {
      // Non-object response — return a safe wait action with the raw text in
      // reasoning, so the tribunal can still use it rather than failing hard.
      return {
        actionType: 'wait',
        currentState: 'unknown',
        reasoning: `Ollama returned non-object response: ${String(rawContent).slice(0, 200)}`,
      };
    }
    if (!parsed.actionType || typeof parsed.actionType !== 'string') {
      parsed.actionType = 'wait';
    }
    if (!parsed.currentState || typeof parsed.currentState !== 'string') {
      parsed.currentState = 'unknown';
    }
    if (!parsed.reasoning || typeof parsed.reasoning !== 'string') {
      parsed.reasoning = `Ollama ${model} (tolerant parse — actionType: ${parsed.actionType})`;
    }
    return validateActionResponse(parsed, 'Ollama');
  };
}

module.exports = {
  OllamaProvider,
  _probeReachability,
  _refreshReachability,
  _getReachabilityState,
  ensureOllamaRunning,
  OLLAMA_BASE_URL,
};
