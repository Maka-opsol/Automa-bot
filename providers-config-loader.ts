'use strict';
// Last modified: 2026-08-06 - Disabled DeepInfra (no longer free), all providers vision-capable

// --- Dependency Injection ---------------------------------------------------
let _deps: Record<string, any> = {};
function _injectDependencies(deps: Record<string, any>) { _deps = deps; }

// Lazy logger fallback for before DI init
function _safeIsArray(val: any): boolean {
  if (typeof Array.isArray === 'function') return Array.isArray(val);
  return Object.prototype.toString.call(val) === '[object Array]';
}
function _log(msg: string, level?: string, mod?: string) { if (_deps.logger?.log) { _deps.logger.log(msg, level, mod); } else { try { const l = require('./logger'); l.log(msg, level, mod); } catch {} } }
function _logError(msg: string, err: Error) { if (_deps.logger?.logError) { _deps.logger.logError(msg, err); } else { try { const l = require('./logger'); l.logError(msg, err); } catch {} } }

// ===============================================================================
// FREE-ONLY MODEL DEFAULTS (P2, P3)
// ===============================================================================
//
// Every model here MUST be:
//   1. Available on a free tier (no credit card required)
//   2. Capable of following JSON action instructions (not base models)
//   3. Reasonably fast (<10s typical response on free tier)
//
// Models replaced from original DEFAULTS:
//   - Groq: deepseek-r1-distill-llama-70b ??? llama-3.3-70b-versatile (deepseek-r1 deprecated)
//   - Gemini: gemini-2.0-flash ??? gemini-2.5-flash (better rate limits, still free)
//   - DeepInfra: NEW - free Qwen2.5-VL vision models
//   - NVIDIA: meta/llama-3.2-11b-vision-instruct ??? meta/llama-3.3-70b-instruct
//       (3.3-70b is free on NVIDIA NIM, much stronger than 3.2-11b)
//   - Cerebras: gemma-4-31b ??? llama-4-scout-17b-16e-instruct
//       (Cerebras may not host gemma-4; llama-4-scout is confirmed available)
//   - GitHub GPT: DISABLED (free tier ended)
//
// Models kept:
//   - z.ai: GLM-4.6V-Flash (vision model, free tier)
//   - Agnes: agnes-2.0-flash (free tier)
//   - Cloudflare: @cf/meta/llama-4-scout-17b-16e-instruct (free Workers AI)

export interface ProviderDefault {
  endpoint: string | null;
  model: string;
  disabled?: boolean;           // P9: if true, provider is skipped by default
  disabledReason?: string;
  envKeys: string[];            // required env vars for this provider
  visionCapable: boolean;       // whether the default model supports vision
  fallbackModels?: string[];    // models to try if primary 404s
}

const DEFAULTS: Record<string, ProviderDefault> = {
  'GitHub GPT': {
    endpoint: 'https://models.inference.ai.azure.com/chat/completions',
    model: 'gpt-4o-mini',
    disabled: true,
    disabledReason: 'Retired July 30, 2026 - GitHub Models free tier ended',
    envKeys: ['GITHUB_API_KEY'],
    visionCapable: true,
    fallbackModels: ['gpt-4o'],
  },
  'Groq': {
    endpoint: null,  // Uses groq-sdk (not raw HTTP)
    // TASK 139 (2026-10-24): qwen/qwen3.8-27b is a VISION model (multimodal)!
    // Per Groq docs: "A 27B multimodal model that processes both text and image
    // inputs, with thinking and instruct modes, tunable reasoning effort, tool
    // use, and JSON mode." Context window: 131K tokens, 3 images per request.
    model: 'qwen/qwen3.8-27b',
    envKeys: ['GROQ_API_KEY'],
    visionCapable: true,
    fallbackModels: [
      'llama-3.3-70b-versatile',
      'llama-3.1-8b-instant',
    ],
  },
  'z.ai': {
    endpoint: 'https://api.z.ai/api/paas/v4/chat/completions',
    model: 'GLM-4.6V-Flash',
    envKeys: ['ZAI_API_KEY'],
    visionCapable: true,
    fallbackModels: ['GLM-4-Flash'],
  },
  'Agnes': {
    endpoint: 'https://apihub.agnes-ai.com/v1/chat/completions',
    // TASK 117+118 (2026-10-12): Updated based on the actual Agnes model list
    // (screenshot from user). The old agnes-2.0-flash was decommissioned → 503.
    // The Agnes platform now has these TEXT models:
    //   agnes-2.5-flash, agnes-2.5-pro, agnes-3.0-flash, agnes-3.0-flash-max
    // And IMAGE models (image generation, NOT image understanding):
    //   agnes-image-2.0-flash, agnes-image-2.1-flash, agnes-image-2.5-flash
    // The bot needs vision (image INPUT/understanding). The TEXT models are
    // multimodal and accept image_url content parts (OpenAI-compatible).
    // Using agnes-2.5-flash as primary (proven, stable) with newer 3.0 as fallbacks.
    model: 'agnes-2.5-flash',
    envKeys: ['AGNES_API_KEY'],
    visionCapable: true,
    fallbackModels: [
      'agnes-3.0-flash',
      'agnes-3.0-flash-max',
      'agnes-2.5-pro',
    ],
  },
  'NVIDIA': {
    endpoint: 'https://integrate.api.nvidia.com/v1/chat/completions',
    // TASK (2026-11-22): meta/llama-3.2-11b-vision-instruct reached end-of-life
    // (HTTP 410, EOL 2026-11-05). Switched to current Llama 4 vision NIM models,
    // confirmed available on integrate.api.nvidia.com per NVIDIA NIM vision-language docs.
    model: 'meta/llama-4-scout-17b-16e-instruct',
    envKeys: ['NVIDIA_API_KEY'],
    visionCapable: true,
    disabled: true,
    disabledReason: 'NVIDIA NIM vision models return HTTP 404 / model_not_found (decommissioned 2026-11-22). Re-enable only after confirming a working vision model on integrate.api.nvidia.com.',
    fallbackModels: [
      'meta/llama-4-maverick-17b-128e-instruct',
    ],
  },
  'Cloudflare': {
    endpoint: null,  // built dynamically from CF_ACCOUNT_ID
    // TASK (2026-11-22): @cf/meta/llama-4-scout-17b-16e-instruct returned empty responses
    // on Cloudflare Workers AI, and @cf/google/gemma-4-26b-a4b-it is not a real Cloudflare
    // model ID (Gemma 4 doesn't exist) — also empty. Lead with the confirmed valid +
    // responding vision model; demote llama-4-scout to a fallback.
    model: '@cf/meta/llama-3.2-11b-vision-instruct',
    envKeys: ['CF_API_KEY', 'CF_ACCOUNT_ID'],
    visionCapable: true,
    fallbackModels: [
      '@cf/meta/llama-4-scout-17b-16e-instruct',
      // TASK 67: Removed @cf/moonshotai/kimi-k2.5 — returns 403 forbidden.
      // TASK (2026-11-22): Removed @cf/google/gemma-4-26b-a4b-it — fake model ID, empty responses.
    ],
  },
  'Cerebras': {
    endpoint: null,  // Uses @cerebras/cerebras_cloud_sdk (not raw HTTP)
    model: 'gemma-4-31b',
    disabled: true,
    disabledReason: 'Free tier removed - disabled Aug 2026',
    envKeys: ['CEREBRAS_API_KEY'],
    visionCapable: true,
    fallbackModels: [
      'zai-glm-4.7',
      'gpt-oss-120b',
    ],
  },
  'DeepInfra': {
    endpoint: 'https://api.deepinfra.com/v1/openai/chat/completions',
    model: 'Qwen/Qwen2.5-VL-32B-Instruct',
    disabled: true,
    disabledReason: 'No longer free tier - disabled Aug 2026',
    envKeys: ['DEEPINFRA_API_KEY'],
    visionCapable: true,
    fallbackModels: ['meta-llama/Llama-4-Scout-17B-16E-Instruct', 'Qwen/Qwen3-0.6B'],
  },
  'Gemini': {
    endpoint: null,  // uses Google SDK, not HTTP endpoint
    // TASK 67: gemini-2.5-pro, gemini-2.0-flash, gemini-1.5-flash all return 404.
    // Only gemini-2.5-flash is valid now.
    model: 'gemini-2.5-flash',
    envKeys: ['GEMINI_API_KEY'],
    visionCapable: true,
    fallbackModels: [],
  },
  'OpenRouter': {
    endpoint: 'https://openrouter.ai/api/v1/chat/completions',
    model: 'google/gemma-4-31b-it:free',
    envKeys: ['OPENROUTER_API_KEY'],
    visionCapable: true,
    fallbackModels: [
      'qwen/qwen2.5-vl-72b-instruct:free',
      'google/gemma-3-12b-it:free',
      'nvidia/nemotron-3-super-120b:free',
      'deepseek/deepseek-r1-distill-llama-70b:free',
    ],
  },
  // Ollama: the trusted primary local provider. Runs on 127.0.0.1:11434 — no API
  // key required (envKeys is empty; the factory auto-starts `ollama serve` +
  // pulls the model if missing, then gates on a reachability probe).
  // OpenAI-compatible /v1/chat/completions endpoint. The default model MUST be
  // vision-capable (the tribunal sends a screenshot with every call). Override
  // with OLLAMA_MODEL env var. The factory auto-pulls the model on first use.
  // 2026-12-03: 127.0.0.1 (not localhost) — Node undici resolves localhost to
  // ::1 (IPv6) first; Ollama binds 127.0.0.1 (IPv4) → "fetch failed".
  'Ollama': {
    endpoint: 'http://127.0.0.1:11434/v1/chat/completions',
    model: 'qwen2.5vl:7b',
    envKeys: [],  // no key required for local; factory auto-starts + probes
    visionCapable: true,
    fallbackModels: ['llama3.2-vision:11b', 'minicpm-v:8b'],
  },
};

// ===============================================================================
// DYNAMIC MODEL REGISTRY (P4, P19)
// ===============================================================================
//
// Discovered and verified models live here. Persisted to DB so they survive
// restarts. Entries have metadata for capability-based filtering.

interface DynamicModel {
  endpoint: string | null;
  model: string;
  discoveredAt: number;
  source: string;
  verified: boolean;
  verifiedAt: number | null;
  visionCapable: boolean;
  providerName?: string;  // which provider this is a fallback for
}

let DYNAMIC_MODELS: Record<string, DynamicModel> = {};
let _dynamicModelsLoaded = false;

function loadDynamicModels() { 
  if (_dynamicModelsLoaded) return;
  _dynamicModelsLoaded = true;
  try {
    const db = _deps.database ?? require('./database');
    const stored = db.selectCalibration?.get('dynamic_provider_models');
    if (stored && stored.value) {
      const parsed = JSON.parse(stored.value);
      DYNAMIC_MODELS = parsed;
      _log(`Loaded ${Object.keys(parsed).length} dynamic models from DB`, 'DEBUG', 'config-loader');
    }
    // TASK 67+111+117: Clear stale DB models that point to EOL/decommissioned models.
    const STALE_MODELS = [
      'qwen/qwen3.6-27b',
      'qwen/qwen3.8-27b',
      'llama-3.2-11b-vision-preview',
      'meta/llama-3.3-70b-instruct',
      'meta/llama-3.1-70b-instruct',
      // TASK 111: llama-3.1-8b-instruct is ALSO EOL (410 Gone Oct 2026)
      'meta/llama-3.1-8b-instruct',
      'gemini-1.5-flash',
      'gemini-2.0-flash',
      'gemini-2.5-pro',
      '@cf/moonshotai/kimi-k2.5',
      '@cf/meta/llama-3.2-11b-vision',
      // TASK 117 (2026-10-11): openai/gpt-oss-120b is a text-only model with
      // a 200k TPD limit that was auto-discovered and stored in the DB.
      // It's NOT vision-capable — the bot needs vision to analyze screenshots.
      // Clear it so getBestModel() can find a proper vision model.
      'openai/gpt-oss-120b',
      'openai/gpt-oss-20b',
      // TASK 118 (2026-10-12): agnes-2.0-flash decommissioned on the Agnes
      // platform — returns 503 "No available channel for model agnes-2.0-flash".
      // Replaced by agnes-2.5-flash.
      'agnes-2.0-flash',
      // TASK 118 (2026-10-12): gpt-4o-mini was a wrong guess — Agnes platform
      // uses its own native model names, not OpenAI model names.
      'gpt-4o-mini',
      // TASK 130 (2026-10-22): gemini-1.5-flash-001 is also deprecated (404).
      // The Gemini provider was still using this old model name from the DB.
      'gemini-1.5-flash-001',
      'gemini-1.5-flash',
      'gemini-1.5-pro',
    ];
    let clearedCount = 0;
    for (const providerName of Object.keys(DYNAMIC_MODELS)) {
      const dynModel = DYNAMIC_MODELS[providerName]?.model;
      if (dynModel && STALE_MODELS.includes(dynModel)) {
        _log(`Clearing stale DB model for ${providerName}: ${dynModel} (decommissioned/EOL)`, 'WARN', 'config-loader');
        delete DYNAMIC_MODELS[providerName];
        clearedCount++;
      }
    }
    if (clearedCount > 0) {
      _log(`Cleared ${clearedCount} stale dynamic models from DB. Saving updated config.`, 'INFO', 'config-loader');
      saveDynamicModels();
    }

    // TASK 130 (2026-10-22): Also clear stale models from the `providers` DB table.
    // The getProviderConfig() function reads from the `providers` table FIRST,
    // before checking DYNAMIC_MODELS or DEFAULTS. If the DB has old model names
    // (e.g., agnes-2.0-flash, meta/llama-3.1-8b-instruct, gemini-1.5-flash-001),
    // those are returned instead of the correct DEFAULTS — causing 410/404/503
    // errors on every provider call.
    // Fix: iterate all known providers and clear any whose DB model is stale.
    try {
      const db2 = _deps.database ?? require('./database');
      const knownProviders = Object.keys(DEFAULTS);
      let providersCleared = 0;
      for (const providerName of knownProviders) {
        try {
          const row = db2.selectProvider?.get(providerName);
          if (row && row.model && STALE_MODELS.includes(row.model)) {
            _log(`Clearing stale DB provider model for ${providerName}: ${row.model} (decommissioned/EOL) — will use DEFAULTS instead`, 'WARN', 'config-loader');
            // Delete the stale row so getProviderConfig falls through to DEFAULTS
            db2.deleteProvider?.run?.(providerName);
            // Fallback: upsert with the DEFAULT model
            const def = DEFAULTS[providerName];
            if (def) {
              db2.upsertProvider?.run(providerName, def.endpoint || null, def.model, Date.now(), '[]', 0, 0, 0, Date.now());
            }
            providersCleared++;
          }
        } catch {}
      }
      if (providersCleared > 0) {
        _log(`Cleared ${providersCleared} stale provider models from providers table. They now use DEFAULTS.`, 'INFO', 'config-loader');
      }
    } catch (e2: any) { _log(`Provider table cleanup error: ${e2.message}`, 'WARN', 'config-loader'); }
  } catch (e: any) { _logError('Failed to load dynamic models', e); }
}

function saveDynamicModels() { 
  try {
    const db = _deps.database ?? require('./database');
    db.upsertCalibration?.run('dynamic_provider_models', JSON.stringify(DYNAMIC_MODELS), Date.now());
  } catch (e: any) { _logError('Failed to save dynamic models', e); }
}

// ===============================================================================
// AUTO-DISCOVERY WITH VERIFICATION (P19)
// ===============================================================================
//
// Queries provider model list APIs for free models, then verifies each
// with a minimal test request before registering. This prevents registering
// models that return 404 or require authentication.

async function autoDiscoverModels() { 
  const discoveries: Array<{provider: string; model: string; visionCapable: boolean}> = [];

  // --- OpenRouter: query /models for free vision models ---
  try {
    const { fetchJSON } = require('./utils-fetch');
    const data = await fetchJSON('https://openrouter.ai/api/v1/models', {}, 15000);
    if (data && data.data) {
      // Filter: free pricing + supports image modality
      const visionFree = data.data.filter((m: any) => {
        const promptCost = parseFloat(m.pricing?.prompt || '1');
        const completionCost = parseFloat(m.pricing?.completion || '1');
        const isFree = (promptCost === 0 && completionCost === 0) || m.id.includes(':free');
        if (!isFree) return false;
        // Check modality for vision support
        const modality = m.architecture?.modality;
        const hasImage = _safeIsArray(modality) && modality.includes('image');
        const hasText = _safeIsArray(modality) && modality.includes('text');
        return hasImage && hasText;
      });
      // Sort by context length (larger is better for complex reasoning)
      visionFree.sort((a: any, b: any) => (b.context_length ?? 0) - (a.context_length ?? 0));
      // Register top 3 as discovered candidates
      const topN = visionFree.slice(0, 3);
      for (const m of topN) {
        const key = `openrouter-discovered-${m.id.replace(/[^a-z0-9]/gi, '-')}`;
        DYNAMIC_MODELS[key] = {
          endpoint: 'https://openrouter.ai/api/v1/chat/completions',
          model: m.id,
          discoveredAt: Date.now(),
          source: 'openrouter-api',
          verified: false,
          verifiedAt: null,
          visionCapable: true,
          providerName: 'OpenRouter',
        };
        discoveries.push({ provider: 'openrouter', model: m.id, visionCapable: true });
      }
    }
  } catch (e: any) { _log(`Auto-discover OpenRouter failed: ${e.message}`, 'WARN', 'config-loader'); }

  // --- Groq: query /models for available models ---
  try {
    const { fetchJSON } = require('./utils-fetch');
    const groqKey = process.env.GROQ_API_KEY;
    if (groqKey) {
      const data = await fetchJSON('https://api.groq.com/openai/v1/models', {
        headers: { 'Authorization': `Bearer ${groqKey}` }
      }, 10000);
      if (data && data.data) {
        const freeModels = data.data
          .map((m: any) => m.id)
          .filter((id: string) => !id.includes('whisper') && !id.includes('tts') && !id.includes('playai'))
          .filter((id: string) => id.includes('vision') || id.includes('vl') || id.includes('multimodal') || id.includes('omni'));
        // Register top 2 as fallback candidates
        for (const id of freeModels.slice(0, 2)) {
          const key = `groq-discovered-${id.replace(/[^a-z0-9]/gi, '-')}`;
          if (!DYNAMIC_MODELS[key]) {
            DYNAMIC_MODELS[key] = {
              endpoint: 'https://api.groq.com/openai/v1/chat/completions',
              model: id,
              discoveredAt: Date.now(),
              source: 'groq-api',
              verified: false,
              verifiedAt: null,
              visionCapable: id.includes('vision') || id.includes('vl') || id.includes('omni') || id.includes('multimodal'),
              providerName: 'Groq',
            };
            discoveries.push({ provider: 'groq', model: id, visionCapable: id.includes('vision') || id.includes('vl') || id.includes('omni') || id.includes('multimodal') });
          }
        }
      }
    }
  } catch (e: any) { _log(`Auto-discover Groq failed: ${e.message}`, 'WARN', 'config-loader'); }

  // --- Verify discovered models with minimal test requests ---
  // Only verify the first discovery from each provider to save time
  const toVerify = discoveries.filter((d, i, arr) => arr.findIndex(x => x.provider === d.provider) === i);
  for (const disc of toVerify.slice(0, 2)) {  // max 2 verifications to limit API usage
    const key = Object.entries(DYNAMIC_MODELS).find(([, v]) => v.model === disc.model && v.source.includes(disc.provider))?.[0];
    if (!key) continue;
    const dm = DYNAMIC_MODELS[key];
    if (dm.verified) continue;
    try {
      const verified = await _verifyModel(dm);
      if (verified) {
        dm.verified = true;
        dm.verifiedAt = Date.now();
        _log(`Verified discovered model: ${disc.model} (${disc.provider})`, 'INFO', 'config-loader');
      } else {
        _log(`Discovered model failed verification: ${disc.model} (${disc.provider})`, 'WARN', 'config-loader');
      }
    } catch (e: any) { _log(`Verification error for ${disc.model}: ${e.message}`, 'WARN', 'config-loader'); }
  }

  if (discoveries.length > 0) {
    saveDynamicModels();
    _log(`Auto-discovered ${discoveries.length} models (${toVerify.length} verified)`, 'INFO', 'config-loader');
  }
  return discoveries;
}

/**
 * Verify a model with a minimal test request.
 * Sends a short prompt and checks for a valid response.
 */
async function _verifyModel(dm: DynamicModel): Promise<boolean> {
  if (!dm.endpoint) return false;
  let apiKey = '';
  if (dm.providerName === 'OpenRouter') apiKey = process.env.OPENROUTER_API_KEY || '';
  else if (dm.providerName === 'Groq') apiKey = process.env.GROQ_API_KEY || '';
  if (!apiKey) return false;

  try {
    const { fetchWithTimeout } = require('./utils-fetch');
    const payload = {
      model: dm.model,
      max_tokens: 10,
      temperature: 0,
      messages: [{ role: 'user', content: 'Reply with just the word OK.' }],
    };
    const resp = await fetchWithTimeout(dm.endpoint, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }, 10000);
    if (!resp.ok) return false;
    const data = await resp.json();
    return !!(data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content);
  } catch {
    return false;
  }
}

// ===============================================================================
// AUTO-REPLACEMENT (P8)
// ===============================================================================
//
// When a provider is retired (model 404), find a replacement from:
//   1. The provider's fallbackModels list in DEFAULTS
//   2. Verified dynamic models for the same provider
//   3. Verified dynamic models from any provider

function findReplacement(providerName: string): { endpoint: string | null; model: string } | null {
  const def = DEFAULTS[providerName];
  if (!def) {
    // Try dynamic models
    for (const [key, dm] of Object.entries(DYNAMIC_MODELS)) {
      if (dm.verified && dm.providerName === providerName && dm.endpoint) {
        return { endpoint: dm.endpoint, model: dm.model };
      }
    }
    return null;
  }

  // 1. Try fallback models from DEFAULTS
  // Returns the first fallback model. The caller is expected to call
  // rollbackProvider() if this one also fails, which advances to the next.
  if (def.fallbackModels && def.fallbackModels.length > 0) {
    return { endpoint: def.endpoint, model: def.fallbackModels[0] };
  }

  // 2. Try verified dynamic models for the same provider
  for (const [key, dm] of Object.entries(DYNAMIC_MODELS)) {
    if (dm.verified && dm.providerName === providerName && dm.endpoint) {
      return { endpoint: dm.endpoint, model: dm.model };
    }
  }

  // 3. Try any verified dynamic model (cross-provider replacement)
  for (const [key, dm] of Object.entries(DYNAMIC_MODELS)) {
    if (dm.verified && dm.endpoint) {
      return { endpoint: dm.endpoint, model: dm.model };
    }
  }

  return null;
}

/**
 * Register a replacement provider after a retirement.
 * The replacement is registered as a dynamic provider in the registry.
 */
function registerReplacement(retiredName: string, replacement: { endpoint: string | null; model: string }): string {
  const dynName = `replacement-for-${retiredName}`;
  DYNAMIC_MODELS[dynName] = {
    endpoint: replacement.endpoint,
    model: replacement.model,
    discoveredAt: Date.now(),
    source: `auto-replacement-for-${retiredName}`,
    verified: false,
    verifiedAt: null,
    visionCapable: true,  // Assume vision-capable until proven otherwise
    providerName: retiredName,
  };
  saveDynamicModels();
  _log(`Registered replacement ${dynName}: ${replacement.model}`, 'INFO', 'config-loader');
  return dynName;
}

// ===============================================================================
// PROVIDER CONFIG ACCESS (unchanged API, enhanced internals)
// ===============================================================================

/** Lazy accessor for database - resolves at call time, not at require() time. */
function _getDb() {
  return _deps.database ?? require('./database');
}

// TASK 136 (2026-10-23): REVERTED HARDCODED_MODELS — the DB is the source of
// truth again. The _isStaleModel() check below is kept as a safety net.
// Stale models that should NEVER be used (even if the DB has them)
const STALE_MODEL_PREFIXES = [
  'meta/llama-3.1-8b-instruct',     // EOL 410
  'meta/llama-3.2-11b-vision-instruct',  // TASK (2026-11-22): NVIDIA EOL 410 (2026-11-05). The Cloudflare @cf/meta/llama-3.2-11b-vision-instruct variant starts with '@cf/' so is NOT matched here.
  'meta-llama/llama-4-scout-17b',   // TASK 138: 404 on Groq (no access)
  '@cf/google/gemma-4-26b-a4b-it',  // TASK (2026-11-22): not a real Cloudflare model ID — empty responses
  'agnes-2.0-flash',                 // decommissioned 500
  'gemini-1.5-flash',                // deprecated 404
  'gemini-2.0-flash',                // deprecated
  'openai/gpt-oss-120b',             // text-only, not vision
  'openai/gpt-oss-20b',              // text-only
  'qwen/qwen3.6-27b',                // deprecated
  // TASK 139: qwen/qwen3.8-27b is NOT stale — it's a VISION model!
];

function _isStaleModel(model: string): boolean {
  if (!model) return false;
  const lower = model.toLowerCase();
  return STALE_MODEL_PREFIXES.some(prefix => lower.startsWith(prefix.toLowerCase()));
}

function getProviderConfig(providerName: string): { endpoint: string | null; model: string; disabled?: boolean; disabledReason?: string } {
  // TASK 136 (2026-10-23): REVERTED the HARDCODED_MODELS override from Task 132.
  // The hardcoded models were too aggressive — they prevented the DB from being
  // the source of truth, and some hardcoded models were wrong (e.g., Groq's
  // llama-4-scout isn't always available). The DB cleanup from Task 130 is
  // sufficient — it clears stale models and uses DEFAULTS.
  // Kept the _isStaleModel() check as a safety net — if the DB still has a
  // stale model (e.g., Turso restored it), it falls through to DEFAULTS.
  try {
    loadDynamicModels();
    const db = _getDb();
    const row = db.selectProvider?.get(providerName);
    if (row && row.model && !_isStaleModel(row.model)) {
      return { endpoint: row.endpoint || null, model: row.model };
    }
    // If the DB model IS stale, fall through to DEFAULTS
    if (row && row.model && _isStaleModel(row.model)) {
      _log(`getProviderConfig: DB has stale model '${row.model}' for ${providerName} — using DEFAULTS instead`, 'WARN', 'config-loader');
    }
  } catch (e: any) { _logError(`getProviderConfig DB error for ${providerName}`, e); }

  // Check dynamic models
  if (DYNAMIC_MODELS[providerName]) {
    const d = DYNAMIC_MODELS[providerName];
    if (!_isStaleModel(d.model)) {
      return { endpoint: d.endpoint || null, model: d.model };
    }
  }

  // Fall back to DEFAULTS
  const def = DEFAULTS[providerName];
  if (def) {
    return {
      endpoint: def.endpoint || null,
      model: def.model,
      disabled: def.disabled || false,
      disabledReason: def.disabledReason,
    };
  }

  return { endpoint: null, model: null };
}

/**
 * Check if a provider's required env keys are present.
 * Used by the registry to skip providers without API keys.
 */
function hasRequiredEnvKeys(providerName: string): boolean {
  const def = DEFAULTS[providerName];
  if (!def) return true;  // unknown providers - let the provider factory check
  return def.envKeys.every(key => {
    const val = process.env[key];
    return typeof val === 'string' && val.length > 0;
  });
}

/**
 * Check if a provider is disabled by default.
 */
function isProviderDisabledByDefault(providerName: string): boolean {
  const def = DEFAULTS[providerName];
  return def ? (def.disabled || false) : false;
}

/**
 * Get the env keys required for a provider (for diagnostics).
 */
function getEnvKeys(providerName: string): string[] {
  const def = DEFAULTS[providerName];
  return def ? (def.envKeys || []) : [];
}

/**
 * Get the fallback models chain for a provider.
 */
function getFallbackModels(providerName: string): string[] {
  const def = DEFAULTS[providerName];
  return def ? (def.fallbackModels || []) : [];
}

/**
 * Get all provider names from DEFAULTS.
 */
function getKnownProviders(): string[] {
  return Object.keys(DEFAULTS);
}

/**
 * Synchronous provider availability check.
 * Returns names of providers that have all required env keys present and are not disabled.
 * Used by smoke tests (sync context) to verify at least one provider is configured.
 */
function getAvailableProviderNamesSync(): string[] {
  const names: string[] = [];
  for (const name of Object.keys(DEFAULTS)) {
    if (isProviderDisabledByDefault(name)) continue;
    if (!hasRequiredEnvKeys(name)) continue;
    names.push(name);
  }
  return names;
}

/**
 * Get the full default config for a provider (including metadata).
 */
function getProviderDefault(providerName: string): ProviderDefault | null {
  return DEFAULTS[providerName] || null;
}

function updateProviderConfig(providerName: string, newConfig: any, verified = true) { 
  try {
    const db = _getDb();
    const old = db.selectProvider?.get(providerName);
    let history = [];
    if (old && old.history) { try { history = JSON.parse(old.history); } catch (_e: any) { /* malformed data, skipping */ } }
    if (old) {
      history.push({
        endpoint: old.endpoint,
        model: old.model,
        verifiedAt: old.last_verified ? new Date(old.last_verified).toISOString() : new Date().toISOString(),
      });
      if (history.length > 5) history.shift();
    }
    db.upsertProvider?.run(
      providerName,
      newConfig.endpoint || null,
      newConfig.model,
      verified ? Date.now() : (old ? old.last_verified : Date.now()),
      JSON.stringify(history),
      old ? (old.success_count ?? 0) : 0,
      old ? (old.failure_count ?? 0) : 0,
      old ? (old.total_latency ?? 0) : 0,
      Date.now()
    );
  } catch (e: any) { _logError(`Failed to update provider config for ${providerName}`, e); }
}

function rollbackProvider(providerName: string): boolean { 
  try {
    const db = _getDb();
    const row = db.selectProvider?.get(providerName);
    if (!row || !row.history) return false;
    let history = [];
    try { history = JSON.parse(row.history); } catch (e: any) { return false; }
    if (history.length === 0) return false;
    const previous = history.pop();
    db.upsertProvider?.run(
      providerName,
      previous.endpoint || null,
      previous.model,
      Date.now(),
      JSON.stringify(history),
      row ? (row.success_count ?? 0) : 0,
      row ? (row.failure_count ?? 0) : 0,
      row ? (row.total_latency ?? 0) : 0,
      Date.now()
    );
    _log(`Rolled back ${providerName} to ${previous.model}`, 'INFO', 'config-loader');
    return true;
  } catch (e: any) { return false; }
}

function getProviderHistory(providerName: string): Array<{endpoint: string | null; model: string; verifiedAt: string}> { 
  try {
    const db = _getDb();
    const row = db.selectProvider?.get(providerName);
    if (row && row.history) return JSON.parse(row.history);
  } catch (_e: any) { /* malformed data, skipping */ }
  return [];
}

module.exports = {
  // Core config access
  getProviderConfig,
  updateProviderConfig,
  rollbackProvider,
  getProviderHistory,
  // Discovery
  autoDiscoverModels,
  // Replacement (P8)
  findReplacement,
  registerReplacement,
  // Provider metadata (P4)
  hasRequiredEnvKeys,
  isProviderDisabledByDefault,
  getEnvKeys,
  getFallbackModels,
  getKnownProviders,
  getAvailableProviderNamesSync,
  getProviderDefault,
  // Dynamic models
  DYNAMIC_MODELS: () => ({ ...DYNAMIC_MODELS }),
  // DI
  _injectDependencies,
};
