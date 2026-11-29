'use strict';

// ═══════════════════════════════════════════════════════════════════════════════
// SELF-HEAL FEATURE INVENTOR — goal-aware feature invention (2026-11-29)
// ═══════════════════════════════════════════════════════════════════════════════
//
// "I want the bot to be its own supervisor ... add features and generally do
//  everything in its power to help the bot complete its purpose."
//
// The self-heal-supervisor DETECTS + FIXES things that are broken. This module
// is the other half of autonomy: it INVENTS NEW CAPABILITIES to advance the
// bot's stated goals. Where the improver (self-heal-improver.ts) optimizes
// existing code against perf signals, the inventor reads the bot's GOALS,
// scores how under-served each one is, and asks the codegen tribunal to
// generate a brand-new feature (a new module file or an extension) for the
// most under-served goal — then applies, observes, and auto-rolls-back using
// the SAME proven pipeline as the improver.
//
// The bot's stated goals (the BOT_GOALS constant below — editable):
//   1. AUTONOMY      — complete modules end-to-end with no human intervention.
//   2. THROUGHPUT    — complete more modules per hour.
//   3. RELIABILITY   — fewer errors, higher first-try success.
//   4. ADAPTABILITY  — handle new module types / page changes without retraining.
//   5. EFFICIENCY    — lower cost (fewer AI calls per module) + lower resource use.
//
// Loop (every FEATURE_INVENT_INTERVAL_MS, default 6h — invention is expensive +
// risky, so far less frequent than the supervisor's 5 min):
//   1. GATE     — FEATURE_INVENTION_ENABLED, daily cap (1/day), cooldown after
//                 rollback, skip at high degradation.
//   2. ASSESS   — score each goal's gap (0..1) from live metrics (providers-stats,
//                 supervisor backlog, blackbox, degradation level). Pick the
//                 most under-served goal.
//   3. SNAPSHOT — capture before-metrics for the observation window.
//   4. PROMPT   — build a feature-invention prompt for the chosen goal.
//   5. GENERATE — codegen tribunal generates the feature (file + full content).
//   6. VALIDATE — sandbox execution + AI audit (same gates as the improver).
//   7. APPLY    — backup the original → overlay (read-only FS) or atomic write.
//   8. RECORD   — patch memory + patch_history DB + feature_invention_log DB.
//   9. OBSERVE  — after METRIC_OBSERVATION_WINDOW_MS, compare before/after; if
//                 degraded beyond threshold, auto-rollback (same as improver).
//
// Reuses: generateCodeFixViaTribunal, executePatchInSandbox, auditPatch,
// patchMemory, the overlay, the backup/atomic-write pattern — all proven by the
// improver. New code: the goal-gap assessment + the feature-invention prompt.
// ═══════════════════════════════════════════════════════════════════════════════

const fs = require('fs');
const path = require('path');
const { PROJECT_ROOT } = require('./project-root');
const crypto = require('crypto');

let _deps: Record<string, any> = {};
function _injectDependencies(deps: Record<string, any>) { _deps = { ..._deps, ...deps }; }
function log(msg: string, level?: string, mod?: string) { _deps.logger?.log?.(msg, level, mod) ?? console.log(`[inventor] ${msg}`); }
function logError(msg: string, err: Error, ctx?: any) { _deps.logger?.logError?.(msg, err, ctx) ?? console.error(`[inventor] ${msg}`, err); }
function getDb(): any { return _deps.database?.db; }
function getCONFIG(): Record<string, any> { return _deps.config || require('./get-config'); }
function getProvidersStats() { return _deps.providersStats || require('./providers-stats'); }
function getGenerateCodeFixViaTribunal() { return _deps.codegenTribunal?.generateCodeFixViaTribunal || require('./providers-codegen-tribunal').generateCodeFixViaTribunal; }
function getExecutePatchInSandbox() { return _deps.sandboxExecutor?.executePatchInSandbox || require('./sandbox-executor').executePatchInSandbox; }
function getAuditPatch() { return _deps.auditor?.auditPatch || require('./self-heal-auditor').auditPatch; }
function getPatchMemory() { return _deps.patchMemory || require('./self-heal-patch-memory'); }

const SOURCE_DIR = PROJECT_ROOT;

// ─── The bot's stated goals (editable — the "goal-aware" source of truth) ───
const BOT_GOALS: Array<{ id: string; name: string; description: string; featureIdeas: string[] }> = [
  {
    id: 'autonomy',
    name: 'Autonomy',
    description: 'Complete modules end-to-end with no human intervention — detect, diagnose, and recover from any failure without escalation.',
    featureIdeas: [
      'A self-recovery playbook module that maps each known failure signature to a verified recovery action (restart worker / reload page / rotate proxy / re-auth), so the supervisor can recover without escalating.',
      'A boot-time readiness gate that verifies every external dependency (providers, proxy, browser, auth) is healthy BEFORE starting the cycle, so the bot never starts into a broken state.',
      'A checkpoint-and-resume module that snapshots in-progress module state every N actions, so a crash resumes mid-module instead of restarting from scratch.',
    ],
  },
  {
    id: 'throughput',
    name: 'Throughput',
    description: 'Complete more modules per hour — reduce idle time, parallelize where safe, and skip redundant work.',
    featureIdeas: [
      'An action-cache hit-rate optimizer that pre-warms the cache for the next likely state based on the state-transition history, cutting AI calls on repeated pages.',
      'A worker load-balancer that assigns modules to the worker with the best recent success rate on that module type, raising the fleet-wide completion rate.',
      'A cycle-fast-path that detects "already-completed" modules (by progress signature) and skips them in O(1) instead of re-traversing the page.',
    ],
  },
  {
    id: 'reliability',
    name: 'Reliability',
    description: 'Fewer errors, higher first-try success — make the right action the first time, and detect+abort doomed actions early.',
    featureIdeas: [
      'A pre-action validator that checks the target element is interactable + visible BEFORE clicking, aborting early instead of failing post-click.',
      'A state-conflict detector that recognizes when the page has changed mid-action (screenshot-hash drift) and re-perceives instead of clicking stale coordinates.',
      'An error-pattern classifier that groups recent failures by root cause and surfaces the top pattern to the tribunal, so fixes target causes not symptoms.',
    ],
  },
  {
    id: 'adaptability',
    name: 'Adaptability',
    description: 'Handle new module types and page changes without manual retraining — generalize from seen patterns to unseen ones.',
    featureIdeas: [
      'A new-state explorer that, when the bot hits an unrecognized state, probes the page structure (semantic tree + clickable regions) and proposes a candidate action strategy.',
      'A selector auto-healer that detects a broken selector (element not found) and searches the DOM for the nearest semantically-equivalent element.',
      'A page-diff observer that snapshots the page DOM periodically and flags structural changes (new buttons, moved panels) for the tribunal to adapt to.',
    ],
  },
  {
    id: 'efficiency',
    name: 'Efficiency',
    description: 'Lower cost and resource use — fewer AI calls per module, cheaper model routing, lower memory.',
    featureIdeas: [
      'A model-tier router that uses the cheapest model that has succeeded on the current state type (from blackbox history), falling back to premium only when needed.',
      'A perception-cache that reuses the last screenshot+semantic parse for N seconds when the page is static, skipping redundant vision calls.',
      'A memory-compactor that identifies large cached objects (screenshots, DOM snapshots) not accessed in the last M cycles and evicts them.',
    ],
  },
];

// ─── Tuning knobs ───
const FEATURE_INVENT_INTERVAL_MS = 6 * 60 * 60 * 1000;        // every 6h
const FEATURE_INVENT_MIN_CYCLES = 30;                          // need 30+ cycles of data
const METRIC_OBSERVATION_WINDOW_MS = 45 * 60 * 1000;          // 45 min to measure impact
const METRIC_DEGRADATION_THRESHOLD = 0.15;                    // roll back if >15% worse
const MAX_INVENTIONS_PER_DAY = 1;                             // invention is risky — 1/day
const COOLDOWN_AFTER_ROLLBACK_MS = 12 * 60 * 60 * 1000;       // 12h cooldown after a bad invention
const GAP_THRESHOLD = 0.35;                                    // only invent if a goal gap >= 0.35

let _lastInventionTime = 0;
let _lastRollbackTime = 0;
let _inventionsToday = 0;
let _inventionDay = new Date().toDateString();
let _isInventing = false;
let _metricsSnapshot: { questionsCompleted: number; errors: number; timestamp: number } | null = null;
let _interval: any = null;

// ═══════════════════════════════════════════════════════════════════════════════
//  GOAL-GAP ASSESSMENT (the "goal-aware" core)
// ═══════════════════════════════════════════════════════════════════════════════
interface GoalGap { goal: typeof BOT_GOALS[0]; gap: number; reason: string; }

function _assessGoalGaps(): GoalGap[] {
  const gaps: GoalGap[] = [];
  let stats: any = {};
  try { stats = getProvidersStats().getStats?.() || {}; } catch {}
  const q = stats.questionsCompleted || 0;
  const e = stats.errors || 0;
  const cycles = stats.cycleCount || 0;
  const cf = stats.consecutiveFailures || 0;
  const total = q + e;

  // Autonomy: gap from escalation rate (supervisor backlog) + consecutive failures.
  let autonomyGap = 0.3;  // moderate default — assume some autonomy gap until proven otherwise
  let autonomyReason = 'no supervisor backlog data yet (defaulting to moderate gap)';
  try {
    const sup = require('./self-heal-supervisor');
    const sum = sup.getSummary?.();
    if (sum && sum.total > 0) {
      const escRate = (sum.escalated || 0) / sum.total;
      autonomyGap = Math.min(1, escRate * 2 + (cf >= 5 ? 0.3 : 0));
      autonomyReason = `${sum.escalated || 0}/${sum.total} issues escalated to human, ${cf} consecutive failures`;
    } else if (cf >= 5) {
      autonomyGap = 0.6;
      autonomyReason = `${cf} consecutive failures — the bot is stuck and not self-recovering`;
    }
  } catch {}

  // Throughput: gap from questions-per-cycle (low = under-serving throughput).
  let throughputGap = 0.2;
  let throughputReason = 'insufficient cycle data';
  if (cycles >= FEATURE_INVENT_MIN_CYCLES) {
    const qPerCycle = q / cycles;
    if (qPerCycle < 0.15) {
      throughputGap = Math.min(1, 0.5 + (0.15 - qPerCycle) * 3);
      throughputReason = `only ${qPerCycle.toFixed(2)} questions/cycle (${q} completions in ${cycles} cycles) — most cycles produce no completion`;
    } else {
      throughputGap = 0.15;
      throughputReason = `throughput healthy (${qPerCycle.toFixed(2)} questions/cycle)`;
    }
  }

  // Reliability: gap from error rate.
  let reliabilityGap = 0.2;
  let reliabilityReason = 'insufficient data';
  if (total >= 20) {
    const errRate = e / total;
    reliabilityGap = Math.min(1, errRate * 1.5);
    reliabilityReason = `error rate ${Math.round(errRate * 100)}% (${e}/${total})`;
  }

  // Adaptability: gap from distinct failing states in blackbox.
  let adaptabilityGap = 0.3;
  let adaptabilityReason = 'no blackbox failure-pattern data';
  try {
    const db = getDb();
    if (db) {
      const failingStates: any = db.prepare(`SELECT COUNT(DISTINCT state) as n FROM blackbox WHERE success = 0 AND timestamp > ?`).get(Date.now() - 6 * 3600 * 1000);
      const n = failingStates?.n || 0;
      if (n >= 3) {
        adaptabilityGap = Math.min(1, 0.3 + n * 0.1);
        adaptabilityReason = `${n} distinct states failing in the last 6h — the bot can't handle some page types`;
      }
    }
  } catch {}

  // Efficiency: gap from actions-per-question (high = wasteful).
  let efficiencyGap = 0.2;
  let efficiencyReason = 'insufficient data';
  if (q > 0 && stats.totalActions) {
    const actionsPerQ = stats.totalActions / q;
    if (actionsPerQ > 25) {
      efficiencyGap = Math.min(1, 0.3 + (actionsPerQ - 25) * 0.02);
      efficiencyReason = `${actionsPerQ.toFixed(1)} actions per question — high cost per completion`;
    } else {
      efficiencyGap = 0.15;
      efficiencyReason = `efficiency healthy (${actionsPerQ.toFixed(1)} actions/question)`;
    }
  }

  for (const goal of BOT_GOALS) {
    let gap = 0, reason = '';
    if (goal.id === 'autonomy') { gap = autonomyGap; reason = autonomyReason; }
    else if (goal.id === 'throughput') { gap = throughputGap; reason = throughputReason; }
    else if (goal.id === 'reliability') { gap = reliabilityGap; reason = reliabilityReason; }
    else if (goal.id === 'adaptability') { gap = adaptabilityGap; reason = adaptabilityReason; }
    else if (goal.id === 'efficiency') { gap = efficiencyGap; reason = efficiencyReason; }
    gaps.push({ goal, gap, reason });
  }
  gaps.sort((a, b) => b.gap - a.gap);
  return gaps;
}

// ═══════════════════════════════════════════════════════════════════════════════
//  FEATURE-INVENTION PROMPT
// ═══════════════════════════════════════════════════════════════════════════════
function _buildFeaturePrompt(gap: GoalGap, targetFile: string | null, fileContent: string | null, fileListing: string | null): string {
  const ideas = gap.goal.featureIdeas.map((i, idx) => `  ${idx + 1}. ${i}`).join('\n');
  return `You are inventing a NEW FEATURE for an automation bot. The bot's stated goal is:

GOAL: ${gap.goal.name} — ${gap.goal.description}

CURRENT GAP (why this goal is under-served):
  ${gap.reason}

Candidate feature ideas (pick the most impactful + implementable, or propose a better one):
${ideas}

REQUIREMENTS:
- Invent ONE self-contained feature that directly advances the "${gap.goal.name}" goal.
- Output a COMPLETE, valid TypeScript/Node module file (or a full replacement of an existing file).
- The feature MUST be safe: no infinite loops, no unbounded memory, no destructive ops, no credential exfiltration.
- The feature MUST be self-initializing (calls its own start() or exports a function the host can call) and MUST NOT break existing modules on load.
- Use the existing module conventions (require('./...'), module.exports, _injectDependencies pattern where applicable).
- Include a clear header comment explaining what the feature does + which goal it advances.
${targetFile ? `\nTARGET FILE (extend or replace): ${targetFile}\n` : '\nTARGET FILE: propose a new module filename matching the existing naming conventions (e.g. feature-<name>.ts).\n'}
${fileContent ? `\nEXISTING FILE CONTENT (for context, do NOT remove existing exports):\n${fileContent.substring(0, 12000)}\n` : ''}
${fileListing ? `\nREPO FILE LISTING (for naming + require-path context):\n${fileListing.substring(0, 4000)}\n` : ''}

Output the COMPLETE file content. This will be written verbatim to the target file.`;
}

function _pickTargetFile(gap: GoalGap): { file: string | null; content: string | null } {
  // Feature invention usually creates a NEW file. Suggest a name based on the goal;
  // the tribunal can override. We don't pre-pick an existing file to extend (the
  // prompt offers the file listing so the tribunal can choose).
  const suggested = `feature-${gap.goal.id}-${crypto.randomBytes(2).toString('hex')}.ts`;
  return { file: suggested, content: null };
}

function _getFileListing(): string {
  try {
    const files = fs.readdirSync(SOURCE_DIR).filter(f => f.endsWith('.ts')).slice(0, 80);
    return files.join('\n');
  } catch { return ''; }
}

// ═══════════════════════════════════════════════════════════════════════════════
//  PERSISTENT LOG
// ═══════════════════════════════════════════════════════════════════════════════
function _ensureTable() {
  const db = getDb();
  if (!db) return;
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS feature_invention_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      invented_at INTEGER NOT NULL,
      goal TEXT NOT NULL,
      gap_score REAL,
      gap_reason TEXT,
      target_file TEXT,
      feature_description TEXT,
      status TEXT DEFAULT 'invented',
      observed_outcome TEXT,
      rolled_back INTEGER DEFAULT 0,
      rolled_back_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_feature_invention_status ON feature_invention_log(status);`);
  } catch (e: any) { log(`invention-log table ensure failed: ${e?.message || e}`, 'WARN', 'inventor'); }
}

function _recordInvention(gap: GoalGap, file: string, description: string): number | null {
  _ensureTable();
  const db = getDb();
  if (!db) return null;
  try {
    const info = db.prepare(
      `INSERT INTO feature_invention_log (invented_at, goal, gap_score, gap_reason, target_file, feature_description)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(Date.now(), gap.goal.id, gap.gap, gap.reason, file, description);
    return info.lastInsertRowid as number;
  } catch (e: any) { log(`record invention failed: ${e?.message || e}`, 'WARN', 'inventor'); return null; }
}

function _updateOutcome(id: number, outcome: string, rolledBack: boolean) {
  const db = getDb();
  if (!db || !id) return;
  try {
    db.prepare(`UPDATE feature_invention_log SET observed_outcome = ?, status = ?, rolled_back = ?, rolled_back_at = ? WHERE id = ?`)
      .run(outcome, rolledBack ? 'rolled_back' : 'kept', rolledBack ? 1 : 0, rolledBack ? Date.now() : null, id);
  } catch {}
}

// ═══════════════════════════════════════════════════════════════════════════════
//  THE INVENTION CYCLE (mirrors the improver's proven apply path)
// ═══════════════════════════════════════════════════════════════════════════════
async function performFeatureInvention(): Promise<boolean> {
  if (_isInventing) { log('Feature invention already running, skipping', 'DEBUG', 'inventor'); return false; }
  const cfg = getCONFIG();
  // Gate: default ENABLED (the operator asked for it); flip FEATURE_INVENTION_ENABLED=false to disable.
  if (cfg.FEATURE_INVENTION_ENABLED === false || cfg.FEATURE_INVENTION_ENABLED === 'false' || cfg.FEATURE_INVENTION_ENABLED === 0) {
    return false;
  }
  if (!cfg.SELF_HEAL_ENABLED) return false;

  // Daily cap + cooldown + interval — DB-backed so they hold across GHA runs
  // (each workflow run is a fresh process; an in-memory counter would reset
  // every ~5.5h and let the loop invent ~4×/day instead of the intended 1×/day).
  _ensureTable();
  const db = getDb();
  let inventionsLast24h = 0;
  let lastInventionAt = 0;
  let lastRollbackAt = 0;
  if (db) {
    try { inventionsLast24h = (db.prepare(`SELECT COUNT(*) as n FROM feature_invention_log WHERE invented_at > ?`).get(Date.now() - 24 * 3600 * 1000)?.n) || 0; } catch {}
    try { lastInventionAt = (db.prepare(`SELECT invented_at FROM feature_invention_log ORDER BY invented_at DESC LIMIT 1`).get()?.invented_at) || 0; } catch {}
    try { lastRollbackAt = (db.prepare(`SELECT rolled_back_at FROM feature_invention_log WHERE rolled_back = 1 ORDER BY rolled_back_at DESC LIMIT 1`).get()?.rolled_back_at) || 0; } catch {}
  }
  if (inventionsLast24h >= MAX_INVENTIONS_PER_DAY) { log(`Invention daily cap reached (${inventionsLast24h}/${MAX_INVENTIONS_PER_DAY} in last 24h)`, 'DEBUG', 'inventor'); return false; }
  if (lastRollbackAt > 0 && Date.now() - lastRollbackAt < COOLDOWN_AFTER_ROLLBACK_MS) { log('Invention in cooldown after rollback', 'DEBUG', 'inventor'); return false; }
  if (lastInventionAt > 0 && Date.now() - lastInventionAt < FEATURE_INVENT_INTERVAL_MS) { log('Invention interval not elapsed', 'DEBUG', 'inventor'); return false; }

  // Minimum data requirement
  const stats = getProvidersStats().getStats?.() || {};
  if ((stats.cycleCount || 0) < FEATURE_INVENT_MIN_CYCLES) {
    log(`Not enough cycle data for invention (${stats.cycleCount || 0}/${FEATURE_INVENT_MIN_CYCLES})`, 'DEBUG', 'inventor');
    return false;
  }

  // Skip at high degradation — don't invent while the bot is shedding load.
  try {
    const { degradationLadder } = require('./self-heal-degradation-ladder');
    if (degradationLadder.shouldSkip?.('feature-inventor')) { log('Skipping invention — degradation level too high', 'DEBUG', 'inventor'); return false; }
  } catch {}

  _isInventing = true;
  const startTime = Date.now();
  log('Feature-invention cycle starting...', 'INFO', 'inventor');

  try {
    // 1. Assess goal gaps
    const gaps = _assessGoalGaps();
    const top = gaps[0];
    if (!top || top.gap < GAP_THRESHOLD) {
      log(`No goal gap above threshold ${GAP_THRESHOLD} (top: ${top?.goal?.id || 'none'}=${top?.gap?.toFixed(2) || 0}) — nothing to invent`, 'DEBUG', 'inventor');
      return false;
    }
    log(`Top under-served goal: ${top.goal.name} (gap ${top.gap.toFixed(2)}) — ${top.reason}`, 'INFO', 'inventor');

    // 2. Resolve target file + listing
    const { file: targetFile, content: fileContent } = _pickTargetFile(top);
    const fileListing = _getFileListing();

    // 3. Snapshot metrics (for before/after comparison)
    _metricsSnapshot = {
      questionsCompleted: stats.questionsCompleted || 0,
      errors: stats.errors || 0,
      timestamp: Date.now(),
    };

    // 4. Build the feature-invention prompt
    const prompt = _buildFeaturePrompt(top, targetFile, fileContent, fileListing);

    // 5. Generate the feature via the codegen tribunal
    const signal = AbortSignal.timeout(cfg.SELF_HEAL_TRIBUNAL_TIMEOUT_MS || 180_000);
    const investigationData = {
      targetFile: targetFile || undefined,
      fileContent: fileContent ? fileContent.substring(0, 12000) : undefined,
      fileListing: fileListing || undefined,
      screenshot: null,
      html: null,
      url: null,
    };
    let fixes: any[] | null = null;
    try {
      fixes = await getGenerateCodeFixViaTribunal()(
        investigationData,
        `[FEATURE-INVENTION MODE] Goal: ${top.goal.name}. Gap: ${top.reason}\n\n${prompt}`,
        signal,
        { allowNonCodegenFallback: false },  // inventions need real codegen, no fallback
      );
    } catch (err: any) {
      log(`Feature-generation tribunal failed: ${err.message || err}`, 'WARN', 'inventor');
      return false;
    }
    if (!fixes || fixes.length === 0) {
      log('Tribunal returned no feature', 'DEBUG', 'inventor');
      return false;
    }
    const fix = fixes[0];
    log(`Feature generated for goal "${top.goal.id}": ${fix.change || '(no description)'} → ${fix.file} (${fix.patch.length} chars)`, 'INFO', 'inventor');

    // 6. Validate via sandbox
    try {
      const sandboxResult = await getExecutePatchInSandbox()(fix.patch, fix.file);
      if (!sandboxResult?.safe) {
        log(`Feature blocked by sandbox: ${sandboxResult?.violations?.join('; ') || sandboxResult?.error || 'unknown'}`, 'WARN', 'inventor');
        return false;
      }
    } catch (err: any) {
      log(`Sandbox validation failed: ${err.message || err}`, 'WARN', 'inventor');
      return false;
    }

    // 7. AI audit
    try {
      const auditResult = await getAuditPatch()(fix.patch);
      if (!auditResult?.safe && !auditResult?.is_safe) {
        log(`Feature blocked by AI auditor: ${auditResult?.reason || 'unknown'}`, 'WARN', 'inventor');
        return false;
      }
    } catch (err: any) {
      log(`AI audit failed (non-fatal, proceeding): ${err.message || err}`, 'WARN', 'inventor');
    }

    // 8. Apply via backup → overlay/direct-write (identical to the improver)
    const isReadOnlyFs = !!(process.env.RENDER || process.env.RENDER_SERVICE_ID);
    let overlay: any = null;
    if (isReadOnlyFs) { try { overlay = require('./self-heal-tmp-overlay'); } catch {} }

    const backupPath = path.join(cfg.SELF_HEAL_BACKUP_DIR || '/tmp/self-heal-backups', `invent-${Date.now()}`);
    try {
      fs.mkdirSync(backupPath, { recursive: true });
      const srcPath = path.join(SOURCE_DIR, fix.file);
      if (fs.existsSync(srcPath)) fs.copyFileSync(srcPath, path.join(backupPath, fix.file));
    } catch (err: any) { log(`Backup failed: ${err.message}`, 'WARN', 'inventor'); }

    let applied = false;
    try {
      if (isReadOnlyFs && overlay) {
        const ok = overlay.writeToOverlay(fix.file, fix.patch);
        if (ok) { overlay.evictModule(fix.file); applied = true; log(`Feature applied to overlay: ${fix.file}`, 'INFO', 'inventor'); }
        else { log(`Overlay write blocked for ${fix.file}`, 'WARN', 'inventor'); }
      } else {
        const destPath = path.join(SOURCE_DIR, fix.file);
        const dir = path.dirname(destPath);
        const tmpPath = path.join(dir, `.tmp-invent-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`);
        fs.writeFileSync(tmpPath, fix.patch, 'utf8');
        fs.renameSync(tmpPath, destPath);
        applied = true;
        log(`Feature written to disk: ${fix.file}`, 'INFO', 'inventor');
      }
    } catch (err: any) { logError('Failed to apply feature', err); }
    if (!applied) return false;

    // 9. Record in patch memory + DBs
    try {
      const patchMem = getPatchMemory();
      if (patchMem?.storePatch) {
        await patchMem.storePatch(`invent-${Date.now()}`, `[FEATURE] ${top.goal.id}: ${fix.change || ''}`, fix.file, fix.patch, 'applied');
      }
    } catch {}
    try {
      getDb()?.prepare?.(`INSERT INTO patch_history (timestamp, description, file, patch, status, applied_at, source) VALUES (?, ?, ?, ?, 'applied', ?, 'feature-invention')`)?.run(Date.now(), `[FEATURE ${top.goal.id}] ${fix.change || ''}`, fix.file, fix.patch, Date.now());
    } catch {}
    const inventionId = _recordInvention(top, fix.file, fix.change || '(no description)');

    _lastInventionTime = Date.now();
    _inventionsToday++;
    log(`✅ Feature invented + applied in ${Date.now() - startTime}ms: ${fix.file} (goal: ${top.goal.id}, gap was ${top.gap.toFixed(2)}) — observing impact for ${METRIC_OBSERVATION_WINDOW_MS / 60000}min`, 'INFO', 'inventor');

    // 10. Schedule metric observation + auto-rollback
    _scheduleMetricObservation(backupPath, fix.file, overlay, inventionId, top);
    return true;
  } catch (err: any) {
    logError('Feature-invention cycle failed', err);
    return false;
  } finally {
    _isInventing = false;
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
//  METRIC OBSERVATION & AUTO-ROLLBACK (mirrors the improver)
// ═══════════════════════════════════════════════════════════════════════════════
function _scheduleMetricObservation(backupPath: string, file: string, overlay: any, inventionId: number | null, gap: GoalGap) {
  setTimeout(async () => {
    try {
      const stats = getProvidersStats().getStats?.() || {};
      const snap = _metricsSnapshot;
      if (!snap) return;
      const deltaQ = (stats.questionsCompleted || 0) - snap.questionsCompleted;
      const deltaE = (stats.errors || 0) - snap.errors;
      const windowMin = (Date.now() - snap.timestamp) / 60000;
      const beforeErrRate = snap.errors / Math.max(1, snap.questionsCompleted + snap.errors);
      const afterTotal = deltaQ + deltaE;
      const afterErrRate = afterTotal > 0 ? deltaE / afterTotal : 0;
      const errRateChange = afterErrRate - beforeErrRate;
      const qPerMin = deltaQ / Math.max(1, windowMin);

      let rollback = false;
      let reason = '';
      if (errRateChange > METRIC_DEGRADATION_THRESHOLD) { rollback = true; reason = `error rate +${(errRateChange * 100).toFixed(0)}% (threshold ${METRIC_DEGRADATION_THRESHOLD * 100}%)`; }
      else if (deltaQ === 0 && deltaE > 3) { rollback = true; reason = `zero completions + ${deltaE} new errors in window`; }
      else if (qPerMin < 0.05 && afterTotal > 5) { rollback = true; reason = `throughput collapsed (${qPerMin.toFixed(3)} q/min)`; }

      if (rollback) {
        log(`🔁 Rolling back feature ${file}: ${reason}`, 'WARN', 'inventor');
        await _rollbackInvention(backupPath, file, overlay);
        _lastRollbackTime = Date.now();
        _updateOutcome(inventionId, `ROLLED_BACK: ${reason}`, true);
      } else {
        const outcome = `kept — ΔerrRate=${(errRateChange * 100).toFixed(0)}%, ${deltaQ} completions / ${deltaE} errors in ${windowMin.toFixed(0)}min (${qPerMin.toFixed(2)} q/min)`;
        log(`✅ Feature ${file} KEPT: ${outcome}`, 'INFO', 'inventor');
        _updateOutcome(inventionId, outcome, false);
      }
    } catch (err: any) { logError('Feature observation failed', err); }
  }, METRIC_OBSERVATION_WINDOW_MS).unref?.();
}

async function _rollbackInvention(backupPath: string, file: string, overlay: any) {
  try {
    const isReadOnlyFs = !!(process.env.RENDER || process.env.RENDER_SERVICE_ID);
    if (isReadOnlyFs && overlay) {
      // Best-effort: evict the invented module from the overlay (reverts to the
      // original loaded code, or unloads the new file entirely if it was new).
      overlay.evictModule?.(file);
      log(`Rolled back via overlay evict: ${file}`, 'INFO', 'inventor');
      return;
    }
    const backupFile = path.join(backupPath, file);
    if (fs.existsSync(backupFile)) {
      const dest = path.join(SOURCE_DIR, file);
      fs.copyFileSync(backupFile, dest);
      log(`Rolled back from backup: ${file}`, 'INFO', 'inventor');
    } else {
      // New file with no prior backup → delete it.
      const dest = path.join(SOURCE_DIR, file);
      if (fs.existsSync(dest)) { fs.unlinkSync(dest); log(`Rolled back by deleting new file: ${file}`, 'INFO', 'inventor'); }
    }
  } catch (err: any) { logError(`Rollback failed for ${file}`, err); }
}

// ═══════════════════════════════════════════════════════════════════════════════
//  LOOP + VISIBILITY
// ═══════════════════════════════════════════════════════════════════════════════
function start(intervalMs?: number) {
  if (_interval) return;
  const cfg = getCONFIG();
  if (cfg.FEATURE_INVENTION_ENABLED === false || cfg.FEATURE_INVENTION_ENABLED === 'false' || cfg.FEATURE_INVENTION_ENABLED === 0) {
    log('Feature inventor disabled (FEATURE_INVENTION_ENABLED=false)', 'INFO', 'inventor');
    return;
  }
  const iv = intervalMs || (cfg.FEATURE_INVENT_INTERVAL_MS ? Number(cfg.FEATURE_INVENT_INTERVAL_MS) : FEATURE_INVENT_INTERVAL_MS);
  log(`Feature inventor started — invents every ${Math.round(iv / 3600000)}h, max ${MAX_INVENTIONS_PER_DAY}/day, auto-rollback if >${METRIC_DEGRADATION_THRESHOLD * 100}% degradation`, 'INFO', 'inventor');
  // First tick after 10 min (let the bot accumulate cycle data first), then on the interval.
  setTimeout(() => { performFeatureInvention().catch(() => {}); }, 10 * 60 * 1000);
  _interval = setInterval(() => { performFeatureInvention().catch(() => {}); }, iv);
}

function stop() { if (_interval) { clearInterval(_interval); _interval = null; log('Feature inventor stopped', 'INFO', 'inventor'); } }

function getInventionLog(limit?: number): any[] {
  _ensureTable();
  const db = getDb();
  if (!db) return [];
  try { return db.prepare('SELECT * FROM feature_invention_log ORDER BY invented_at DESC LIMIT ?').all(limit || 30); } catch { return []; }
}

function getGoalGapSnapshot(): any {
  try { return _assessGoalGaps().map(g => ({ goal: g.goal.id, name: g.goal.name, gap: Number(g.gap.toFixed(2)), reason: g.reason })); } catch { return []; }
}

module.exports = {
  _injectDependencies,
  start,
  stop,
  performFeatureInvention,
  _assessGoalGaps,
  getInventionLog,
  getGoalGapSnapshot,
  BOT_GOALS,
};
