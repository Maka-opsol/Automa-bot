'use strict';

// ═══════════════════════════════════════════════════════════════════════════════
// SELF-HEAL SUPERVISOR — the bot's own supervisor (2026-11-29)
// ═══════════════════════════════════════════════════════════════════════════════
//
// "I want the bot to be its own supervisor, the one ticking off boxes making
//  sure everything's working. I want there to be a point where I can say,
//  'Yeah, I'm basically not even involved anymore.'"
//
// This module is the layer that lets the bot run itself. The individual
// self-heal pieces (discussion, codegen tribunal, runtime recovery, dashboard
// patch pipeline, regression check, canary) are the TOOLS. The supervisor is
// the BRAIN that decides which tool to use, when, and whether it worked.
//
// It runs a continuous loop (every SUPERVISOR_INTERVAL_MS, default 5 min):
//
//   1. SURVEY   — collect health signals: the self-heal error buffer
//                 (getSelfHealErrors), provider consecutive-failure count,
//                 degradation-ladder level. Each becomes a candidate issue.
//   2. TRIAGE   — dedupe against the open backlog (don't re-fix an in-flight
//                 issue) and recently-resolved ones; rank by severity; pick
//                 the single highest-impact issue.
//   3. DISPATCH — runtime issue  → performRuntimeHeal() fast-pass; if that
//                 doesn't clear it, run the 3-Ollama discussion for a runtime
//                 verdict (the coordinator's _executeRuntimeRecovery handles
//                 worker-level restart/reload/rotate-proxy). Runtime issues
//                 do NOT fall through to code-patching — a blank page is a
//                 network/state failure, not a code bug.
//                 code issue    → performSelfHeal({skipRuntimeHeal:true,
//                 autoApply:true}) — codegen tribunal → audit → apply →
//                 hot-swap → git-deploy.
//   4. VERIFY   — on a later tick (after VERIFY_DELAY_MS), re-query the
//                 originating signal. If it cleared → RESOLVED (tick the box).
//                 If not → retry (up to MAX_ATTEMPTS), then ESCALATE for human
//                 attention. This is the step performSelfHeal itself never did.
//   5. RECORD   — persist every detected issue + its outcome to the
//                 supervisor_backlog SQLite table. The backlog IS the
//                 "ticking off boxes" — a durable record of what the bot
//                 found, what it did, and whether it worked.
//
// Robustness: every external call is try/catched — a missing or unstarted
// module, a DB hiccup, or a thrown heal cannot crash the loop. The re-
// entrancy guard (_running) prevents overlapping ticks. If the DB is
// unavailable (ephemeral Render FS), the supervisor still surveys + dispatches;
// only the persistent backlog degrades.
//
// Wiring: render-free-plan.ts calls supervisor._injectDependencies({logger,
// config, database}) + supervisor.start() at boot, alongside the other
// background intervals.
// ═══════════════════════════════════════════════════════════════════════════════

const crypto = require('crypto');

let _deps: Record<string, any> = {};
function _injectDependencies(deps: Record<string, any>) { _deps = { ..._deps, ...deps }; }
function log(msg: string, level?: string, mod?: string) {
  try { (_deps.logger?.log ?? ((m: string) => console.log(`[supervisor] ${m}`)))(msg, level, mod || 'supervisor'); } catch { console.log('[supervisor]', msg); }
}
function getDb(): any { return _deps.database?.db; }
function getCONFIG(): Record<string, any> { return _deps.config || require('./get-config'); }

// ─── Tuning knobs ───
const DEFAULT_INTERVAL_MS = 6 * 60 * 1000;            // survey every 6 min (user directive: bot must check if it needs to self-heal/improve every 6 minutes)
const VERIFY_DELAY_MS = 6 * 60 * 1000;                 // re-check 6 min after dispatch
const MAX_ATTEMPTS = 3;                                // then escalate to human
const DEDUP_WINDOW_MS = 10 * 60 * 1000;                // don't re-surface a resolved issue for 10 min
const BOOT_GRACE_MS = 90 * 1000;                       // don't supervise in the first 90s after boot
const CONSEC_FAIL_THRESHOLD = 5;                       // consecutive failures that warrant action
const DEGRADATION_THRESHOLD = 3;                       // degradation level that warrants action

let _interval: any = null;
let _running = false;
let _startedAt = 0;

// ═══════════════════════════════════════════════════════════════════════════════
//  PERSISTENT BACKLOG (SQLite — survives process restarts within an instance)
// ═══════════════════════════════════════════════════════════════════════════════
function _ensureTable() {
  const db = getDb();
  if (!db) return;
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS supervisor_backlog (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      detected_at INTEGER NOT NULL,
      signal_type TEXT NOT NULL,
      signal_summary TEXT NOT NULL,
      severity REAL DEFAULT 0,
      classification TEXT DEFAULT 'unknown',
      status TEXT DEFAULT 'open',
      resolution_action TEXT,
      attempts INTEGER DEFAULT 0,
      verify_at INTEGER,
      resolved_at INTEGER,
      fingerprint TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_supervisor_backlog_status ON supervisor_backlog(status);
    CREATE INDEX IF NOT EXISTS idx_supervisor_backlog_fp ON supervisor_backlog(fingerprint);`);
  } catch (e: any) {
    log(`backlog table ensure failed: ${e?.message || e}`, 'WARN', 'supervisor');
  }
}

function _recordIssue(issue: any): number | null {
  _ensureTable();
  const db = getDb();
  if (!db) return null;
  try {
    const info = db.prepare(
      `INSERT INTO supervisor_backlog (detected_at, signal_type, signal_summary, severity, classification, status, fingerprint)
       VALUES (?, ?, ?, ?, ?, 'open', ?)`
    ).run(Date.now(), issue.type, issue.summary, issue.severity, issue.classification, issue.fingerprint);
    return info.lastInsertRowid as number;
  } catch (e: any) {
    log(`record issue failed: ${e?.message || e}`, 'WARN', 'supervisor');
    return null;
  }
}

function _updateStatus(id: number, status: string, action: string | null, verifyAt: number | null) {
  const db = getDb();
  if (!db || !id) return;
  try {
    db.prepare(
      `UPDATE supervisor_backlog SET status = ?, resolution_action = ?, verify_at = ?, resolved_at = ?, attempts = attempts + ? WHERE id = ?`
    ).run(status, action, verifyAt, status === 'resolved' || status === 'escalated' ? Date.now() : null, status === 'in_progress' ? 1 : 0, id);
  } catch (e: any) {
    log(`update status failed: ${e?.message || e}`, 'WARN', 'supervisor');
  }
}

function _openIssues(): any[] {
  _ensureTable();
  const db = getDb();
  if (!db) return [];
  try {
    return db.prepare(`SELECT * FROM supervisor_backlog WHERE status IN ('open', 'in_progress') ORDER BY detected_at DESC`).all();
  } catch { return []; }
}

function _inProgressDueForVerify(): any[] {
  _ensureTable();
  const db = getDb();
  if (!db) return [];
  try {
    return db.prepare(`SELECT * FROM supervisor_backlog WHERE status = 'in_progress' AND verify_at IS NOT NULL AND verify_at < ?`).all(Date.now());
  } catch { return []; }
}

function _recentlyResolved(fingerprint: string): boolean {
  const db = getDb();
  if (!db || !fingerprint) return false;
  try {
    const row = db.prepare(`SELECT 1 FROM supervisor_backlog WHERE fingerprint = ? AND status = 'resolved' AND resolved_at > ? LIMIT 1`).get(fingerprint, Date.now() - DEDUP_WINDOW_MS);
    return !!row;
  } catch { return false; }
}

// ═══════════════════════════════════════════════════════════════════════════════
//  1. SURVEY — collect health signals
// ═══════════════════════════════════════════════════════════════════════════════
interface Signal {
  type: string;
  summary: string;
  severity: number;   // 0..1
  classification: 'runtime' | 'code';
  fingerprint: string;
  ts?: number;
}

function _survey(): Signal[] {
  const signals: Signal[] = [];

  // Signal 1: the self-heal error buffer (the explicit "something broke" feed).
  // This is the gap self-heal-improver never consulted — it only looked at
  // blackbox perf signals. Error-message-driven issues are the supervisor's
  // primary beat.
  try {
    const errs = require('./self-heal').getSelfHealErrors?.() || [];
    const seenFp = new Set<string>();
    for (const e of errs) {
      const msg = String(e?.msg || '');
      if (!msg) continue;
      const fp = _fingerprint(msg);
      if (seenFp.has(fp)) continue;        // dedupe within the buffer
      seenFp.add(fp);
      signals.push({
        type: 'error_buffer',
        summary: msg.slice(0, 200),
        severity: _severity(msg),
        classification: _classify(msg),
        fingerprint: fp,
        ts: e?.ts,
      });
    }
  } catch { /* self-heal optional */ }

  // Signal 2: consecutive provider failures — the bot is stuck in a failure loop.
  try {
    const stats = require('./providers-stats').getStats?.();
    const cf = stats?.consecutiveFailures || 0;
    if (cf >= CONSEC_FAIL_THRESHOLD) {
      signals.push({
        type: 'consecutive_failures',
        summary: `${cf} consecutive failures (${stats?.errors || 0} total errors, ${stats?.cycleCount || 0} cycles)`,
        severity: Math.min(1, cf / 10),
        classification: 'runtime',
        fingerprint: 'consecutive_failures',
      });
    }
  } catch { /* providers-stats optional */ }

  // Signal 3: degradation level — the bot has throttled subsystems.
  try {
    const calc = require('./self-heal-degradation-ladder').getLastCalculation?.();
    if (calc && calc.level >= DEGRADATION_THRESHOLD) {
      signals.push({
        type: 'degradation',
        summary: `Degradation level ${calc.level}/4: ${String(calc.reason || calc.summary || '').slice(0, 160)}`,
        severity: Math.min(1, calc.level / 4),
        classification: 'runtime',
        fingerprint: 'degradation_' + calc.level,
      });
    }
  } catch { /* degradation ladder optional / unstarted */ }

  return signals;
}

// Classify an error message as RUNTIME (network/proxy/page-state/resource) or
// CODE (a symbol/reference/logic bug). Runtime issues get the runtime fast-pass
// + discussion verdict; code issues get the codegen tribunal. A blank Flutter
// page, a 429, a proxy 403, an OOM are NOT code bugs — codegen patches cannot
// fix them, so the supervisor must NOT route them there.
function _classify(msg: string): 'runtime' | 'code' {
  const m = String(msg || '').toLowerCase();
  if (/proxy|403|429|rate.?limit|timeout|connection|net::err|blank.?page|not.?mounting|bundle|oom|out.of.memory|heap|restart|worker.?stuck|page.?load|err_aborted|err_connection|err_socket|stagn|zero.?progress|circuit.?break|cooldown/.test(m)) return 'runtime';
  if (/is not defined|is not a function|cannot read|typeerror|syntaxerror|referenceerror|null.*length|undefined.*\.(map|filter|forEach|reduce)|\.test\(\) is not|log is not defined|cannot find module|unexpected token/.test(m)) return 'code';
  return 'code';  // default to code — performSelfHeal can diagnose + generate a patch
}

function _severity(msg: string): number {
  const m = String(msg || '').toLowerCase();
  if (/crash|fatal|oom|cannot allocate|out of memory|segfault/) return 1.0;
  if (/blank.?page|worker.?stuck|restart.?storm|zero.?progress|not.?mounting|stagn/) return 0.9;
  if (/403|429|rate.?limit|timeout|connection|circuit.?break/) return 0.7;
  if (/is not defined|is not a function|typeerror|cannot read/) return 0.6;
  return 0.5;
}

function _fingerprint(msg: string): string {
  return crypto.createHash('sha256').update(String(msg || '').slice(0, 200)).digest('hex').slice(0, 16);
}

// ═══════════════════════════════════════════════════════════════════════════════
//  2. TRIAGE — dedupe + rank + pick the top issue
// ═══════════════════════════════════════════════════════════════════════════════
function _triage(signals: Signal[]): (Signal & { id: number }) | null {
  const open = _openIssues();
  const openFps = new Set(open.map((o: any) => o.fingerprint));
  const fresh = signals.filter(s => !openFps.has(s.fingerprint) && !_recentlyResolved(s.fingerprint));
  if (fresh.length === 0) return null;
  // Rank: severity desc, then recency (newer first).
  fresh.sort((a, b) => (b.severity - a.severity) || ((b.ts || 0) - (a.ts || 0)));
  const top = fresh[0];
  const id = _recordIssue(top);
  if (id === null) return null;
  return { ...top, id };
}

// ═══════════════════════════════════════════════════════════════════════════════
//  3. DISPATCH — execute the fix
// ═══════════════════════════════════════════════════════════════════════════════
async function _dispatch(issue: any): Promise<string> {
  const selfHeal: any = (() => { try { return require('./self-heal'); } catch { return null; } })();
  let action = 'none';
  try {
    if (issue.classification === 'runtime') {
      // Runtime issue: try the runtime fast-pass first (cache clear, provider
      // reset, etc.). Do NOT fall through to code-patching — runtime issues
      // aren't code bugs.
      let rh: any = null;
      if (selfHeal && typeof selfHeal.performRuntimeHeal === 'function') {
        try { rh = await selfHeal.performRuntimeHeal(); } catch (e: any) { log(`performRuntimeHeal threw: ${e?.message || e}`, 'WARN', 'supervisor'); }
      }
      if (rh && rh.healed) {
        const avenues = (rh.results || []).filter((r: any) => r.healed).map((r: any) => r.avenue).join(',');
        action = 'runtime_heal[' + avenues + ']';
        log(`runtime fast-pass healed via ${avenues}`, 'INFO', 'supervisor');
      } else {
        // Runtime fast-pass didn't clear it — run the 3-Ollama discussion for a
        // runtime verdict. The coordinator's _executeRuntimeRecovery handles
        // worker-level restart/reload/rotate-proxy; here we surface the verdict
        // + push it so the escalation paths + the next tick can act on it.
        try {
          const discussion: any = require('./self-heal-ollama-discussion');
          if (discussion?.runOllamaDiscussion) {
            const v = await discussion.runOllamaDiscussion({
              problem: `Supervisor detected a runtime issue: ${issue.summary}. The runtime fast-pass did not clear it. Identify the root cause and propose ONE concrete runtime action (restart worker / reload page / rotate proxy).`,
            });
            action = 'discussion[quorum=' + (v?.quorum) + ',fix="' + String(v?.proposedFix || '').slice(0, 80) + '"]';
            try { selfHeal?.pushSelfHealError?.(`supervisor_runtime_verdict: ${v?.summary || ''}`, 'supervisor'); } catch {}
            log(`runtime verdict: quorum=${v?.quorum} fix="${String(v?.proposedFix || '').slice(0, 100)}"`, 'INFO', 'supervisor');
          } else {
            action = 'runtime_no_avenue';
          }
        } catch (e: any) {
          action = 'discussion_failed[' + String(e?.message || '').slice(0, 80) + ']';
        }
      }
    } else {
      // Code issue: run the full self-heal pipeline (codegen tribunal → audit →
      // staging → validate → adversarial → canary/promote → hot-swap → git-deploy).
      // autoApply skips the manual audit gates (same as the existing autonomous
      // triggers in parallel-coordinator + cycle-cycle-manager).
      let result: any = false;
      if (selfHeal && typeof selfHeal.performSelfHeal === 'function') {
        try { result = await selfHeal.performSelfHeal({ skipRuntimeHeal: true, autoApply: true }); } catch (e: any) { action = 'performSelfHeal_threw[' + String(e?.message || '').slice(0, 80) + ']'; }
      }
      if (action === 'none') action = 'performSelfHeal[' + (result ? 'applied' : 'no-fix-or-cooldown') + ']';
    }
  } catch (e: any) {
    action = 'dispatch_error[' + String(e?.message || '').slice(0, 80) + ']';
    log(`dispatch failed: ${e?.message || e}`, 'ERROR', 'supervisor');
  }
  _updateStatus(issue.id, 'in_progress', action, Date.now() + VERIFY_DELAY_MS);
  return action;
}

// ═══════════════════════════════════════════════════════════════════════════════
//  4. VERIFY — re-query the originating signal; resolved / retry / escalate
// ═══════════════════════════════════════════════════════════════════════════════
async function _verifyPending() {
  const due = _inProgressDueForVerify();
  for (const row of due) {
    const cleared = _checkCleared(row);
    if (cleared) {
      _updateStatus(row.id, 'resolved', row.resolution_action, null);
      log(`✅ RESOLVED [${row.signal_type}] "${String(row.signal_summary).slice(0, 80)}" via ${row.resolution_action}`, 'INFO', 'supervisor');
      continue;
    }
    const attempts = (row.attempts || 0) + 1;
    if (attempts >= MAX_ATTEMPTS) {
      _updateStatus(row.id, 'escalated', row.resolution_action, null);
      log(`⬆️ ESCALATED [${row.signal_type}] "${String(row.signal_summary).slice(0, 80)}" — ${attempts} attempts failed (needs human attention)`, 'WARN', 'supervisor');
      try { require('./self-heal').pushSelfHealError?.(`supervisor_escalated: ${row.signal_summary} (after ${attempts} attempts) — needs human attention`, 'supervisor'); } catch {}
    } else {
      // Re-dispatch (retry). Reset verify_at for the next window.
      _updateStatus(row.id, 'in_progress', String(row.resolution_action || '') + ' (retry ' + attempts + ')', Date.now() + VERIFY_DELAY_MS);
      log(`🔁 RETRY [${row.signal_type}] attempt ${attempts}/${MAX_ATTEMPTS} — "${String(row.signal_summary).slice(0, 80)}"`, 'INFO', 'supervisor');
      await _dispatch({ id: row.id, classification: row.classification, summary: row.signal_summary, severity: row.severity, type: row.signal_type });
    }
  }
}

// Did the originating signal clear? Re-query the SAME signal that triggered the
// issue. If we can't verify (module gone, signal type unknown), return false —
// never claim resolved without evidence.
function _checkCleared(row: any): boolean {
  try {
    if (row.signal_type === 'error_buffer') {
      const errs: any[] = require('./self-heal').getSelfHealErrors?.() || [];
      const fp = row.fingerprint;
      const cutoff = Date.now() - VERIFY_DELAY_MS;
      // Cleared if no error matching the fingerprint appeared in the verify window.
      const stillPresent = errs.some((e: any) => _fingerprint(String(e?.msg || '')) === fp && (e?.ts || 0) > cutoff);
      return !stillPresent;
    }
    if (row.signal_type === 'consecutive_failures') {
      const stats = require('./providers-stats').getStats?.();
      return (stats?.consecutiveFailures || 0) < CONSEC_FAIL_THRESHOLD;
    }
    if (row.signal_type === 'degradation') {
      const calc = require('./self-heal-degradation-ladder').getLastCalculation?.();
      return !calc || calc.level < DEGRADATION_THRESHOLD;
    }
  } catch { /* unverifiable */ }
  return false;
}

// ═══════════════════════════════════════════════════════════════════════════════
//  THE LOOP
// ═══════════════════════════════════════════════════════════════════════════════
async function _tick() {
  if (_running) return;                          // re-entrancy guard
  if (Date.now() - _startedAt < BOOT_GRACE_MS) return;  // boot grace
  _running = true;
  try {
    _ensureTable();
    // 4. Verify any in-progress issues whose window has elapsed (do this first
    // so a resolved issue frees the "one fix in flight" slot before dispatching).
    await _verifyPending();
    // 1. Survey
    const signals = _survey();
    if (signals.length === 0) return;
    // 2. Triage (dedupe + rank + record)
    const issue = _triage(signals);
    if (!issue) return;
    log(`🔎 DETECTED [${issue.type}] severity=${issue.severity.toFixed(2)} class=${issue.classification} — "${issue.summary.slice(0, 100)}"`, 'INFO', 'supervisor');
    // 3. Dispatch
    const action = await _dispatch(issue);
    log(`🔧 DISPATCHED [${issue.type}] → ${action}`, 'INFO', 'supervisor');
  } catch (e: any) {
    log(`tick error: ${e?.message || e}`, 'ERROR', 'supervisor');
  } finally {
    _running = false;
  }
}

function start(intervalMs?: number) {
  if (_interval) return;
  const cfg = getCONFIG();
  // Gate: default enabled; operator can set SUPERVISOR_ENABLED=false to disable.
  if (cfg.SUPERVISOR_ENABLED === false || cfg.SUPERVISOR_ENABLED === 'false' || cfg.SUPERVISOR_ENABLED === 0) {
    log('Supervisor disabled (SUPERVISOR_ENABLED=false)', 'INFO', 'supervisor');
    return;
  }
  _startedAt = Date.now();
  const iv = intervalMs || (cfg.SUPERVISOR_INTERVAL_MS ? Number(cfg.SUPERVISOR_INTERVAL_MS) : DEFAULT_INTERVAL_MS);
  log(`Supervisor started — survey every ${Math.round(iv / 1000)}s, verify after ${Math.round(VERIFY_DELAY_MS / 60000)}min, escalate after ${MAX_ATTEMPTS} attempts`, 'INFO', 'supervisor');
  // First tick shortly after the boot grace period (so the bot doesn't supervise
  // during its own boot churn), then on the interval.
  setTimeout(() => { _tick().catch(() => {}); }, BOOT_GRACE_MS + 5000);
  _interval = setInterval(() => { _tick().catch(() => {}); }, iv);
}

function stop() {
  if (_interval) { clearInterval(_interval); _interval = null; log('Supervisor stopped', 'INFO', 'supervisor'); }
}

// ═══════════════════════════════════════════════════════════════════════════════
//  VISIBILITY — the backlog + summary (for the dashboard / operator)
// ═══════════════════════════════════════════════════════════════════════════════
function getBacklog(limit?: number): any[] {
  _ensureTable();
  const db = getDb();
  if (!db) return [];
  try {
    return db.prepare('SELECT * FROM supervisor_backlog ORDER BY detected_at DESC LIMIT ?').all(limit || 50);
  } catch { return []; }
}

function getSummary(): any {
  _ensureTable();
  const db = getDb();
  if (!db) return { total: 0, resolved: 0, escalated: 0, in_progress: 0, open: 0 };
  try {
    const rows: any[] = db.prepare('SELECT status, COUNT(*) as n FROM supervisor_backlog GROUP BY status').all();
    const s: any = { total: 0, resolved: 0, escalated: 0, in_progress: 0, open: 0 };
    for (const r of rows) {
      s.total += r.n;
      if (s[r.status] !== undefined) s[r.status] = r.n;
    }
    s.autonomy_ratio = s.total > 0 ? (s.resolved / s.total) : 0;  // fraction the bot fixed itself
    return s;
  } catch { return { total: 0 }; }
}

module.exports = {
  _injectDependencies,
  start,
  stop,
  _tick,
  _survey,
  _triage,
  _dispatch,
  _verifyPending,
  getBacklog,
  getSummary,
};
