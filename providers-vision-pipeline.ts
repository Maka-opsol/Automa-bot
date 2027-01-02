'use strict';
// Last modified: 2026-08-06 - All providers vision-capable; removed DeepInfra priority (disabled), relaxed vision-only filter comment

// ─── Vision Pipeline ─────────────────────────────────────────────────────────
//
// Orchestrates vision analysis across multiple providers with:
//   - Local ONNX pre-processing (optional)
//   - Local VLM fallback (optional, @xenova/transformers)
//   - Cloud provider parallel execution via tribunal
//   - Response caching
//   - Automatic fallback from cloud → local on total failure
//
// Design notes:
//   - Uses DI deps (providerRegistry, providersBase) rather than direct
//     requires to avoid circular dependency chains
//   - recordProviderResult is called explicitly for DB persistence.
//     safeCall already records to providers-health internally, so this
//     is a second write for long-term stats only (not a bug).
//   - Groq priority is preserved for speed (Groq uses LPU inference
//     and is typically the fastest vision provider)

// ─── sharp (LAZY) ─────────────────────────────────────────────────────────
// TASK 131 (2026-10-28): sharp is a heavy native module (~30-50MB RSS).
// Loading it at module-eval time was contributing to the OOM crash loop
// during boot (providers-vision-pipeline is transitively required by
// providers-detection-* modules which are required by providers.ts which
// is required by container.get('orchestrator')).
//
// Now sharp loads on first use. The first vision-pipeline call triggers
// the native module load — by then we're past the boot phase and into
// steady-state operation.
let _sharp: any = null;
let _sharpLoaded = false;
function _getSharp(): any {
  if (_sharpLoaded) return _sharp;
  _sharpLoaded = true;
  try { _sharp = require('sharp'); } catch (e: any) { _sharp = null; }
  return _sharp;
}

// ─── Dependency Injection ───
let _deps: Record<string, any> = {};

function _injectDependencies(deps: Record<string, any>) {
  _deps = deps;
}

function getCONFIG(): any {
  if (_deps.config) return _deps.config;
  try { return require('./get-config'); } catch { return {}; }
}
function getLog(): (msg: string, level?: string, _module?: string) => void {
  if (_deps.logger?.log) return _deps.logger.log;
  try { return require('./logger').log; } catch { return console.log; }
}
function getLogError(): (msg: string, err: Error, ctx?: any) => void {
  if (_deps.logger?.logError) return _deps.logger.logError;
  try { return require('./logger').logError; } catch { return (msg: string, err: Error) => console.error(msg, err); }
}

// Throttle per-provider validation-failure DEBUG logs. These fire every vision
// call when a provider fails validation (Ollama 'Not an array', Cloudflare
// 'no JSON object found', etc.) — ~12-18/min with 3 workers, all DEBUG, all
// shipped to the dashboard. The first failure per provider per 5 min still
// logs; repeats are suppressed. recordProviderResult (called by the caller
// right after) still records every failure for stats.
const _validationFailLog = new Map<string, number>();
function _throttledValidationLog(providerName: string, msg: string): void {
  const now = Date.now();
  const last = _validationFailLog.get(providerName) || 0;
  if (now - last > 300000) {
    _validationFailLog.set(providerName, now);
    getLog()(msg, 'DEBUG', 'vision');
  }
}

let localVLM: any = null;
let onnxSession: any = null;

async function loadLocalVLM() {
  const CONFIG = getCONFIG();
  const log = getLog();
  const logError = getLogError();
  if (!localVLM && CONFIG.ENABLE_LOCAL_VLM) {
    try {
      const { pipeline } = await import('@xenova/transformers');
      localVLM = await pipeline('image-to-text', CONFIG.LOCAL_VLM_MODEL);
      log('Local VLM loaded.', 'INFO', 'vision');
    } catch (e: any) { logError('Local VLM load failed', e as Error); }
  }
  return localVLM;
}

async function loadONNX() {
  const CONFIG = getCONFIG();
  const log = getLog();
  const logError = getLogError();
  if (!onnxSession && CONFIG.ENABLE_LOCAL_VLM) {
    try {
      const onnx = await import('onnxruntime-node');
      onnxSession = await onnx.InferenceSession.create(CONFIG.GAN_MODEL_PATH);
      log('ONNX session loaded.', 'INFO', 'vision');
    } catch (e: any) { logError('ONNX load failed', e as Error); }
  }
  return onnxSession;
}

/**
 * Run local VLM inference as a fallback when all cloud providers fail.
 * Returns parsed result or null.
 */
async function tryLocalVLM(
  compressedBase64: string,
  prompt: string,
  validator: any,
  setCachedVisionResponse: (prompt: string, image: string, result: any) => void,
  base64Image: string
): Promise<any> {
  const log = getLog();
  const logError = getLogError();
  const CONFIG = getCONFIG();

  if (!CONFIG.ENABLE_LOCAL_VLM) return null;

  const vlm = await loadLocalVLM();
  if (!vlm) {
    log('Local VLM not available (load failed or disabled)', 'DEBUG', 'vision');
    return null;
  }

  try {
    const buf = Buffer.from(compressedBase64, 'base64');
    const result = await vlm(buf, { prompt, max_new_tokens: 50 });
    const text = result[0]?.generated_text || '';
    const jsonMatch = text.match(/\{(?:[^{}]|\{[^{}]*\})*\}/);
    if (jsonMatch) {
      const parsed = JSON.parse(jsonMatch[0]);
      const validated = validator ? validator(parsed) : parsed;
      setCachedVisionResponse(prompt, base64Image, { result: validated, provider: 'local-vlm' });
      log('Local VLM fallback succeeded', 'INFO', 'vision');
      return { result: validated, provider: 'local-vlm' };
    }
    log('Local VLM returned non-JSON output', 'DEBUG', 'vision');
  } catch (e: any) {
    logError('Local VLM inference failed', e as Error);
  }
  return null;
}

async function _runVisionPipelineInner(base64Image: string, prompt: string, { validator = null, timeoutMs = 120000, signal }: any = {}) {
  const CONFIG = getCONFIG();
  const log = getLog();
  const logError = getLogError();

  // ── Blank image guard ──
  // Don't waste cloud provider calls on a blank/white screenshot.
  // Check byte entropy: blank images have very few unique byte values.
  if (base64Image && typeof base64Image === 'string') {
    try {
      const buf = Buffer.from(base64Image, 'base64');
      if (buf.length >= 200) {
        const isJpeg = buf[0] === 0xFF && buf[1] === 0xD8;
        const sampleStart = isJpeg ? Math.min(200, buf.length - 1) : 8;
        const sampleLen = Math.min(4096, buf.length - sampleStart);
        if (sampleLen > 0) {
          const seen = new Set<number>();
          for (let i = sampleStart; i < sampleStart + sampleLen; i++) { seen.add(buf[i]); }
          if (seen.size < 40) {
            log('Vision pipeline: screenshot is blank/white — skipping providers', 'WARN', 'vision');
            return null;
          }
        }
      }
    } catch { /* not blank */ }
  }

  const cache = _deps.cache || {};
  const browser = _deps.browser || {};
  // BUG FIX (2026-09-06): Fall back to require() if DI didn't inject these deps.
  // The vision pipeline is often loaded via require('./providers-vision-pipeline')
  // directly from providers-tribunal.ts, bypassing the DI container. In that case
  // _deps.providerRegistry and _deps.providersBase are null. Fall back to
  // require() just like providers-tribunal.ts does with _getProvidersBase().
  let providersRegistry = _deps.providerRegistry;
  if (!providersRegistry) {
    try { providersRegistry = require('./providers-registry'); } catch { providersRegistry = null; }
  }
  let providersBase = _deps.providersBase;
  if (!providersBase) {
    try { providersBase = require('./providers-base'); } catch { providersBase = null; }
  }
  if (!providersRegistry || !providersBase) {
    log('Vision pipeline missing required deps (providerRegistry or providersBase), aborting', 'ERROR', 'vision');
    return null;
  }

  const getCachedVisionResponse = cache.getCachedVisionResponse || (() => null);
  const setCachedVisionResponse = cache.setCachedVisionResponse || (() => {});
  const compressScreenshot = browser.compressScreenshot || ((b: string) => b);
  const getAvailableProviders = providersRegistry.getAvailableProviders;
  const recordProviderResult = providersRegistry.recordProviderResult;
  const safeCall = providersBase.safeCall;
  const extractJSON = providersBase.extractJSON;

  // Check cache
  const cached = getCachedVisionResponse(prompt, base64Image);
  if (cached) { log('Using cached vision response', 'DEBUG', 'vision'); return cached; }

  // Improved compression: 768px wide, JPEG quality 30 (better OCR for math)
  const compressedBase64 = await compressScreenshot(base64Image, 768, 30);

  // ─── Optional: Local ONNX pre-processing ───
  // This runs ONNX inference but doesn't use the result directly -
  // it's a pre-processing step that may inform future analysis.
  const session = await loadONNX();
  if (session) {
    try {
      const sharp = _getSharp();
      if (!sharp) throw new Error('sharp not available');
      const buf = Buffer.from(compressedBase64, 'base64');
      const { data, info } = await sharp(buf).removeAlpha().resize(224, 224).raw().toBuffer({ resolveWithObject: true });
      const pixelCount = info.width * info.height;
      const floatData = new Float32Array(3 * pixelCount);
      for (let i = 0; i < pixelCount; i++) {
        floatData[i] = data[i * 3] / 255.0;
        floatData[pixelCount + i] = data[i * 3 + 1] / 255.0;
        floatData[2 * pixelCount + i] = data[i * 3 + 2] / 255.0;
      }
      let onnxTimeoutId: any;
      try {
        await Promise.race([
          (async () => {
            const ort = require('onnxruntime-node');
            const tensor = new ort.Tensor('float32', floatData, [1, 3, info.height, info.width]);
            try {
              return await session.run({ input: tensor });
            } finally {
              tensor.dispose();
            }
          })(),
          new Promise((_, reject) => { onnxTimeoutId = setTimeout(() => reject(new Error('ONNX inference timed out')), 5000); })
        ]);
      } finally {
        clearTimeout(onnxTimeoutId);
      }
    } catch (e: any) {
      log(`Local ONNX inference failed: ${e.message || e}`, 'DEBUG', 'vision');
    }
  }

  // ─── Cloud provider execution (vision-only) ───
  // All current providers support vision - the vision-only filter now
  // passes through all available providers.
  let providers = await getAvailableProviders({ visionOnly: true });

  // z.ai GLM-4.6V priority: move z.ai to front for reliability (confirmed alive, free vision).
  const zaiProvider = providers.find((p: any) => p.name === 'z.ai');
  const rest = providers.filter((p: any) => p.name !== 'z.ai');
  const orderedProviders = [
    ...(zaiProvider ? [zaiProvider] : []),
    ...rest,
  ];

  if (orderedProviders.length === 0) {
    log('No cloud providers available, falling back to local VLM...', 'WARN', 'vision');
    return await tryLocalVLM(compressedBase64, prompt, validator, setCachedVisionResponse, base64Image);
  }

  // Execute all providers in parallel
  const promises = orderedProviders.map(async (provider: any) => {
    if (signal?.aborted) throw new Error('Aborted');
    const start = Date.now();
    try {
      const raw = await safeCall(
        (sig: any) => provider.fn(compressedBase64, prompt, sig, { validate: false, maxRetries: 2 }),
        `Vision ${provider.name}`,
        // Ollama is a local model that must NEVER be timed out by the dashboard's own
        // timer (explicit requirement). Other providers keep the pipeline timeout.
        { timeoutMs: provider.name === 'Ollama' ? 0 : timeoutMs, url: provider.name, maxRetries: 0, signal }
      );
      const latency = Date.now() - start;

      // Parse response
      let parsed: any;
      try {
        // Use the tolerant extractor (scans for {...}, strips markdown fences, prose
        // preamble and refusals) instead of a raw JSON.parse. Many small / prose-prone
        // models prefix the JSON with "I cannot..." / "The button..." / "This image..."
        // text, which a raw JSON.parse rejects as "Unexpected token 'I'...".
        parsed = extractJSON(raw, provider.name);
      } catch (e: any) {
        log(`Provider ${provider.name} returned invalid JSON: ${e.message}`, 'DEBUG', 'vision');
        recordProviderResult(provider.name, false, latency);
        return null;
      }
      // extractJSON returns null (not a throw) when no action object is found — e.g. a
      // pure refusal ("I cannot fulfill this request.") with no JSON at all. Treat that
      // as a failure, not a success carrying a null result.
      if (!parsed || typeof parsed !== 'object') {
        _throttledValidationLog(provider.name, `Provider ${provider.name} returned non-JSON/prose response (no extractable action object)`);
        recordProviderResult(provider.name, false, latency);
        return null;
      }

      // Validate
      let result = parsed;
      if (validator) {
        try { result = validator(parsed); }
        catch (e: any) {
          _throttledValidationLog(provider.name, `Provider ${provider.name} validation failed: ${e.message}`);
          recordProviderResult(provider.name, false, latency);
          return null;
        }
      }

      recordProviderResult(provider.name, true, latency);
      return { result, provider: provider.name };
    } catch (err: any) {
      const latency = Date.now() - start;
      // Suppress the DEBUG log for known rate-limit / cooldown outcomes —
      // retryWithBackoff + safeCall already logged the cause. Keep it for
      // unexpected errors (genuine provider failures worth diagnosing).
      const _emsg = String(err.message || err);
      if (!/PROVIDER_COOLDOWN|HTTP_ERROR_429|rate_limit|rate-limited|OPENROUTER_DAILY_LIMIT|DAILY_LIMIT|429/.test(_emsg)) {
        log(`Provider ${provider.name} vision failed: ${_emsg}`, 'DEBUG', 'vision');
      }
      recordProviderResult(provider.name, false, latency);
      return null;
    }
  });

  // First-success race: return as soon as ANY provider yields a valid result, WITHOUT
  // waiting for the rest to settle. This lets a slow / no-timeout provider (e.g. Ollama,
  // which by design has no internal timeout) keep running without blocking the pipeline
  // once another provider has succeeded. Each provider promise above resolves to
  // { result, provider } or null (it never rejects — the inner catch returns null).
  let failedSoFar = 0;
  let firstSuccessResolve: ((v: any) => void) | null = null;
  const firstSuccess = new Promise<any>(res => { firstSuccessResolve = res; });
  let pending = promises.length;
  const allSettledNoSuccess = new Promise<void>(res => {
    if (pending === 0) res();
    for (const p of promises) {
      p.then(v => {
        if (v === null) failedSoFar++;
        else if (firstSuccessResolve) firstSuccessResolve(v);
        if (--pending === 0) res();
      });
    }
  });
  const winner = await Promise.race([firstSuccess, allSettledNoSuccess]);
  if (winner) {
    if (failedSoFar > 0) {
      log(`Vision pipeline: ${failedSoFar}/${promises.length} providers failed, using ${winner.provider}`, 'INFO', 'vision');
    }
    setCachedVisionResponse(prompt, base64Image, winner);
    return winner;
  }

  // ─── All cloud providers failed → local VLM fallback ───
  log(`All ${promises.length} cloud vision providers failed, attempting fallback chain`, 'WARN', 'vision');

  // Fallback 1: Pix2Tex OCR (free, local math OCR via Python)
  try {
    log('Trying Pix2Tex OCR fallback for vision...', 'INFO', 'vision');
    const pix2texService = require('./services-pix2tex');
    if (pix2texService?.ocrMath) {
      const ocrResult = await pix2texService.ocrMath(compressedBase64);
      if (ocrResult && ocrResult.text && ocrResult.text.length > 5) {
        log('Pix2Tex OCR fallback succeeded', 'INFO', 'vision');
        const result = { result: { text: ocrResult.text, source: 'pix2tex-ocr-fallback' }, provider: 'pix2tex-ocr' };
        setCachedVisionResponse(prompt, base64Image, result);
        return result;
      }
    }
  } catch (e: any) {
    log(`Pix2Tex OCR fallback failed: ${e.message || e}`, 'DEBUG', 'vision');
  }

  // Fallback 2: Local VLM (disabled by default; on Render free plan it's forced off)
  log(`Local VLM is ${getCONFIG().ENABLE_LOCAL_VLM ? 'enabled' : 'DISABLED (' + ((process.env.RENDER || process.env.RENDER_SERVICE_ID) ? 'Render free plan limitation' : 'set ENABLE_LOCAL_VLM=true to enable') + ')'}`, 'INFO', 'vision');
  const localResult = await tryLocalVLM(compressedBase64, prompt, validator, setCachedVisionResponse, base64Image);
  if (localResult) return localResult;

  // Fallback 3: Return structured error action instead of null
  log('All vision fallbacks exhausted — returning error-wait action', 'ERROR', 'vision');
  return { result: { actionType: 'wait', currentState: 'error', reasoning: 'All vision providers and fallbacks failed', targetX: 0, targetY: 0 }, provider: 'fallback-error' };
}

// ── DIAGNOSTICS WRAPPER (2027-01-02) ─────────────────────────────────────
// Every screenshot that enters the vision pipeline is handed to the
// diagnostics render monitor (pixel-level blank-screen analysis), and every
// vision outcome (including null = "the AI could not see anything") is
// recorded with latency + provider. This is the single funnel through which
// ALL frames pass — workers, single-cycle mode, and bootstrap calibration.
async function runVisionPipeline(base64Image: string, prompt: string, opts: any = {}) {
  const __t0 = Date.now();
  let __diag: any = null;
  try {
    __diag = require('./diagnostics-hub');
    if (typeof __diag.onVisionFrame === 'function') __diag.onVisionFrame(base64Image);
  } catch { /* diagnostics must never break vision */ }
  const __result = await _runVisionPipelineInner(base64Image, prompt, opts);
  try {
    if (__diag && typeof __diag.recordVisionOutcome === 'function') {
      __diag.recordVisionOutcome(prompt, __result, Date.now() - __t0, (__result && __result.provider) || 'unknown');
    }
  } catch { /* ignore */ }
  return __result;
}

module.exports = { runVisionPipeline, _injectDependencies };
