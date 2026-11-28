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

if (!isParallelMode) {
  // Fall back to normal mode
  log('[PARALLEL-ENTRY] PARALLEL_WORKERS=1 — falling back to normal mode (render-free-plan.ts)', 'INFO', 'parallel-entry');
  require('./render-free-plan');
} else {
  // Run in parallel mode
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

      log('[PARALLEL-ENTRY] Starting parallel coordinator...', 'INFO', 'parallel-entry');
      await parallelMod.start();
      log('[PARALLEL-ENTRY] ✅ Parallel coordinator started — bot is running', 'INFO', 'parallel-entry');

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
