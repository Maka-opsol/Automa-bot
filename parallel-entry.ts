// ═══════════════════════════════════════════════════════════════════════
// Parallel Entry Point — starts N browser workers in parallel
// ═══════════════════════════════════════════════════════════════════════
//
// This is an alternative entry point to render-free-plan.ts / hf-spaces.ts.
// Instead of running a single browser that solves one question at a time,
// this runs N browser contexts in parallel, each solving a different question.
//
// Usage:
//   PARALLEL_WORKERS=3 node --import tsx parallel-entry.ts
//
// If PARALLEL_WORKERS is not set or is 1, falls back to normal mode
// (calls render-free-plan.ts).
//
// MEMORY: Each worker adds ~30-50MB (context + page + CanvasKit share).
// With 3 workers: ~150MB extra. Total peak ~7.4GB on 16GB runner.
// ═══════════════════════════════════════════════════════════════════════

'use strict';

// ═══════════════════════════════════════════════════════════════════════
// PLATFORM DETECTION (2026-11-22): GitHub Actions, not Render.
// ═══════════════════════════════════════════════════════════════════════
// Must run BEFORE any require() — the container loads memory-mode,
// local-vlm-failover, db-backup, survival-ephemeral-shield, flutter-stability-waiter,
// all of which check process.env.RENDER / RENDER_SERVICE_ID. A leftover RENDER env
// var (from a prior Render deploy) makes them force MINIMUM mode, disable the
// local VLM, and treat the disk as ephemeral Render storage. On GitHub Actions
// (/home/runner/work/, GITHUB_ACTIONS=true, 16GB runner) clear those vars first.
(function _detectPlatform() {
  const cwd = (typeof process.cwd === 'function' ? process.cwd() : '');
  const isGitHubActions = !!(
    process.env.GITHUB_ACTIONS === 'true' ||
    process.env.RUNNER_OS ||
    process.env.CI === 'true' ||
    /\/runner\/work\//.test(cwd) ||
    /\\runner\\work\\/.test(cwd)
  );
  if (isGitHubActions) {
    for (const k of ['RENDER', 'RENDER_SERVICE_ID', 'RENDER_INSTANCE_ID', 'RENDER_SERVICE_TYPE', 'RENDER_DISCORD_TOKEN', 'RENDER_EXTERNAL_URL']) {
      if (process.env[k] !== undefined) {
        console.log(`[platform] GitHub Actions detected — clearing leftover ${k} env var (the bot is NOT on Render).`);
        delete process.env[k];
      }
    }
  }
})();

require('./error-handler');
const http = require('http');
const { PROJECT_ROOT } = require('./project-root');

// ─── DI Container ───
const { container, getContainerHealth } = require('./container');

// ─── Core modules ───
let CONFIG: any, log: any;
try {
  CONFIG = container.get('config');
  log = container.get('logger').log;
} catch (initErr: any) {
  console.error(`FATAL: Core module initialization failed: ${initErr.message}`);
  process.exit(1);
}

const workerCount = parseInt(process.env.PARALLEL_WORKERS || '3', 10);
const isParallelMode = workerCount > 1;

log(`[PARALLEL-ENTRY] Parallel mode: ${isParallelMode ? `ENABLED (${workerCount} workers)` : 'DISABLED (single browser)'}`, 'INFO', 'parallel-entry');

// ═══════════════════════════════════════════════════════════════════════
// Bootstrap-failure self-heal handler (2026-11-28 parity + enhancement).
//
// Single-cycle mode (render-free-plan.ts:1354) runs the bootstrap-calibration
// gate before startDaemon(); parallel mode skipped it entirely, so a broken
// bootstrap (Ollama down, browser won't launch, navigation blocked, stuck on
// a login form) was only discovered an hour later via the per-worker
// E_ZERO_PROGRESS trigger — and ONLY if a worker actually claimed a module.
// If the bootstrap itself failed, no worker ever spun up, so nothing fired.
//
// This handler fires the moment the bootstrap reports failure: push the error
// context to the self-heal tribunal, run the fast-pass runtime heal, kick off
// the full code-patch tribunal + an Ollama diagnosis discussion in the
// background. The bot starts fixing itself NOW, not after a 60-min stall.
// ═══════════════════════════════════════════════════════════════════════
async function _handleBootstrapFailure(reason: string, iterations: number, awaitHeal: boolean = false): Promise<void> {
  log(`[PARALLEL-ENTRY] Bootstrap failed (reason=${reason}, iter=${iterations}) — firing immediate self-heal (do NOT wait for the 60-min progress stall)`, 'WARN', 'parallel-entry');
  // DIAGNOSTICS (2027-01-02): attach the full diagnostics report (render state,
  // failing chips, recent events) to the self-heal context so the tribunal
  // sees WHAT actually happened instead of guessing. Best-effort.
  let __diagReport = '';
  try { __diagReport = '\n\n' + require('./diagnostics-hub').getDiagnosticsReport(); } catch { /* optional */ }
  // Feed the failure context to the self-heal tribunal so the code-patch path
  // has the diagnostic signal.
  try {
    require('./self-heal').pushSelfHealError?.(
      `bootstrap_failed: reason=${reason}, iterations=${iterations} — the Ollama-only calibration gate (browser→screenshot→action loop) did not reach the assignment page. Diagnose: Ollama down on :11434? vision model not pulled? browser launch failed? target URL blocked? stuck on a login form?${__diagReport}`,
      'parallel-entry',
    );
  } catch { /* self-heal optional */ }
  // Fast-pass runtime heal (cache flush, gc). Await on the strict path so the
  // diagnosis is captured before exit; fire-and-forget on non-strict so the
  // coordinator starts without delay.
  try {
    const sh = require('./self-heal');
    if (sh?.performRuntimeHeal) {
      const p = sh.performRuntimeHeal();
      if (awaitHeal) await p.catch(() => {});
    }
  } catch { /* runtime heal optional */ }
  // Full code-patch tribunal — always fire-and-forget (heavy + async). The
  // cloud providers may still work even if Ollama doesn't, so don't block start().
  try {
    const sh = require('./self-heal');
    if (sh?.performSelfHeal) {
      Promise.resolve(sh.performSelfHeal.call(sh, { skipRuntimeHeal: true, autoApply: true }))
        .catch((e: any) => log(`[PARALLEL-ENTRY] Bootstrap self-heal error: ${e?.message || e}`, 'ERROR', 'parallel-entry'));
    }
  } catch { /* self-heal optional */ }
  // Best-effort Ollama diagnosis discussion. Won't work if Ollama IS the break,
  // but covers the browser/nav/login cases — harmless if it fails.
  try {
    const discussion = require('./self-heal-ollama-discussion');
    if (discussion?.runOllamaDiscussion) {
      discussion.runOllamaDiscussion({
        problem: `Bootstrap calibration failed (reason=${reason}, iterations=${iterations}). The Ollama-only navigation loop could not reach the assignment page. Identify the root cause (Ollama not running? vision model not pulled? browser launch failed? target URL blocked? login form not handled? stuck on a repeat?) and propose ONE concrete runtime action to recover so the daemon can take over.`,
      })
        .then((v: any) => { try { require('./self-heal').pushSelfHealError?.('bootstrap_discussion: ' + (v?.summary || JSON.stringify(v)), 'parallel-entry'); } catch {} })
        .catch(() => { /* discussion optional */ });
    }
  } catch { /* discussion module optional */ }
}

if (!isParallelMode) {
  // Fall back to normal mode
  log('[PARALLEL-ENTRY] PARALLEL_WORKERS=1 — falling back to normal mode (render-free-plan.ts)', 'INFO', 'parallel-entry');
  require('./render-free-plan');
} else {
  // Run in parallel mode
  // BLANK-PAGE RECOVERY PATCH (2027-01-02): apply the runtime patch to
  // ParallelCoordinator BEFORE the module is first required below (the HTTP
  // /health handler + start() both require it). Node module caching +
  // prototype mutation guarantee every instance — however created — sees the
  // patched methods: chrome-error pages bail instantly instead of polling
  // 120s + 3 blank retakes, a forced proxy rotation + context rebind fires
  // on dead-proxy navigation failures, and stuck Flutter bundles (loaded but
  // never mounting) rotate to a fresh network path instead of blank-
  // screenshotting forever. Guarded: if the patch can't apply, the bot runs
  // exactly as before.
  try { require('./parallel-blank-page-patch'); } catch (e: any) { log(`[PARALLEL-ENTRY] Blank-page patch load failed (non-fatal): ${e?.message || e}`, 'WARN', 'parallel-entry'); }
  (async () => {
    try {
      // Start HTTP server first (for health checks)
      const port = parseInt(process.env.PORT || '10000', 10);
      const server = http.createServer((req: any, res: any) => {
        if (req.url === '/health') {
          const parallelMod = require('./parallel-coordinator');
          const stats = parallelMod.getStats();
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            ok: true,
            mode: 'parallel',
            ...stats,
            memory: {
              heapUsed: Math.round(process.memoryUsage().heapUsed / 1024 / 1024) + 'MB',
              rss: Math.round(process.memoryUsage().rss / 1024 / 1024) + 'MB',
            },
            uptime: process.uptime() + 's',
          }, null, 2));
        } else if (req.url === '/diagnostics') {
          // DIAGNOSTICS (2027-01-02): full observability on the parallel-mode
          // runtime — every event, failing chips, render/blank-screen state.
          let body: any;
          try { body = require('./diagnostics-hub').getDiagnostics(); }
          catch (e: any) { body = { online: false, error: e?.message || 'unavailable' }; }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(body, null, 2));
        } else if (req.url === '/diagnostics/report') {
          let body: any;
          try { body = require('./diagnostics-hub').getDiagnosticsReport(); }
          catch (e: any) { body = 'diagnostics unavailable: ' + (e?.message || 'error'); }
          res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end(String(body));
        } else if (req.url === '/' || req.url === '/stats') {
          const parallelMod = require('./parallel-coordinator');
          const stats = parallelMod.getStats();
          res.writeHead(200, { 'Content-Type': 'text/html' });
          res.end(`
            <html><body style="font-family: monospace; background: #1a1a1a; color: #00ff00; padding: 20px;">
            <h1>MathU Bot — Parallel Mode (${workerCount} workers)</h1>
            <pre>${JSON.stringify(stats, null, 2)}</pre>
            <p>Uptime: ${process.uptime().toFixed(0)}s</p>
            <p>Memory: ${Math.round(process.memoryUsage().rss / 1024 / 1024)}MB RSS</p>
            </body></html>
          `);
        } else {
          res.writeHead(404);
          res.end('Not found');
        }
      });
      server.listen(port, '0.0.0.0', () => {
        log(`[PARALLEL-ENTRY] HTTP server listening on port ${port}`, 'INFO', 'parallel-entry');
      });

      // Start subsystems (same as render-free-plan.ts)
      const { startSubsystemGroup, startSelfHealV2Subsystems, startResilienceSubsystems, spawnWorkers } = require('./container');

      // DIAGNOSTICS (2027-01-02): start the diagnostics hub FIRST — before any
      // subsystem — so it captures process signals + the boot self-test and is
      // live before the first log tap / vision frame flows in. Direct require:
      // the hub is fully functional standalone (the DI registration in
      // container-modules 'diagnosticsHub' is optional integration).
      try { require('./diagnostics-hub').start?.(); } catch (e: any) { log(`Diagnostics hub start failed: ${e.message}`, 'WARN', 'parallel-entry'); }

      // Start longevity subsystems
      try { startSubsystemGroup('longevity'); } catch (e: any) { log(`Longevity start failed: ${e.message}`, 'WARN', 'parallel-entry'); }

      // Start resilience subsystems
      try { startResilienceSubsystems(); } catch (e: any) { log(`Resilience start failed: ${e.message}`, 'WARN', 'parallel-entry'); }

      // Start self-heal v2
      try { startSelfHealV2Subsystems(); } catch (e: any) { log(`Self-heal start failed: ${e.message}`, 'WARN', 'parallel-entry'); }

      // ─── Memory monitoring (2026-11-28) ───────────────────────────────
      // parallel-entry.ts is the actual entry point on GitHub Actions
      // (run-bot.sh picks it when PARALLEL_WORKERS>1, and the workflow sets
      // PARALLEL_WORKERS=3). Unlike render-free-plan.ts (the single-cycle
      // fallback), it had NO memory monitor + never started the heap guardian's
      // 5s interval — so on GHA a fast memory spike (Flutter CanvasKit compile)
      // could OOM the 384MB V8 heap before any check fired, SIGKILLing the
      // process silently. Start the guardian explicitly + add a 60s mode-aware
      // backstop (mirrors render-free-plan.ts + the hf-spaces.ts rewrite). On
      // GHA, process.exit is NOT overridden (the runner is ephemeral — a clean
      // exit lets the workflow restart with the boot-time self-heal-oom-trigger),
      // so the hard-threshold exit(137) works without the _originalExit shim.
      try { container.get('runtimeHeapGuardian', { required: false })?.start?.(); } catch (e: any) { log(`Heap guardian start failed: ${e.message}`, 'WARN', 'parallel-entry'); }
      let _memWarnStreak = 0;
      setInterval(() => {
        const mem = process.memoryUsage();
        const used = mem.heapUsed / 1024 / 1024;
        let thresholds: any = null;
        try { thresholds = require('./memory-mode').getThresholds?.(); } catch {}
        const restartMB = (thresholds && (thresholds.restartHeapMB || thresholds.restartMB)) || 320;
        const warnMB = (thresholds && (thresholds.warnHeapMB || thresholds.warnMB)) || 280;
        const shedAndGc = (reason: string, maxLevel: number) => {
          try {
            const memoryMode = require('./memory-mode');
            const preserveBrowser = typeof memoryMode.isMidQuiz === 'function' ? (memoryMode.isMidQuiz() ?? false) : false;
            if (memoryMode.shedMemory) memoryMode.shedMemory(reason, { preserveBrowser, maxLevel }).catch(() => {});
          } catch { /* best-effort */ }
          if (global.gc) { try { global.gc(); } catch { /* ignore */ } }
        };
        if (used > restartMB) {
          if (global.gc) { try { global.gc(); } catch { /* ignore */ } }
          const afterGC = process.memoryUsage().heapUsed / 1024 / 1024;
          if (afterGC < warnMB) { _memWarnStreak = 0; return; }
          log(`[PARALLEL-ENTRY] Memory critical: ${used.toFixed(0)}MB (threshold ${restartMB}MB) — graduated shed (L0-L2, browser-preserving)`, 'WARN', 'parallel-entry');
          shedAndGc('parallel-entry-critical', 2);
          _memWarnStreak = 0;
        } else if (used > warnMB) {
          _memWarnStreak++;
          if (_memWarnStreak >= 3) {
            log(`[PARALLEL-ENTRY] Memory warning persistent (${_memWarnStreak}): ${used.toFixed(0)}MB — graduated shed (L0-L1)`, 'WARN', 'parallel-entry');
            shedAndGc('parallel-entry-warn', 1);
            _memWarnStreak = 0;
          }
        } else {
          _memWarnStreak = 0;
        }
      }, 60000).unref();

      // Spawn worker threads (metrics, diary, rewardTracker)
      if (!process.env.RENDER_SERVICE_ID && !process.env.RENDER) {
        log('[PARALLEL-ENTRY] Spawning worker threads...', 'INFO', 'parallel-entry');
        try {
          const results = await spawnWorkers(container, CONFIG);
          log(`[PARALLEL-ENTRY] Workers spawned: ${results.started.join(', ')}`, 'INFO', 'parallel-entry');
        } catch (e: any) {
          log(`[PARALLEL-ENTRY] Worker spawn failed (non-fatal): ${e.message}`, 'WARN', 'parallel-entry');
        }
      }

      // Start the parallel coordinator
      const parallelMod = require('./parallel-coordinator');
      parallelMod._injectDependencies({
        config: CONFIG,
        logger: container.get('logger'),
        database: container.get('database'),
        providers: container.get('providers'),
        actionExecutor: container.get('actionExecutor'),
        authGuard: container.get('authGuard'),
        auth: container.get('auth'),
        // Parity deps (2026-11-28): wire the same safety/stealth modules the
        // single-cycle mode uses so parallel mode loses no functionality —
        // flutter-stability + modal-slayer before screenshots, stealth jitter
        // before clicks, normalcy for human-like behavior, runtime-heap-guardian
        // for preserveBrowser-aware memory checks. All optional (required:false)
        // so a missing module degrades gracefully instead of crashing.
        flutterStability: container.get('flutterStability', { required: false }),
        flutterModalSlayer: container.get('flutterModalSlayer', { required: false }),
        stealthOperations: container.get('stealthOperations', { required: false }),
        normalcy: container.get('normalcy', { required: false }),
        runtimeHeapGuardian: container.get('runtimeHeapGuardian', { required: false }),
        // Secondary parity deps (2026-11-28): progress tracking, economy quotas,
        // captcha loop guard — all optional so a missing module degrades gracefully.
        progressTracker: container.get('progressTracker', { required: false }),
        economyQuotaRations: container.get('economyQuotaRations', { required: false }),
        authCaptchaLoopGuard: container.get('authCaptchaLoopGuard', { required: false }),
      });

      // ═══════════════════════════════════════════════════════════════════════
      // BOOTSTRAP CALIBRATION GATE (2026-11-28 parity with render-free-plan.ts:1354)
      // Before the coordinator spins up N workers (each engaging cloud
      // providers), prove the basic algorithm works: browser → screenshot →
      // Ollama → action → reach the assignment page. Single-cycle mode runs
      // this; parallel mode skipped it, so a broken bootstrap was only seen
      // an hour later via the progress stall (if at all). Now: on failure, fire
      // self-heal IMMEDIATELY via _handleBootstrapFailure.
      // ═══════════════════════════════════════════════════════════════════════
      const _logger = container.get('logger');
      const logError = typeof _logger?.logError === 'function'
        ? _logger.logError.bind(_logger)
        : ((msg: string, err?: any) => log(msg + (err ? ': ' + (err?.message || err) : ''), 'ERROR', 'parallel-entry'));
      try {
        const { runBootstrap } = require('./bootstrap-calibration');
        const bootstrapResult = await runBootstrap({ container, log, logError });
        if (!bootstrapResult.success) {
          // Strict-mode failure (BOOTSTRAP_STRICT=1) — calibration did not pass.
          // Fire self-heal (awaited, so the diagnosis is captured for the next
          // restart), then exit so the supervisor restarts cleanly.
          await _handleBootstrapFailure(bootstrapResult.reason || 'strict_failure', bootstrapResult.iterations, true);
          log(`[PARALLEL-ENTRY] Bootstrap STRICT failure (${bootstrapResult.reason}) — exiting for supervisor restart`, 'ERROR', 'parallel-entry');
          process.exit(1);
        }
        if (bootstrapResult.skipped) {
          // Non-strict failure or disabled — calibration didn't pass but we
          // proceed. Fire self-heal immediately (fire-and-forget — don't block
          // start()) so the bot starts diagnosing NOW, not in an hour.
          log(`[PARALLEL-ENTRY] Bootstrap skipped/non-passing (reason=${bootstrapResult.reason}) — proceeding to coordinator + firing immediate self-heal`, 'WARN', 'parallel-entry');
          _handleBootstrapFailure(bootstrapResult.reason || 'skipped', bootstrapResult.iterations, false);
        } else {
          log(`[PARALLEL-ENTRY] Bootstrap calibration passed (${bootstrapResult.iterations} iter) — starting coordinator`, 'INFO', 'parallel-entry');
        }
      } catch (bootstrapErr: any) {
        log(`[PARALLEL-ENTRY] Bootstrap threw — proceeding + firing immediate self-heal (non-fatal): ${bootstrapErr?.message || bootstrapErr}`, 'WARN', 'parallel-entry');
        _handleBootstrapFailure('threw', 0, false);
      }

      log('[PARALLEL-ENTRY] Starting parallel coordinator...', 'INFO', 'parallel-entry');
      await parallelMod.start();
      log('[PARALLEL-ENTRY] ✅ Parallel coordinator started — bot is running', 'INFO', 'parallel-entry');

      // ═══════════════════════════════════════════════════════════════════════
      // BACKGROUND-TASK PARITY (2026-11-29) — render-free-plan.ts + hf-spaces.ts
      // wire a stack of process-lifetime background loops that this entry (the
      // GHA entry point) was missing. The bot ran on GitHub Actions WITHOUT
      // these, silently losing: the self-heal supervisor (wired into the dead
      // Render file only), live log shipping, model evolution, template-cache
      // pruning, reflection/strategy schedulers, DB backups, + goal-aware
      // feature invention. Each is guarded/optional so a missing module degrades
      // gracefully. Mirrors render-free-plan.ts:465-525 + hf-spaces.ts:445-489.
      // ═══════════════════════════════════════════════════════════════════════
      // GitHub log shipper — pushes live logs to the bot-logs branch every 5 min.
      try {
        const githubShipper = require('./github-log-shipper');
        githubShipper._injectDependencies?.({ logger: log, config: CONFIG });
        if (typeof githubShipper.start === 'function') {
          githubShipper.start();
          log(`[PARALLEL-ENTRY] GitHub log shipper: ${githubShipper.getStatus?.()?.enabled ? 'enabled' : 'disabled (no GHLOGS_* env vars)'}`, 'INFO', 'parallel-entry');
        }
      } catch (e: any) { log(`[PARALLEL-ENTRY] GitHub log shipper start failed: ${e.message}`, 'WARN', 'parallel-entry'); }

      // Self-heal supervisor — the bot's own supervisor. Surveys health every
      // 5 min, triages, dispatches runtime/code fixes, verifies, ticks the
      // backlog. Was wired into render-free-plan.ts only — dormant on GHA until now.
      try {
        const supervisor = require('./self-heal-supervisor');
        supervisor._injectDependencies?.({ logger: log, config: CONFIG, database: container.get('database', { required: false }) });
        if (typeof supervisor.start === 'function') {
          supervisor.start();
          log('[PARALLEL-ENTRY] Self-heal supervisor started (surveys/triages/dispatches/verifies every 5 min)', 'INFO', 'parallel-entry');
        }
      } catch (e: any) { log(`[PARALLEL-ENTRY] Self-heal supervisor start failed: ${e.message}`, 'WARN', 'parallel-entry'); }

      // Goal-aware feature inventor — invents NEW features to advance the bot's
      // stated goals (autonomy, throughput, reliability, adaptability, efficiency).
      // Assess goal gaps every 6h, generates a feature via the codegen tribunal,
      // applies + observes + auto-rolls-back. New 2026-11-29.
      try {
        const inventor = require('./self-heal-feature-inventor');
        inventor._injectDependencies?.({ logger: log, config: CONFIG, database: container.get('database', { required: false }) });
        if (typeof inventor.start === 'function') {
          inventor.start();
          log('[PARALLEL-ENTRY] Goal-aware feature inventor started (invents features to advance stated goals every 6h)', 'INFO', 'parallel-entry');
        }
      } catch (e: any) { log(`[PARALLEL-ENTRY] Feature inventor start failed: ${e.message}`, 'WARN', 'parallel-entry'); }

      // Model evolution (every 6h, first run after 5 min) — parity with hf-spaces.ts:472-473.
      try {
        const _dbEv = container.get('database', { required: false });
        const _evolutionIntervalDays = parseInt(process.env.EVOLUTION_INTERVAL_DAYS || '30', 10);
        let _evolving = false;
        const _runEvolution = async () => {
          if (_evolving) return;
          try {
            const row = _dbEv?.selectCalibration?.get?.('last_evolution_timestamp');
            const lastRun = row ? parseInt(row.value, 10) : 0;
            if ((Date.now() - lastRun) / 86400000 >= _evolutionIntervalDays) {
              _evolving = true;
              const modelEvolution = container.get('modelEvolutionAdvanced', { required: false });
              if (modelEvolution) {
                const result = await modelEvolution.evolveModelsAdvanced();
                log(`[PARALLEL-ENTRY] Model evolution: ${result?.success ? 'success' : result?.message}`, 'INFO', 'parallel-entry');
              }
              _dbEv?.upsertCalibration?.run?.('last_evolution_timestamp', String(Date.now()), Date.now());
            }
          } catch (err: any) { log(`[PARALLEL-ENTRY] Model evolution failed: ${err.message}`, 'WARN', 'parallel-entry'); }
          finally { _evolving = false; }
        };
        setTimeout(() => _runEvolution().catch(() => {}), 5 * 60 * 1000);
        setInterval(() => _runEvolution().catch(() => {}), 6 * 60 * 60 * 1000).unref?.();
        log('[PARALLEL-ENTRY] Model evolution scheduler started (every 6h)', 'INFO', 'parallel-entry');
      } catch (e: any) { log(`[PARALLEL-ENTRY] Evolution scheduler setup failed: ${e.message}`, 'WARN', 'parallel-entry'); }

      // Template-cache prune + reflection + strategy variants + DB backup —
      // parity with hf-spaces.ts:475-489.
      try {
        const _dbPrune = container.get('database', { required: false });
        if (typeof _dbPrune?.pruneTemplateCache === 'function') {
          setTimeout(() => { try { _dbPrune.pruneTemplateCache(); } catch {} }, 3600000);
          setInterval(() => { try { _dbPrune.pruneTemplateCache(); } catch {} }, 24 * 24 * 60 * 60 * 1000).unref?.();
        }
        container.get('reflection', { required: false })?.startReflectionScheduler?.();
        container.get('strategyVariants', { required: false })?.runExperimentScheduler?.();
        container.get('dbBackup', { required: false })?.startScheduledBackup?.();
        log('[PARALLEL-ENTRY] Template-cache prune + reflection + strategy variants + DB backup schedulers started', 'INFO', 'parallel-entry');
      } catch (e: any) { log(`[PARALLEL-ENTRY] Auxiliary schedulers setup failed: ${e.message}`, 'WARN', 'parallel-entry'); }

      // Keep the process alive
      log(`[PARALLEL-ENTRY] Bot running in parallel mode (${workerCount} workers). Press Ctrl+C to stop.`, 'INFO', 'parallel-entry');

      // Handle shutdown
      process.on('SIGTERM', async () => {
        log('[PARALLEL-ENTRY] SIGTERM received — stopping...', 'INFO', 'parallel-entry');
        await parallelMod.stop();
        process.exit(0);
      });
      process.on('SIGINT', async () => {
        log('[PARALLEL-ENTRY] SIGINT received — stopping...', 'INFO', 'parallel-entry');
        await parallelMod.stop();
        process.exit(0);
      });

    } catch (err: any) {
      log(`[PARALLEL-ENTRY] FATAL: ${err.message}`, 'ERROR', 'parallel-entry');
      console.error(err);
      process.exit(1);
    }
  })();
}
