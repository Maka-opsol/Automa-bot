// self-heal-ollama-discussion.ts
// Multi-model discussion segment for self-heal diagnosis (Ollama + codegen + general).
//
// When the bot hits a stuck state (login-stagnation, low-memory, repeated
// failure), this module asks 3 Ollama instances to INDEPENDENTLY analyze the
// problem and propose a runtime fix, then aggregates their verdicts. This is
// the "discussion segment" that lets the AI models identify the problem so the
// user doesn't have to — modeled on self-heal-auditor.ts's _expandOllamaVariants
// + auditPatchWithTribunal.runTier (parallel Promise.allSettled of Ollama calls,
// the codebase's proven pattern for 3-vote consensus from Ollama).
//
// Three instances are configured via env vars:
//   OLLAMA_BASE_URL_1/2/3 + OLLAMA_MODEL_1/2/3  -> 3 separate endpoints/models
// If those are unset, it falls back to 3 independent framings on the single
// OLLAMA_BASE_URL / OLLAMA_MODEL (the same pattern self-heal-auditor uses for
// 3-vote consensus from one local model — no extra `ollama pull` required).
//
// Each instance returns JSON {rootCause, proposedFix, risk, confidence}. The
// module picks the majority root cause + the most-supported fix, logs every
// vote (so the dashboard shows the full discussion), and returns a structured
// verdict. Defensive end-to-end: Ollama-down -> empty votes -> "no quorum"
// verdict (the caller proceeds with the existing self-heal). Never blocks the
// worker loop — the caller fire-and-forgets, so a slow call never blocks.

// 0 = never time out (default, 2026-11-28). The discussion diagnoses bootstrap/
// stall failures, which often happen precisely because Ollama is slow (vision
// model load + inference can take 60-120s). The prior 60s cap aborted the
// diagnosis mid-inference — the same failure mode it was meant to diagnose.
// 0 lets each call wait however long the model takes. Set
// OLLAMA_DISCUSSION_TIMEOUT_MS to a nonzero ms to re-enable a hard cap.
const CALL_TIMEOUT_MS = parseInt(process.env.OLLAMA_DISCUSSION_TIMEOUT_MS || '0', 10);

let _log: any = null;
export function _injectDependencies(deps: any) {
  if (deps?.logger) _log = deps.logger;
}

function log(msg: string, level: string) {
  try {
    // Route through the codebase logger (require('./logger') — same pattern as
    // providers-base._getLog) so the discussion reaches the dashboard via the
    // log shipper, NOT just console. Falls back to console if unavailable.
    let l: any = _log;
    if (!l) { try { l = require('./logger'); } catch { l = null; } }
    if (l && typeof l.log === 'function') l.log(msg, level, 'ollama-discussion');
    else console.log('[' + level + '] [ollama-discussion] ' + msg);
  } catch { /* never throw from logging */ }
}

// 3 independent framings for single-instance mode. These are DIAGNOSIS-focused
// (different from self-heal-auditor's security/correctness/intent, which review
// code patches). Each framing evaluates the stuck state from a different angle
// so the 3 votes are genuinely independent reasoning paths, not 3 copies.
const DISCUSSION_FRAMINGS = [
  {
    tag: 'root-cause',
    temperature: 0.1, // deterministic — pin the most likely cause
    system: 'You are a senior debug engineer diagnosing a stuck automation bot. Identify the SINGLE most likely ROOT CAUSE of the described problem. Be specific and concrete: name the component, the failure mechanism, and the evidence. Do not propose a fix — just name the cause.',
  },
  {
    tag: 'fix-proposal',
    temperature: 0.3, // slightly exploratory — surface a pragmatic action
    system: 'You are a pragmatic site-reliability engineer proposing a RUNTIME fix for a stuck automation bot. Propose ONE concrete action the bot can take RIGHT NOW at runtime (NO code edits): reload the page, restart a worker, rotate the proxy, clear a cache, reduce worker count, navigate fresh, wait longer for a bundle. State the action and why it should work.',
  },
  {
    tag: 'risk-check',
    temperature: 0.5, // skeptical lens — catch what would make it worse
    system: 'You are a skeptical reviewer stress-checking recovery actions for a stuck automation bot. Given the problem, identify the biggest RISK in the likely fixes and what the bot must NOT do (e.g. do not close the browser mid-quiz, do not lose the session, do not spam retries, do not abort a bundle that is still loading). Be specific about what could make it worse.',
  },
];

interface Vote {
  tag: string;
  rootCause: string;
  proposedFix: string;
  risk: string;
  confidence: number; // 0..1
  rawError?: string; // set when the call failed / was unparseable
}

interface Verdict {
  problem: string;
  rootCause: string; // majority root cause, or "no quorum"
  proposedFix: string;
  risk: string;
  confidence: number;
  votes: Vote[];
  summary: string; // human-readable, for logging + pushSelfHealError
  quorum: boolean; // did >=2 of 3 instances respond with a parseable cause?
}

// Resolve the 3 Ollama call targets: 3 separate endpoints/models if env-configured,
// else 3 framings on the single endpoint/model.
function _resolveTargets(): Array<{ baseUrl: string; model: string; tag: string; temperature: number; system: string }> {
  const baseDefault = process.env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434';
  const modelDefault = process.env.OLLAMA_MODEL || 'qwen2.5vl:7b';
  const endpoints = [process.env.OLLAMA_BASE_URL_1, process.env.OLLAMA_BASE_URL_2, process.env.OLLAMA_BASE_URL_3];
  const models = [process.env.OLLAMA_MODEL_1, process.env.OLLAMA_MODEL_2, process.env.OLLAMA_MODEL_3];
  const anyExplicit = endpoints.some(Boolean) || models.some(Boolean);
  if (anyExplicit) {
    // 3 separate instances. Fill gaps with the single-instance default so a
    // partial config (e.g. only OLLAMA_MODEL_1/2 set) still yields 3 calls.
    return [0, 1, 2].map((i) => ({
      baseUrl: endpoints[i] || baseDefault,
      model: models[i] || modelDefault,
      tag: 'instance-' + (i + 1),
      temperature: 0.2,
      system: 'You are one of three Ollama instances in a self-heal discussion. Independently diagnose the bot problem and propose a runtime fix. Do not assume the other instances agree.',
    }));
  }
  // Single instance -> 3 independent framings (self-heal-auditor pattern).
  return DISCUSSION_FRAMINGS.map((f) => ({
    baseUrl: baseDefault,
    model: modelDefault,
    tag: f.tag,
    temperature: f.temperature,
    system: f.system,
  }));
}

function _buildPrompt(ctx: any): string {
  const lines: string[] = [];
  lines.push('A self-heal discussion has been triggered for an automation bot (a MathU coursework bot running 3 parallel Playwright workers via Ollama vision). Diagnose the problem and propose a runtime fix.');
  lines.push('');
  lines.push('PROBLEM: ' + ctx.problem);
  if (ctx.uptimeSeconds) lines.push('Uptime: ' + Math.round(ctx.uptimeSeconds / 60) + ' min');
  if (ctx.memorySnapshot) lines.push('Memory: ' + ctx.memorySnapshot);
  if (ctx.workerStates && ctx.workerStates.length) {
    lines.push('Workers: ' + ctx.workerStates.map((w: any) => '#' + w.id + '=' + w.status + '(\u2705' + (w.completed || 0) + '/\u274c' + (w.errors || 0) + ')').join(' '));
  }
  // 2027-01-01: MEASURED RUNTIME FACTS. In the live logs the discussion's
  // winning verdict was "Ollama not running — restart the Ollama worker" while
  // Ollama (llava:7b) was literally answering the discussion prompt — the
  // models had no facts and hallucinated the most common cause. Inject the
  // facts we can measure cheaply so the diagnosis starts from evidence: Ollama
  // reachability, the proxy-pool/host state, and the latest network error.
  try {
    const facts: string[] = [];
    try {
      const { ensureOllamaRunning } = require('./providers-ollama');
      facts.push('Ollama service: ' + (ensureOllamaRunning() ? 'REACHABLE (this discussion is running through it)' : 'not reachable'));
    } catch { /* optional */ }
    try {
      const ipRot = require('./network-ip-rotator');
      const st = ipRot.getStatus?.();
      if (st) {
        facts.push('Proxy pool: ' + st.proxyCount + ' entries across ' + (st.distinctProxyHosts || []).length + ' distinct host(s)'
          + (st.blacklistedHosts && st.blacklistedHosts.length ? '; blacklisted hosts: ' + st.blacklistedHosts.join(', ') : '')
          + (st.proxyDisabled ? '; PROXY BYPASSED — workers go direct' : '')
          + (st.latestNetworkError ? '; latest network error: ' + st.latestNetworkError.errorType + ' via ' + (st.latestNetworkError.proxy || 'direct') : ''));
      }
    } catch { /* optional */ }
    if (facts.length) lines.push('MEASURED FACTS (do not contradict these): ' + facts.join(' | '));
  } catch { /* facts are best-effort */ }
  if (ctx.recentErrors && ctx.recentErrors.length) {
    lines.push('Recent errors:');
    ctx.recentErrors.slice(-12).forEach((e: string) => lines.push('  - ' + e));
  }
  lines.push('');
  lines.push('Respond as JSON ONLY: {"rootCause": "<one sentence>", "proposedFix": "<one concrete runtime action, no code edits>", "risk": "<biggest risk / what not to do>", "confidence": <0.0-1.0>}.');
  return lines.join('\n');
}

function _parseVote(raw: string, tag: string): Vote {
  try {
    // Tolerant JSON extraction — Ollama sometimes wraps JSON in prose.
    const m = raw.match(/\{[\s\S]*\}/);
    const parsed: any = m ? JSON.parse(m[0]) : JSON.parse(raw);
    return {
      tag,
      rootCause: String(parsed.rootCause || '').slice(0, 400),
      proposedFix: String(parsed.proposedFix || '').slice(0, 400),
      risk: String(parsed.risk || '').slice(0, 400),
      confidence: typeof parsed.confidence === 'number' ? Math.max(0, Math.min(1, parsed.confidence)) : 0.5,
    };
  } catch {
    return { tag, rootCause: '(unparseable: ' + String(raw).slice(0, 120) + ')', proposedFix: '', risk: '', confidence: 0, rawError: 'parse-failed' };
  }
}

function _aggregate(votes: Vote[], problem: string): Verdict {
  const valid = votes.filter((v) => !v.rawError && v.rootCause && v.rootCause !== '(unparseable)');
  const quorum = valid.length >= 2;
  let rootCause = 'no quorum';
  let proposedFix = '';
  let risk = '';
  let confidence = 0;
  if (quorum) {
    // Majority root cause: group by a normalized prefix, pick the largest group.
    const groups = new Map<string, Vote[]>();
    for (const v of valid) {
      const key = v.rootCause.slice(0, 80).toLowerCase();
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(v);
    }
    let best: Vote[] = [];
    for (const g of groups.values()) if (g.length > best.length) best = g;
    rootCause = best[0]?.rootCause || valid[0].rootCause;
    // Proposed fix: the shortest non-empty one (most concrete/actionable).
    const fixes = valid.map((v) => v.proposedFix).filter(Boolean).sort((a, b) => a.length - b.length);
    proposedFix = fixes[0] || '';
    risk = valid.map((v) => v.risk).filter(Boolean)[0] || '';
    confidence = best.reduce((s, v) => s + v.confidence, 0) / best.length;
  }
  const total = votes.length;
  const summary = quorum
    ? '[discussion] rootCause="' + rootCause + '" fix="' + proposedFix + '" risk="' + risk + '" confidence=' + confidence.toFixed(2) + ' (' + valid.length + '/' + total + ' targets agreed)'
    : '[discussion] NO QUORUM — only ' + valid.length + '/' + total + ' targets responded. Votes: ' + votes.map((v) => v.tag + '=' + (v.rawError || 'ok')).join(',');
  return { problem, rootCause, proposedFix, risk, confidence, votes, summary, quorum };
}

// Resolve EXTRA discussion targets beyond the 3 Ollama framings: the codegen
// providers (Mistral/BazaarLink/VoidAI — OpenAI-compatible) + the general/regular
// providers (Groq/z.ai/Gemini/OpenRouter/etc. via providers-registry). The user
// wants "remaining regular & codegen models" in the discussion — overkill by
// design (better safe than sorry). Each target exposes call(prompt) => Promise<string>
// so runOllamaDiscussion can treat every target uniformly. Best-effort: a missing
// module / unavailable provider just yields fewer votes, never crashes.
function _getCFG(): any {
  try { return require('./get-config'); } catch {}
  try { return require('./config').CONFIG; } catch {}
  return {};
}

async function _resolveExtraTargets(): Promise<Array<{ tag: string; call: (prompt: string) => Promise<string> }>> {
  const out: Array<{ tag: string; call: (prompt: string) => Promise<string> }> = [];

  // (1) Codegen providers (Mistral/BazaarLink/VoidAI) — OpenAI-compatible, called
  // via the same callChatCompletionWithRollback the Ollama targets use. Built from
  // CONFIG.CODE_GEN_PROVIDERS + CODE_GEN_FALLBACK_MODELS, gated on the key being set.
  try {
    const cfg = _getCFG();
    const codegenProviders: any[] = cfg.CODE_GEN_PROVIDERS || [];
    const fallbackModels: any = cfg.CODE_GEN_FALLBACK_MODELS || {};
    let callFn: any = null;
    try { callFn = require('./providers-base').callChatCompletionWithRollback; } catch {}
    if (callFn) {
      for (const p of codegenProviders) {
        const key = process.env[p.envKey] || cfg[p.envKey];
        const model = fallbackModels[p.name];
        if (key && model && p.endpoint) {
          const endpoint = p.endpoint.replace(/\/$/, '') + '/chat/completions';
          const tag = 'codegen:' + p.name;
          out.push({
            tag,
            call: (prompt: string) => callFn(endpoint, key, model, /*base64Image=*/ null, prompt, 'CodegenDiscussion', {
              validate: false,
              maxTokens: 600,
              temperature: 0.2,
              responseFormat: { type: 'json_object' },
            }),
          });
        }
      }
    }
  } catch { /* codegen optional */ }

  // (2) General/regular providers via the providers-registry — same call path the
  // codegen tribunal's _fallbackToGeneralProviders uses (provider.fn with
  // validate:false -> raw text). Skip Ollama here (already covered by the 3 Ollama
  // framings) to avoid double-voting. Health filtering is the registry's job.
  try {
    const registry = require('./providers-registry');
    const providers: any[] = await registry.getAvailableProviders();
    for (const provider of providers) {
      if (!provider?.fn) continue;
      if (String(provider.name).toLowerCase() === 'ollama') continue; // dedupe
      const tag = 'general:' + provider.name;
      out.push({
        tag,
        call: (prompt: string) => provider.fn(/*image=*/ null, prompt, /*signal=*/ undefined, { validate: false }),
      });
    }
  } catch { /* registry optional */ }

  return out;
}

/**
 * Run the multi-model discussion. Returns a structured verdict. Always resolves
 * (never throws) — callers can fire-and-forget or await. Consults the 3 Ollama
 * framings PLUS the codegen + general providers resolved by _resolveExtraTargets;
 * a failed/empty vote from any target just lowers the vote count.
 */
export async function runOllamaDiscussion(ctx: any): Promise<Verdict> {
  const ollamaTargets = _resolveTargets();
  const prompt = _buildPrompt(ctx);
  const extraTargets = await _resolveExtraTargets();
  const totalTargets = ollamaTargets.length + extraTargets.length;
  log('Discussion started: ' + ctx.problem + ' (' + totalTargets + ' targets: ' + [...ollamaTargets.map((t) => t.tag + '@' + t.model), ...extraTargets.map((t) => t.tag)].join(',') + ')', 'WARN');

  let callFn: any = null;
  try { callFn = require('./providers-base').callChatCompletionWithRollback; } catch { callFn = null; }

  // Build a unified target list where each target exposes call(prompt) => Promise<string>.
  // Ollama targets use callChatCompletionWithRollback against the OpenAI-compatible
  // Ollama endpoint; extra targets (codegen + general) carry their own call closures.
  const unified: Array<{ tag: string; call: (p: string) => Promise<string> }> = [];

  if (callFn) {
    const apiKey = process.env.OLLAMA_API_KEY || 'ollama';
    for (const t of ollamaTargets) {
      const tag = t.tag + '@' + t.model;
      const endpoint = t.baseUrl.replace(/\/$/, '') + '/v1/chat/completions';
      unified.push({
        tag,
        call: (p: string) => {
          // Never time out when CALL_TIMEOUT_MS=0 (default): no AbortController,
          // no setTimeout — the call waits however long the model takes.
          let signal: any = undefined;
          let to: any = null;
          if (CALL_TIMEOUT_MS > 0) {
            const ctrl = new AbortController();
            to = setTimeout(() => ctrl.abort(), CALL_TIMEOUT_MS);
            signal = ctrl.signal;
          }
          return callFn(endpoint, apiKey, t.model, /*base64Image=*/ null, p, 'OllamaDiscussion', {
            signal,
            temperature: t.temperature,
            systemMessage: t.system,
            responseFormat: { type: 'json_object' },
            maxTokens: 600,
          }).finally(() => { if (to) clearTimeout(to); });
        },
      });
    }
  } else {
    log('providers-base.callChatCompletionWithRollback unavailable — Ollama targets skipped', 'WARN', 'ollama-discussion');
  }

  for (const t of extraTargets) unified.push({ tag: t.tag, call: t.call });

  if (unified.length === 0) {
    log('No discussion targets available (Ollama + general + codegen all empty)', 'ERROR', 'ollama-discussion');
    return _aggregate([], ctx.problem);
  }

  const results: PromiseSettledResult<string>[] = await Promise.allSettled(unified.map((t) => t.call(prompt)));

  const votes: Vote[] = results.map((r, i) => {
    if (r.status === 'fulfilled' && typeof r.value === 'string' && r.value.trim()) {
      const v = _parseVote(r.value, unified[i].tag);
      log('  [' + unified[i].tag + '] rootCause=' + v.rootCause.slice(0, 80) + ' fix=' + v.proposedFix.slice(0, 80) + ' conf=' + v.confidence, 'INFO');
      return v;
    }
    const reason = r.status === 'rejected' ? String((r as any).reason?.message || (r as any).reason || '').slice(0, 120) : 'empty';
    log('  [' + unified[i].tag + '] FAILED: ' + reason, 'WARN');
    return { tag: unified[i].tag, rootCause: '', proposedFix: '', risk: '', confidence: 0, rawError: reason };
  });

  const verdict = _aggregate(votes, ctx.problem);
  log(verdict.summary, verdict.quorum ? 'INFO' : 'WARN');
  return verdict;
}

module.exports = { runOllamaDiscussion, _injectDependencies };
