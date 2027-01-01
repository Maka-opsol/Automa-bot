// ═══════════════════════════════════════════════════════════════════════
// Parallel Browser Coordinator v2 — task-based distribution
// ═══════════════════════════════════════════════════════════════════════
//
// ARCHITECTURE:
//
//   ┌─────────────────────────────────────────────────────┐
//   │  Coordinator (main process)                        │
//   │  • Launches 1 Chrome with N browser contexts       │
//   │  • Each worker claims a MODULE (task) from Turso    │
//   │  • Modules = video, exercise, memo, assessment      │
//   │  • Worker completes the ENTIRE module, then claims next │
//   └─────────────────────────────────────────────────────┘
//          │              │              │
//          ▼              ▼              ▼
//     ┌─────────┐    ┌─────────┐    ┌─────────┐
//     │Worker 0 │    │Worker 1 │    │Worker 2 │
//     │Task:    │    │Task:    │    │Task:    │
//     │Video 3  │    │Exer. 5  │    │Memo 2   │
//     │(watching)│   │(solving)│   │(writing)│
//     └─────────┘    └─────────┘    └─────────┘
//
// MATHU APP FLOW (per worker):
//   1. Login (if needed) — each worker has own session
//   2. Navigate to /assignments
//   3. Find an uncompleted module card
//   4. Click it → enters the module
//   5. Complete the module:
//      - Video: wait 2m59s, then click "Next"/"Done"
//      - Exercise: answer questions until score screen
//      - Memo: type the memo content, submit
//   6. Return to /assignments
//   7. Mark module as done in Turso
//   8. Claim next uncompleted module
//
// TASK TYPES:
//   - 'video'       — watch a video (must wait 2m59s)
//   - 'exercise'    — answer math questions
//   - 'memo'        — write/type a memo
//   - 'assessment'  — take a test
//   - 'unknown'     — let the AI tribunal figure it out
//
// COORDINATION:
//   - Turso `completed_modules` table tracks which modules are done
//   - Workers atomically claim modules via `UPDATE ... RETURNING`
//   - If a worker crashes, its module is released after 10 min
//   - No two workers work on the same module simultaneously
// ═══════════════════════════════════════════════════════════════════════

'use strict';

import { navigateWorkerEntry } from './worker-navigation-recovery';

let _deps: any = {};
const renderSignals = new WeakMap<object, any>();
const renderPollReports = new WeakMap<object, number>();

// v12: LOGIN-STAGNATION SELF-HEAL TRIGGER state (2026-11-26). The existing
// self-heal triggers only fire on restarts / OOM / errors (consecutiveFailures)
// / 20-min stagnation DURING A MODULE CYCLE (action.actionType === 'wait'). But
// when the bot is stuck in the LOGIN phase (all workers 'logging_in', 0 modules
// completed) it never enters a module cycle → none of those fire. The bot ran
// 5+ hours making ZERO progress + self-heal NEVER fired. These track the
// login-stagnation window so the health monitor can fire self-heal itself.
let _loginStagnationStartTs = 0;
let _lastLoginStagnationHealTs = 0;
let _loginStagnationHealRunning = false;
// 2026-12-02: SELF-HEAL RUSH MODE state. Triggered when the bot is making ZERO
// progress — (a) a persistent blank-page streak (>=5), OR (b) no module
// completed in 1 hour, OR (c) no worker state shift in 30 min. When triggered,
// applies 10 UNRESTRICTED patches (bypass all safeguards — the bot is in dire
// straits + normal safeguards have failed to recover it; the user explicitly
// authorized this: "the bot has to do things that to the uninitiated mind would
// be deemed as risky"), then lets the bot run 30 min. If ANY progress (a module
// completed / a state shifted / 5 non-blank page loads after an action), exits
// Rush Mode + resumes normal operation. Else, 10 more patches, repeat until the
// bot works. The unrestricted patches push directly to GitHub via
// self-heal-git-deploy (autoApply:true) which triggers a Render rebuild — the
// dashboard pipeline is NOT involved (so the dashboard gates don't block).
let _lastModuleCompletedAt = 0;          // 0 = never (set by cache.addCompletedModule via the export below)
let _lastStateShiftAt = Date.now();      // updated by the heartbeat status-snapshot diff
let _lastNonBlankPageAt = Date.now();    // updated on every non-blank screenshot capture
let _rushModeActive = false;
let _rushModeRunStartTs = 0;
let _rushModeNonBlankLoads = 0;          // non-blank captures during the current 30-min watch window
let _rushModeInWatchPhase = false;       // 2026-12-03: true ONLY during Phase 2 (the 30-min watch). Gates the non-blank bump so ordinary renders during Phase 1 (patch application) don't inflate the counter + falsely signal progress.
let _rushModeCooldownUntil = 0;          // don't re-enter Rush Mode for 60s after exiting (debounce)
let _lastStatusSnapshot: Map<number, string> = new Map(); // worker.id -> last seen status (for shift detection)

// 2026-12-02: Rush Mode driver — enter + run loop. Module-level so the
// heartbeat can fire it without `this`. Reads the module-level state vars above.
// The loop: (Phase 1) apply 10 unrestricted patches via performSelfHeal (each
// pushes directly to GitHub → Render rebuild), early-exit on progress; (Phase 2)
// watch 30 min for progress (module completed / state shifted / 5 non-blank
// loads); if none, loop to Phase 1. MAX_ROUNDS caps it at ~10hr worst case.
async function _enterRushMode(reasons: string[]): Promise<void> {
  if (_rushModeActive) return;
  _rushModeActive = true;
  const log = getLog();
  log('[PARALLEL] 🚨 SELF-HEAL RUSH MODE triggered (' + reasons.join(' + ') + ') — applying 10 UNRESTRICTED patches, then 30min progress watch. Normal safeguards bypassed (user-authorized: "the bot has to do things that to the uninitiated mind would be deemed as risky").', 'WARN', 'parallel');
  try { require('./self-heal').pushSelfHealError?.('rush_mode: ' + reasons.join(' + ') + ' — bot making zero progress; entering unrestricted self-heal rush (10 patches + 30min watch, repeat until progress)', 'parallel-coordinator'); } catch {}
  _runRushMode().catch((e: any) => log('[PARALLEL] Rush mode error: ' + (e?.message || e), 'ERROR', 'parallel'))
    .finally(() => { _rushModeActive = false; _rushModeInWatchPhase = false; _rushModeCooldownUntil = Date.now() + 60000; log('[PARALLEL] Rush Mode cycle ended — 60s cooldown before re-evaluation', 'INFO', 'parallel'); });
}

async function _runRushMode(): Promise<void> {
  const log = getLog();
  const MAX_ROUNDS = 20; // safety cap — don't loop forever (~10hr worst case)
  const _syncModuleClock = () => { try { const c = require('./cache'); if (typeof c.getLastModuleCompletedAt === 'function') _lastModuleCompletedAt = c.getLastModuleCompletedAt() || _lastModuleCompletedAt; } catch {} };
  _syncModuleClock();
  // 2026-12-03: reset the healer circuit breaker before the Rush Mode loop. The
  // breaker's 120-min backoff was blocking EVERY Rush Mode patch in the
  // 2026-12-03 logs (Rush Mode fired 12+ times, applied 0 patches). The
  // unrestricted flag now bypasses the breaker check inside wrapPerformSelfHeal
  // (self-heal-circuit-breaker.ts:336), but resetting it here ALSO unblocks the
  // login-stuck escalation's runCodeHeal (which doesn't pass unrestricted) + any
  // other normal heal that was stuck behind the OPEN state.
  try { require('./self-heal-circuit-breaker').healerCircuitBreaker?.reset?.(); } catch {}
  for (let round = 1; round <= MAX_ROUNDS && _rushModeActive; round++) {
    log('[PARALLEL] 🚨 Rush Mode round ' + round + '/' + MAX_ROUNDS + ': applying 10 unrestricted patches (autoApply → direct GitHub push → Render rebuild)', 'WARN', 'parallel');
    // Phase 1: 10 unrestricted patches. unrestricted:true bypasses the circuit
    // breaker (self-heal-circuit-breaker.ts:336) + the diff-minimizer safety +
    // residual audits (autoApply already skips sandbox+AI audit).
    // 2026-12-03 FIX: the prior code had an early-exit "progress detected
    // mid-batch" check here that was a FALSE POSITIVE — `_rushModeNonBlankLoads`
    // was never reset in Phase 1 (only at Phase 2 start) + the bump at the
    // capture site was gated only on _rushModeActive (not the watch phase), so
    // ordinary non-blank login-screen renders during the 5s pacing sleeps
    // inflated the counter to ≥5 → Phase 1 exited on patch 1 with NO real
    // progress ("progress detected mid-batch (patch 1/10) — exiting early" in
    // the logs). Phase 1 now ALWAYS applies all 10 patches — the progress check
    // belongs ONLY in Phase 2 (the 30-min watch). Reset the counter + clear the
    // watch-phase flag here so Phase 2 starts clean.
    _rushModeNonBlankLoads = 0;
    _rushModeInWatchPhase = false;
    let patchesApplied = 0; // 2026-12-03: track REAL patch count. performSelfHeal returns true on success, false on 0-fixes (codegen exhausted). The prior code logged "10 patches applied" even when every call returned false — a lie that masked the failure + spun a 30-min watch for progress that couldn't come (the live logs showed all cloud codegen 402/429/daily-limit + Ollama 0 fixes, yet "10 patches applied" was logged).
    for (let i = 1; i <= 10 && _rushModeActive; i++) {
      try {
        const selfHealMod = require('./self-heal');
        try { selfHealMod.pushSelfHealError?.('rush_mode round ' + round + ' patch ' + i + '/10 — bot stuck (blank/no-progress/no-state-shift); generate an unrestricted fix for the most recent error', 'parallel-coordinator'); } catch {}
        const fn = selfHealMod.performSelfHeal;
        if (typeof fn === 'function') {
          const _result = await fn.call(selfHealMod, { skipRuntimeHeal: true, autoApply: true, unrestricted: true });
          if (_result === true) patchesApplied++;
        }
      } catch (e: any) { log('[PARALLEL] Rush patch ' + i + '/10 failed: ' + (e?.message || e), 'WARN', 'parallel'); }
      _syncModuleClock();
      // Only a MODULE completion is a strong-enough signal to cut the 10-patch
      // batch short (a completed module means the bot is unambiguously making
      // progress). State shifts + non-blank loads during patch application are
      // NOT progress signals here — they're noise from the workers' capture
      // loops running alongside Rush Mode. Phase 2 is where those signals count.
      if (_lastModuleCompletedAt > 0) {
        log('[PARALLEL] 🚨 Rush Mode: a module completed mid-batch (patch ' + i + '/10) — exiting early', 'INFO', 'parallel');
        return;
      }
      await new Promise(r => setTimeout(r, 5000)); // pace — don't hammer codegen + GitHub API
    }
    // 2026-12-03: if 0 code patches were applied this round (codegen exhausted —
    // all cloud providers 402/429/daily-limit + Ollama 0 fixes, exactly the live
    // logs), DON'T enter the 30-min progress watch: nothing changed, so no progress
    // can come, + the watch just burns 30 min before "no progress → 10 more
    // patches" (which will ALSO produce 0). Instead, run performRuntimeHeal()
    // directly — the NON-AI self-heal path that rotates the proxy, re-enables the
    // pool if force-direct failed, clears the blacklist + caches. This is "make
    // the bot fix itself" without needing codegen (which is dead). Then start the
    // next round immediately (short cooldown — codegen may un-exhaust by then +
    // the runtime rotation may unblock the blank-page loop).
    if (patchesApplied === 0) {
      log('[PARALLEL] 🚨 Rush Mode round ' + round + ': 0/' + 10 + ' patches applied (codegen exhausted) — running RUNTIME RECOVERY instead of the 30-min watch (rotate proxy / re-enable pool / clear blacklist / flush caches)', 'WARN', 'parallel');
      try {
        const selfHealMod = require('./self-heal');
        if (typeof selfHealMod.performRuntimeHeal === 'function') {
          const rt = await selfHealMod.performRuntimeHeal();
          const succ = (rt.results || []).filter((r: any) => r.healed).map((r: any) => r.avenue);
          log('[PARALLEL] 🚨 Rush Mode runtime recovery: ' + (rt.healed ? 'SUCCESS' : 'no avenue succeeded') + (succ.length ? ' via ' + succ.join(', ') : ''), rt.healed ? 'INFO' : 'WARN', 'parallel');
        }
      } catch (rtErr: any) { log('[PARALLEL] Rush Mode runtime recovery threw: ' + (rtErr?.message || rtErr), 'WARN', 'parallel'); }
      // A module completed during runtime recovery is real progress → exit.
      _syncModuleClock();
      if (_lastModuleCompletedAt > 0) { log('[PARALLEL] 🚨 Rush Mode: a module completed during runtime recovery — EXITING', 'INFO', 'parallel'); return; }
      await new Promise(r => setTimeout(r, 15000)); // short cooldown before the next round
      continue; // next round — do NOT enter the 30-min watch on 0 patches
    }
    // Phase 2: 30-min progress watch. The normal worker loops + heartbeat keep
    // running (Rush Mode is async fire-and-forget); they update the state vars.
    _rushModeRunStartTs = Date.now();
    _rushModeNonBlankLoads = 0;
    _rushModeInWatchPhase = true; // gate the non-blank bump at the capture site
    const watchModuleTs = _lastModuleCompletedAt;
    const watchStateTs = _lastStateShiftAt;
    log('[PARALLEL] 🚨 Rush Mode: ' + patchesApplied + '/10 patches applied — watching for progress for 30min (module completed / state shifted / 5 non-blank loads after an action)', 'INFO', 'parallel');
    while (_rushModeActive && (Date.now() - _rushModeRunStartTs) < 1800000) {
      await new Promise(r => setTimeout(r, 60000));
      _syncModuleClock();
      if (_lastModuleCompletedAt > watchModuleTs || _lastStateShiftAt > watchStateTs || _rushModeNonBlankLoads >= 5) {
        const how = _lastModuleCompletedAt > watchModuleTs ? 'a module completed' : (_lastStateShiftAt > watchStateTs ? 'a worker state shifted' : '5 non-blank page loads after an action');
        log('[PARALLEL] 🚨 Rush Mode: progress detected (' + how + ') — EXITING Rush Mode, resuming normal operation', 'INFO', 'parallel');
        return;
      }
    }
    log('[PARALLEL] 🚨 Rush Mode: no progress in 30min — applying 10 more unrestricted patches', 'WARN', 'parallel');
  }
  log('[PARALLEL] 🚨 Rush Mode: hit ' + MAX_ROUNDS + '-round safety cap — exiting (manual intervention may be needed)', 'WARN', 'parallel');
}

// Global consecutive login-failure counter (2026-11-28, Gap-B fix). The
// cycle-manager triggers count consecutiveFailures, but those are incremented
// ONLY inside the cycle body — the parallel worker loop never fed login
// failures into them, so self-heal was structurally blind to login-stuck. This
// counter increments on every login failure across all workers + triggers the
// self-heal (with the 3-Ollama discussion) after 8 (~2-3 min) — much sooner
// than the 20-min v12 stagnation backstop below. Reset to 0 on any success.
let _globalLoginFailures = 0;
// Recovery circuit breaker (2026-12-02). The bot was caught in a tight loop
// firing "Login-stuck verdict → rotate proxy + restart worker" every ~70ms —
// 333 executions in 29s, each worker recreated 111×, all 14 proxies cycled
// ~24×, while the real "Login failed — retrying in 30s" backoff fired only 3×.
// _executeRuntimeRecovery had NO per-worker cooldown, so every trigger path
// (the 8-failure gate, the blank-page gate, the desperate heal, restarted-loop
// races) could churn it; and a restart that didn't yield a successful login was
// counted as "recovered" + reset _globalLoginFailures to 0, re-arming the
// 8-failure gate instantly. These enforce a hard per-worker + global cooldown
// and a consecutive-recovery cap, so a worker is restarted at most once per
// RECOVERY_COOLDOWN_MS and at most MAX_CONSECUTIVE_RECOVERIES times before the
// bot stops repeating a fix that isn't working and lets the login backoff run.
const RECOVERY_COOLDOWN_MS = 60000;        // per-worker: ≥60s between restarts/rotations
const GLOBAL_RECOVERY_COOLDOWN_MS = 15000; // global: ≥15s between ANY two recoveries
const MAX_CONSECUTIVE_RECOVERIES = 3;      // then stop + wait (don't repeat a failing fix)
const _lastRecoveryPerWorker = new Map<number, number>();  // workerId → ms of last recovery
const _recoveryCountPerWorker = new Map<number, number>(); // workerId → consecutive recoveries since last successful login
let _lastGlobalRecoveryTs = 0;
// A real login succeeded — the recovery attempts worked (or were unneeded).
// Clear the per-worker recovery counters so future stalls start fresh.
function _resetRecoveryStateForSuccess(): void {
  _recoveryCountPerWorker.clear();
  _loginStagnationRuntimeAttempts = 0; // a real login clears the runtime-recovery escalation ladder
}
// 2026-12-02 (user directive: "I just want the bot to fix itself"): the login-
// stuck self-heal used to short-circuit code-patching whenever a runtime verdict
// (reload/rotate/restart) was "executed" — but executing a restart is NOT a
// recovery if the login keeps failing. The bot stayed in a death-loop because it
// NEVER patched its own login code. Now: runtime recovery is the FAST first
// attempt (fixes transient stalls), but after MAX_RUNTIME_RECOVERY_ATTEMPTS
// attempts in one stuck episode WITHOUT a successful login, skip runtime + go
// STRAIGHT to code-patching (runCodeHeal) so the bot patches its own login/
// vision/selectors code. Resets on a real successful login (above).
let _loginStagnationRuntimeAttempts = 0;
const MAX_RUNTIME_RECOVERY_ATTEMPTS = 2;
// 2026-12-02 (user directive: "I just want the bot to fix itself"): the Ollama
// discussion was GUESSING the login root cause ("OAuth redirect not detected"
// conf=0.9 — a phantom: that code path never runs under vision) because it only
// got a hint string, no real page state. _lastLoginDiagSnapshot captures the
// actual login-page facts (URL, Flutter DOM gate, bodyLen, visible text, error)
// at the point of failure + feeds them to BOTH the discussion + the codegen
// tribunal (via pushSelfHealError), so the bot patches from FACTS not guesses.
let _lastLoginDiagSnapshot: any = null;
// Worker statuses that mean "actively progressing on a module" — if NO worker
// is in one of these, the bot is stuck in login/browse/idle/error and making no
// progress. Covers the all-'logging_in' pattern (the 5h log) AND oscillation
// between login/browse/idle without ever entering a module.
const _PROGRESSING_STATES = new Set(['in_module', 'answering_question', 'completing_video', 'writing_memo']);
function _injectDependencies(deps: any) { _deps = deps; }
function getCONFIG(): any { return _deps.config || require('./config'); }
function getLog(): (msg: string, level?: string, mod?: string) => void {
  return _deps.logger?.log || ((msg: string, level?: string) => console.log(`[${level || 'INFO'}] [parallel] ${msg}`));
}
function getLogError() { return _deps.logger?.logError || ((msg: string, err: Error) => console.error(msg, err)); }
function getShipper(): any { try { return require('./dashboard-shipper'); } catch { return null; } }

// Parity helpers (2026-11-28): wire the safety/stealth modules the single-cycle
// mode uses before every screenshot + click, so parallel mode loses no
// functionality. Both are no-ops if the dep isn't wired (tests / minimal mode).
async function _preScreenshot(worker: any, _id: number): Promise<void> {
  try {
    if (_deps.flutterStability?.waitForStable) await _deps.flutterStability.waitForStable(worker.page);
    if (_deps.flutterModalSlayer?.dismissAnyModal) await _deps.flutterModalSlayer.dismissAnyModal(worker.page);
  } catch (e: any) { getLogError()('pre-screenshot prep failed', e); }
}
async function _jitter(base: number, spread: number = 0.4): Promise<void> {
  try { if (_deps.stealthOperations?.jitterSleep) await _deps.stealthOperations.jitterSleep(base, spread); } catch { /* optional */ }
}

// Gap-1 parity (2026-11-28): per-worker consecutiveFailures DESPERATE trigger,
// mirroring cycle-cycle-manager.ts:4957-4962 + _isDesperatelyBroken. The cycle
// body counts consecutiveFailures + fires performSelfHeal({skipRuntimeHeal})
// when it crosses SELF_HEAL_FAILURE_THRESHOLD; the parallel worker loop never
// did, so a single worker stuck on a broken module (bad selector, dead
// provider) looped forever — only the 20-min all-workers-stuck backstop caught
// it, and only when EVERY worker was failing. This fires per-worker after ~5
// consecutive failures. Shares the _lastLoginStagnationHealTs cooldown guard so
// the desperate heal, the login-stuck heal, and the v12 stagnation heal don't
// stack. Auto-apply (no ACCEPT_ANY_FIX toggle needed).
let _parallelDesperateHealRunning = false;
function _maybeFireDesperateHeal(worker: any, id: number, reason: string): void {
  worker.consecutiveFailures = (worker.consecutiveFailures || 0) + 1;
  const log = getLog();
  try { require('./self-heal').pushSelfHealError?.(`parallel_worker_${id}: ${reason} (consecutiveFailures=${worker.consecutiveFailures})`, 'parallel-coordinator'); } catch {}
  const threshold = (getCONFIG().SELF_HEAL_FAILURE_THRESHOLD) || 5;
  if (worker.consecutiveFailures >= threshold && !_parallelDesperateHealRunning
      && Date.now() - _lastLoginStagnationHealTs >= 300000 /* 5-min cooldown */) {
    _parallelDesperateHealRunning = true;
    _lastLoginStagnationHealTs = Date.now();
    log(`[PARALLEL] Worker ${id} hit ${worker.consecutiveFailures} consecutive failures — triggering DESPERATE self-heal + 3-Ollama discussion (mirror cycle-cycle-manager.ts:4957)`, 'WARN', 'parallel');
    try {
      const discussion = require('./self-heal-ollama-discussion');
      if (discussion?.runOllamaDiscussion) {
        discussion.runOllamaDiscussion({
          problem: `Worker ${id} hit ${worker.consecutiveFailures} consecutive module failures (reason: ${reason}). A structural bug (bad selector, broken module card, dead provider) is looping. Identify the root cause and propose ONE concrete runtime action or code fix.`,
        }).then((v: any) => { try { require('./self-heal').pushSelfHealError?.(`parallel_desperate_discussion: ${v.summary}`, 'parallel-coordinator'); } catch {} })
          .catch(() => {});
      }
    } catch { /* discussion optional */ }
    try {
      const selfHealMod = require('./self-heal');
      const fullHeal = selfHealMod.performSelfHeal;
      if (typeof fullHeal === 'function') {
        Promise.resolve(fullHeal.call(selfHealMod, { skipRuntimeHeal: true, autoApply: true }))
          .catch((e: any) => log(`[PARALLEL] Worker-${id} desperate self-heal error: ${e?.message || e}`, 'ERROR', 'parallel'))
          .finally(() => { _parallelDesperateHealRunning = false; });
      } else { _parallelDesperateHealRunning = false; }
    } catch (e: any) { _parallelDesperateHealRunning = false; log(`[PARALLEL] Worker-${id} desperate self-heal require failed: ${e?.message || e}`, 'ERROR', 'parallel'); }
  }
}

interface WorkerState {
  id: number;
  page: any;
  context: any;
  status: 'idle' | 'logging_in' | 'browsing_assignments' | 'in_module' | 'completing_video' | 'answering_question' | 'writing_memo' | 'error' | 'done';
  currentModule: { name: string; type: string; claimedAt: number } | null;
  modulesCompleted: number;
  errors: number;
  lastActivity: number;
  authNetDiag?: any;
  // Parity counters (2026-11-28): mirror cycle-cycle-manager's per-cycle
  // consecutiveFailures + blankPageCounter so the parallel worker loop has the
  // same self-heal escalation paths as single-cycle mode.
  consecutiveFailures?: number;
  blankPageCounter?: number;
  // 2026-12-02: force-direct failover guard. Set true once the worker has
  // bypassed the proxy + recreated a direct context (blank-page streak >= 3).
  // Prevents repeated direct-context recreation on persistent direct-blank —
  // subsequent blanks just skip the VLM (no reload loop) → login fails → batch-4.
  forceDirectDone?: boolean;
  // 2026-12-03: hard-restart guard. Set true once the worker has done a HARD
  // restart (fresh context + cleared cookies + rotated UA) at blank-page streak
  // >=8. Prevents repeated hard restarts on persistent post-restart blank —
  // subsequent blanks just skip the VLM (no infinite restart loop) → login
  // fails → batch-4 ladder.
  hardRestartDone?: boolean;
  // Secondary parity (2026-11-28): per-worker state for E_ZERO_PROGRESS +
  // error-rate-spike, mirroring cycle-cycle-manager's inline buffers.
  claimStartedAt?: number;
  zeroProgressTriggered?: boolean;
  recentErrorCodes?: Array<{ code: string; ts: number }>;
}

// ─── Secondary parity helpers (2026-11-28) ───────────────────────────────
// Each mirrors a cycle-cycle-manager.ts feature the parallel worker loop
// skipped. All reuse the shared _parallelDesperateHealRunning mutex +
// _lastLoginStagnationHealTs cooldown so the heals never stack.

// Gap-6: restart-storm tracker (mirror CMM:1776-1818). survival-restart-guardian
// tracks OOM-emergency restarts (30min/2); this inline tracker catches the
// tighter 10min/4 worker-page-relaunch storm that warrants a runtime + code heal.
const _PARALLEL_RESTART_WINDOW_MS = 10 * 60 * 1000;
const _PARALLEL_RESTART_SELF_HEAL_THRESHOLD = 4;
let _parallelRestartTimes: number[] = [];
function _trackParallelRestart(id: number): void {
  const log = getLog();
  const now = Date.now();
  _parallelRestartTimes.push(now);
  _parallelRestartTimes = _parallelRestartTimes.filter(t => now - t < _PARALLEL_RESTART_WINDOW_MS);
  if (_parallelRestartTimes.length >= _PARALLEL_RESTART_SELF_HEAL_THRESHOLD
      && !_parallelDesperateHealRunning && Date.now() - _lastLoginStagnationHealTs >= 300000) {
    _lastLoginStagnationHealTs = Date.now();
    log(`[PARALLEL] Restart storm: ${_parallelRestartTimes.length} worker-page relaunches in 10min — runtime heal + self-heal (mirror cycle-cycle-manager.ts:1782)`, 'WARN', 'parallel');
    try { require('./self-heal').pushSelfHealError?.(`restart_storm: ${_parallelRestartTimes.length} relaunches in 10min`, 'parallel-coordinator'); } catch {}
    try {
      const sh = require('./self-heal');
      if (sh?.performRuntimeHeal) Promise.resolve(sh.performRuntimeHeal()).catch(() => {});
      if (sh?.performSelfHeal) {
        _parallelDesperateHealRunning = true;
        Promise.resolve(sh.performSelfHeal.call(sh, { skipRuntimeHeal: true, autoApply: true }))
          .catch((e: any) => log(`[PARALLEL] Restart-storm self-heal error: ${e?.message || e}`, 'ERROR', 'parallel'))
          .finally(() => { _parallelDesperateHealRunning = false; });
      }
    } catch (e: any) { log(`[PARALLEL] Restart-storm heal require failed: ${e?.message || e}`, 'ERROR', 'parallel'); }
  }
}

// Gap-5b: error-rate-spike (mirror CMM:568-574 + 4872). >=6 errors in a 2-min
// window → performRuntimeHeal. Buffer pruned to 20 over 15min (CMM:157-158).
function _recordParallelError(worker: any, id: number, code: string): void {
  const log = getLog();
  worker.recentErrorCodes = worker.recentErrorCodes || [];
  const now = Date.now();
  worker.recentErrorCodes.push({ code, ts: now });
  worker.recentErrorCodes = worker.recentErrorCodes
    .filter(e => now - e.ts < 15 * 60 * 1000)
    .slice(-20);
  const recentInWindow = worker.recentErrorCodes.filter(e => now - e.ts < 2 * 60 * 1000).length;
  if (recentInWindow >= 6 && !_parallelDesperateHealRunning
      && Date.now() - _lastLoginStagnationHealTs >= 300000 && getCONFIG().SELF_HEAL_ENABLED) {
    _lastLoginStagnationHealTs = Date.now();
    log(`[PARALLEL] Worker ${id} error-rate spike: ${recentInWindow} errors in 2min — runtime heal (mirror cycle-cycle-manager.ts:4872)`, 'WARN', 'parallel');
    try { require('./self-heal').pushSelfHealError?.(`error_rate_spike: worker ${id}, ${recentInWindow} errors in 2min`, 'parallel-coordinator'); } catch {}
    try {
      const sh = require('./self-heal');
      if (sh?.performRuntimeHeal) {
        _parallelDesperateHealRunning = true;
        Promise.resolve(sh.performRuntimeHeal())
          .then((r: any) => { if (r?.healed) worker.consecutiveFailures = Math.max(0, (worker.consecutiveFailures || 0) - 2); })
          .catch(() => {})
          .finally(() => { _parallelDesperateHealRunning = false; });
      }
    } catch (e: any) { log(`[PARALLEL] Error-spike heal require failed: ${e?.message || e}`, 'ERROR', 'parallel'); }
  }
}

// Gap-7: per-worker E_ZERO_PROGRESS (mirror CMM:4422-4475 + 4561-4620). The
// cycle-manager's 4 avenues are cycle-scoped; PC's unit is a per-worker module
// claim, so we port the strongest signal (wall-clock: a claim running >= 60min
// with no completion). Fires performRuntimeHeal + performSelfHeal.
function _maybeFireZeroProgress(worker: any, id: number): void {
  if (worker.zeroProgressTriggered || !worker.claimStartedAt) return;
  if (Date.now() - worker.claimStartedAt < 60 * 60 * 1000) return; // ZERO_PROGRESS_STUCK_MS=60min
  try { if (require('./last-resort-mode').shouldBypassGuards()) return; } catch {}
  if (!getCONFIG().SELF_HEAL_ENABLED) return;
  if (_parallelDesperateHealRunning || Date.now() - _lastLoginStagnationHealTs < 300000) return;
  worker.zeroProgressTriggered = true;
  _lastLoginStagnationHealTs = Date.now();
  const log = getLog();
  log(`[PARALLEL] Worker ${id} ZERO PROGRESS: claim running >= 60min with no completion — runtime heal + self-heal (mirror cycle-cycle-manager.ts:4561)`, 'WARN', 'parallel');
  try { require('./self-heal').pushSelfHealError?.(`zero_progress: worker ${id} stuck on module ${worker.currentModule?.name} for >= 60min`, 'parallel-coordinator'); } catch {}
  try {
    const sh = require('./self-heal');
    if (sh?.performRuntimeHeal) Promise.resolve(sh.performRuntimeHeal()).catch(() => {});
    if (sh?.performSelfHeal) {
      _parallelDesperateHealRunning = true;
      Promise.resolve(sh.performSelfHeal.call(sh, { skipRuntimeHeal: true, autoApply: true }))
        .catch((e: any) => log(`[PARALLEL] Zero-progress self-heal error: ${e?.message || e}`, 'ERROR', 'parallel'))
        .finally(() => { _parallelDesperateHealRunning = false; });
    }
  } catch (e: any) { log(`[PARALLEL] Zero-progress heal require failed: ${e?.message || e}`, 'ERROR', 'parallel'); }
}

// Gap-1b: normalcy suggestBehavior loop (mirror CMM:1847-1885). Returns
// 'end_session' when normalcy says the session should end (caller breaks the
// worker loop); null otherwise. Best-effort — never crashes the worker.
async function _applyNormalcySuggestion(worker: any, id: number): Promise<'end_session' | null> {
  try {
    const n = _deps.normalcy;
    if (!n?.suggestBehavior) return null;
    const s = n.suggestBehavior();
    if (!s || (s.confidence ?? 0) < 0.7) return null;
    try { if (require('./last-resort-mode').shouldBypassGuards()) return null; } catch {}
    const log = getLog();
    switch (s.kind) {
      case 'take_break':
        try { n.startBreak?.(); } catch {}
        await _sleepCap(s.durationMs || 30000, 60000);
        return null;
      case 'end_session':
        log(`[WORKER-${id}] Normalcy: end_session suggested (${s.reason}) — exiting worker loop`, 'INFO', 'parallel');
        return 'end_session';
      case 'idle':
        await _sleepCap(s.durationMs || 15000, 30000);
        try { n.endIdle?.(); } catch {}
        return null;
      case 'slow_down':
        await _jitter(s.durationMs || 2000, 0.4);
        return null;
      default:
        return null;
    }
  } catch { return null; }
}
async function _sleepCap(ms: number, cap: number): Promise<void> {
  const wait = Math.min(ms, cap);
  await new Promise(r => setTimeout(r, wait));
}

// Gap-8 producer: consecutive zero-module iterations → requestLastResort
// (mirror CMM:4741-4745). Global across workers — reset on any module completion.
let _consecutiveZeroModuleCycles = 0;

class ParallelCoordinator {
  private workers: Map<number, WorkerState> = new Map();
  private browser: any = null;
  private browserManager: any = null;
  private running: boolean = false;
  private startTime: number = 0;

  async start(): Promise<void> {
    const log = getLog();
    const workerCount = parseInt(process.env.PARALLEL_WORKERS || '3', 10);
    log(`[PARALLEL] Starting coordinator with ${workerCount} workers (task-based)...`, 'INFO', 'parallel');

    // Launch the shared browser
    const browserMod = require('./browser');
    const browserManager = browserMod.browserManager;
    if (!browserManager) throw new Error('Browser manager not available');

    log('[PARALLEL] Launching shared Chrome instance...', 'INFO', 'parallel');
    await browserManager.launch();
    this.browser = browserManager.browserInstance;
    this.browserManager = browserManager;
    if (!this.browser) throw new Error('Browser launch failed');

    // Create N worker contexts
    for (let i = 0; i < workerCount; i++) {
      try {
        await this._createWorker(i);
      } catch (err: any) {
        log(`[PARALLEL] Failed to create worker ${i}`, 'ERROR', 'parallel');
      }
    }

    log(`[PARALLEL] ✅ ${this.workers.size}/${workerCount} workers ready`, 'INFO', 'parallel');
    this.running = true;
    this.startTime = Date.now();

    // Start worker loops
    for (const [id, _] of this.workers) {
      this._runWorkerLoop(id).catch((err: any) => {
        log(`[PARALLEL] Worker ${id} loop crashed`, 'ERROR', 'parallel');
      });
    }

    this._startHealthMonitor();
  }

  private async _createWorker(id: number): Promise<void> {
    const log = getLog();
    log(`[PARALLEL] Creating worker ${id} (context + page)...`, 'INFO', 'parallel');

    const contextOptions: any = {
      viewport: { width: 1280, height: 800 },
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    };
    // 2027-01-01: apply the CURRENT proxy (or direct) to every worker context.
    // browser.ts launches Chromium in per-context proxy mode, but this
    // raw newContext() call passed NO proxy — so every worker context was
    // pinned to whatever network path it happened to get at creation, and
    // later ip-rotator rotations never reached it. In the live logs all 3
    // workers retried through the same dead host (20.33.10.79) for 25+ minutes
    // after `logging_in` while the rotator cycled pointlessly. Mirrors
    // browser.ts setupContext: read getCurrentProxy(), honor __proxyDisabled.
    try {
      const ipRot = require('./network-ip-rotator');
      const _disabled = !!(globalThis as any).__proxyDisabled;
      const _cur = ipRot.getCurrentProxy?.();
      if (!_disabled && _cur) {
        const proxyUrl = new URL(_cur);
        const proxyConfig: any = { server: `${proxyUrl.protocol}//${proxyUrl.hostname}:${proxyUrl.port}` };
        if (proxyUrl.username) proxyConfig.username = decodeURIComponent(proxyUrl.username);
        if (proxyUrl.password) proxyConfig.password = decodeURIComponent(proxyUrl.password);
        contextOptions.proxy = proxyConfig;
        log(`[PARALLEL] Worker ${id} context proxy: ${proxyConfig.server}`, 'INFO', 'parallel');
      } else {
        log(`[PARALLEL] Worker ${id} context proxy: none — ${_disabled ? 'proxy disabled (direct after escalation)' : 'no proxy active'} (direct)`, 'INFO', 'parallel');
      }
    } catch (e: any) {
      log(`[PARALLEL] Worker ${id} proxy attach skipped (${e?.message || e}) — direct`, 'WARN', 'parallel');
    }
    const context = await this.browser.newContext(contextOptions);

    const page = await context.newPage();
    // Apply the same fingerprint / pdf.js-mitigation init script the singleton page
    // gets via browser.ts configurePage(). Without it, headless Chromium advertises
    // the Chrome PDF Plugin, the site skips loading pdf.js, and the app throws
    // "pdfjsLib is not defined" on bootstrap — crashing before the Flutter <canvas>
    // is created (the "No nonzero canvas" / "No module cards" loop).
    try {
      const spoof = this.browserManager?.getFingerprintSpoofScript?.();
      if (spoof) await page.addInitScript(spoof);
    } catch (err: any) {
      log(`[WORKER-${id}] Failed to apply fingerprint spoof init script`, 'WARN', 'parallel');
    }
    // Opt-in pending a broader auth and proxy logging privacy review.
    let authNetDiag: any = null;
    if (process.env.MATHU_AUTHNET_DIAGNOSTICS === '1') {
      try {
        authNetDiag = require('./authnet-diagnostics').attachAuthNetDiagnostics(
          page, id, getCONFIG().APP_URL, !!(globalThis as any).__proxyDisabled, log);
      } catch {}
    }
    // Opt-in pending a broader auth and proxy logging privacy review.
    if (process.env.MATHU_RENDER_DIAGNOSTICS === '1') {
      try { require('./render-diagnostics').attachRenderDiagnostics(page, id, log); } catch {}
      try { renderSignals.set(page, require('./render-observability').attachRenderSignals(page, id, log, getCONFIG().APP_URL)); } catch {}
    }
    page.setDefaultTimeout(30000);
    page.setDefaultNavigationTimeout(120000);

    // Raw console and exception text may contain sensitive or academic content.
    let genericConsoleEvents = 0;
    let genericPageErrors = 0;
    page.on('console', (msg: any) => {
      try {
        if (msg.type() === 'error' && genericConsoleEvents++ < 4)
          log(`[WORKER-${id}] [page-console] kind=error`, 'DEBUG', 'parallel');
      } catch {}
    });
    page.on('pageerror', (err: Error) => {
      try {
        if (genericPageErrors++ < 4)
          log(`[WORKER-${id}] [page-error] kind=${err.message === 'pdfjsLib is not defined' ? 'pdf-reference' : 'other'}`, 'ERROR', 'parallel');
      } catch {}
    });
    // Log network request failures that matter for app boot (document/script/xhr/fetch).
    // Skips images/media/fonts/stylesheets so the 10-log cap is spent on meaningful
    // failures. Emits only resource type + host + error reason — no URLs, paths, or page
    // content. Decisive for "absent" canvas: if the Flutter bundle / pdf.js fail to load,
    // this shows which host failed and why (e.g. net::ERR_CONNECTION_TIMED_OUT).
    let failedReqs = 0;
    page.on('requestfailed', (req: any) => {
      try {
        if (failedReqs >= 10) return;
        let type = 'unknown';
        try { type = req.resourceType(); } catch {}
        if (['image', 'media', 'font', 'stylesheet'].includes(type)) return;
        let host = 'unknown';
        try { host = new URL(req.url()).host; } catch {}
        // Suppress logs for hosts the bot intentionally blocks (atlassian
        // support widget, google fonts) — page.route(..., r => r.abort())
        // triggers requestfailed, which would otherwise log a self-inflicted
        // WARN per block AND consume the 10-log cap before real failures
        // (cdn.jsdelivr.net pdf.js, the Flutter bundle host) get logged.
        if (host.endsWith('atlassian.net') || host.endsWith('gstatic.com') || host.endsWith('googleapis.com')) return;
        failedReqs++;
        const reason = (req.failure() && req.failure().errorText) || 'unknown';
        log(`[WORKER-${id}] [request-failed] type=${type} host=${host} reason=${reason}`, 'WARN', 'parallel');
        // 2026-12-02: feed tunnel/proxy runtime failures to the IP rotator so the
        // offending proxy is blacklisted + skipped on the next rotation. Previously
        // the parallel path only LOGGED these (cycle-cycle-manager + self-heal fed
        // the rotator, but parallel mode never did) → dead proxies were re-selected
        // every round-robin cycle, the root cause of 968 consecutive login failures.
        const _reasonStr = String(reason);
        const _urlStr = String(req.url());
        // 2026-12-02 (user: "screenshots pure white — page not loading"): a blank
        // white page means the Flutter JS bundle (main.dart.js / flutter.js /
        // canvaskit / .wasm / pdf.js) was ABORTED mid-download (net::ERR_ABORTED)
        // by the flaky proxy. ERR_ABORTED was MISSING from the rotator regex → the
        // offending proxy was never blacklisted for bundle aborts → the dead proxy
        // was re-selected every cycle → bundle never mounted → blank screenshots
        // forever. Feed ERR_ABORTED to the rotator ONLY for bundle-host URLs: a
        // reload aborts ALL in-flight requests, so a blanket ERR_ABORTED→blacklist
        // would flag the bot's own reloads (self-inflicted) — restrict to the
        // bundle-abort signature so only a real proxy-blocked bundle blacklists.
        const _isBundleUrl = /[?#&/](?:main\.dart\.js|flutter\.js|canvaskit|flutter_canvaskit|pdf\.js|pdf\.worker|\.wasm|service_worker)/i.test(_urlStr);
        if (/ERR_TUNNEL_CONNECTION_FAILED|ERR_PROXY_CONNECTION_FAILED|ERR_CONNECTION_TIMED_OUT|ERR_TIMED_OUT|ERR_CONNECTION_RESET|ERR_CONNECTION_CLOSED|ERR_EMPTY_RESPONSE/i.test(_reasonStr)
            || (_isBundleUrl && /ERR_ABORTED/i.test(_reasonStr))) {
          try {
            const ipRot = require('./network-ip-rotator');
            if (typeof ipRot.recordNetworkError === 'function') {
              ipRot.recordNetworkError(new Error(_reasonStr), { url: _urlStr });
            }
          } catch { /* rotator optional */ }
        }
      } catch {}
    });
    // Block the non-essential Atlassian support widget (automa.atlassian.net) so it
    // stops consuming scarce proxy bandwidth and generating timeout/reset noise while the
    // app bundle loads. The bot never interacts with the support widget; blocking it is
    // safe. NOTE: this is noise/bandwidth hygiene only — it does NOT fix the core problem
    // (the geo-fenced app host's multi-MB Flutter bundle aborts on the flaky proxy with
    // ERR_ABORTED / ERR_CONNECTION_RESET; pdf.js on cdn.jsdelivr.net returns
    // ERR_EMPTY_RESPONSE). That requires a stable proxy that can sustain large downloads.
    try {
      await page.route(/^https?:\/\/[^/]*\.atlassian\.net\//, (r: any) => r.abort());
    } catch {}
    // Block Google Fonts / gstatic assets — purely cosmetic, and on the flaky
    // ZA proxy these time out (net::ERR_TIMED_OUT) and waste bandwidth the main
    // Flutter bundle needs. The bot vision login does not depend on fonts.
    try {
      await page.route(/^https?:\/\/[^/]*(?:fonts\.gstatic\.com|www\.gstatic\.com|fonts\.googleapis\.com)\//, (r: any) => r.abort());
    } catch {}

    this.workers.set(id, {
      id,
      page,
      context,
      status: 'idle',
      currentModule: null,
      modulesCompleted: 0,
      errors: 0,
      lastActivity: Date.now(),
      authNetDiag,
    });

    log(`[PARALLEL] Worker ${id} ready`, 'INFO', 'parallel');
  }

  /**
   * Worker loop — each worker:
   *   1. Logs in (if needed)
   *   2. Goes to /assignments
   *   3. Claims a module (task) from Turso
   *   4. Completes the entire module
   *   5. Marks it done
   *   6. Claims next module
   */
  private async _runWorkerLoop(id: number): Promise<void> {
    const log = getLog();
    // 2026-12-03: `let` (not `const`) so the closed-context death-loop fix below
    // can reassign `worker` to the recreated worker after _createWorker(id).
    let worker = this.workers.get(id);
    if (!worker) return;

    log(`[WORKER-${id}] Loop started`, 'INFO', 'parallel');

    // Gap-6 parity (2026-11-28): proactive restart-storm check at worker start,
    // mirroring cycle-cycle-manager.ts:1224-1238. If the survival-restart-guardian
    // sees >=2 unexpected restarts in 30min (OOM-emergency), fire a runtime heal
    // before this worker starts spinning.
    try {
      const rStatus = require('./survival-restart-guardian').getStatus?.();
      if (rStatus && rStatus.recentUnexpectedRestarts >= 2 && getCONFIG().SELF_HEAL_ENABLED) {
        log(`[PARALLEL] Worker ${id} startup: ${rStatus.recentUnexpectedRestarts} recent unexpected restarts — runtime heal (mirror cycle-cycle-manager.ts:1225)`, 'WARN', 'parallel');
        const sh = require('./self-heal');
        if (sh?.performRuntimeHeal) await sh.performRuntimeHeal().catch(() => {});
      }
    } catch { /* guardian optional */ }

    while (this.running) {
      try {
        // Gap-5 parity (2026-11-28): mode-aware memory check with preserveBrowser
        // so the heap guardian doesn't close a worker's page mid-module. Mirrors
        // cycle-cycle-manager.ts:1187 + 2019.
        try { await _deps.runtimeHeapGuardian?.checkMemory?.({ preserveBrowser: worker.status === 'in_module' || worker.status === 'answering_question' || worker.status === 'completing_video' || worker.status === 'writing_memo' }); } catch {}
        // Gap-8 parity (2026-11-28): consume any pending last-resort-mode request
        // (mirror cycle-cycle-manager.ts:1691-1698), then ask normalcy for a
        // behavior suggestion (mirror CMM:1847-1885). Best-effort — never crashes.
        try {
          const lr = require('./last-resort-mode');
          if (lr.isLastResortRequested?.() && !lr.isLastResortActive?.()) {
            lr.enterLastResortMode?.(lr.getPendingReason?.() || 'parallel-worker');
            lr.clearLastResortRequest?.();
          }
        } catch {}
        const _nSuggestion = await _applyNormalcySuggestion(worker, id);
        if (_nSuggestion === 'end_session') break;
        // Step 1: Ensure logged in
        worker.status = 'logging_in';
        const loggedIn = await this._ensureLoggedIn(worker, id);
        if (!loggedIn) {
          _globalLoginFailures++;
          // 2026-12-03: closed-context death-loop fix. 83+ login failures in the
          // logs were "page.goto: Target page, context or browser has been closed"
          // — the worker's browser/context died (OOM/crash/proxy rotation closed
          // it) but the worker loop just retried every 300s with the SAME dead
          // context → the same error forever (uptime 2.7hr, 0 modules). Detect the
          // closed-context error + recreate the worker's browser/context BEFORE the
          // backoff so the next retry has a live page. This is the root-cause fix.
          const _lastLoginErr = String((worker as any).lastLoginError || '');
          // 2027-01-01: tunnel/network-class login failures ALSO require a worker
          // recreate. A worker context is pinned to the network path it was created
          // with (now fixed: _createWorker attaches the CURRENT proxy), but an
          // EXISTING context keeps its dead proxy forever — the closed-context fix
          // below only caught "Target closed" errors, so a live-but-proxy-dead
          // context retried ERR_TUNNEL_CONNECTION_FAILED every 30s with no recovery
          // path for 25+ minutes (live logs 09:12–09:38: every worker
          // `logging_in`, 0 modules, proxy host 20.33.10.79 dead on every port).
          // Recreating the worker re-runs _createWorker → fresh context with the
          // rotated/direct path from the (host-aware) ip-rotator.
          const _ctxDead = /Target page, context or browser has been closed|Target closed|Browser has been closed|context was not found/i.test(_lastLoginErr);
          const _netDead = /ERR_TUNNEL_CONNECTION_FAILED|ERR_CONNECTION_RESET|ERR_CONNECTION_TIMED_OUT|ERR_TIMED_OUT|ERR_PROXY_CONNECTION_FAILED|ERR_EMPTY_RESPONSE|chrome-error/i.test(_lastLoginErr);
          if (_ctxDead || (_netDead && _globalLoginFailures >= 3)) {
            log(`[WORKER-${id}] Login failed with ${_ctxDead ? 'closed browser/context' : 'network/proxy failure'} ("${_lastLoginErr.slice(0, 120)}") — recreating worker so the fresh context picks up the rotated/direct network path (root-cause fix for the 25-min tunnel death-loop)`, 'WARN', 'parallel');
            try {
              try { await worker.context?.close?.().catch(() => {}); } catch {}
              this.workers.delete(id);
              await this._createWorker(id);
              const _newW = this.workers.get(id);
              if (_newW) { worker = _newW; (worker as any).lastLoginError = ''; }
              log(`[WORKER-${id}] Worker browser/context recreated — next login retry will use a live page`, 'INFO', 'parallel');
              // Short backoff after a recreate (the context was the problem, not
              // a rate limit) — give the new browser 15s to settle, then retry.
              await this._sleep(15000);
              continue;
            } catch (recErr: any) {
              log(`[WORKER-${id}] Worker recreate failed: ${recErr?.message || recErr} — falling back to normal backoff`, 'ERROR', 'parallel');
            }
          }
          // 2026-12-02: exponential backoff. A fixed 30s retry forever never gives a
          // broken proxy/network/credential set time to recover, and (combined with
          // the now-fixed recovery churn) kept the bot spinning. 30s → 60s → 120s →
          // 240s → 300s (cap), doubling every 8 global failures, resetting on success.
          const _loginBackoffMs = Math.min(30000 * Math.pow(2, Math.min(Math.floor(_globalLoginFailures / 8), 4)), 300000);
          log(`[WORKER-${id}] Login failed — retrying in ${Math.round(_loginBackoffMs / 1000)}s (global failures: ${_globalLoginFailures})`, 'WARN', 'parallel');
          // Gap-B FIX (2026-11-28): fire the self-heal + 3-Ollama discussion
          // after 8 consecutive login failures (~2-3 min across 3 workers) so
          // the bot diagnoses + attempts a fix long before the 20-min v12
          // stagnation backstop below. Cooldown 5 min. Reset on any success.
          if (_globalLoginFailures >= 8 && !_loginStagnationHealRunning
              && Date.now() - _lastLoginStagnationHealTs >= 360000 /* 6-min cooldown, aligned with supervisor */) {
            _loginStagnationHealRunning = true;
            _lastLoginStagnationHealTs = Date.now();
            log('[PARALLEL] ' + _globalLoginFailures + ' consecutive login failures — triggering self-heal + 3-Ollama discussion (login-stuck is invisible to the cycle-manager triggers)', 'WARN', 'parallel');
            // 2026-12-02: build a REAL-diagnostics string from the last failed login
            // page (_lastLoginDiagSnapshot, captured in _ensureLoggedIn's catch). This
            // is fed to BOTH the discussion problem + pushSelfHealError (which the
            // codegen tribunal reads) so the bot patches from FACTS, not the prior
            // hallucinated "OAuth redirect not detected" guess.
            const _diag = _lastLoginDiagSnapshot;
            const _diagStr = _diag
              ? ` REAL PAGE DIAGNOSTICS (last failed login — patch from THESE facts): url=${_diag.url} flutter-view=${_diag.flutterView} flt-glass-pane=${_diag.fltGlassPane} bodyLen=${_diag.bodyLen} err="${_diag.err}" visibleText="${String(_diag.visibleText).slice(0, 200)}". Interpretation: if flutter-view=false OR bodyLen<3000 → the Flutter app bundle is NOT mounting (proxy blocking the bundle / net error / blank page → rotate proxy or reload). if flutter-view=true + bodyLen>3000 but login still fails → the VLM is not finding/typing the email/password field (selector/prompt code bug → patch providers-vision-pipeline / selectors- / providers-prompts). Do NOT propose "OAuth redirect" — that code path never runs under vision.`
              : ' (page diagnostics unavailable — the failure may be before navigation completed; propose rotate proxy or reload page as a runtime action, or patch the login code if you suspect a selector/prompt bug).';
            try { require('./self-heal').pushSelfHealError?.('login_stuck: ' + _globalLoginFailures + ' consecutive login failures across workers.' + _diagStr, 'parallel-coordinator'); } catch {}
            // v2 (2026-12-01): wire the discussion quorum → _executeRuntimeRecovery,
            // mirroring the blank-page pattern at ~:1027. Previously this path
            // only LOGGED the verdict (pushSelfHealError) + then ran the code-
            // patch tribunal (which can't fix a runtime/OAuth/blank-page problem),
            // so the bot stayed stuck for hours despite the discussion agreeing
            // on a fix like "Restart the Playwright workers". Now: on quorum,
            // EXECUTE the proposed fix on EVERY stuck worker; only fall back to
            // code-patching if recovery fails or no actionable fix was proposed.
            const runCodeHeal = () => {
              try {
                const selfHealMod = require('./self-heal');
                const fullHeal = selfHealMod.performSelfHeal;
                if (typeof fullHeal === 'function') {
                  // skipRuntimeHeal:true — the runtime fast-pass always "succeeds"
                  // (cache flush counts gc() as success) and would gate the
                  // code-patch tribunal. Mirror cycle-cycle-manager.ts:4962.
                  Promise.resolve(fullHeal.call(selfHealMod, { skipRuntimeHeal: true, autoApply: true, unrestricted: true }))
                    .catch((e: any) => log('[PARALLEL] Login-stuck self-heal error: ' + (e?.message || e), 'ERROR', 'parallel'))
                    .finally(() => { _loginStagnationHealRunning = false; });
                } else { _loginStagnationHealRunning = false; }
              } catch (e: any) { _loginStagnationHealRunning = false; log('[PARALLEL] Login-stuck self-heal require failed: ' + (e?.message || e), 'ERROR', 'parallel'); }
            };
            try {
              const discussion = require('./self-heal-ollama-discussion');
              if (discussion?.runOllamaDiscussion) {
                discussion.runOllamaDiscussion({
                  problem: _globalLoginFailures + ' consecutive login failures — the bot cannot get past the login page.' + _diagStr + ' Propose ONE concrete runtime action to recover (restart worker / reload page / rotate proxy) OR, if the diagnostics point to a code bug (VLM selectors/prompts), say "code patch needed" so the bot patches its own login code.',
                }).then(async (v: any) => {
                    try { require('./self-heal').pushSelfHealError?.('login_stuck_discussion: ' + v.summary, 'parallel-coordinator'); } catch {}
                    if (v && v.quorum && typeof v.proposedFix === 'string' && v.proposedFix) {
                      // 2026-12-02 (user directive: "I just want the bot to fix itself"):
                      // runtime recovery (reload/rotate/restart) is the FAST first attempt
                      // — it fixes transient stalls. But executing a restart is NOT a
                      // recovery if the login keeps failing, and the prior code short-
                      // circuited code-patching whenever recoveredAny was true → the bot
                      // NEVER patched its own login code → death-loop. Now: try runtime
                      // recovery for at most MAX_RUNTIME_RECOVERY_ATTEMPTS attempts per
                      // stuck episode; after that, skip runtime + go STRAIGHT to code-
                      // patching (runCodeHeal) so the bot patches its own login/vision/
                      // selectors code. Resets on a real successful login.
                      if (_loginStagnationRuntimeAttempts < MAX_RUNTIME_RECOVERY_ATTEMPTS) {
                        _loginStagnationRuntimeAttempts++;
                        let recoveredAny = false;
                        let cooldownAny = false;
                        try {
                          for (const [wid, w] of this.workers) {
                            if (!w) continue;
                            const st = (w as any).status;
                            if (st === 'logging_in' || st === 'idle') {
                              try {
                                const r = await this._executeRuntimeRecovery(w, wid, v.proposedFix);
                                if (r && r.ok) {
                                  recoveredAny = true;
                                  log(`[PARALLEL] Login-stuck verdict EXECUTED on WORKER-${wid} (${r.action}) — fix="${String(v.proposedFix).slice(0, 120)}" conf=${v.confidence}`, 'INFO', 'parallel');
                                  try { require('./self-heal').pushSelfHealError?.(`login_stuck_recovered: runtime verdict (${r.action}) executed for worker ${wid}`, 'parallel-coordinator'); } catch {}
                                } else if (r && (r.action === 'cooldown' || r.action === 'recovery-cap')) {
                                  cooldownAny = true;
                                }
                              } catch (recErr: any) {
                                log(`[PARALLEL] Login-stuck recovery failed on WORKER-${wid}: ${recErr?.message || recErr}`, 'WARN', 'parallel');
                              }
                            }
                          }
                        } catch (iterErr: any) {
                          log('[PARALLEL] Login-stuck recovery iteration error: ' + (iterErr?.message || iterErr), 'WARN', 'parallel');
                        }
                        // 2026-12-02: a restart that doesn't produce a successful login is NOT
                        // a recovery. Only the FAST path returns (runtime applied AND attempts
                        // remain — let the next 6-min cycle confirm a real login). If runtime
                        // was capped/cooldown (circuit breaker) OR didn't recover any worker,
                        // the runtime path is exhausted → ESCALATE to code-patching now.
                        if (recoveredAny && _loginStagnationRuntimeAttempts < MAX_RUNTIME_RECOVERY_ATTEMPTS) {
                          log(`[PARALLEL] Login-stuck runtime recovery applied (attempt ${_loginStagnationRuntimeAttempts}/${MAX_RUNTIME_RECOVERY_ATTEMPTS}) — verdict executed; waiting for the next cycle to confirm a real login before escalating to code-patching.`, 'INFO', 'parallel');
                          _loginStagnationHealRunning = false;
                          return;
                        }
                        if (cooldownAny) {
                          log(`[PARALLEL] Login-stuck recovery rate-limited/capped by the circuit breaker (attempt ${_loginStagnationRuntimeAttempts}/${MAX_RUNTIME_RECOVERY_ATTEMPTS}) — runtime path exhausted; ESCALATING to code-patching self-heal so the bot patches its own login code.`, 'WARN', 'parallel');
                        } else {
                          log(`[PARALLEL] Login-stuck runtime recovery did not produce a confirmed login (attempt ${_loginStagnationRuntimeAttempts}/${MAX_RUNTIME_RECOVERY_ATTEMPTS}) — ESCALATING to code-patching self-heal so the bot patches its own login/vision/selectors code.`, 'WARN', 'parallel');
                        }
                        try { require('./self-heal').pushSelfHealError?.(`login_stuck_escalate_codepatch: ${_loginStagnationRuntimeAttempts} runtime attempt(s) failed — escalating to code-patching`, 'parallel-coordinator'); } catch {}
                        // fall through to runCodeHeal() below
                      } else {
                        log(`[PARALLEL] Login-stuck: ${_loginStagnationRuntimeAttempts} runtime recovery attempt(s) already made this episode without a successful login — ESCALATING directly to code-patching self-heal (the bot patches its own login code). fix="${String(v.proposedFix).slice(0, 120)}"`, 'WARN', 'parallel');
                        try { require('./self-heal').pushSelfHealError?.(`login_stuck_escalate_codepatch: ${_loginStagnationRuntimeAttempts} runtime attempts already made — escalating directly to code-patching`, 'parallel-coordinator'); } catch {}
                        // fall through to runCodeHeal() below
                      }
                    } else if (v && v.quorum) {
                      log('[PARALLEL] Login-stuck discussion reached quorum but proposed no runtime action — falling back to code-patching self-heal', 'DEBUG', 'parallel');
                    } else {
                      log('[PARALLEL] Login-stuck discussion did not reach quorum — falling back to code-patching self-heal', 'DEBUG', 'parallel');
                    }
                    runCodeHeal();
                  })
                  .catch((e: any) => { log('[PARALLEL] Login-stuck discussion error — falling back to code-patching self-heal: ' + (e?.message || e), 'WARN', 'parallel'); runCodeHeal(); });
              } else {
                runCodeHeal();
              }
            } catch (e: any) {
              log('[PARALLEL] Login-stuck discussion module unavailable — falling back to code-patching self-heal: ' + (e?.message || e), 'WARN', 'parallel');
              runCodeHeal();
            }
          }
          await this._sleep(_loginBackoffMs);
          continue;
        }
        // Login succeeded — reset the global failure counter.
        _globalLoginFailures = 0;
        _resetRecoveryStateForSuccess(); // 2026-12-02: a real login clears the per-worker recovery cap.

        // Step 2: Navigate to assignments page
        worker.status = 'browsing_assignments';
        await this._navigateAssignments(worker, false);
        // Render-readiness is ADVISORY only: this bot relies on AI vision (Ollama) to see
        // the page and decide what to do, so a missing Flutter <canvas> or DOM module
        // cards must NOT block the vision path. _waitForFlutterRender runs for at most 10s
        // here (a short diagnostic sample — it logs the canvas/cardsMax breakdown) but its
        // result no longer gates the flow. The vision-based module finder below screenshots
        // the actual rendered pixels and lets the VLM locate the module cards.
        await this._waitForFlutterRender(worker.page, id, 10000);
        try { renderSignals.get(worker.page)?.sample('render'); } catch {}
        log(`[WORKER-${id}] On assignments page`, 'INFO', 'parallel');

        // Step 3: Claim a module from Turso
        const module = await this._claimNextModule(id);
        if (!module) {
          log(`[WORKER-${id}] No modules available — waiting 30s`, 'INFO', 'parallel');
          await this._sleep(30000);
          continue;
        }

        worker.currentModule = { name: module.name, type: module.type, claimedAt: Date.now() };
        worker.claimStartedAt = Date.now(); // Gap-7 parity: E_ZERO_PROGRESS wall-clock anchor.
        worker.zeroProgressTriggered = false; // fresh claim — reset the zero-progress flag.
        // Gap-2 parity (2026-11-28): reset the per-cycle captcha counter at claim
        // time, mirroring cycle-cycle-manager.ts:1182.
        try { _deps.authCaptchaLoopGuard?.resetCycle?.(); } catch {}
        // Gap-5 parity (2026-11-28): declare mid-module so memory-mode's shed
        // won't close this worker's page mid-quiz. Mirrors cycle-cycle-manager.ts:4379.
        try { require('./memory-mode').setMidQuiz?.(true); } catch {}
        log(`[WORKER-${id}] Claimed module (type: ${module.type})`, 'INFO', 'parallel');

        // Step 4: Find and click the module card — VISION FIRST. The bot relies on AI
        // vision (Ollama), not DOM/Semantics: _findAndClickModuleViaVision screenshots
        // the page and asks the VLM for module-card coordinates via
        // providers.findCollapsedCardsCoordinates. The DOM finder is a fallback only when
        // vision is unavailable (no providers wired, e.g. in tests).
        const clicked = await this._findAndClickModuleViaVision(worker, module.name, id)
          || await this._findAndClickModuleCard(worker.page, module.name, id);
        if (!clicked) {
          worker.errors++;
          _maybeFireDesperateHeal(worker, id, 'module card could not be opened (vision + DOM finder both failed)');
          log(`[WORKER-${id}] Module could not be opened — attempting to release claim for retry`, 'WARN', 'parallel');
          await this._markModuleFailed(module.name, id);
          worker.currentModule = null;
          worker.status = 'idle';
          worker.lastActivity = Date.now();
          await this._sleep(30000);
          continue;
        }

        // Step 5: Wait for module to load, detect type
        await this._sleep(3000); // Let the module page load
        const detectedType = await this._detectModuleType(worker.page, id);
        log(`[WORKER-${id}] Module type detected: ${detectedType}`, 'INFO', 'parallel');

        // Step 6: Complete the module based on type
        worker.status = detectedType === 'video' ? 'completing_video'
                      : detectedType === 'memo' ? 'writing_memo'
                      : 'answering_question';

        const completed = await this._completeModule(worker, detectedType, id);

        if (completed) {
          worker.modulesCompleted++;
          worker.consecutiveFailures = 0; // Gap-1 parity: reset on success.
          _consecutiveZeroModuleCycles = 0; // Gap-8 producer: completion resets the zero-module streak.
          globalThis.__lastResortCycleCompletedAny = true; // Gap-8: outcome tracker sees progress.
          // Gap-4 parity (2026-11-28): methodology rotator on cycle complete
          // (mirror cycle-cycle-manager.ts:4702-4724). PC's unit is a module, so
          // worker.modulesCompleted stands in for questionsCompleted.
          try {
            const r = require('./methodology-rotator');
            const ch = r.onCycleComplete?.(worker.modulesCompleted, undefined);
            if (ch?.change) {
              log(`[WORKER-${id}] Methodology rotation: ${ch.change.description}`, 'INFO', 'parallel');
              r.applyChange?.(ch.change, { database: _deps.database, browser: this.browser, page: worker.page, config: getCONFIG() }).catch(() => {});
              if (ch.externalBackoffMinutes) globalThis.__methodologyExternalBackoffUntil = Date.now() + ch.externalBackoffMinutes * 60000;
            }
          } catch { /* rotator optional */ }
          log(`[WORKER-${id}] ✅ Module completed`, 'INFO', 'parallel');
          await this._markModuleDone(module.name, id);
          // Gap-9 parity (2026-11-28): record progress to the DB + jsonl log
          // (mirror cycle-cycle-manager.ts:3906).
          try { _deps.progressTracker?.trackProgress?.({ action: 'module_complete', state: worker.currentModule?.type || 'unknown', timestamp: new Date().toISOString(), questionsCompleted: worker.modulesCompleted }); } catch {}
        } else {
          worker.errors++;
          _maybeFireDesperateHeal(worker, id, 'module completion failed');
          _maybeFireZeroProgress(worker, id); // Gap-7: wall-clock zero-progress check.
          // Gap-8 producer (2026-11-28): 2+ consecutive zero-module iterations →
          // request last-resort mode (mirror cycle-cycle-manager.ts:4741-4745).
          _consecutiveZeroModuleCycles++;
          if (_consecutiveZeroModuleCycles >= 2) {
            try {
              const lr = require('./last-resort-mode');
              if (!lr.isLastResortRequested?.() && !lr.isLastResortActive?.()) {
                lr.requestLastResort?.(`parallel-repeated-zero-modules-${_consecutiveZeroModuleCycles}`);
              }
            } catch {}
          }
          // Gap-4 parity: methodology rotator on failure (mirror CMM:4820-4838).
          try {
            const r = require('./methodology-rotator');
            const ch = r.onFailure?.(worker.consecutiveFailures || 1, undefined, undefined, 'module completion failed');
            if (ch?.change) {
              log(`[WORKER-${id}] Methodology rotation (on failure): ${ch.change.description}`, 'INFO', 'parallel');
              r.applyChange?.(ch.change, { database: _deps.database, browser: this.browser, page: worker.page, config: getCONFIG() }).catch(() => {});
              if (ch.externalBackoffMinutes) globalThis.__methodologyExternalBackoffUntil = Date.now() + ch.externalBackoffMinutes * 60000;
            }
          } catch { /* rotator optional */ }
          log(`[WORKER-${id}] ❌ Module failed — will retry later`, 'WARN', 'parallel');
          await this._markModuleFailed(module.name, id);
          // Gap-9 parity: record the failure for dashboard visibility (cycle-manager
          // doesn't record failures, but PC's failure visibility is otherwise thinner).
          try { _deps.progressTracker?.trackProgress?.({ action: 'module_fail', state: worker.currentModule?.type || 'unknown', timestamp: new Date().toISOString(), questionsCompleted: worker.modulesCompleted }); } catch {}
        }

        worker.currentModule = null;
        worker.status = 'idle';
        worker.lastActivity = Date.now();
        // Gap-5 parity (2026-11-28): mid-module ended — memory-mode may now shed
        // pages again. Mirrors cycle-cycle-manager.ts:4604.
        try { require('./memory-mode').setMidQuiz?.(false); } catch {}

        // Navigate back to assignments for next module
        await this._navigateAssignments(worker, true).catch(() => {});
        // Gap-1b parity (2026-11-28): record the page visit for normalcy profiling
        // (mirror cycle-cycle-manager.ts:1480).
        try { const _url = worker.page?.url?.(); if (_url) _deps.normalcy?.recordPageVisit?.(_url); } catch {}
        // Gap-8b parity (2026-11-28): record the last-resort effort outcome +
        // exit last-resort if active (mirror cycle-cycle-manager.ts:5022-5029).
        try {
          const lr = require('./last-resort-mode');
          if (lr.isLastResortActive?.()) {
            lr.exitLastResortMode?.(completed ? 'module-completed' : 'module-failed');
            lr.recordEffortOutcome?.(!!completed);
          }
        } catch {}

      } catch (err: any) {
        worker.errors++;
        worker.status = 'error';
        _maybeFireDesperateHeal(worker, id, `worker loop error: ${err?.message || err}`);
        _recordParallelError(worker, id, 'E_WORKER_LOOP'); // Gap-5b: error-rate-spike.
        _maybeFireZeroProgress(worker, id); // Gap-7: wall-clock zero-progress check.
        _trackParallelRestart(id); // Gap-6: a worker-loop error often precedes a page relaunch.
        // Gap-4 parity: methodology rotator on failure (mirror CMM:4820-4838).
        try {
          const r = require('./methodology-rotator');
          const ch = r.onFailure?.(worker.consecutiveFailures || 1, undefined, undefined, `worker loop error: ${err?.message || err}`);
          if (ch?.change) {
            log(`[WORKER-${id}] Methodology rotation (on error): ${ch.change.description}`, 'INFO', 'parallel');
            r.applyChange?.(ch.change, { database: _deps.database, browser: this.browser, page: worker.page, config: getCONFIG() }).catch(() => {});
          }
        } catch { /* rotator optional */ }
        log(`[WORKER-${id}] Worker loop error`, 'ERROR', 'parallel');
        if (worker.currentModule) {
          await this._markModuleFailed(worker.currentModule.name, id);
          worker.currentModule = null;
        }
        // Gap-8b parity: record the last-resort effort outcome (error path).
        try {
          const lr = require('./last-resort-mode');
          if (lr.isLastResortActive?.()) { lr.exitLastResortMode?.('worker-loop-error'); lr.recordEffortOutcome?.(false); }
        } catch {}
        await this._sleep(10000); // Back off before retrying
      }
    }

    log(`[WORKER-${id}] Loop stopped`, 'INFO', 'parallel');
  }

  /**
   * Ensure the worker is logged in.
   * Each worker has its own browser context with separate session.
   */
  private async _ensureLoggedIn(worker: WorkerState, id: number): Promise<boolean> {
    const log = getLog();
    const diag = worker.authNetDiag;
    let outcome = 'exception';
    let failure = null;
    diag?.begin('login_check');
    try {
      // Navigate to app root
      diag?.step('entry_domcontentloaded');
      await navigateWorkerEntry(worker.page, getCONFIG().APP_URL, () => {
        log(`[WORKER-${id}] App entry loaded after navigation timeout; resuming login check`, 'INFO', 'parallel');
      }, () => { diag?.step('entry_late_load_wait'); });
      diag?.step('post_entry_wait');
      await this._sleep(3000);

      // VISION-DRIVEN LOGIN (primary): this bot relies on AI vision, not URL substrings
      // or DOM CSS selectors. When providers are wired, drive the full login state machine
      // visually: MathU landing ("Sign in with Microsoft") → MS email field → MS password
      // field → KMSI "Yes" → assignments page. MicrosoftAuthV2 (DOM CSS form-fill) is dead
      // code — ensureAuthenticated (cycle-auth-guard Rule 1) returns the page as-is on MS
      // pages and never calls authenticate, so the form MUST be filled here, visually.
      // Guarded: tests inject no providers, so the legacy URL-based logic below runs
      // unchanged and produces the exact outcomes/phases the authnet tests assert.
      const providers = _deps.providers;
      if (providers && typeof providers.findSignInButtonCoordinates === 'function'
          && typeof providers.findElementCoordinates === 'function'
          && typeof providers.findCollapsedCardsCoordinates === 'function') {
        const visionOk = await this._visionLogin(worker, id, providers);
        outcome = visionOk ? 'vision_login_complete' : 'vision_login_incomplete';
        log(`[WORKER-${id}] Vision login: ${visionOk ? 'complete — logged in' : 'incomplete — will retry'}`, visionOk ? 'INFO' : 'WARN', 'parallel');
        return visionOk;
      }

      // Legacy URL-based login (fallback when no vision providers — tests).
      const url = worker.page.url();
      diag?.step('login_decision');
      if (url.includes('/assignments') || url.includes('app.mathu.co.za')) {
        // Check for Microsoft login redirect
        if (url.includes('login.microsoftonline.com') || url.includes('login.live.com')) {
          log(`[WORKER-${id}] Microsoft login required`, 'INFO', 'parallel');
          // Use the auth guard to handle login
          const authGuard = _deps.authGuard;
          if (authGuard && typeof authGuard.ensureAuthenticated === 'function') {
            diag?.step('guard_handoff');
            const result = await authGuard.ensureAuthenticated(worker.page);
            outcome = result === false ? 'guard_returned_false' : 'guard_returned_nonfalse_unverified';
            return result !== false;
          }
          // Fallback: try to use the auth manager
          const auth = _deps.auth;
          if (auth && typeof auth.authenticate === 'function') {
            diag?.step('auth_handoff');
            await auth.authenticate(worker.page);
            outcome = 'auth_returned_unverified';
            return true;
          }
          log(`[WORKER-${id}] No auth module — cannot log in`, 'ERROR', 'parallel');
          outcome = 'no_auth_module';
          return false;
        }
        // Already logged in (legacy URL-based — used only when no vision providers).
        log(`[WORKER-${id}] Already logged in`, 'INFO', 'parallel');
        outcome = diag?.classify() === 'app_origin' ? 'legacy_true_app_unverified' : 'legacy_true_external_unverified';
        return true;
      }
      outcome = diag?.classify() === 'app_origin' ? 'legacy_true_app_unverified' : 'legacy_true_other_unverified';
      return true;
    } catch (err: any) {
      failure = err;
      // 2026-12-03: store the login error on the worker so the worker loop can
      // detect the closed-context death-loop ("page.goto: Target page, context
      // or browser has been closed" — 83+ failures in the logs) + recreate the
      // browser/context before retrying. Without this, the dead context is
      // reused on every 300s retry → the same error forever.
      try { (worker as any).lastLoginError = String(err?.message || err).slice(0, 300); } catch {}
      // 2026-12-02 (user directive: "I just want the bot to fix itself"): capture
      // REAL login-page diagnostics so the discussion + codegen tribunal patch from
      // FACTS, not guesses. The prior discussion only got a hint string → the model
      // echoed "OAuth redirect not detected" conf=0.9 (a phantom — that path never
      // runs under vision). Capture URL, Flutter DOM gate (flutter-view/flt-glass-
      // pane/bodyLen), visible text, + the error; store in _lastLoginDiagSnapshot
      // (read by the discussion problem + pushSelfHealError below).
      try {
        const snap: any = await worker.page.evaluate(() => {
          const fv = !!document.querySelector('flutter-view');
          const gp = !!document.querySelector('flt-glass-pane');
          const bodyLen = document.body ? document.body.innerHTML.length : 0;
          const visible = (document.body ? document.body.innerText : '').slice(0, 400);
          return { url: location.href, flutterView: fv, fltGlassPane: gp, bodyLen, visibleText: visible };
        }).catch(() => null);
        if (snap) {
          snap.err = String(err?.message || err).slice(0, 300);
          _lastLoginDiagSnapshot = snap;
          log(`[WORKER-${id}] Login check failed — DIAGNOSTICS: url=${snap.url} flutter-view=${snap.flutterView} flt-glass-pane=${snap.fltGlassPane} bodyLen=${snap.bodyLen} err="${snap.err}" visible="${String(snap.visibleText).slice(0, 120)}"`, 'WARN', 'parallel');
        } else {
          log(`[WORKER-${id}] Login check failed: ${String(err?.message || err).slice(0, 200)} (page diagnostics unavailable)`, 'WARN', 'parallel');
        }
      } catch (diagErr) {
        log(`[WORKER-${id}] Login check failed: ${String(err?.message || err).slice(0, 200)}`, 'WARN', 'parallel');
      }
      return false;
    } finally {
      diag?.finish(outcome, failure);
    }
  }

  /**
   * Vision-driven login state machine. Drives the full MathU → Microsoft → assignments
   * login flow visually: screenshots each step and asks the VLM (via
   * providers.findCollapsedCardsCoordinates / findSignInButtonCoordinates /
   * findElementCoordinates) what is on screen, then acts (click sign-in, type email,
   * type password, click KMSI "Yes") until the assignments page (module cards) is
   * reached. Replaces the dead DOM-CSS MicrosoftAuthV2 form-fill (ensureAuthenticated
   * never calls authenticate — Rule 1 returns the page as-is) and the URL-substring
   * "Already logged in" guess. The Flutter SPA's URL does not change between pages
   * (providers-prompts.ts:207), so vision — not URL — must drive every step.
   */
  /**
   * Execute a RUNTIME recovery action proposed by the Ollama discussion
   * (2026-11-29). A blank Flutter page is a runtime/network failure (the
   * bundle isn't mounting — net::ERR_ABORTED / ERR_CONNECTION_RESET on the
   * flaky proxy), NOT a code bug, so codegen patches cannot fix it. When the
   * discussion reaches quorum on a runtime fix (restart worker / reload page /
   * rotate proxy), execute it directly instead of falling through to
   * code-patching self-heal.
   *
   * Classifies the proposedFix text + runs the matching action:
   *  - rotate proxy → network-ip-rotator.rotateProxy() (then restart so the
   *    new context picks up the rotated proxy)
   *  - restart worker → close page + context, recreate via _createWorker
   *  - reload page → hard page.goto(APP_URL) (fresh load, clears poisoned
   *    socket/bundle state); only when restart was NOT also requested
   * Returns {action, ok:true} on success, null if no runtime action matched.
   */
  private async _executeRuntimeRecovery(worker: WorkerState, id: number, proposedFix: string): Promise<{ action: string; ok: boolean } | null> {
    const log = getLog();
    const fix = String(proposedFix || '').toLowerCase();
    if (!fix) return null;
    // Circuit breaker (2026-12-02): stop the 70ms recovery churn. If this worker
    // was recovered within the last RECOVERY_COOLDOWN_MS, or the global recovery
    // throttle hasn't elapsed, or the worker has already been restarted
    // MAX_CONSECUTIVE_RECOVERIES times without a successful login, do NOTHING —
    // rotating a proxy + recreating the worker again will not help (the verdict
    // was the same "Rotate proxy" conf=0.9 for 333 consecutive executions) and it
    // burns a fresh context+page each time. Return ok:false so callers do not
    // claim a fake recovery or re-arm the 8-failure gate.
    const _now = Date.now();
    const _lastWorker = _lastRecoveryPerWorker.get(id) || 0;
    const _workerCount = _recoveryCountPerWorker.get(id) || 0;
    if (_workerCount >= MAX_CONSECUTIVE_RECOVERIES) {
      log(`[WORKER-${id}] Runtime verdict: SKIPPED — already restarted ${_workerCount}× without a successful login; stopping recovery so the login backoff can run (fix="${String(proposedFix).slice(0, 80)}")`, 'WARN', 'parallel');
      return { action: 'recovery-cap', ok: false };
    }
    if (_now - _lastWorker < RECOVERY_COOLDOWN_MS) {
      log(`[WORKER-${id}] Runtime verdict: SKIPPED — per-worker cooldown (${Math.round((_now - _lastWorker) / 1000)}s < ${RECOVERY_COOLDOWN_MS / 1000}s since last recovery; fix="${String(proposedFix).slice(0, 80)}")`, 'DEBUG', 'parallel');
      return { action: 'cooldown', ok: false };
    }
    if (_now - _lastGlobalRecoveryTs < GLOBAL_RECOVERY_COOLDOWN_MS) {
      log(`[WORKER-${id}] Runtime verdict: SKIPPED — global recovery throttle (${Math.round((_now - _lastGlobalRecoveryTs) / 1000)}s < ${GLOBAL_RECOVERY_COOLDOWN_MS / 1000}s; fix="${String(proposedFix).slice(0, 80)}")`, 'DEBUG', 'parallel');
      return { action: 'cooldown', ok: false };
    }
    const cfg = getCONFIG();
    const appUrl = (cfg && cfg.APP_URL) || '';

    // Classify the verdict text. Inclusive by design: the discussion is primed
    // to propose ONE concrete runtime action, so a false positive (treating a
    // borderline phrase as restart) is low-risk — restarting a worker just
    // yields a fresh context. Order: rotate first (so restart picks up the new
    // proxy), then restart (stronger than reload), then reload.
    const wantsRotate = /(rotate|change|switch|new|different)\s+(the\s+)?proxy|proxy\s+(rotation|change|switch)/.test(fix);
    const wantsRestart = /(restart|relaunch|recreat\w*|reset)\s+.*?(worker|context|page|woker)|close\s+.*?context|new\s+(browser\s+)?context/.test(fix)
      || (/restart/.test(fix) && /(worker|context|page|bundle|flutter)/.test(fix));
    const wantsReload = /(hard[-\s]?reload|reload|refresh\s+(the\s+)?page|renavigate|navigate\s+to\s+(the\s+)?url|goto|retry\s+(the\s+)?(bundle\s+)?load|load.*page\s+again)/.test(fix);

    if (!wantsRotate && !wantsRestart && !wantsReload) return null;

    try {
      // 1. Rotate proxy first (if requested) so the recreated context uses it.
      if (wantsRotate) {
        try {
          const rot = require('./network-ip-rotator');
          if (typeof rot.rotateProxy === 'function') {
            const newProxy = rot.rotateProxy();
            log(`[WORKER-${id}] Runtime verdict: rotated proxy → ${newProxy ? 'new proxy assigned' : 'no fresh proxy returned (may retry)'}`, 'INFO', 'parallel');
          } else if (typeof rot.ensureValidProxy === 'function') {
            await rot.ensureValidProxy();
            log(`[WORKER-${id}] Runtime verdict: ensureValidProxy() ran`, 'INFO', 'parallel');
          }
        } catch (e: any) {
          log(`[WORKER-${id}] Proxy rotation failed (proceeding to restart/reload): ${e?.message || e}`, 'WARN', 'parallel');
        }
      }

      // 2. Reload (softest) — only when restart was NOT also requested.
      if (wantsReload && !wantsRestart && worker.page) {
        try {
          const target = appUrl || worker.page.url();
          await worker.page.goto(target, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
          log(`[WORKER-${id}] Runtime verdict: hard-reloaded page${appUrl ? ' → APP_URL' : ''}`, 'INFO', 'parallel');
          _lastRecoveryPerWorker.set(id, Date.now());
          _lastGlobalRecoveryTs = Date.now();
          _recoveryCountPerWorker.set(id, (_recoveryCountPerWorker.get(id) || 0) + 1);
          return { action: wantsRotate ? 'rotate-proxy+reload-page' : 'reload-page', ok: true };
        } catch (e: any) {
          log(`[WORKER-${id}] Hard reload failed — escalating to full restart: ${e?.message || e}`, 'WARN', 'parallel');
        }
      }

      // 3. Restart (strongest) — close the stuck page + context, recreate the
      // worker. This clears any poisoned socket / half-loaded bundle state,
      // which is exactly what the discussion verdict ("Restart Worker N",
      // "close BrowserContext", "clear cache and restart") is asking for.
      try { await worker.page?.close?.().catch(() => {}); } catch {}
      try { await worker.context?.close?.().catch(() => {}); } catch {}
      this.workers.delete(id);
      await this._createWorker(id);
      log(`[WORKER-${id}] Runtime verdict: restarted worker (closed page+context, recreated via _createWorker)`, 'INFO', 'parallel');
      _lastRecoveryPerWorker.set(id, Date.now());
      _lastGlobalRecoveryTs = Date.now();
      _recoveryCountPerWorker.set(id, (_recoveryCountPerWorker.get(id) || 0) + 1);
      const action = wantsRotate ? 'rotate-proxy+restart-worker' : (wantsReload ? 'reload-escalated-to-restart-worker' : 'restart-worker');
      return { action, ok: true };
    } catch (e: any) {
      log(`[WORKER-${id}] Runtime verdict execution failed: ${e?.message || e}`, 'ERROR', 'parallel');
      return null;
    }
  }

  private async _visionLogin(worker: WorkerState, id: number, providers: any): Promise<boolean> {
    const log = getLog();
    const cfg = getCONFIG();
    // 2026-12-03: getMicrosoftEmail()/getMicrosoftPassword() THROW when the env
    // var is empty (config.ts throws on empty/invalid creds). The throw happens
    // INSIDE the ternary's true-branch, so the `|| cfg.MICROSOFT_EMAIL || ''`
    // fallback never executes → the throw propagates out of _visionLogin →
    // _ensureLoggedIn → the worker loop's outer handler counts it as a login
    // failure → backoff + retry forever (the 4.6h logging_in death-loop). Wrap
    // the getters in try/catch so an empty/invalid credential degrades to ''
    // (the vision login then skips typing + logs a clear WARN).
    let email = '';
    let password = '';
    try { email = (typeof cfg.getMicrosoftEmail === 'function' ? cfg.getMicrosoftEmail() : '') || cfg.MICROSOFT_EMAIL || ''; } catch (e: any) { log(`[WORKER-${id}] Vision login: MICROSOFT_EMAIL unavailable (${e?.message || e}) — credential typing will be skipped`, 'WARN', 'parallel'); }
    try { password = (typeof cfg.getMicrosoftPassword === 'function' ? cfg.getMicrosoftPassword() : '') || cfg.MICROSOFT_PASSWORD || ''; } catch (e: any) { log(`[WORKER-${id}] Vision login: MICROSOFT_PASSWORD unavailable (${e?.message || e}) — credential typing will be skipped`, 'WARN', 'parallel'); }
    const maxSteps = 16; // 2026-11-29: was 8 — bumped to fit the sign-in-stuck context-relaunch recovery below (2 relaunches × ~3 steps each).
    // Track repeated sign-in clicks: if the page does not advance after the click,
    // escalate to a DOM text-selector click, then — if still stuck — relaunch the
    // worker's browser context (clears auth/session state) before giving up.
    let signInAttempts = 0;
    let signInRelaunches = 0; // cap sign-in-stuck context relaunches (recovery) at 2.

    // Give the page a moment to reach DOMContentLoaded before the first
    // screenshot. The 'no recognizable login state at step 0' warnings happen
    // when the Flutter app has not rendered yet — the bot screenshots a blank
    // canvas. Cheap: returns immediately if the page is already loaded, waits
    // at most 8s if not.
    try { await worker.page.waitForLoadState('domcontentloaded', { timeout: 8000 }); } catch {}
    // Wait for the Flutter CanvasKit to render (nonzero <canvas> or module-card
    // DOM) before screenshotting, retrying the page load once if the bundle /
    // pdf.js abort on the flaky proxy (cdn.jsdelivr.net ERR_ABORTED /
    // ERR_EMPTY_RESPONSE). domcontentloaded fires when the HTML is parsed, but
    // the multi-MB Flutter bundle + pdf.js can still be loading/aborting —
    // without this the first screenshot is a blank white page (the dashboard
    // showed white boxes), the vision hallucinates sign-in button coords, and
    // the click never navigates. _waitForFlutterRender polls up to 60s; if no
    // canvas appears, reload + retry once (the proxy often succeeds on a second
    // load). After the retries, proceed anyway (best effort).
    // Wait for the Flutter CanvasKit to render before screenshotting. The
    // multi-MB Flutter bundle can take >60s to download + execute on a slow or
    // throttled connection, so wait up to 120s per attempt (was 60s — the poll
    // timed out before the bundle finished, producing "absent=60" + blank
    // screenshots). If no canvas appears, reload + retry: the bundle host often
    // succeeds on a second load. Three attempts total (initial + 2 reloads);
    // the old loop only reloaded once ("retry 1/2" — retry 2/2 was a no-op).
    // Two attempts (initial + 1 reload), not three (2026-11-28): with the
    // login-form render signal above, the wait returns true the moment the app
    // redirects to MS login, so the reload is only a backstop for a flaky bundle
    // host. A third attempt never helped (0 mounts in 9840s of logs) and each
    // reload ABORTS the in-flight multi-MB Flutter bundle (net::ERR_ABORTED),
    // restarting the download from zero — the acknowledged root cause of the
    // flutterBootstrap=true / bodyLen=1478 / never-mounts state.
    for (let renderAttempt = 0; renderAttempt < 2; renderAttempt++) {
      try {
        if (await this._waitForFlutterRender(worker.page, id, 120000)) break;
        if (renderAttempt < 1) {
          log(`[WORKER-${id}] Vision login: canvas not rendered after 120s — reloading page (retry ${renderAttempt + 1}/1)`, 'WARN', 'parallel');
          try { await worker.page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 }); } catch {}
        }
      } catch {}
    }

    for (let step = 0; step < maxSteps; step++) {
      let b64 = '';
      try {
        await _preScreenshot(worker, worker.id);
        let shot = await worker.page.screenshot({ type: 'jpeg', quality: 80 });
        // 2026-12-02 (user report: "screenshots are pure white — page not loading"):
        // the v2 byte-size check (< 3000 bytes) MISSES a pure-white 1280×800 JPEG
        // at q80 (~5-15KB) → the blank image PASSED the check + was fed straight to
        // the VLM → hallucinated cards / failed sign-in probes → login death-loop.
        // Replace it with the REAL pixel-variance check from cycle-auth-guard
        // (_isPageBlank: PNG-sample ~35 pixels, maxStd<3 per RGB channel = blank —
        // correctly detects solid-white/black/uniform pages). On blank: wait for
        // Flutter render + retake (up to 3). If STILL blank, the Flutter bundle is
        // NOT mounting (proxy blocking the bundle / net::ERR_ABORTED / app server
        // down) — escalate: increment blankPageCounter (NOW REACHABLE — previously
        // only incremented in the cards.length>0 branch, which never fires on a
        // white screenshot since the VLM returns 0 cards → fell through to the
        // sign-in probes → break, with blankPageCounter NEVER incremented → the
        // >=2 reload + >=5 self-heal were structurally unreachable), reload with
        // bypassCache + re-wait (FIXES the re-blank bug: the old code screenshotted
        // immediately after reload, before the multi-MB Flutter bundle re-downloaded
        // → re-blank), and CONTINUE (do NOT feed the blank image to the VLM). A
        // non-blank capture resets the blank streak. The login-stuck ladder (batch-4)
        // then escalates to code-patching with REAL diagnostics (flutter-view/bodyLen
        // + this blank-screenshot signal) once runtime recovery fails.
        let _blankGuard: any;
        try { _blankGuard = require('./cycle-auth-guard'); } catch { _blankGuard = null; }
        let _isBlank = false;
        try { _isBlank = (_blankGuard && typeof _blankGuard._isPageBlank === 'function') ? await _blankGuard._isPageBlank(worker.page) : !!(shot && shot.length < 3000); } catch { _isBlank = !!(shot && shot.length < 3000); }
        for (let _shotAttempt = 0; _shotAttempt < 3 && _isBlank; _shotAttempt++) {
          log(`[WORKER-${id}] Vision login: screenshot BLANK (pure white / no paint) — waiting for Flutter render before retake (attempt ${_shotAttempt + 1}/3)`, 'WARN', 'parallel');
          try { await this._waitForFlutterRender(worker.page, id, 15000); } catch {}
          try { await _preScreenshot(worker, worker.id); } catch {}
          try { shot = await worker.page.screenshot({ type: 'jpeg', quality: 80 }); } catch {}
          try { _isBlank = (_blankGuard && typeof _blankGuard._isPageBlank === 'function') ? await _blankGuard._isPageBlank(worker.page) : !!(shot && shot.length < 3000); } catch { _isBlank = false; }
        }
        if (_isBlank) {
          // Still blank after 3 retakes — the Flutter bundle is not mounting.
          // Escalate + skip the VLM (do NOT feed it a blank image).
          worker.blankPageCounter = (worker.blankPageCounter || 0) + 1;
          const _blankN = worker.blankPageCounter;
          log(`[WORKER-${id}] Vision login: screenshot STILL BLANK after 3 retakes — Flutter bundle not mounting (blank-page streak: ${_blankN}); NOT feeding VLM; escalating.`, 'WARN', 'parallel');
          try { require('./self-heal').pushSelfHealError?.(`blank_screenshot: worker ${id} — Flutter bundle not mounting (pure-white screenshot, streak ${_blankN}); likely proxy blocking the bundle (net::ERR_ABORTED) or app server down. Rotate proxy / go direct / hard reload.`, 'parallel-coordinator'); } catch {}
          // 2026-12-02 (user: "if proxy-bundle continues to fail, just skip to a
          // direct connection"): 3 consecutive blanks surviving the ≥2 reload
          // means the Flutter bundle is NOT mounting through the proxy (the proxy
          // keeps aborting main.dart.js / canvaskit — net::ERR_ABORTED, now
          // blacklisted per batch-5). Stop rotating + go DIRECT, once per worker:
          // bypassProxy() (sets __proxyDisabled=true — permanent for the session;
          // _rotateProxy respects the bypass guard at network-ip-rotator.ts:811 +
          // ensureValidProxy returns 'direct' indefinitely while bypassed, so
          // nothing auto-flips back to a dead proxy), then recreate the worker
          // context WITHOUT a proxy field (in per-context launch mode a context
          // with no proxy: field = direct — mirrors the sign-in-stuck relaunch at
          // :1421), re-add the fingerprint/pdf.js spoof init script (without it
          // headless Chromium advertises the Chrome PDF Plugin → "pdfjsLib is not
          // defined" → blank canvas), re-navigate to APP_URL + wait for the bundle.
          // If the proxy was the cause, the bundle now mounts direct → login
          // proceeds. If direct ALSO fails (app server down / direct IP banned),
          // the batch-4 login-stuck ladder escalates to code-patching. Guarded by
          // worker.forceDirectDone so it fires once; subsequent blanks just skip
          // the VLM (no reload loop) → login fails → batch-4.
          if (_blankN >= 3 && !worker.forceDirectDone && worker.page) {
            worker.forceDirectDone = true;
            try {
              const ipRot = require('./network-ip-rotator');
              if (typeof ipRot.bypassProxy === 'function') {
                ipRot.bypassProxy(`blank-page streak ${_blankN} — proxy keeps blocking the Flutter bundle (net::ERR_ABORTED); skipping to direct connection (permanent for session)`);
              }
            } catch { /* rotator optional */ }
            log(`[WORKER-${id}] Blank-page escalation: ${_blankN} streak — forcing DIRECT connection (bypassProxy + recreate worker context, no proxy field)`, 'WARN', 'parallel');
            try { require('./self-heal').pushSelfHealError?.(`force_direct: worker ${id} — proxy kept blocking the Flutter bundle (blank streak ${_blankN}); bypassed proxy + recreated direct context`, 'parallel-coordinator'); } catch {}
            try {
              try { await worker.page?.close?.().catch(() => {}); } catch {}
              try { await worker.context?.close?.().catch(() => {}); } catch {}
              const context = await this.browser.newContext({
                viewport: { width: 1280, height: 800 },
                userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
              });
              const page = await context.newPage();
              try { const spoof = this.browserManager?.getFingerprintSpoofScript?.(); if (spoof) await page.addInitScript(spoof); } catch {}
              page.setDefaultTimeout(30000);
              page.setDefaultNavigationTimeout(120000);
              worker.context = context;
              worker.page = page;
              await page.goto(cfg.APP_URL, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
              try { await this._waitForFlutterRender(worker.page, id, 60000); } catch {}
            } catch (directErr: any) {
              log(`[WORKER-${id}] Blank-page escalation: direct-context recreate failed: ${directErr?.message || directErr}`, 'ERROR', 'parallel');
            }
            // Reset the blank streak so the DIRECT bundle is evaluated fresh (a
            // successful direct mount resets to 0 via the non-blank path; if direct
            // also blanks, the streak rebuilds but forceDirectDone stays true → no
            // reload loop, just skip-VLM until the login fails → batch-4 ladder).
            worker.blankPageCounter = 0;
            continue; // next step re-screenshots the direct context
          }
          // 2026-12-02: dropped the !worker.forceDirectDone guard from the >=2
          // reload. Once force-direct fired once (at >=3) + direct ALSO blanks
          // (the root cause is the render-await bug above, NOT the proxy), the
          // streak rebuilt 1→2→3→11→12→13 but BOTH the >=2 reload + >=3
          // force-direct were permanently skipped (forceDirectDone=true) → NO
          // recovery, just skip-VLM → login fails → batch-4 (exactly the user's
          // logs: streak 11/12/13 with no reload/force-direct message). Keep the
          // >=2 bypassCache reload firing on EVERY blank streak ≥2 (whether proxy
          // or direct) so the bundle gets a fresh download attempt; the >=3
          // force-direct stays gated (don't recreate the context repeatedly).
          // 2026-12-03: HARD worker restart at streak >=8. The >=2 reload + the
          // >=3 force-direct already fired (forceDirectDone=true) but the streak
          // kept climbing (live logs: streak 8 → 11 → 13 → 21) — the page/context
          // is in a corrupted state that reload can't fix (stale service worker,
          // poisoned cookies/cache, a hung renderer, or a fingerprint challenge
          // serving a blank). Close the page + context, create a FRESH context
          // with cleared storage (no cookies — new session) + a rotated user-agent
          // (defeats fingerprinting), re-add the fingerprint/pdf.js spoof, re-
          // navigate + wait for render. Guarded by worker.hardRestartDone so it
          // fires once per worker; subsequent blanks just skip the VLM (no
          // infinite restart loop). Resets the streak so the fresh context is
          // evaluated clean. This is the escalation the death-loop was missing —
          // reload + force-direct alone cannot clear a corrupted context.
          if (_blankN >= 8 && !worker.hardRestartDone && worker.page) {
            worker.hardRestartDone = true;
            log(`[WORKER-${id}] Blank-page escalation: ${_blankN} streak — HARD worker restart (fresh context + cleared cookies + rotated UA)`, 'WARN', 'parallel');
            try { require('./self-heal').pushSelfHealError?.(`hard_restart: worker ${id} — blank streak ${_blankN} survived reload + force-direct; closing page/context + recreating with cleared storage + rotated UA (corrupted state / poisoned cookies / fingerprint challenge)`, 'parallel-coordinator'); } catch {}
            try {
              try { await worker.page?.close?.().catch(() => {}); } catch {}
              try { await worker.context?.close?.().catch(() => {}); } catch {}
              // Rotated UA (different Chrome version / platform) to defeat fingerprint
              // challenges that may be serving a blank page to a known headless UA.
              const _uas = [
                'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36',
                'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
                'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36',
              ];
              const _ua = _uas[(id || 0) % _uas.length];
              const context = await this.browser.newContext({
                viewport: { width: 1280, height: 800 },
                userAgent: _ua,
                // No storageState passed → cookies/localStorage cleared (fresh session).
              });
              const page = await context.newPage();
              try { const spoof = this.browserManager?.getFingerprintSpoofScript?.(); if (spoof) await page.addInitScript(spoof); } catch {}
              page.setDefaultTimeout(30000);
              page.setDefaultNavigationTimeout(120000);
              worker.context = context;
              worker.page = page;
              await page.goto(cfg.APP_URL, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
              try { await this._waitForFlutterRender(worker.page, id, 60000); } catch {}
            } catch (hardErr: any) {
              log(`[WORKER-${id}] Blank-page escalation: hard restart failed: ${hardErr?.message || hardErr}`, 'ERROR', 'parallel');
            }
            worker.blankPageCounter = 0; // evaluate the fresh context clean
            continue; // next step re-screenshots the fresh context
          }
          if (_blankN >= 2 && worker.page) {
            try {
              await worker.page.reload({ waitUntil: 'domcontentloaded', timeout: 30000, bypassCache: true }).catch(() => {});
              // FIX the re-blank bug: wait for render AFTER the reload before the
              // next screenshot. The old code screenshotted immediately → re-blank
              // because the multi-MB Flutter bundle hadn't re-downloaded yet.
              try { await this._waitForFlutterRender(worker.page, id, 30000); } catch {}
            } catch {}
            log(`[WORKER-${id}] Blank-page escalation: reloaded (bypassCache) + waited for render (streak ${_blankN})`, 'WARN', 'parallel');
          }
          continue; // do NOT feed the blank image to the VLM — next step re-screenshots
        }
        // Non-blank capture — a real render. Reset the blank-page streak.
        worker.blankPageCounter = 0;
        // 2026-12-02: Rush Mode progress clock — a non-blank screenshot means the
        // page actually rendered (the await-render fix cured the blank canvas).
        // Stamp _lastNonBlankPageAt (resets the "page blank" Rush trigger) + bump
        // the Rush watch-window non-blank load counter (5 of these after an action
        // = progress → exits Rush Mode). A "load after an action" is approximated
        // as any non-blank capture (the capture loop only fires after a vision
        // step that clicked/navigated, so a non-blank here = a rendered post-action
        // page — exactly the user's "loaded a page 5 times after an action without
        // any being blank" progress signal).
        _lastNonBlankPageAt = Date.now();
        if (_rushModeActive && _rushModeInWatchPhase) _rushModeNonBlankLoads++;
        b64 = shot.toString('base64');
        // Ship every vision-login screenshot to the external dashboard app
        // (automa-dashboard) via POST /api/screenshot. The dashboard client
        // fetches /api/screenshots + renders them. Without this call, no
        // screenshots were ever POSTed, so the dashboard showed none.
        try { getShipper()?.shipScreenshot?.(b64, 'vision_login worker-' + id + ' step-' + step); } catch {}
      } catch {
        log(`[WORKER-${id}] Vision login: screenshot failed at step ${step} — retrying next cycle`, 'WARN', 'parallel');
        return false;
      }

      // Already on the assignments page? (logged in — module cards visible)
      let cards: any[] = [];
      try { cards = await providers.findCollapsedCardsCoordinates(b64) || []; } catch {}
      if (Array.isArray(cards) && cards.length > 0) {
        // Render-gate (2026-11-25): the VLM hallucinates "module cards" on a
        // blank page (bodyLen=1478, no flutter-view) → false "logged in" → the
        // logging_in → browsing_assignments → "No module cards" → logging_in
        // loop. Verify the Flutter app actually mounted before trusting the
        // vision. Cheap presence check (flutter-view + flt-glass-pane) + a
        // body-size threshold that cleanly separates the raw shell (1478B) from
        // a mounted app (4890B+). If not mounted, this was a hallucination —
        // return false so the outer login cycle retries instead of declaring a
        // false logged-in.
        let mounted = false;
        try {
          mounted = await worker.page.evaluate(() => {
            const fv = !!document.querySelector('flutter-view');
            const gp = !!document.querySelector('flt-glass-pane');
            const bodyLen = document.body ? document.body.innerHTML.length : 0;
            return (fv && gp) || bodyLen > 3000;
          });
        } catch {}
        if (mounted) {
          worker.blankPageCounter = 0; // Gap-2 parity: real mount — reset the blank-page escalation.
          log(`[WORKER-${id}] Vision login: assignments page reached (${cards.length} module cards) — logged in`, 'INFO', 'parallel');
          return true;
        }
        // Fall through (2026-11-28): the page is NOT a mounted Flutter app, but
        // it may be a login form (MS email/password) or the MathU landing. The
        // old `return false` here stranded the bot in a hallucination → "Login
        // failed — retrying in 30s" loop for 9840s without EVER trying to click
        // sign-in or type credentials. Fall through to the sign-in / email /
        // password / KMSI checks below; if none match, the existing "no
        // recognizable login state" break at the bottom handles it.
        // Gap-2 parity (2026-11-28): blank-page escalation, mirroring
        // cycle-cycle-manager.ts:1760-1772 + 2122-2128. A worker can oscillate
        // on a blank Flutter page (bodyLen<=3000, no flutter-view) hallucinating
        // module cards for hours without ever escalating. Reload at 2, full
        // self-heal at 5. Reset only on a real mount (above).
        worker.blankPageCounter = (worker.blankPageCounter || 0) + 1;
        const blankN = worker.blankPageCounter;
        log(`[WORKER-${id}] Vision login: VLM saw ${cards.length} cards but Flutter app not mounted (blank page) — hallucination; falling through to sign-in/email/password checks (blank-page streak: ${blankN})`, 'WARN', 'parallel');
        if (blankN >= 2 && worker.page) {
          try { await worker.page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {}); } catch {}
          log(`[WORKER-${id}] Blank-page escalation: reloaded (streak ${blankN})`, 'WARN', 'parallel');
        }
        if (blankN >= 5 && !_loginStagnationHealRunning && Date.now() - _lastLoginStagnationHealTs >= 300000) {
          _loginStagnationHealRunning = true;
          _lastLoginStagnationHealTs = Date.now();
          log(`[WORKER-${id}] Blank-page escalation: ${blankN} streak — triggering 3-Ollama discussion → runtime verdict recovery (else code-patching self-heal) (mirror cycle-cycle-manager.ts:2122)`, 'WARN', 'parallel');
          try { require('./self-heal').pushSelfHealError?.(`blank_page: worker ${id} stuck on blank Flutter page (streak ${blankN}, bodyLen<=3000)`, 'parallel-coordinator'); } catch {}
          // Wire the discussion's runtime verdict into an actionable recovery
          // step (2026-11-29). A blank Flutter page is a runtime/network
          // failure (bundle not mounting — net::ERR_ABORTED), NOT a code bug,
          // so codegen patches cannot fix it. The discussion already diagnoses
          // the right thing ("Restart Worker 2", "Clear cache and restart",
          // "close BrowserContext", "rotate proxy") but the verdict was only
          // logged. Now: if the discussion reaches quorum on a RUNTIME fix,
          // execute it directly (restart BrowserContext / hard-reload / rotate
          // proxy) via _executeRuntimeRecovery and SKIP code-patching. Only
          // fall back to performSelfHeal when no runtime verdict was reached.
          const runCodeHeal = () => {
            try {
              const selfHealMod = require('./self-heal');
              const fullHeal = selfHealMod.performSelfHeal;
              if (typeof fullHeal === 'function') {
                Promise.resolve(fullHeal.call(selfHealMod, { skipRuntimeHeal: true, autoApply: true }))
                  .catch((e: any) => log(`[PARALLEL] Blank-page self-heal error: ${e?.message || e}`, 'ERROR', 'parallel'))
                  .finally(() => { _loginStagnationHealRunning = false; });
              } else { _loginStagnationHealRunning = false; }
            } catch (e: any) { _loginStagnationHealRunning = false; }
          };
          try {
            const discussion = require('./self-heal-ollama-discussion');
            if (discussion?.runOllamaDiscussion) {
              discussion.runOllamaDiscussion({ problem: `Worker ${id} is stuck on a blank Flutter page (streak ${blankN}) — the bundle isn't mounting (net::ERR_ABORTED?). Identify the root cause and propose ONE concrete runtime action (restart worker / reload page / rotate proxy).` })
                .then(async (v: any) => {
                  try { require('./self-heal').pushSelfHealError?.(`blank_page_discussion: ${v?.summary}`, 'parallel-coordinator'); } catch {}
                  if (v && v.quorum && typeof v.proposedFix === 'string' && v.proposedFix) {
                    try {
                      const recovered = await this._executeRuntimeRecovery(worker, id, v.proposedFix);
                      if (recovered && recovered.ok) {
                        log(`[WORKER-${id}] Runtime verdict EXECUTED (${recovered.action}) — skipping code-patching self-heal. fix="${String(v.proposedFix).slice(0, 120)}" conf=${v.confidence}`, 'INFO', 'parallel');
                        try { require('./self-heal').pushSelfHealError?.(`blank_page_recovered: runtime verdict (${recovered.action}) executed for worker ${id}`, 'parallel-coordinator'); } catch {}
                        _loginStagnationHealRunning = false;
                        return;
                      }
                      if (recovered && (recovered.action === 'cooldown' || recovered.action === 'recovery-cap')) {
                        // The verdict is actionable (rotate/restart) but the circuit breaker
                        // rate-limited it. Don't claim a recovery + don't fall through to
                        // code-patching (a blank Flutter page is a runtime/network failure,
                        // not a code bug) — just wait for the cooldown/backoff.
                        log(`[WORKER-${id}] Runtime verdict rate-limited (${recovered.action}) — waiting for the cooldown/backoff; no code-patching self-heal. fix="${String(v.proposedFix).slice(0, 120)}"`, 'INFO', 'parallel');
                        _loginStagnationHealRunning = false;
                        return;
                      }
                      log(`[WORKER-${id}] Runtime verdict not actionable (fix="${String(v.proposedFix).slice(0, 120)}") — falling back to code-patching self-heal`, 'WARN', 'parallel');
                    } catch (recErr: any) {
                      log(`[WORKER-${id}] Runtime verdict execution failed: ${recErr?.message || recErr} — falling back to code-patching self-heal`, 'WARN', 'parallel');
                    }
                  } else if (v && v.quorum) {
                    log(`[WORKER-${id}] Discussion reached quorum but proposed no runtime action — falling back to code-patching self-heal`, 'DEBUG', 'parallel');
                  } else {
                    log(`[WORKER-${id}] Discussion did not reach quorum — falling back to code-patching self-heal`, 'DEBUG', 'parallel');
                  }
                  runCodeHeal();
                })
                .catch((e: any) => { log(`[WORKER-${id}] Discussion error — falling back to code-patching self-heal: ${e?.message || e}`, 'WARN', 'parallel'); runCodeHeal(); });
            } else {
              runCodeHeal();
            }
          } catch (e: any) {
            log(`[WORKER-${id}] Discussion module unavailable — falling back to code-patching self-heal: ${e?.message || e}`, 'WARN', 'parallel');
            runCodeHeal();
          }
        }
      }

      // MathU landing: "Sign in with Microsoft" button.
      // The click triggers an OAuth redirect OFF the Flutter SPA to
      // login.microsoftonline.com (different origin), so a URL change is the
      // reliable signal the click registered. The old 3s flat sleep was too short
      // for the slow-proxy redirect, so the next screenshot still showed the
      // button and the bot spam-clicked every ~15s without ever advancing.
      try {
        const signIn = await providers.findSignInButtonCoordinates(b64);
        if (signIn && typeof signIn.x === 'number' && typeof signIn.y === 'number') {
          const urlBefore = worker.page.url();
          // After 2 vision clicks that did not advance, fall back to a DOM
          // text-selector click — if the button is a real <a>/<button> (not a
          // canvas pixel), this fires the nav handler reliably. If it is a Flutter
          // canvas widget, this throws silently and we retry vision coords.
          if (signInAttempts >= 2) {
            // After 2 vision clicks that did not advance, also try a DOM
            // text-selector click — if the button is a real <a>/<button> (not a
            // canvas pixel), this fires the nav handler reliably.
            let domOk = false;
            try { await worker.page.click('text=/Sign in with Microsoft/i', { timeout: 5000 }); domOk = true; }
            catch { domOk = false; }
            log(`[WORKER-${id}] Vision login: DOM sign-in click ${domOk ? 'succeeded' : 'failed'} (vision coords were not advancing)`, 'INFO', 'parallel');
          }
          // ALWAYS multi-click the sign-in button: the vision Y varies +/-0.1
          // across attempts (clicks logged at 320/400/440 for a button near
          // viewport center ~400 on a 1280x800 context), so a single click at
          // the vision coords often misses the Flutter canvas button. Click the
          // vision Y + the viewport center +/- a strip; the OAuth redirect
          // starts on the first hit, later clicks land on the redirecting page
          // (harmless). mouse.click + touchscreen.tap cover both pointer +
          // touch gesture paths.
          try {
            const vp = await worker.page.evaluate(() => ({ w: window.innerWidth || 1440, h: window.innerHeight || 900 })).catch(() => ({ w: 1440, h: 900 }));
            const cx = Math.round(signIn.x * vp.w), cy = Math.round(signIn.y * vp.h);
            const mid = Math.round(vp.h / 2);
            const ys = [cy, mid, mid - 40, mid + 40];
            log(`[WORKER-${id}] Vision login: clicking "Sign in with Microsoft" at x=${cx} ys=[${ys.join(',')}] (vision ${cy} + center strip)`, 'INFO', 'parallel');
            for (const py of ys) {
              await _jitter(300, 0.4);
              await worker.page.mouse.click(cx, py).catch(() => {});
              await worker.page.touchscreen.tap(cx, py).catch(() => {});
              await this._sleep(250);
            }
          } catch {}
          signInAttempts++;
          // Poll for the OAuth redirect (URL change) for up to 15s — slow proxy.
          let navigated = false;
          for (let w = 0; w < 15; w++) {
            await this._sleep(1000);
            try { if (worker.page.url() !== urlBefore) { navigated = true; break; } } catch {}
          }
          if (navigated) {
            log(`[WORKER-${id}] Vision login: sign-in redirected to ${worker.page.url()}`, 'INFO', 'parallel');
            signInAttempts = 0;
          } else {
            log(`[WORKER-${id}] Vision login: sign-in click did not navigate (attempt ${signInAttempts})`, 'WARN', 'parallel');
            if (signInAttempts >= 4) {
              // RECOVERY (2026-11-29): the old code just `return false` here → the
              // worker loop re-entered _visionLogin on the SAME stuck page → an
              // infinite blank-page loop (your log's "Blank-page escalation: streak 34"
              // — the sign-in click never triggered the OAuth redirect, the page stayed
              // on the login screen, every screenshot was blank, self-heal fired at 18
              // blanks but had no fix action for "sign-in stuck"). Instead, relaunch
              // the worker's browser context: close page+context (clears the corrupted
              // auth/session state + cookies blocking the OAuth redirect), recreate a
              // fresh context+page (mirrors _createWorker: 1280x800 viewport, the
              // fingerprint/pdf.js-mitigation spoof init script, default timeouts),
              // re-navigate to APP_URL, reset signInAttempts, and retry. Capped at 2
              // relaunches per _visionLogin call so a genuinely-broken sign-in still
              // falls through to the worker loop + supervisor after exhausting recovery.
              if (signInRelaunches < 2) {
                signInRelaunches++;
                log(`[WORKER-${id}] Vision login: sign-in stuck after ${signInAttempts} attempts — relaunching worker context ${signInRelaunches}/2 (clears auth/session/cookies → fresh Flutter load)`, 'WARN', 'parallel');
                try {
                  try { await worker.page?.close?.().catch(() => {}); } catch {}
                  try { await worker.context?.close?.().catch(() => {}); } catch {}
                  const context = await this.browser.newContext({
                    viewport: { width: 1280, height: 800 },
                    userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                  });
                  const page = await context.newPage();
                  // Fingerprint/pdf.js-mitigation spoof init script — without it
                  // headless Chromium advertises the Chrome PDF Plugin, the site
                  // skips pdf.js, and the Flutter app throws "pdfjsLib is not
                  // defined" before the <canvas> is created (the blank-page loop).
                  try { const spoof = this.browserManager?.getFingerprintSpoofScript?.(); if (spoof) await page.addInitScript(spoof); } catch {}
                  page.setDefaultTimeout(30000);
                  page.setDefaultNavigationTimeout(120000);
                  worker.context = context;
                  worker.page = page;
                  await page.goto(cfg.APP_URL, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
                } catch (relaunchErr: any) {
                  log(`[WORKER-${id}] Vision login: context relaunch failed: ${relaunchErr?.message || relaunchErr}`, 'ERROR', 'parallel');
                }
                signInAttempts = 0;
                continue;
              }
              log(`[WORKER-${id}] Vision login: sign-in stuck after ${signInAttempts} attempts + ${signInRelaunches} context relaunches — handing back to worker loop`, 'WARN', 'parallel');
              try { require('./self-heal').pushSelfHealError?.(`sign_in_stuck: worker ${id} — OAuth redirect did not fire after ${signInAttempts} clicks + ${signInRelaunches} context relaunches (blank-page root cause)`, 'parallel-coordinator'); } catch {}
              return false;
            }
          }
          continue;
        }
      } catch {}

      // MS email field — type the configured email
      if (email) {
        try {
          const ef = await providers.findElementCoordinates(b64, 'the email input field');
          if (ef && typeof ef.x === 'number' && typeof ef.y === 'number') {
            signInAttempts = 0; // advanced past the sign-in step
            await this._visionClick(worker, id, ef, 'email field');
            await _jitter(250, 0.4);
            await worker.page.keyboard.type(email).catch((e: any) => log(`[WORKER-${id}] Vision login: email keyboard.type failed: ${e?.message || e}`, 'WARN', 'parallel'));
            await worker.page.keyboard.press('Enter').catch((e: any) => log(`[WORKER-${id}] Vision login: email Enter failed: ${e?.message || e}`, 'WARN', 'parallel'));
            log(`[WORKER-${id}] Vision login: typed email + pressed Enter`, 'INFO', 'parallel');
            await this._sleep(5000);
            continue;
          }
        } catch {}
      }

      // MS password field — type the configured password
      if (password) {
        try {
          const pf = await providers.findElementCoordinates(b64, 'the password input field');
          if (pf && typeof pf.x === 'number' && typeof pf.y === 'number') {
            signInAttempts = 0; // advanced past the sign-in step
            await this._visionClick(worker, id, pf, 'password field');
            await _jitter(250, 0.4);
            await worker.page.keyboard.type(password).catch((e: any) => log(`[WORKER-${id}] Vision login: password keyboard.type failed: ${e?.message || e}`, 'WARN', 'parallel'));
            await worker.page.keyboard.press('Enter').catch((e: any) => log(`[WORKER-${id}] Vision login: password Enter failed: ${e?.message || e}`, 'WARN', 'parallel'));
            log(`[WORKER-${id}] Vision login: typed password + pressed Enter`, 'INFO', 'parallel');
            await this._sleep(7000);
            continue;
          }
        } catch {}
      }

      // KMSI "Stay signed in?" — click "Yes"
      try {
        const kmsi = await providers.findElementCoordinates(b64, 'the "Yes" button on the "Stay signed in" page');
        if (kmsi && typeof kmsi.x === 'number' && typeof kmsi.y === 'number') {
          await this._visionClick(worker, id, kmsi, 'KMSI "Yes"');
          log(`[WORKER-${id}] Vision login: clicked KMSI "Yes"`, 'INFO', 'parallel');
          await this._sleep(3000);
          continue;
        }
      } catch {}

      // No recognizable login state at this step — stop and let the worker loop retry.
      log(`[WORKER-${id}] Vision login: no recognizable login state at step ${step} (not assignments/sign-in/email/password/KMSI) — handing back to worker loop`, 'WARN', 'parallel');
      break;
    }

    // Final check: did we reach the assignments page?
    try {
      await _preScreenshot(worker, worker.id);
      const shot = await worker.page.screenshot({ type: 'jpeg', quality: 80 });
      try { if (shot && shot.length) getShipper()?.shipScreenshot?.(shot.toString('base64'), 'screenshot worker-' + id); } catch {}
      const cards = await providers.findCollapsedCardsCoordinates(shot.toString('base64')) || [];
      if (Array.isArray(cards) && cards.length > 0) {
        log(`[WORKER-${id}] Vision login: assignments page reached on final check`, 'INFO', 'parallel');
        return true;
      }
    } catch {}
    return false;
  }

  /**
   * Click a vision-returned coordinate (percentages 0-1) by converting to pixels via the
   * real viewport size, then dispatching a mouse click. Centralizes the pattern already
   * used inline by _findAndClickModuleViaVision. Failures are non-fatal — the caller's
   * loop re-screenshots and retries.
   */
  private async _visionClick(worker: WorkerState, id: number, coords: any, label: string): Promise<void> {
    const log = getLog();
    try {
      const vp = await worker.page.evaluate(() => ({ w: window.innerWidth || 1440, h: window.innerHeight || 900 })).catch(() => ({ w: 1440, h: 900 }));
      const px = Math.round(coords.x * vp.w), py = Math.round(coords.y * vp.h);
      log(`[WORKER-${id}] Vision login: clicking ${label} at (${px}, ${py})`, 'INFO', 'parallel');
      await _jitter(300, 0.4);
      await worker.page.mouse.click(px, py).catch(() => {});
      // Also dispatch a touch tap — Flutter web GestureDetector sometimes responds
      // to pointer/touch events when mouse.click does not register on the canvas host.
      await worker.page.touchscreen.tap(px, py).catch(() => {});
    } catch {}
  }

  /** Navigate as before, with optional passive timing and outcome metadata. */
  private async _navigateAssignments(worker: WorkerState, isReturn: boolean): Promise<any> {
    const log = getLog();
    const diag = worker.authNetDiag;
    diag?.begin(isReturn ? 'assignments_return_load' : 'assignments_load');
    try {
      const result = await worker.page.goto(getCONFIG().APP_URL + '/assignments', { waitUntil: 'load', timeout: 120000 });

      // VISION NAVIGATION VERIFICATION: confirm the page actually rendered the
      // assignments view (module cards visible), not a login redirect / blank / error.
      // The bot relies on AI vision — the Flutter SPA's URL may not change between pages
      // (providers-prompts.ts:207), so a successful goto + "On assignments page" log is
      // NOT proof. Guarded: tests inject no providers, so the legacy goto-only behavior
      // is preserved (authnet asserts _navigateAssignments returns {ok:true}, outcome
      // 'completed'; combined-privacy asserts the 'assignments_load' diag marker).
      const providers = _deps.providers;
      if (providers && typeof providers.findCollapsedCardsCoordinates === 'function') {
        try {
          await _preScreenshot(worker, worker.id);
          const shot = await worker.page.screenshot({ type: 'jpeg', quality: 80 }).catch(() => Buffer.from(''));
          try { if (shot && shot.length) getShipper()?.shipScreenshot?.(shot.toString('base64'), 'screenshot worker-' + id); } catch {}
          const b64 = shot.toString('base64');
          const cards = await providers.findCollapsedCardsCoordinates(b64).catch(() => []);
          if (Array.isArray(cards) && cards.length > 0) {
            log(`[WORKER-${worker.id}] Vision nav: assignments page confirmed (${cards.length} module cards)`, 'INFO', 'parallel');
          } else {
            // No module cards — could be a login redirect (session expired) or blank.
            // Probe for a sign-in button to distinguish; if present, the session expired
            // and the next _ensureLoggedIn cycle (vision) will re-drive login.
            let signIn: any = null;
            if (typeof providers.findSignInButtonCoordinates === 'function') {
              signIn = await providers.findSignInButtonCoordinates(b64).catch(() => null);
            }
            if (signIn && typeof signIn.x === 'number') {
              log(`[WORKER-${worker.id}] Vision nav: /assignments did NOT render module cards — "Sign in with Microsoft" button visible (session expired); next login cycle will re-authenticate`, 'WARN', 'parallel');
            } else {
              log(`[WORKER-${worker.id}] Vision nav: /assignments did NOT render module cards and no sign-in button — page may be blank/loading; downstream module-finder will retry`, 'WARN', 'parallel');
            }
          }
        } catch (e: any) {
          log(`[WORKER-${worker.id}] Vision nav check error: ${e && e.message ? e.message : 'unknown'} — continuing`, 'WARN', 'parallel');
        }
      }

      diag?.finish('completed');
      return result;
    } catch (err: any) {
      diag?.finish('failed', err);
      throw err;
    }
  }

  /**
   * Claim the next uncompleted module from Turso.
   * Modules are tracked in the `completed_modules` table.
   * Returns the module name + detected type.
   */
  private async _claimNextModule(workerId: number): Promise<{ name: string; type: string } | null> {
    const log = getLog();
    try {
      // Get the list of modules from the assignments page
      // We'll use page.evaluate to extract module card names
      const page = this.workers.get(workerId)?.page;
      if (!page) return null;

      // Get all module cards on the assignments page
      let modules;
      try {
        modules = await page.evaluate(() => {
          const cards = document.querySelectorAll('[class*="card"], [role="listitem"], .module-card');
          const results: Array<{ name: string; completed: boolean; rect: any }> = [];
          cards.forEach((card: any) => {
            const name = card.textContent?.trim().substring(0, 100) || '';
            if (name.length > 5) {
              // Check if this card shows as completed
              const hasCompletedBadge = card.querySelector('[class*="complete"], [class*="done"], .checkmark');
              const rect = card.getBoundingClientRect();
              results.push({
                name,
                completed: !!hasCompletedBadge,
                rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
              });
            }
          });
          return results;
        });
      } catch {
        // Failed inspection does not establish that the page contains no cards.
        // Exception text may contain sensitive URLs or page content.
        log(`[WORKER-${workerId}] Module card inspection failed; page content unknown`, 'WARN', 'parallel');
        try { renderSignals.get(page)?.sample('card-inspection-failed'); } catch {}
        return null;
      }

      if (!modules || modules.length === 0) {
        try { renderSignals.get(page)?.sample('cards-empty'); } catch {}
        log(`[WORKER-${workerId}] No module cards found on page`, 'DEBUG', 'parallel');
        return null;
      }

      // Check Turso for which modules are already completed
      const db = _deps.database;
      for (const mod of modules) {
        if (mod.completed) continue; // Skip visually-completed modules

        // Check if already claimed/done in Turso
        let alreadyDone = false;
        if (db && db.isModuleCompleted) {
          try {
            alreadyDone = await db.isModuleCompleted(mod.name);
          } catch {}
        }

        if (!alreadyDone) {
          // Try to claim it atomically
          const claimed = await this._claimModuleInDb(mod.name, workerId);
          if (claimed) {
            // Detect module type from the card text
            const type = this._guessModuleType(mod.name);
            return { name: mod.name, type };
          }
        }
      }

      return null; // All modules are done or claimed
    } catch (err: any) {
      log(`[WORKER-${workerId}] Claim failed`, 'DEBUG', 'parallel');
      return null;
    }
  }

  /**
   * Guess the module type from the card name.
   */
  private _guessModuleType(name: string): string {
    const lower = name.toLowerCase();
    if (lower.includes('video') || lower.includes('watch')) return 'video';
    if (lower.includes('memo') || lower.includes('write') || lower.includes('essay')) return 'memo';
    if (lower.includes('exercise') || lower.includes('practice') || lower.includes('question')) return 'exercise';
    if (lower.includes('assessment') || lower.includes('test') || lower.includes('exam')) return 'assessment';
    return 'unknown';
  }

  /**
   * Atomically claim a module in the database.
   */
  private async _claimModuleInDb(moduleName: string, workerId: number): Promise<boolean> {
    const db = _deps.database;
    if (!db || !db.db) return true; // If no DB, just claim it

    try {
      // Use a simple approach: check if already in completed_modules, if not, add it
      const existing = db.db.prepare('SELECT 1 FROM completed_modules WHERE name = ?').get(moduleName);
      if (existing) return false; // Already claimed or done

      // Mark as in-progress (we'll update completion time when done)
      db.db.prepare('INSERT OR IGNORE INTO completed_modules (name, completed_at, attempts) VALUES (?, 0, 1)').run(moduleName);
      return true;
    } catch {
      return true; // If DB fails, claim it anyway
    }
  }

  /**
   * Find and click a module card on the assignments page.
   */
  /**
   * Find and click a module card using AI VISION — the primary path. Screenshots the
   * assignments page and asks the VLM (via providers.findCollapsedCardsCoordinates, a
   * MathU-specific vision function that returns module-card coordinates as viewport
   * percentages) to locate module cards, then clicks the first. Returns false when vision
   * providers are unavailable or the VLM sees no cards, so the DOM finder
   * (_findAndClickModuleCard) can fall back. No DOM/Semantics/canvas assumptions — the
   * VLM sees the rendered pixels.
   *
   * NOTE: the VLM selects which card to open (it cannot match text by name), so the
   * Turso claim name is best-effort here; a follow-up could have the VLM return the
   * opened module's title so Turso records the right completion.
   */
  private async _findAndClickModuleViaVision(worker: WorkerState, _moduleName: string, id: number): Promise<boolean> {
    const log = getLog();
    const providers = _deps.providers;
    if (!providers || typeof providers.findCollapsedCardsCoordinates !== 'function') return false;
    try {
      await _preScreenshot(worker, worker.id);
      const screenshot = await worker.page.screenshot({ type: 'jpeg', quality: 80 }).catch(() => Buffer.from(''));
      try { if (screenshot && screenshot.length) getShipper()?.shipScreenshot?.(screenshot.toString('base64'), 'screenshot worker-' + id); } catch {}
      const base64 = screenshot.toString('base64');
      const cards = await providers.findCollapsedCardsCoordinates(base64).catch(() => []);
      if (!Array.isArray(cards) || cards.length === 0) {
        log(`[WORKER-${id}] Vision: no module cards detected by VLM`, 'DEBUG', 'parallel');
        return false;
      }
      const c = cards[0];
      const vx = typeof c?.x === 'number' ? c.x : 0.5;
      const vy = typeof c?.y === 'number' ? c.y : 0.5;
      const vp = await worker.page.evaluate(() => ({ w: window.innerWidth || 1440, h: window.innerHeight || 900 })).catch(() => ({ w: 1440, h: 900 }));
      const px = Math.round(vx * vp.w);
      const py = Math.round(vy * vp.h);
      log(`[WORKER-${id}] Vision: clicking module card at (${px}, ${py}) [viewport ${Math.round(vx * 100)}%, ${Math.round(vy * 100)}%]`, 'INFO', 'parallel');
      await _jitter(300, 0.4);
      await worker.page.mouse.click(px, py).catch(() => {});
      // Also dispatch a touch tap — Flutter web GestureDetector sometimes responds
      // to pointer/touch events when mouse.click does not register on the canvas host.
      await worker.page.touchscreen.tap(px, py).catch(() => {});
      await this._sleep(3000); // Wait for navigation/expand
      return true;
    } catch {
      log(`[WORKER-${id}] Vision module-finder failed`, 'ERROR', 'parallel');
      return false;
    }
  }

  /**
   * Find and click a module card by matching text — the DOM FALLBACK when vision is
   * unavailable. Queries [class*="card"], [role="listitem"], .module-card and clicks the
   * card whose text contains the module name.
   */
  private async _findAndClickModuleCard(page: any, moduleName: string, workerId: number): Promise<boolean> {
    const log = getLog();
    try {
      // Find the card with matching text
      const card = await page.evaluate((name: string) => {
        const cards = document.querySelectorAll('[class*="card"], [role="listitem"], .module-card');
        for (const card of cards) {
          const text = card.textContent?.trim() || '';
          if (text.includes(name.substring(0, 30))) {
            const rect = card.getBoundingClientRect();
            return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2, found: true };
          }
        }
        return { found: false };
      }, moduleName);

      if (!card.found) {
        log(`[WORKER-${workerId}] Card not found on page`, 'WARN', 'parallel');
        return false;
      }

      log(`[WORKER-${workerId}] Clicking module card at (${Math.round(card.x)}, ${Math.round(card.y)})`, 'INFO', 'parallel');
      await page.mouse.click(card.x, card.y);
      await this._sleep(3000); // Wait for navigation
      return true;
    } catch (err: any) {
      log(`[WORKER-${workerId}] Click card failed`, 'ERROR', 'parallel');
      return false;
    }
  }

  /**
   * Detect the type of module the worker is now in.
   */
  private async _detectModuleType(page: any, workerId: number): Promise<string> {
    const log = getLog();
    try {
      const type = await page.evaluate(() => {
        // Check for video player
        const video = document.querySelector('video, iframe[src*="youtube"], iframe[src*="vimeo"], [class*="video-player"]');
        if (video) return 'video';

        // Check for memo/text input
        const textarea = document.querySelector('textarea, [contenteditable="true"]');
        const memoKeywords = ['memo', 'essay', 'write', 'describe', 'explain'];
        const bodyText = document.body.innerText.toLowerCase();
        if (textarea && memoKeywords.some(k => bodyText.includes(k))) return 'memo';

        // Check for question/exercise
        const question = document.querySelector('[class*="question"], [class*="answer"], [role="radiogroup"], [role="listbox"]');
        if (question) return 'exercise';

        // Check for assessment/test
        if (bodyText.includes('assessment') || bodyText.includes('test') || bodyText.includes('exam')) return 'assessment';

        return 'unknown';
      });

      return type;
    } catch {
      return 'unknown';
    }
  }

  /**
   * Complete a module based on its type.
   */
  private async _completeModule(worker: WorkerState, type: string, id: number): Promise<boolean> {
    const log = getLog();
    log(`[WORKER-${id}] Completing module (type: ${type})...`, 'INFO', 'parallel');

    switch (type) {
      case 'video':
        return await this._completeVideoModule(worker, id);
      case 'memo':
        return await this._completeMemoModule(worker, id);
      case 'exercise':
      case 'assessment':
        return await this._completeExerciseModule(worker, id);
      default:
        // Unknown type — use the AI tribunal to figure it out
        return await this._completeWithAI(worker, id);
    }
  }

  /**
   * Complete a video module — wait 2m59s (179s), then click Next/Done.
   */
  private async _completeVideoModule(worker: WorkerState, id: number): Promise<boolean> {
    const log = getLog();
    log(`[WORKER-${id}] Video module — waiting 2m59s for video to play...`, 'INFO', 'parallel');

    // Wait for the video to play (MathU requires 2m59s = 179s)
    // We poll every 10s to check if the video is still playing
    const videoDuration = 179; // 2m59s in seconds
    const pollInterval = 10; // seconds
    let elapsed = 0;

    while (elapsed < videoDuration) {
      // Check if video is still playing
      try {
        const stillPlaying = await worker.page.evaluate(() => {
          const video = document.querySelector('video');
          if (!video) return false;
          return !video.paused && !video.ended;
        }).catch(() => false);

        if (!stillPlaying && elapsed > 30) {
          // Video might have ended early or not started
          log(`[WORKER-${id}] Video not playing at ${elapsed}s — checking if ended`, 'DEBUG', 'parallel');
          break;
        }
      } catch {}

      await this._sleep(pollInterval * 1000);
      elapsed += pollInterval;
      if (elapsed % 30 === 0) {
        log(`[WORKER-${id}] Video watching: ${elapsed}s / ${videoDuration}s`, 'INFO', 'parallel');
      }
    }

    // Try to click "Next", "Done", "Continue", or "Complete"
    const clicked = await this._clickCompletionButton(worker.page, id);
    if (clicked) {
      log(`[WORKER-${id}] ✅ Video module completed — clicked Next/Done`, 'INFO', 'parallel');
      return true;
    }

    log(`[WORKER-${id}] Video module — no completion button found`, 'WARN', 'parallel');
    return false;
  }

  /**
   * Complete a memo module — extract the prompt, use AI to generate the memo, type it, submit.
   */
  private async _completeMemoModule(worker: WorkerState, id: number): Promise<boolean> {
    const log = getLog();
    log(`[WORKER-${id}] Memo module — extracting prompt...`, 'INFO', 'parallel');

    // Extract the memo prompt
    const prompt = await worker.page.evaluate(() => {
      return document.body.innerText.substring(0, 2000);
    }).catch(() => '');

    log(`[WORKER-${id}] Memo prompt extracted`, 'INFO', 'parallel');

    // Use the AI tribunal to generate the memo
    await _preScreenshot(worker, worker.id);
    const screenshot = await worker.page.screenshot({ type: 'jpeg', quality: 80 }).catch(() => Buffer.from(''));
    try { if (screenshot && screenshot.length) getShipper()?.shipScreenshot?.(screenshot.toString('base64'), 'screenshot worker-' + id); } catch {}
    const base64 = screenshot.toString('base64');

    const providers = _deps.providers;
    if (!providers) {
      log(`[WORKER-${id}] No AI providers — cannot generate memo`, 'ERROR', 'parallel');
      return false;
    }

    // Ask the AI to generate a memo response
    const aiResult = await providers.determineNextAction(base64, { type: 'memo', prompt }).catch(() => null);
    if (!aiResult || !aiResult.text) {
      log(`[WORKER-${id}] AI failed to generate memo`, 'WARN', 'parallel');
      return false;
    }

    // Type the memo into the textarea
    const typed = await worker.page.evaluate((text: string) => {
      const textarea = document.querySelector('textarea, [contenteditable="true"]') as any;
      if (textarea) {
        if (textarea.tagName === 'TEXTAREA') {
          textarea.value = text;
          textarea.dispatchEvent(new Event('input', { bubbles: true }));
        } else {
          textarea.textContent = text;
          textarea.dispatchEvent(new Event('input', { bubbles: true }));
        }
        return true;
      }
      return false;
    }, aiResult.text).catch(() => false);

    if (!typed) {
      log(`[WORKER-${id}] Could not find textarea to type memo`, 'WARN', 'parallel');
      return false;
    }

    // Click submit
    await this._sleep(2000);
    const submitted = await this._clickCompletionButton(worker.page, id);
    if (submitted) {
      log(`[WORKER-${id}] ✅ Memo submitted`, 'INFO', 'parallel');
      return true;
    }

    return false;
  }

  /**
   * Complete an exercise/assessment module — answer questions until score screen.
   */
  private async _completeExerciseModule(worker: WorkerState, id: number): Promise<boolean> {
    const log = getLog();
    log(`[WORKER-${id}] Exercise module — answering questions...`, 'INFO', 'parallel');

    let questionsAnswered = 0;
    const maxQuestions = 50; // Safety limit

    while (questionsAnswered < maxQuestions) {
      // Take a screenshot
      await _preScreenshot(worker, worker.id);
      const screenshot = await worker.page.screenshot({ type: 'jpeg', quality: 80 }).catch(() => Buffer.from(''));
      try { if (screenshot && screenshot.length) getShipper()?.shipScreenshot?.(screenshot.toString('base64'), 'screenshot worker-' + id); } catch {}
      const base64 = screenshot.toString('base64');

      // Check if we're on the score screen (exercise complete)
      const onScoreScreen = await worker.page.evaluate(() => {
        const text = document.body.innerText.toLowerCase();
        return text.includes('score') || text.includes('complete') || text.includes('results') || text.includes('well done');
      }).catch(() => false);

      if (onScoreScreen) {
        log(`[WORKER-${id}] ✅ Score screen reached — exercise complete (${questionsAnswered} questions answered)`, 'INFO', 'parallel');
        return true;
      }

      // Send to AI tribunal for answer
      const providers = _deps.providers;
      if (!providers) {
        log(`[WORKER-${id}] No AI providers — cannot answer questions`, 'ERROR', 'parallel');
        return false;
      }

      // Gap-3 parity (2026-11-28): economy quotas — when economy mode is active,
      // halve the tribunal cadence (mirror cycle-cycle-manager.ts:2629-2631, which
      // only logs; this additionally skips every other call to actually save spend).
      try {
        if (_deps.economyQuotaRations?.isEconomyMode?.() && questionsAnswered % 2 === 1) {
          log(`[WORKER-${id}] Economy mode — skipping tribunal call this iteration`, 'INFO', 'parallel');
          await this._sleep(3000);
          continue;
        }
      } catch {}
      const aiResult = await providers.determineNextAction(base64, { type: 'exercise' }).catch(() => null);
      if (!aiResult) {
        log(`[WORKER-${id}] AI returned no answer — retrying`, 'WARN', 'parallel');
        await this._sleep(5000);
        continue;
      }
      // Gap-2 parity (2026-11-28): record captcha appearances (mirror
      // cycle-cycle-manager.ts:4370). The AI tribunal sets currentState='captcha'
      // when it sees a captcha challenge; the loop guard tracks the rate + cools
      // down (30min) after CAPTCHA_LOOP_CYCLE_LIMIT=5 / HOUR_LIMIT=10.
      if (aiResult?.currentState === 'captcha') {
        try { _deps.authCaptchaLoopGuard?.recordCaptcha?.(); } catch {}
      }

      // Execute the answer (click, type, etc.) — but if the captcha loop guard is
      // in cooldown, wait instead of acting (mirror CMM:2265-2269).
      try {
        if (_deps.authCaptchaLoopGuard?.isCaptchaLooping?.()) {
          const cd = _deps.authCaptchaLoopGuard.getCaptchaCooldownRemaining?.() || 1800000;
          log(`[WORKER-${id}] Captcha loop cooldown — waiting ${Math.min(cd, 60000)}ms`, 'WARN', 'parallel');
          await this._sleep(Math.min(cd, 60000));
          continue;
        }
      } catch {}
      const actionExecutor = _deps.actionExecutor;
      if (actionExecutor && typeof actionExecutor.executeAction === 'function') {
        await actionExecutor.executeAction(worker.page, aiResult).catch(() => {});
      }

      questionsAnswered++;
      // Gap-9 parity (2026-11-28): record per-question progress (mirror CMM:3906).
      try { _deps.progressTracker?.trackProgress?.({ action: 'question_answered', state: aiResult?.currentState, timestamp: new Date().toISOString(), questionsCompleted: worker.modulesCompleted }); } catch {}
      log(`[WORKER-${id}] Answered question ${questionsAnswered}`, 'INFO', 'parallel');
      await this._sleep(3000); // Wait for next question to load
    }

    log(`[WORKER-${id}] Reached max questions (${maxQuestions}) — assuming complete`, 'WARN', 'parallel');
    return true;
  }

  /**
   * Complete an unknown module type using the AI tribunal (fallback).
   */
  private async _completeWithAI(worker: WorkerState, id: number): Promise<boolean> {
    const log = getLog();
    log(`[WORKER-${id}] Unknown module type — using AI tribunal...`, 'INFO', 'parallel');

    // Take screenshots and let AI decide what to do for up to 20 actions
    for (let i = 0; i < 20; i++) {
      await _preScreenshot(worker, worker.id);
      const screenshot = await worker.page.screenshot({ type: 'jpeg', quality: 80 }).catch(() => Buffer.from(''));
      try { if (screenshot && screenshot.length) getShipper()?.shipScreenshot?.(screenshot.toString('base64'), 'screenshot worker-' + id); } catch {}
      const base64 = screenshot.toString('base64');

      const providers = _deps.providers;
      if (!providers) return false;

      // Gap-3 parity (2026-11-28): economy quotas — halve tribunal cadence when active.
      try {
        if (_deps.economyQuotaRations?.isEconomyMode?.() && i % 2 === 1) {
          log(`[WORKER-${id}] Economy mode — skipping tribunal call this iteration`, 'INFO', 'parallel');
          await this._sleep(3000);
          continue;
        }
      } catch {}
      const aiResult = await providers.determineNextAction(base64, { type: 'unknown' }).catch(() => null);
      if (!aiResult) {
        await this._sleep(5000);
        continue;
      }
      // Gap-2 parity (2026-11-28): record captcha + cool down if looping.
      if (aiResult?.currentState === 'captcha') {
        try { _deps.authCaptchaLoopGuard?.recordCaptcha?.(); } catch {}
      }
      try {
        if (_deps.authCaptchaLoopGuard?.isCaptchaLooping?.()) {
          const cd = _deps.authCaptchaLoopGuard.getCaptchaCooldownRemaining?.() || 1800000;
          log(`[WORKER-${id}] Captcha loop cooldown — waiting ${Math.min(cd, 60000)}ms`, 'WARN', 'parallel');
          await this._sleep(Math.min(cd, 60000));
          continue;
        }
      } catch {}

      // If AI says "wait" or "done", we might be finished
      if (aiResult.actionType === 'wait' && aiResult.currentState === 'score_screen') {
        log(`[WORKER-${id}] ✅ Score screen detected — module complete`, 'INFO', 'parallel');
        // Gap-9 parity: record the completion.
        try { _deps.progressTracker?.trackProgress?.({ action: 'module_complete', state: 'score_screen', timestamp: new Date().toISOString(), questionsCompleted: worker.modulesCompleted }); } catch {}
        return true;
      }

      // Execute the action
      const actionExecutor = _deps.actionExecutor;
      if (actionExecutor && typeof actionExecutor.executeAction === 'function') {
        await actionExecutor.executeAction(worker.page, aiResult).catch(() => {});
      }
      // Gap-9 parity: record per-action progress.
      try { _deps.progressTracker?.trackProgress?.({ action: 'ai_action', state: aiResult?.currentState, timestamp: new Date().toISOString(), questionsCompleted: worker.modulesCompleted }); } catch {}

      await this._sleep(3000);
    }

    return false;
  }

  /**
   * Click a completion button (Next, Done, Continue, Complete, Submit).
   */
  private async _clickCompletionButton(page: any, workerId: number): Promise<boolean> {
    try {
      const result = await page.evaluate(() => {
        const buttons = document.querySelectorAll('button, [role="button"], a');
        const completionTexts = ['next', 'done', 'continue', 'complete', 'submit', 'finish'];
        for (const btn of buttons) {
          const text = btn.textContent?.trim().toLowerCase() || '';
          if (completionTexts.some(t => text.includes(t))) {
            const rect = btn.getBoundingClientRect();
            if (rect.width > 0 && rect.height > 0) {
              return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2, found: true };
            }
          }
        }
        return { found: false };
      });

      if (result.found) {
        await page.mouse.click(result.x, result.y);
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  /**
   * Wait for Flutter to finish rendering — CanvasKit (<canvas>) OR the HTML
   * renderer (<flutter-view>/<flt-glass-pane>). The MathU app uses the HTML
   * renderer, so a canvas-only check always fails (root cause of absent=60).
   */
  private async _waitForFlutterRender(page: any, workerId: number, maxWaitMs: number = 60000): Promise<boolean> {
    const log = getLog();
    const startTime = Date.now();
    const diagnostic = process.env.MATHU_RENDER_DIAGNOSTICS === '1';
    const polls = { absent: 0, zero: 0, errors: 0, cardsMax: 0, htmlRendered: 0 };
    const reportPolls = () => {
      if (diagnostic && (renderPollReports.get(page) || 0) < 3) {
        renderPollReports.set(page, (renderPollReports.get(page) || 0) + 1);
        try { log(`[WORKER-${workerId}] [render-diag] first-canvas polls absent=${polls.absent} zero=${polls.zero} eval-error=${polls.errors}`, 'DEBUG', 'parallel'); } catch {}
      }
    };

    // HARD cap = 2.5× maxWaitMs (300s for the 120s soft limit). FIX (2026-11-26):
    // the old loop gave up at maxWaitMs + the caller reloaded — but the reload
    // ABORTS the in-flight main.dart.js/CanvasKit download (multi-MB bundle on a
    // slow proxy), so the app NEVER mounted (87× in the logs: flutterBootstrap=
    // true, bodyLen=1478, scripts=8, no flutter-view, 0 mounts in 2000 lines).
    // Each reload restarted the bundle download from zero. Now: at the soft
    // limit, if the bundle is STILL LOADING (a critical resource has
    // responseEnd===0), keep polling up to the hard cap instead of giving up.
    // Only return false (→ caller reloads) when the bundle is NOT loading
    // (finished or failed) AND there's no render signal.
    const _hardCapMs = maxWaitMs * 2.5;
    let _extended = false;
    while (Date.now() - startTime < _hardCapMs) {
      try {
        // Render readiness has THREE independent signals, any of which is sufficient:
        //   (a) a sized Flutter <canvas> (CanvasKit renderer), OR
        //   (b) the Flutter HTML renderer mounted: <flutter-view> + a sized
        //       <flt-glass-pane> with >=1 child (the app's root render surface —
        //       the sign-in button renders inside as a <flt-platform-view>).
        //       The MathU app uses the HTML renderer, NOT CanvasKit — it NEVER
        //       creates a <canvas>, so a canvas-only gate logged "absent=60" on
        //       a fully rendered page (root cause of the blank-screenshot loop,
        //       proven by test-real-page-render-v4.js: screenshot 93.74% non-white
        //       with sign_in_button_0 present, but canvas=false).
        //   (c) module cards as DOM elements — _findAndClickModuleCard queries
        //       [class*="card"], [role="listitem"], .module-card, so an
        //       assignments page that renders modules as DOM must not be blocked.
        // The card path also requires no password input on the page, so a redirected
        // login form (which may have a "card"-classed wrapper) cannot satisfy the gate.
        // No page text, attributes or pixels are read — only element counts and sizes.
        // Legacy string returns ('absent'/'zero'/'nonzero' from test mocks) normalize.
        const result = await page.evaluate(() => {
          const canvas = document.querySelector('canvas');
          const canvasState = !canvas ? 'absent' : (canvas.width > 0 && canvas.height > 0 ? 'nonzero' : 'zero');
          // HTML renderer root: <flutter-view> + <flt-glass-pane> (sized, with content).
          const flutterView = !!document.querySelector('flutter-view');
          const fltGlass = document.querySelector('flt-glass-pane');
          let fltGlassSized = false;
          let fltGlassChildren = 0;
          try {
            if (fltGlass) {
              const r = fltGlass.getBoundingClientRect();
              fltGlassSized = r.width > 0 && r.height > 0;
              fltGlassChildren = fltGlass.childElementCount || 0;
            }
          } catch {}
          let cards = 0, hasPassword = false, hasEmail = false;
          try {
            if (typeof document.querySelectorAll === 'function') {
              cards = document.querySelectorAll('[class*="card"], [role="listitem"], .module-card').length;
              hasPassword = document.querySelectorAll('input[type="password"]').length > 0;
              // Login-form detection (2026-11-28): the MathU Flutter app redirects
              // unauthenticated sessions to Microsoft login (login.microsoftonline).
              // The redirect ABORTS the in-flight Flutter bundle (net::ERR_ABORTED,
              // same-origin flutter-script in the logs) so the app NEVER mounts —
              // but the MS login page is a plain HTML form ready immediately.
              // Treating a login form (password OR email input) as a render signal
              // lets the render wait return true the moment the redirect lands, so
              // the vision steps type credentials instead of polling 120s for a
              // <flutter-view> that will never appear on the login page. This is
              // the root fix for the 9840s "logging_in / 0 modules completed" loop.
              hasEmail = document.querySelectorAll('input[type="email"], input[name="loginfmt"], input[name*="email" i], input[autocomplete*="email" i]').length > 0;
            }
          } catch {}
          return { canvas: canvasState, flutterView, fltGlassPresent: !!fltGlass, fltGlassSized, fltGlassChildren, fltPlatformView: !!document.querySelector('flt-platform-view'), cards, hasPassword, hasEmail };
        });
        const canvasState = (result && typeof result === 'object') ? result.canvas : result;
        const cards = (result && typeof result === 'object' && typeof result.cards === 'number') ? result.cards : 0;
        const hasPassword = (result && typeof result === 'object' && typeof result.hasPassword === 'boolean') ? result.hasPassword : false;
        const hasEmail = (result && typeof result === 'object' && typeof result.hasEmail === 'boolean') ? result.hasEmail : false;
        // htmlRendered = Flutter HTML renderer mounted (<flutter-view> + <flt-glass-pane>
        // present) OR a platform view (the sign-in button's <flt-platform-view>) present.
        // NOTE: flt-glass-pane's getBoundingClientRect + childElementCount are UNRELIABLE
        // (0x0 rect; content lives in shadow DOM / absolutely-positioned platform views),
        // so use PRESENCE, not size/children. Proven by test-real-page-render-v4.js:
        // flutter-view + flt-glass-pane + flt-platform-view + #sign_in_button_0 all
        // present at 12s with a 93.74%-non-white screenshot, but canvas=false forever.
        const htmlRendered = !!(result && typeof result === 'object' && (((result as any).flutterView && (result as any).fltGlassPresent) || (result as any).fltPlatformView));
        if (canvasState === 'absent' && !htmlRendered) polls.absent++;
        else if (canvasState === 'zero' && !htmlRendered) polls.zero++;
        if (htmlRendered) polls.htmlRendered++;
        if (cards > polls.cardsMax) polls.cardsMax = cards;
        if (canvasState === 'nonzero' || htmlRendered || (cards >= 1 && !hasPassword) || hasPassword || hasEmail) {
          reportPolls();
          const sig = canvasState === 'nonzero' ? `canvas=${canvasState}` : (htmlRendered ? 'flt-glass-pane(html-renderer)' : (hasPassword ? 'login-form(password)' : (hasEmail ? 'login-form(email)' : `cards=${cards}`)));
          // 2026-12-02 (blank-page root cause / TOQI "await completion check"):
          // Flutter can BOOTSTRAP (flutterBootstrap=true, flt-glass-pane present)
          // WITHOUT the canvas ever PAINTING (htmlRendered=0, pure-white
          // screenshot — confirmed in the user's live logs: "ready=complete
          // scripts=8 flutterScripts=2 bodyLen=1478 flutterBootstrap=true" then
          // "Pixel blank check ... BLANK"). The old code returned true here on
          // signal-PRESENCE alone → "render readiness unverified" → the caller
          // screenshotted a blank page → VLM saw nothing → login death-loop (the
          // "all screenshots pure white" symptom, streak climbing to 13). GATE
          // the return on the actual PAINT check: await _isPageBlank(page)
          // (cycle-auth-guard pixel-variance, maxStd<3 = blank). Only return true
          // (rendered) if the page is NOT blank. If blank, keep polling — the
          // canvas may paint on the next poll (Flutter bootstrapped, awaiting
          // first paint). This is the "await completion check" the TOQI patch
          // prescribed: the completion check (_isPageBlank) is async
          // (Promise<boolean>); awaiting it (vs the old signal-presence truthy
          // short-circuit) is the fix. Without this, the bot declared "rendered"
          // while the canvas was blank for 1740s+ of uptime.
          // 2026-12-03: a LOGIN FORM (hasPassword/hasEmail) is a plain HTML form
          // that paints immediately — it is NOT a Flutter canvas. The _isPageBlank
          // pixel-variance gate (maxStd<3) below is for the Flutter app + can flag a
          // real MS login page as "blank" if the 12-pixel sample lands on uniform-
          // color regions (the login form's white background). That defeated the
          // login-form short-circuit → _waitForFlutterRender polled 120s → returned
          // false → _visionLogin never ran → workers stuck in logging_in forever
          // (the 4.6h death-loop: Uptime 16680s→17100s, 0 modules completed). When
          // the signal is a login form, SKIP the paint check + return true — the
          // vision steps will screenshot the page + find the email/password fields.
          const _isLoginForm = hasPassword || hasEmail;
          let _painted = true;
          try {
            const _guard = require('./cycle-auth-guard');
            if (_guard && typeof _guard._isPageBlank === 'function' && !_isLoginForm) {
              _painted = !await _guard._isPageBlank(page);
            }
          } catch { /* blank check optional — assume painted (fallback to old behavior) */ }
          if (_painted) {
            log(`[WORKER-${workerId}] Render signal detected (${sig})${_isLoginForm ? ' [login form — paint check skipped]' : ' + paint VERIFIED (not blank)'} after ${Math.round((Date.now() - startTime) / 1000)}s`, 'INFO', 'parallel');
            return true;
          }
          log(`[WORKER-${workerId}] Render signal (${sig}) present but canvas still BLANK — Flutter bootstrapped, awaiting paint (keep polling)`, 'DEBUG', 'parallel');
          // fall through → keep polling until the canvas actually paints
        }
      } catch { polls.errors++; }
      // SOFT-limit extension: at maxWaitMs, if the Flutter bundle is still
      // in-flight, keep waiting up to the hard cap (see comment above). Only
      // break (→ caller reloads) when the bundle is NOT loading. This is the
      // core mounting fix — the reload was aborting the multi-MB bundle.
      if (!_extended && Date.now() - startTime >= maxWaitMs) {
        let _stillLoading = false;
        try {
          _stillLoading = await page.evaluate(() => {
            const _crit = /main\.dart\.js|canvaskit(?:\.js|\.wasm)?|flutter\.js|flutter_bootstrap\.js/i;
            const _entries: any[] = (performance as any).getEntriesByType ? (performance as any).getEntriesByType('resource') : [];
            return _entries.some((e: any) => _crit.test(e.name || '') && e.responseEnd === 0);
          });
        } catch {}
        if (_stillLoading) {
          _extended = true;
          try { log('[WORKER-' + workerId + '] Render wait: bundle still in-flight at ' + Math.round(maxWaitMs / 1000) + 's — extending to ' + Math.round(_hardCapMs / 1000) + 's (a reload would abort the in-flight main.dart.js/CanvasKit download + restart from zero)', 'WARN', 'parallel'); } catch {}
        } else {
          break; // bundle finished/failed + no render → give up → caller reloads
        }
      }
      await this._sleep(1000);
    }
    reportPolls();
    // Always report the breakdown on failure (NOT gated behind MATHU_RENDER_DIAGNOSTICS):
    // absent = no <canvas>, zero = canvas unsized, eval-error = context detached/closed,
    // cardsMax = most module-card DOM elements seen in any single poll. cardsMax=0 means
    // neither canvas nor cards ever appeared (bundle did not load); cardsMax>0 with no
    // success means cards were present but a password input was too (redirected to login).
    // Only coarse counts — no page content.
    // On timeout, gather a coarse diagnostic (no page content/URLs — only
    // counts + readyState + whether the Flutter bundle script tag is present)
    // so the next log shows WHY the canvas is absent: bundle-not-loaded (no
    // script tag), bundle-loaded-but-app-not-initialized (script tag present,
    // body empty), or page-not-navigated (readyState still loading).
    let _renderDiag = '';
    try {
      const _d = await page.evaluate(() => {
        const scripts = typeof document.querySelectorAll === 'function' ? document.querySelectorAll('script') : [];
        const flutterScripts = typeof document.querySelectorAll === 'function'
          ? document.querySelectorAll('script[src*="main.dart"], script[src*="flutter"], script[src*="canvaskit"]').length
          : 0;
        return {
          ready: document.readyState,
          scriptCount: scripts.length,
          flutterScripts,
          bodyLen: document.body ? document.body.innerHTML.length : 0,
          // Round 5e: WebGL probe — CanvasKit requires WebGL2. webgl2=false
          // means WebGL is unavailable (bad launch flags) → CanvasKit can't
          // init → no canvas. webgl2=true means WebGL works + the issue is
          // bundle-load/CSP/JS-error, not WebGL.
          webgl2: (() => { try { return !!document.createElement('canvas').getContext('webgl2'); } catch (e) { return 'err'; } })(),
          webgl1: (() => { try { return !!document.createElement('canvas').getContext('webgl'); } catch (e) { return 'err'; } })(),
          // Round 5f (2026-11-25): Flutter-load probe — distinguishes WHY the app
          // didn't mount when bodyLen is stuck at the raw shell (~1478):
          //   flutterLoaded = did main.dart.js / canvaskit.js / flutter.js get
          //     FETCHED (PerformanceResourceTiming)? false → network/CDN blocked
          //     the bundle, or the site served a degraded page to detected
          //     automation (navigator.webdriver was true because the spoof had a
          //     SyntaxError + never applied — fixed separately).
          //   flutterBootstrap = did the Flutter engine START? window._flutter /
          //     flutterConfiguration / _flutter_build_config. false → flutter.js
          //     loaded but threw (JS error) or never ran.
          flutterLoaded: (() => {
            try {
              const entries = (performance && typeof performance.getEntriesByType === 'function')
                ? performance.getEntriesByType('resource') : [];
              return entries.some((e: any) => /main\.dart|canvaskit|flutter\.js/i.test(e.name || ''));
            } catch { return 'err'; }
          })(),
          flutterBootstrap: (() => {
            try {
              const w: any = window;
              return !!(w._flutter || w.flutterConfiguration || w._flutter_build_config || w.flutter);
            } catch { return 'err'; }
          })(),
        };
      });
      if (_d && typeof _d === 'object') {
        _renderDiag = ` ready=${(_d as any).ready} scripts=${(_d as any).scriptCount} flutterScripts=${(_d as any).flutterScripts} bodyLen=${(_d as any).bodyLen} webgl2=${(_d as any).webgl2} webgl1=${(_d as any).webgl1} flutterLoaded=${(_d as any).flutterLoaded} flutterBootstrap=${(_d as any).flutterBootstrap}`;
      }
    } catch {}
    log(`[WORKER-${workerId}] No render signal detected within ${Math.round(maxWaitMs / 1000)}s (polls absent=${polls.absent} zero=${polls.zero} eval-error=${polls.errors} htmlRendered=${polls.htmlRendered} cardsMax=${polls.cardsMax}); render status unknown — proceeding anyway${_renderDiag}`, 'WARN', 'parallel');
    return false;
  }

  /**
   * Mark a module as done in Turso.
   */
  private async _markModuleDone(moduleName: string, workerId: number): Promise<void> {
    const db = _deps.database;
    if (!db || !db.db) return;
    try {
      db.db.prepare('UPDATE completed_modules SET completed_at = ? WHERE name = ?').run(Date.now(), moduleName);
    } catch {}
  }

  /**
   * Mark a module as failed (release the claim so another worker can retry).
   */
  private async _markModuleFailed(moduleName: string, workerId: number): Promise<void> {
    const db = _deps.database;
    if (!db || !db.db) return;
    try {
      // Delete the claim so another worker can pick it up
      db.db.prepare('DELETE FROM completed_modules WHERE name = ? AND completed_at = 0').run(moduleName);
    } catch {}
  }

  /**
   * Health monitor — logs worker status every 60 seconds.
   */
  private _startHealthMonitor(): void {
    const log = getLog();
    setInterval(() => {
      const uptime = Math.round((Date.now() - this.startTime) / 1000);
      const workers = Array.from(this.workers.values()).map(w => ({
        id: w.id,
        status: w.status,
        module: w.currentModule?.name || null,
        type: w.currentModule?.type || null,
        completed: w.modulesCompleted,
        errors: w.errors,
      }));
      const totalCompleted = workers.reduce((sum: number, w: any) => sum + w.completed, 0);
      const totalErrors = workers.reduce((sum: number, w: any) => sum + w.errors, 0);
      log(`[PARALLEL] 📊 Uptime: ${uptime}s | Workers: ${this.workers.size} | Modules completed: ${totalCompleted} | Errors: ${totalErrors}`, 'INFO', 'parallel');
      for (const w of workers) {
        log(`[PARALLEL]   Worker ${w.id}: ${w.status} | module=${w.module ? 'active' : 'idle'} | ✅${w.completed} ❌${w.errors}`, 'INFO', 'parallel');
      }
      // v12: LOGIN-STAGNATION SELF-HEAL TRIGGER. Fire performRuntimeHeal (then
      // performSelfHeal) when ALL workers have been stuck in 'logging_in' with
      // 0 modules completed for 20+ min. The existing triggers miss this case
      // (no restarts/OOM/errors — login failures are WARN — and no module cycle
      // so the 20-min 'wait'-action stagnation gates never run). Without this,
      // the bot ran 5+ hours making zero progress + self-heal never fired.
      try {
        const allStuck = workers.length > 0 && workers.every((w: any) => !_PROGRESSING_STATES.has(w.status));
        if (allStuck && totalCompleted === 0) {
          if (_loginStagnationStartTs === 0) {
            _loginStagnationStartTs = Date.now();
          } else if (uptime >= 1200 /* 20 min — skip fresh starts */
                     && Date.now() - _loginStagnationStartTs >= 1200000 /* 20 min stuck */
                     && Date.now() - _lastLoginStagnationHealTs >= 1800000 /* 30-min cooldown */
                     && !_loginStagnationHealRunning) {
            _loginStagnationHealRunning = true;
            _lastLoginStagnationHealTs = Date.now();
            const stagnationMin = Math.round((Date.now() - _loginStagnationStartTs) / 60000);
            log('[PARALLEL] Login stagnation: all ' + workers.length + " workers stuck in 'logging_in' with 0 modules completed for " + stagnationMin + 'min — triggering self-heal (existing triggers miss this: no restarts/OOM/errors, never enter a module cycle)', 'WARN', 'parallel');
            try {
              const selfHealMod = require('./self-heal');
              // Gap-A FIX (2026-11-28): the old code called performRuntimeHeal()
              // first and gated the full self-heal on rtResult.healed — but
              // runtimeHealCacheFlush (self-heal.ts:2133) ALWAYS returns
              // healed:true (it counts global.gc() as a success), so the
              // code-patch tribunal was NEVER reached. The cycle-manager already
              // fixed this exact trap with { skipRuntimeHeal: true }
              // (cycle-cycle-manager.ts:4962). Mirror that: skip the no-op
              // runtime preflight + go straight to the full self-heal. First
              // push the error context + run the 3-Ollama discussion so the
              // models diagnose the login-stuck + the verdict lands in the error
              // buffer the tribunal reads (getRecentErrors).
              try { require('./self-heal').pushSelfHealError?.('login_stagnation: all ' + workers.length + " workers stuck in 'logging_in' for " + stagnationMin + 'min, 0 modules completed — Flutter bundle aborting / app not mounting', 'parallel-coordinator'); } catch {}
              try {
                const discussion = require('./self-heal-ollama-discussion');
                if (discussion?.runOllamaDiscussion) {
                  discussion.runOllamaDiscussion({
                    problem: "Login stagnation — all " + workers.length + " workers stuck in 'logging_in' for " + stagnationMin + " min with 0 modules completed. The Flutter bundle is being aborted (net::ERR_ABORTED) so the app never mounts; the render-wait polls 120s for a <flutter-view> that never appears. Identify the root cause and propose ONE concrete runtime action to recover.",
                    workerStates: workers.map((w: any) => ({ id: w.id, status: w.status, completed: w.completed, errors: w.errors })),
                    uptimeSeconds: uptime,
                  }).then((v: any) => { try { require('./self-heal').pushSelfHealError?.('login_stagnation_discussion: ' + v.summary, 'parallel-coordinator'); } catch {} })
                    .catch(() => {});
                }
              } catch { /* discussion optional */ }
              const fullHeal = selfHealMod.performSelfHeal;
              if (typeof fullHeal === 'function') {
                Promise.resolve(fullHeal.call(selfHealMod, { skipRuntimeHeal: true, autoApply: true })).then((fullResult: any) => {
                  if (fullResult?.healed) log('[PARALLEL] Login-stagnation FULL self-heal SUCCEEDED — patch deployed', 'INFO', 'parallel');
                  else log('[PARALLEL] Login-stagnation FULL self-heal did not heal — will retry after 30-min cooldown', 'WARN', 'parallel');
                }).catch((e: any) => log('[PARALLEL] Login-stagnation full self-heal error: ' + (e?.message || e), 'ERROR', 'parallel'))
                  .finally(() => { _loginStagnationHealRunning = false; });
              } else {
                _loginStagnationHealRunning = false;
              }
            } catch (e: any) {
              _loginStagnationHealRunning = false;
              log('[PARALLEL] Login-stagnation self-heal require failed: ' + (e?.message || e), 'ERROR', 'parallel');
            }
          }
        } else {
          // A worker progressed past login OR a module completed — reset the window.
          _loginStagnationStartTs = 0;
        }
      } catch {}

      // 2026-12-02: SELF-HEAL RUSH MODE trigger. Fire when the bot is making
      // ZERO progress: (a) a persistent blank-page streak (>=5 on any worker),
      // (b) no module completed in 1 hour, OR (c) no worker state shift in 30
      // min. Sync the module-completion clock from cache, detect state shifts via
      // a status-snapshot diff (a "state shift" = any worker.status change — the
      // user's "no state shift in 30 minutes" criterion), then check the 3
      // conditions. Rush Mode runs async (fire-and-forget) — the heartbeat keeps
      // ticking; Rush Mode reads the same module-level state vars. Don't fire
      // while the v12 login-stagnation heal is running (avoid stacking heals).
      try {
        if (!_rushModeActive && !_loginStagnationHealRunning
            && Date.now() > _rushModeCooldownUntil
            && uptime >= 600 /* 10min grace — skip fresh starts */) {
          try { const c = require('./cache'); if (typeof c.getLastModuleCompletedAt === 'function') _lastModuleCompletedAt = c.getLastModuleCompletedAt() || _lastModuleCompletedAt; } catch {}
          // state-shift detection: compare each worker's current status to the
          // last snapshot. If ANY changed, stamp _lastStateShiftAt + update it.
          let _shifted = false;
          for (const w of workers) {
            const prev = _lastStatusSnapshot.get(w.id);
            if (prev !== undefined && prev !== w.status) _shifted = true;
            _lastStatusSnapshot.set(w.id, w.status);
          }
          if (_shifted) _lastStateShiftAt = Date.now();
          const rawWorkers = Array.from(this.workers.values());
          const blankStuck = rawWorkers.some((w: any) => (w.blankPageCounter || 0) >= 5);
          const noModuleProgress = _lastModuleCompletedAt === 0
            ? (uptime >= 3600 /* never completed — 1hr uptime */)
            : (Date.now() - _lastModuleCompletedAt > 3600000 /* 1hr since last */);
          const noStateShift = (Date.now() - _lastStateShiftAt) > 1800000 /* 30min */;
          if (blankStuck || noModuleProgress || noStateShift) {
            const reasons: string[] = [];
            if (blankStuck) reasons.push('blank-page streak >=5');
            if (noModuleProgress) reasons.push('no module completed in 1hr');
            if (noStateShift) reasons.push('no state shift in 30min');
            _enterRushMode(reasons);
          }
        }
      } catch {}
    }, 60000).unref?.();
  }

  async stop(): Promise<void> {
    const log = getLog();
    log('[PARALLEL] Stopping coordinator...', 'INFO', 'parallel');
    this.running = false;

    for (const [id, worker] of this.workers) {
      try {
        await worker.context.close();
        log(`[PARALLEL] Worker ${id} context closed`, 'INFO', 'parallel');
      } catch {}
    }

    this.workers.clear();

    try {
      const browserMod = require('./browser');
      await browserMod.closeBrowser();
      log('[PARALLEL] Browser closed', 'INFO', 'parallel');
    } catch {}
  }

  private _sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  getStats(): any {
    const workers = Array.from(this.workers.values()).map(w => ({
      id: w.id,
      status: w.status,
      currentModule: w.currentModule?.name || null,
      currentType: w.currentModule?.type || null,
      modulesCompleted: w.modulesCompleted,
      errors: w.errors,
    }));
    return {
      workerCount: this.workers.size,
      running: this.running,
      uptime: this.startTime ? Math.round((Date.now() - this.startTime) / 1000) : 0,
      totalModulesCompleted: workers.reduce((sum: number, w: any) => sum + w.modulesCompleted, 0),
      totalErrors: workers.reduce((sum: number, w: any) => sum + w.errors, 0),
      workers,
    };
  }
}

const _coordinator = new ParallelCoordinator();

module.exports = {
  ParallelCoordinator,
  start: () => _coordinator.start(),
  stop: () => _coordinator.stop(),
  getStats: () => _coordinator.getStats(),
  _injectDependencies,
};
