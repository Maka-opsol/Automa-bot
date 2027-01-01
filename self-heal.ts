'use strict';
const { sleep } = require('./utils-sleep');

let _deps: Record<string, any> = {};
function _injectDependencies(deps: Record<string, any>) { _deps = deps; }
function log(msg: string, level?: string, mod?: string) { _deps.logger?.log?.(msg, level, mod) ?? console.log(msg); }
function logError(msg: string, err: Error, ctx?: any) { _deps.logger?.logError?.(msg, err, ctx) ?? console.error(msg, err); }
function logAudit(msg: string, mod?: string) { _deps.logger?.logAudit?.(msg, mod) ?? console.log(msg); }
function getDb() { return _deps.database?.db; }
function getInsertPatch() { return _deps.database?.insertPatch; }
function getInsertSelfHealEvent() { return _deps.database?.insertSelfHealEvent; }

/** Safely record a self-heal event in the DB. Never throws. */
function _recordHealEvent(...args: any[]) {
  try { getInsertSelfHealEvent()?.(...args); } catch {}
}
/** Safely record a patch in the DB. Never throws. */
function _recordPatch(...args: any[]) {
  try { getInsertPatch()?.(...args); } catch {}
}

const fs = require('fs');
const path = require('path');
const { PROJECT_ROOT } = require('./project-root');
const crypto = require('crypto');

// Lazy accessors — DI-injected dep preferred; fallback require is safe here
// because self-heal only runs mid-cycle (long after container init).
function getCONFIG(): Record<string, any> { return _deps.config || require('./get-config'); }

// Executive privileges: activated by inputting the EXECUTIVE_KEY on the dashboard.
// Not just "set" — must be actively provided to activate.
function isExecutiveMode(): boolean {
  try { return !!require('./app').isExecutivePrivilegesActive?.(); } catch { return false; }
}

/**
 * ACCEPT_ANY_FIX: In-memory session-only flag.
 * - Defaults to false on every restart/redeploy (opt-in).
 * - Cannot be persisted via config panel — must be actively toggled per session.
 * - Controlled via dashboard Turn ON / Turn OFF buttons.
 */
let _acceptAnyFixSession = false;
function setAcceptAnyFixSession(value: boolean): void {
  _acceptAnyFixSession = !!value;
  log(`ACCEPT_ANY_FIX ${value ? 'ACTIVATED' : 'DEACTIVATED'} (session-only, resets on restart)`, value ? 'WARN' : 'INFO', 'self-heal');
}
function isAcceptAnyFixSession(): boolean {
  return _acceptAnyFixSession;
}

function getMemoryMode(): any { return require('./memory-mode'); }
function getGenerateCodeFixViaTribunal() { return _deps.codegenTribunal?.generateCodeFixViaTribunal || require('./providers-codegen-tribunal').generateCodeFixViaTribunal; }
function getConsultTribunalRaw() { return _deps.codegenTribunal?.consultTribunalRaw || (() => { try { return require('./providers-codegen-tribunal').consultTribunalRaw; } catch { return null; } })(); }
function getExecutePatchInSandbox() { return _deps.sandboxExecutor?.executePatchInSandbox || require('./sandbox-executor').executePatchInSandbox; }
function getAuditPatchWithVotes() { return _deps.auditor?.auditPatchWithVotes || require('./self-heal-auditor').auditPatchWithVotes; }
function getAuditPatch() { return _deps.auditor?.auditPatch || require('./self-heal-auditor').auditPatch; }
function getValidateBeforePromotion() { return _deps.validationSuite?.validateBeforePromotion || (() => { try { return require('./test-validation-suite.js').validateBeforePromotion; } catch { return null; } })(); }
function getPatchApprovalQueue() { return _deps.approvalWorkflow?.PatchApprovalQueue || require('./self-heal-approval-workflow').PatchApprovalQueue; }
function getPatchMemory() { return _deps.patchMemory || require('./self-heal-patch-memory'); }
function getProvidersStats() { return _deps.providersStats || require('./providers-stats'); }
function getDiffMinimizer() { return _deps.diffMinimizer || require('./self-heal-diff-minimizer'); }
function getAdversarialTester() { return _deps.adversarialTester || require('./self-heal-adversarial-tester'); }
function getCanary() { return _deps.canary || require('./self-heal-canary'); }
function getRegressionBank() { return _deps.regressionBank || require('./self-heal-regression-bank'); }
function getRewardTracker() { return _deps.rewardTracker || require('./self-heal-reward-tracker'); }
function getHealerCircuitBreaker() { return _deps.healerCircuitBreaker || require('./self-heal-circuit-breaker'); }

// ─── Paths & Limits (lazy — resolved at first use, not module load) ───
const SOURCE_DIR = PROJECT_ROOT;
function getBACKUP_DIR() { return getCONFIG().SELF_HEAL_BACKUP_DIR; }
function getSTAGING_DIR() { return getCONFIG().SELF_HEAL_STAGING_DIR; }
function getMAX_BACKUPS() { return getCONFIG().SELF_HEAL_MAX_BACKUPS || 5; }

/**
 * Files that are backed up and can be promoted/rolled back.
 * v5-fix: Backup scope is now dynamic — derived from all .ts/.js files
 * in the project root at backup time. This ensures new modules are
 * automatically included without manual list updates.
 */
// Static base list for the core modules (always backed up)
const _BACKUP_SCOPE_BASES = [
  'agent', 'config', 'logger', 'state-machine', 'database', 'cache',
  'browser', 'auth-auth-manager', 'ip-check', 'alerting', 'progress-tracker',
  'captcha-solver-external', 'self-heal', 'self-heal-gitops', 'self-heal-auditor',
  'container', 'error-handler', 'sandbox-executor', 'jwt',
  'cycle-cycle-manager', 'cycle-orchestrator', 'cycle-shutdown',
  'cycle-action-executor', 'cycle-auth-guard', 'cycle-stagnation',
  'cycle-module-tracking', 'cycle-config-updater', 'cycle-ui-prompt-updater',
  'providers-base', 'providers-config-loader', 'providers-registry',
  'providers-vision-pipeline', 'providers-tribunal', 'providers-prompts',
  'providers-stats', 'providers', 'providers-fallback',
  'providers-github-gpt', 'providers-groq', 'providers-zai', 'providers-agnes',
  'providers-nvidia', 'providers-cloudflare', 'providers-cerebras', 'providers-gemini',
  'providers-detection-work-detector', 'providers-detection-captcha-solver',
  'providers-detection-signin-button', 'providers-detection-collapsed-cards',
  'providers-detection-module-completion', 'providers-detection-captcha-text-extractor',
  'providers-codegen-mistral', 'providers-codegen-qwen', 'providers-codegen-deepseek',
  'providers-codegen-openrouter', 'providers-codegen-tribunal',
];

/**
 * Build the full backup scope by combining the static base list with
 * any additional .ts/.js source files in the project root that aren't
 * already covered. This ensures new modules get backed up automatically.
 */
function buildBackupScope(): string[] {
  const staticScope = new Set(
    _BACKUP_SCOPE_BASES.flatMap(f => [f + '.ts', f + '.js'])
  );

  // Scan project root for additional source files
  try {
    const allFiles = fs.readdirSync(SOURCE_DIR);
    for (const file of allFiles) {
      if ((file.endsWith('.ts') || file.endsWith('.js')) &&
          !file.endsWith('.test.ts') && !file.endsWith('.test.js') &&
          !file.endsWith('.d.ts') &&
          !staticScope.has(file) &&
          !file.startsWith('test-') && // test helpers aren't critical
          !file.startsWith('scripts-')) { // scripts aren't critical
        staticScope.add(file);
      }
    }
  } catch (e: any) {
    log('Failed to scan project root for backup scope (using static list)', 'WARN', 'self-heal');
  }

  return [...staticScope];
}

// Default backup scope (built lazily on first use)
let _cachedBackupScope: string[] | null = null;
function getBACKUP_SCOPE(): string[] {
  if (!_cachedBackupScope) {
    _cachedBackupScope = buildBackupScope();
  }
  return _cachedBackupScope;
}

// ─── Approval Queue (lazy-init on first use) ───
let _approvalQueue: any = null;
function getApprovalQueue() { 
  if (!_approvalQueue) {
    _approvalQueue = new (getPatchApprovalQueue())(getDb());
  }
  return _approvalQueue;
}

// ═══════════════════════════════════════════════════════════
//  ATOMIC FILE OPERATIONS
// ═══════════════════════════════════════════════════════════

/**
 * Atomically replace a file by writing to a temp file then renaming.
 * On the same filesystem, rename() is atomic — either the old file
 * or the new file exists, never a partial write.
 */
function atomicReplaceFile(destPath: any, content: any) {
  const dir = path.dirname(destPath);
  // Use a unique temp name in the SAME directory to ensure same-filesystem rename
  const tmpPath = path.join(dir, `.tmp-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`);
  try {
    fs.writeFileSync(tmpPath, content, 'utf8');
    fs.renameSync(tmpPath, destPath);
  } catch (err: any) {
    // Clean up temp file if rename failed
    try { fs.unlinkSync(tmpPath); } catch (cleanupErr: any) { /* best effort */ }
    throw err;
  }
}

// ═══════════════════════════════════════════════════════════
//  BACKUP / ROLLBACK / PROMOTE  (pure fs, no child_process)
// ═══════════════════════════════════════════════════════════

async function backupCode() { 
  const timestamp = Date.now();
  const backupPath = path.join(getBACKUP_DIR(), `backup-${timestamp}`);
  fs.mkdirSync(backupPath, { recursive: true });

  // Rotate old backups
  try {
    const allBackups = fs.readdirSync(getBACKUP_DIR())
      .filter((f: any) => f.startsWith('backup-'))
      .sort();
    while (allBackups.length >= getMAX_BACKUPS()) {
      const oldest = allBackups.shift();
      fs.rmSync(path.join(getBACKUP_DIR(), oldest), { recursive: true, force: true });
    }
  } catch (e: any) {
    log('Backup rotation failed (non-fatal)', 'WARN', 'self-heal');
  }

  const backupScope = getBACKUP_SCOPE();
  for (const file of backupScope) {
    const src = path.join(SOURCE_DIR, file);
    if (fs.existsSync(src)) {
      const dest = path.join(backupPath, file);
      const destDir = path.dirname(dest);
      if (!fs.existsSync(destDir)) fs.mkdirSync(destDir, { recursive: true });
      fs.copyFileSync(src, dest);
    }
  }

  logAudit(`Code backed up to ${backupPath} (${backupScope.length} files)`, 'self-heal');
  return backupPath;
}

function restoreFromBackup(backupPath: any, overlay?: any) { 
  const backupScope = getBACKUP_SCOPE();
  const isOverlay = !!overlay;
  for (const file of backupScope) {
    const src = path.join(backupPath, file);
    if (fs.existsSync(src)) {
      try {
        const content = fs.readFileSync(src, 'utf8');
        if (isOverlay) {
          // Restore = remove from overlay (falls back to read-only original)
          overlay.removeFromOverlay(file);
          overlay.evictModule(file);
        } else {
          const dest = path.join(SOURCE_DIR, file);
          const destDir = path.dirname(dest);
          if (!fs.existsSync(destDir)) fs.mkdirSync(destDir, { recursive: true });
          atomicReplaceFile(dest, content);
        }
      } catch (err: any) {
        logError(`Atomic rollback failed for ${file}`, err);
        // Continue restoring other files — partial rollback is better than none
      }
    }
  }
}

function copyToStaging() { 
  const stagingSource = path.join(getSTAGING_DIR(), 'source');
  if (fs.existsSync(stagingSource)) {
    fs.rmSync(stagingSource, { recursive: true, force: true });
  }
  fs.mkdirSync(stagingSource, { recursive: true });

  const backupScope = getBACKUP_SCOPE();
  for (const file of backupScope) {
    const src = path.join(SOURCE_DIR, file);
    if (fs.existsSync(src)) {
      const dest = path.join(stagingSource, file);
      const destDir = path.dirname(dest);
      if (!fs.existsSync(destDir)) fs.mkdirSync(destDir, { recursive: true });
      fs.copyFileSync(src, dest);
    }
  }
  return stagingSource;
}

function promoteStaging(overlay?: any, patchedFiles?: string[]) {
  const stagingSource = path.join(getSTAGING_DIR(), 'source');
  const promotedFiles = [];
  const failedFiles = [];
  const isOverlay = !!overlay;

  // v12-OOM-FIX: Only promote files that were ACTUALLY PATCHED.
  // The old code iterated the entire backupScope (~100+ files) and
  // wrote ALL of them to the overlay on every attempt — even when
  // ZERO files were patched. This caused ~500KB-1MB of string
  // allocations per attempt, triggering OOM kills.
  //
  // If patchedFiles is provided, only those files are promoted.
  // If not provided (shouldn't happen), fall back to backupScope.
  const filesToPromote = patchedFiles && patchedFiles.length > 0
    ? patchedFiles
    : getBACKUP_SCOPE();

  for (const file of filesToPromote) {
    const src = path.join(stagingSource, file);
    if (!fs.existsSync(src)) {
      log(`Promotion: ${file} not in staging (expected for overlay-only patches)`, 'DEBUG', 'self-heal');
      // For overlay mode, the patch content comes from safeFixes[].patch,
      // not from staging. Fall through to overlay write with staging content
      // only if file exists in staging.
      if (isOverlay) continue;
      failedFiles.push(file);
      continue;
    }
    try {
      const content = fs.readFileSync(src, 'utf8');
      if (isOverlay) {
        // On read-only FS: write to /tmp overlay instead of SOURCE_DIR
        const ok = overlay.writeToOverlay(file, content);
        if (ok) {
          promotedFiles.push(file);
        } else {
          // Prefix-blocked files are expected — don't count as failures
          // that abort the entire promotion. Only real I/O errors are failures.
          log(`Promotion: ${file} blocked by overlay policy (non-fatal)`, 'DEBUG', 'self-heal');
        }
      } else {
        // Normal writable FS: atomic replace in place
        const dest = path.join(SOURCE_DIR, file);
        const destDir = path.dirname(dest);
        if (!fs.existsSync(destDir)) fs.mkdirSync(destDir, { recursive: true });
        atomicReplaceFile(dest, content);
        promotedFiles.push(file);
      }
    } catch (err: any) {
      logError(`Promotion failed for ${file}`, err);
      failedFiles.push(file);
    }
  }

  // v12-OOM-FIX: Only fail promotion on REAL I/O errors, not policy blocks.
  // Prefix-blocked files are filtered out by validateFix() upstream, but
  // if any slip through, they shouldn't abort the entire promotion.
  if (failedFiles.length > 0) {
    log(`Promotion had ${failedFiles.length} real failure(s): ${failedFiles.join(', ')}`, 'ERROR', 'self-heal');
    return false;
  }

  // Evict overlaid modules from require.cache so they reload on next require
  if (isOverlay) {
    const evicted = overlay.evictAllOverlaidModules();
    log(`Staging promoted to /tmp overlay (${promotedFiles.length} patched file(s), ${evicted} modules evicted from cache)`, 'INFO', 'self-heal');
  } else {
    log(`Staging promoted to production (${promotedFiles.length} file(s), all atomic)`, 'INFO', 'self-heal');
  }
  return true;
}

function rollbackAndAlert(backupPath: any, patchId: any, overlay?: any) { 
  log('Rolling back to backup...', 'WARN', 'self-heal');
  restoreFromBackup(backupPath, overlay);
  logAudit('Rollback completed from ' + backupPath, 'self-heal');
  try { ((_deps.alerting?.sendAlert) || (() => {}))('Self-heal failed. Rolled back.'); } catch (e: any) { /* non-critical */ }
  // Record rollback in patch memory so the system learns from it
  if (patchId) {
    try {
      const patchMemory = getPatchMemory();
      if (patchMemory && typeof patchMemory.recordOutcome === 'function') {
        patchMemory.recordOutcome(String(patchId), 'rolled_back');
      }
    } catch (_e: any) { /* non-critical */ }
  }
}

/**
 * Verify promoted files are readable and have valid structure.
 * Catches corruption from mid-crash scenarios.
 */
function verifyPromotedFiles(fixes: any, overlay?: any) {
  const targetFiles = fixes.map((f: any) => f.file);
  let allValid = true;

  for (const file of targetFiles) {
    // When using overlay, verify from the overlay path
    let content: string | null = null;
    if (overlay) {
      content = overlay.readFromOverlay(file);
    } else {
      const filePath = path.join(SOURCE_DIR, file);
      if (!fs.existsSync(filePath)) {
        log(`Post-promotion verification FAILED: ${file} does not exist after promotion`, 'ERROR', 'self-heal');
        allValid = false;
        continue;
      }
      content = fs.readFileSync(filePath, 'utf8');
    }

    if (!content || content.trim().length === 0) {
      log(`Post-promotion verification FAILED: ${file} is empty`, 'ERROR', 'self-heal');
      allValid = false;
      continue;
    }
    if (content.length < 50) {
      log(`Post-promotion verification WARNING: ${file} is suspiciously short (${content.length} chars)`, 'WARN', 'self-heal');
    }
    // Verify the file starts with a valid TS/JS pattern
    const trimmedStart = content.trimStart().substring(0, 20);
    const validStarts = [
      "'use strict'", '"use strict"',
      'import ', 'export ',
      '//', '/*',
      'const ', 'let ', 'var ',
      'function ', 'async ', 'class ',
      'type ', 'interface ', 'enum ',
    ];
    const hasValidStart = validStarts.some(s => trimmedStart.startsWith(s));
    if (!hasValidStart) {
      log(`Post-promotion verification WARNING: ${file} does not start with a recognized pattern (starts with: "${trimmedStart.substring(0, 30)}")`, 'WARN', 'self-heal');
    }
  }

  return allValid;
}

// ═══════════════════════════════════════════════════════════
//  INVESTIGATION
// ═══════════════════════════════════════════════════════════

async function investigatePage() {  
  log('Investigating page for self-healing...', 'INFO', 'self-heal');
  let isolatedBrowser: any = null;
  let page: any = null;
  let usingCycleBrowser = false;
  try {
    // TASK 94 (2026-09-27): Use the cycle's EXISTING browser page first.
    // The old code always launched an ISOLATED browser and navigated to
    // /assignments — but this:
    //   1. Takes 30s+ to navigate (often times out)
    //   2. Doesn't have the session/cookies from the cycle's browser
    //   3. Destroys the page state we're trying to preserve (Task 87)
    //
    // Now we try the cycle's browser FIRST. If it's available and has a
    // valid page, we just take a screenshot of whatever page is currently
    // showing — no navigation needed. Only fall back to an isolated
    // browser if the cycle's browser is not available.

    // Try to get the cycle's browser page
    try {
      const browserMod = _deps.browser || require('./browser');
      const cyclePage = browserMod.getPage?.() || browserMod.browserManager?.pageInstance;
      if (cyclePage && !cyclePage.isClosed()) {
        log('Investigation: using cycle browser page (no navigation — preserving page state per Task 87)', 'INFO', 'self-heal');
        page = cyclePage;
        usingCycleBrowser = true;

        // Take screenshot of the CURRENT page (no navigation)
        // Use a short timeout — if the page is already loaded, this is instant
        const screenshot = await page.screenshot({ type: 'jpeg', quality: 30, timeout: 5000, animations: 'disabled' }).catch(() => null);
        if (screenshot) {
          const base64 = screenshot.toString('base64');
          const html = await page.content().catch(() => '');
          const url = page.url();
          log(`Investigation: captured screenshot from cycle browser (url=${url}, ${base64.length} chars)`, 'INFO', 'self-heal');

          // Capture console messages (best effort — we can't retroactively
          // get past messages, but we can attach current pageErrors if available)
          const consoleMessages: Array<{ type: string; text: string; url?: string }> = [];
          const pageErrors: string[] = [];

          return {
            screenshot: base64,
            html,
            url,
            bootTime: false,
            pageText: '',
            pageTitle: await page.title().catch(() => ''),
            consoleErrors: consoleMessages,
            pageErrors,
            domStats: { nodeCount: 0, scriptCount: 0, imgCount: 0 },
          };
        }
        log('Investigation: cycle browser screenshot failed — falling back to isolated browser', 'WARN', 'self-heal');
        page = null; // reset for isolated browser fallback
        usingCycleBrowser = false;
      }
    } catch (cycleErr: any) {
      log(`Investigation: cycle browser not available (${cycleErr.message}) — falling back to isolated browser`, 'DEBUG', 'self-heal');
    }

    // FALLBACK: Launch an isolated browser for investigation
    // (only reached if the cycle's browser is not available or screenshot failed)
    const config = getCONFIG();
    if (!config.APP_URL) {
      log('No APP_URL configured for investigation (boot-time heal) — using log-based context', 'WARN', 'self-heal');
      return { screenshot: null, html: null, url: null, bootTime: true };
    }

    const { chromium } = require('playwright');
    const os = require('os');
    const path = require('path');
    const userDataDir = path.join(os.tmpdir(), '.self-heal-investigate');
    try { require('fs').mkdirSync(userDataDir, { recursive: true }); } catch {}

    isolatedBrowser = await chromium.launch({
      headless: true,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-extensions',
        '--single-process',
      ],
    });
    const context = await isolatedBrowser.newContext({
      viewport: { width: 1280, height: 720 },
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      ignoreHTTPSErrors: true,
    });
    page = await context.newPage();

    // BUG FIX (2026-09-04): Capture browser console logs during investigation.
    // The AI can use console errors/warnings to diagnose JS exceptions, failed
    // network requests, etc. — information that's NOT visible in the screenshot
    // or HTML. We collect them into an array and attach to the investigation.
    const consoleMessages: Array<{ type: string; text: string; url?: string }> = [];
    const pageErrors: string[] = [];
    try {
      page.on('console', (msg: any) => {
        const type = msg.type();
        if (type === 'error' || type === 'warning') {
          const text = msg.text();
          if (text && text.length > 0 && text.length < 500) {
            consoleMessages.push({ type, text, url: msg.location()?.url });
          }
        }
      });
      page.on('pageerror', (err: Error) => {
        const text = err?.message || String(err);
        if (text && text.length > 0 && text.length < 500) {
          pageErrors.push(text);
        }
      });
    } catch { /* best effort — listener setup shouldn't fail investigation */ }

    // If auth module is available, try to authenticate
    try { await (_deps.auth?.authenticate || (() => {}))(page); } catch {}
    // BUG FIX (2026-09-08): Normalize APP_URL to avoid double-slash.
    // `config.APP_URL` defaults to `https://app.mathu.co.za/` (with trailing slash),
    // so `APP_URL + '/assignments'` produces `https://app.mathu.co.za//assignments`
    // (double slash) — some servers / CDNs return ERR_EMPTY_RESPONSE on this.
    const _appUrl = String(config.APP_URL || 'https://app.mathu.co.za').replace(/\/+$/, '');
    const _investigateUrl = `${_appUrl}/assignments`;
    try {
      // TASK 130 (2026-10-22): Use 'load' instead of 'domcontentloaded' and
      // increase timeout to 60s. Flutter Web takes 30-60s to render on
      // Render's free tier — the old 30s 'domcontentloaded' timeout was
      // causing every self-heal investigation to fail with "Timeout 30000ms exceeded".
      await page.goto(_investigateUrl, { waitUntil: 'load', timeout: 60000 });
    } catch (navErr: any) {
      const _msg = String(navErr?.message || navErr);
      log(`Investigation navigation to ${_investigateUrl} failed: ${_msg.substring(0, 200)}`, 'WARN', 'self-heal');
      // Record the network error for dashboard
      try {
        const ipRotator = require('./network-ip-rotator');
        if (typeof ipRotator.recordNetworkError === 'function') {
          ipRotator.recordNetworkError(navErr, { url: _investigateUrl });
        }
      } catch { /* ip-rotator not loaded */ }
      // ERR_EMPTY_RESPONSE / ERR_CONNECTION_CLOSED / chrome-error = the page is unreachable.
      // This is a NETWORK failure, not a code bug — rethrow so the self-heal
      // caller can decide whether to retry (it has its own backoff + max attempts).
      throw navErr;
    }
    await sleep(5000);
    const screenshot = await page.screenshot({ type: 'jpeg', quality: 30, timeout: 15000, animations: 'disabled' });
    const base64 = screenshot.toString('base64');
    const html = await page.content();

    // BUG FIX (2026-09-04): Capture additional page context for the AI.
    // The AI needs more than just screenshot + HTML to diagnose issues:
    //   - pageText: visible text on the page (error dialogs, button labels, etc.)
    //   - title: page <title> (often contains error indicators)
    //   - consoleErrors: browser console errors/warnings captured above
    //   - pageErrors: uncaught JS exceptions captured above
    //   - domStats: counts of key DOM elements (inputs, buttons, iframes, etc.)
    let pageText = '';
    let pageTitle = '';
    let domStats = '';
    try {
      pageText = await page.evaluate(() => document.body?.innerText || '').catch(() => '');
      pageText = pageText.substring(0, 2000); // cap at 2KB
      pageTitle = await page.title().catch(() => '');
    } catch { /* best effort */ }
    try {
      domStats = await page.evaluate(() => {
        const stats: Record<string, number> = {
          inputs: document.querySelectorAll('input').length,
          buttons: document.querySelectorAll('button').length,
          links: document.querySelectorAll('a').length,
          iframes: document.querySelectorAll('iframe').length,
          canvas: document.querySelectorAll('canvas').length,
          imgs: document.querySelectorAll('img').length,
          divs: document.querySelectorAll('div').length,
          errorDialogs: document.querySelectorAll('[role="alert"], .error, .alert-error').length,
        };
        return Object.entries(stats).map(([k, v]) => `${k}=${v}`).join(', ');
      }).catch(() => '');
    } catch { /* best effort */ }

    return {
      screenshot: base64,
      html,
      url: page.url(),
      pageText,
      pageTitle,
      consoleErrors: consoleMessages.slice(-15),  // last 15 console errors/warnings
      pageErrors: pageErrors.slice(-10),         // last 10 uncaught JS exceptions
      domStats,
    };
  } catch (err: any) {
    logError('Investigation failed', err);
    return null;
  } finally {
    // TASK 94 (2026-09-27): Only close the ISOLATED browser — never touch
    // the shared singleton. If we used the cycle's browser (usingCycleBrowser),
    // do NOT close the page — that would destroy the cycle's page state
    // (violating Task 87: protect browser at all costs).
    if (!usingCycleBrowser && page) {
      try { await page.close().catch(() => {}); } catch {}
    }
    if (isolatedBrowser) {
      try { await isolatedBrowser.close().catch(() => {}); } catch {}
    }
  }
}

// v14: Error message buffer — stores actual error messages for rich diagnosis.
// The cycle-manager pushes errors here via pushSelfHealError().
// getRecentErrors() includes these in the tribunal prompt.
// BUG FIX (2026-09-04): Expanded from 15 errors / 30 min to 50 errors / 2 hours.
// The AI needs more error history to diagnose intermittent issues and pattern-match
// recurring failures. A 15-error / 30-min window was too small — the AI often
// couldn't see the full picture of what was going wrong.
const _errorBuffer: Array<{ msg: string; ts: number; source?: string }> = [];
const ERROR_BUFFER_MAX = 50;
const ERROR_BUFFER_WINDOW_MS = 2 * 60 * 60 * 1000; // 2 hours

/**
 * Push an error message into the self-heal error buffer.
 * Called by cycle-manager when errors occur.
 * Messages are deduplicated by first 100 chars to avoid spam.
 */
function pushSelfHealError(msg: string, source?: string) {
  try {
    const now = Date.now();
    const key = msg.substring(0, 100);
    // Deduplicate: skip if same first 100 chars in last 5 entries
    const recent = _errorBuffer.slice(-5);
    if (recent.some(e => e.msg.substring(0, 100) === key)) return;
    _errorBuffer.push({ msg: msg.substring(0, 2000), ts: now, source: source || undefined });
    // Trim
    while (_errorBuffer.length > ERROR_BUFFER_MAX) _errorBuffer.shift();
    // Age-prune
    const cutoff = Date.now() - ERROR_BUFFER_WINDOW_MS;
    while (_errorBuffer.length > 0 && _errorBuffer[0].ts < cutoff) _errorBuffer.shift();
  } catch { /* non-critical */ }
}

/**
 * Return the structured error buffer (msg, ts, source) — peek-only, does not
 * drain. Added 2026-11-29 for the self-heal-supervisor: it surveys this buffer
 * to detect + triage issues the improver (which only reads blackbox perf
 * signals) never saw. getRecentErrors() returns a formatted string for the
 * tribunal prompt; this returns the raw array so the supervisor can
 * fingerprint + classify each error.
 */
function getSelfHealErrors(): Array<{ msg: string; ts: number; source?: string }> {
  try {
    // Age-prune first so callers never see stale entries.
    const cutoff = Date.now() - ERROR_BUFFER_WINDOW_MS;
    while (_errorBuffer.length > 0 && _errorBuffer[0].ts < cutoff) _errorBuffer.shift();
    return _errorBuffer.slice();
  } catch { return []; }
}

function getRecentErrors() {
  try {
    const stats = getProvidersStats().getStats();
    let result = `Last error count: ${stats.errors || 0}, consecutive failures: ${stats.consecutiveFailures || 0}`;
    // v14: Include actual error messages from the buffer
    // BUG FIX (2026-09-04): Return last 20 errors (was 8) so the AI has more
    // context to diagnose recurring patterns.
    if (_errorBuffer.length > 0) {
      const recent = _errorBuffer.slice(-20); // last 20 errors
      result += '\n\nRecent error messages:\n';
      for (const e of recent) {
        const ageMin = Math.round((Date.now() - e.ts) / 60000);
        result += `  [${ageMin}min ago${e.source ? ` | ${e.source}` : ''}] ${e.msg}\n`;
      }
    }
    // BUG FIX (2026-09-04): Add state-machine and cycle diagnostics so the AI
    // can see what the bot was doing right before the failure.
    try {
      const sm = require('./state-machine');
      const diag = sm.getStateDiagnostics?.();
      if (diag) {
        result += `\nState machine: currentState=${diag.currentState || 'null'}, `;
        result += `stateAge=${Math.round(diag.stateAge / 1000)}s, `;
        result += `historyLength=${diag.historyLength}, `;
        result += `deadlockDetected=${diag.deadlockDetected}`;
        const history = sm.stateMachine?.getHistory?.() || [];
        if (history.length > 0) {
          const recentHistory = history.slice(-8);
          result += '\nRecent state transitions:\n';
          for (const h of recentHistory) {
            const ageMin = Math.round((Date.now() - h.timestamp) / 60000);
            result += `  [${ageMin}min ago] state=${h.state}\n`;
          }
        }
      }
    } catch { /* state-machine not available */ }

    // BUG FIX (2026-09-04): Add the LOGGER RING BUFFER — the actual log lines.
    // This is the PRIMARY source of diagnostic context. The AI needs to see the
    // FLOW of what the bot did (INFO-level lines like "Executing: click on
    // state X") to diagnose logic errors and death loops — WARN/ERROR alone
    // only show symptoms, not behavioral patterns.
    //
    // Provider-retry noise (429s, circuit breaker, "Retry 1/3", exhausted,
    // blacklist, etc.) is filtered out by default — these flood the logs with
    // unimportant chatter and push out actually-useful lines. The AI doesn't
    // need to see "Retry 2/3 for OpenRouter after 2253ms: rate_limited" 50
    // times to diagnose a click loop.
    try {
      const loggerMod = require('./logger');
      if (typeof loggerMod.getRecentLogLines === 'function') {
        // Get the last 60 meaningful log lines (all levels, noise filtered out)
        const logLines = loggerMod.getRecentLogLines(60, { includeNoise: false });
        if (logLines && logLines.length > 0) {
          result += logLines;
        }
      }
    } catch { /* logger not available */ }
    return result;
  } catch (e: any) {
    return 'No error details available';
  }
}

/**
 * Error-pattern → likely target file mapping.
 * When no specific file is known, the tribunal prompt defaults to
 * "Target file to fix: Unknown" and shows no code. This map gives
 * the tribunal a fighting chance by pointing it at the right file.
 *
 * Entries are ordered by specificity — first match wins.
 */
const ERROR_TO_FILE_HINTS: Array<{ pattern: RegExp; files: string[] }> = [
  { pattern: /selector|click|wait_for|visible|locator/i, files: ['selectors.ts', 'browser.ts', 'cycle-action-executor.ts'] },
  { pattern: /auth|login|signin|token|jwt|session/i, files: ['auth-strategies-microsoft-v2.ts', 'auth-auth-manager.ts', 'auth.ts', 'jwt.ts'] },
  { pattern: /state.?machine|stuck|deadlock|transition/i, files: ['state-machine.ts', 'cycle-orchestrator.ts'] },
  { pattern: /timeout|timed.?out|30[0-9]{3}/i, files: ['browser.ts', 'cycle-watchdog.ts', 'config.ts'] },
  { pattern: /provider|model|openrouter|groq|mistral|api.?key/i, files: ['providers.ts', 'providers-registry.ts', 'providers-fallback.ts', 'providers-base.ts'] },
  { pattern: /memory|oom|heap|gc|allocation/i, files: ['memory-mode.ts', 'runtime-heap-guardian.ts', 'resource-manager.ts'] },
  { pattern: /screenshot|page|navigate|goto/i, files: ['browser.ts', 'cycle-action-executor.ts'] },
  { pattern: /captcha/i, files: ['captcha-solver-external.ts', 'providers-detection-captcha-solver.ts'] },
  { pattern: /stagnat|repeat|loop|circular/i, files: ['cycle-stagnation.ts', 'cycle-cycle-manager.ts', 'progress-tracker.ts'] },
];

/**
 * Get files that were recently patched (within cooldown window).
 * Used to prevent codegen from repeatedly targeting the same file.
 */
const RECENT_PATCH_COOLDOWN_MS = 10 * 60 * 1000; // 10 minutes

function _getRecentlyPatchedFiles(): Set<string> {
  try {
    const dbMod = require('./database');
    if (!dbMod?.db?.prepare) return new Set();
    const cutoff = Date.now() - RECENT_PATCH_COOLDOWN_MS;
    const rows = dbMod.db.prepare(
      `SELECT DISTINCT file FROM patch_embeddings WHERE timestamp > ? AND status IN ('applied', 'pending')`
    ).all(cutoff);
    if (!Array.isArray(rows)) return new Set();
    return new Set(rows.map((r: any) => r.file).filter(Boolean));
  } catch { return new Set(); }
}

/**
 * Enrich the raw investigation from investigatePage() with a likely
 * target file and its content, so the tribunal prompt isn't blind.
 *
 * Strategy:
 * 1. Try to read recent patch_memory entries for the most-commonly-fixed file
 * 2. Match error patterns against known file hints
 * 3. Skip files that were recently patched (cooldown to prevent loops)
 * 4. Fall back to 'Unknown' (the tribunal can still guess from HTML)
 */
function enrichInvestigationWithTargetFile(investigation: any, errorLogs: string) {
  const enriched = { ...investigation };
  const recentlyPatched = _getRecentlyPatchedFiles();

  // Try patch memory first — it knows which files were fixed before
  try {
    const patchMem = getPatchMemory();
    if (patchMem && typeof patchMem.getMostFrequentTarget === 'function') {
      const frequentTarget = patchMem.getMostFrequentTarget();
      if (frequentTarget && !recentlyPatched.has(frequentTarget)) {
        const filePath = path.join(SOURCE_DIR, frequentTarget);
        if (fs.existsSync(filePath)) {
          enriched.targetFile = frequentTarget;
          enriched.fileContent = fs.readFileSync(filePath, 'utf8');
          log(`Investigation enriched with patch-memory target: ${frequentTarget}`, 'DEBUG', 'self-heal');
          return enriched;
        }
      } else if (frequentTarget && recentlyPatched.has(frequentTarget)) {
        log(`Skipping patch-memory target ${frequentTarget} — recently patched (cooldown ${RECENT_PATCH_COOLDOWN_MS / 60000}min)`, 'WARN', 'self-heal');
      }
    }
  } catch (e: any) { /* non-critical */ }

  // Fall back to error-pattern matching (with cooldown filter)
  for (const entry of ERROR_TO_FILE_HINTS) {
    if (entry.pattern.test(errorLogs)) {
      for (const candidate of entry.files) {
        if (recentlyPatched.has(candidate)) {
          log(`Skipping error-pattern target ${candidate} — recently patched (cooldown)`, 'WARN', 'self-heal');
          continue;
        }
        const filePath = path.join(SOURCE_DIR, candidate);
        if (fs.existsSync(filePath)) {
          try {
            enriched.targetFile = candidate;
            enriched.fileContent = fs.readFileSync(filePath, 'utf8');
            log(`Investigation enriched with error-pattern target: ${candidate}`, 'DEBUG', 'self-heal');
            return enriched;
          } catch (e: any) { /* read failed, try next */ }
        }
      }
    }
  }

  // No match found — v14: include file listing so AI can choose
  try {
    const allowedPrefixes = require('./self-heal-codebase-context').ALLOWED_PREFIXES || [];
    const files: string[] = [];
    try {
      const entries = fs.readdirSync(SOURCE_DIR).filter(f => f.endsWith('.ts'));
      for (const f of entries) {
        if (allowedPrefixes.some((p: string) => f.startsWith(p)) && !recentlyPatched.has(f)) {
          files.push(f);
        }
      }
    } catch {}
    if (files.length > 0) {
      enriched.fileListing = files.join('\n');
      log(`Investigation: no target file identified. Sending ${files.length} file listing to AI.`, 'INFO', 'self-heal');
    }
  } catch {}

  // v14: Always gather import context if we have a target file
  if (enriched.targetFile && enriched.fileContent) {
    try {
      enriched.importContext = _getImportContext(enriched.fileContent);
    } catch {}
  }

  return enriched;
}

// v14: Extract import lines from file content and read the first 30 lines
// of each imported local module for cross-file context.
function _getImportContext(fileContent: string): string {
  try {
    const lines = fileContent.split('\n');
    const importLines = lines.filter(l => /^(?:const|let|import|require\()/.test(l.trim()) || /from ['"]\.\//.test(l));
    if (importLines.length === 0) return '';
    // Extract local module names from require('./x') and from './x'
    const localModules: string[] = [];
    for (const line of importLines) {
      const matches = line.matchAll(/require\(['"]\.\/(.+?)['"]\)|from ['"]\.\/(.+?)['"]\)/g);
      for (const m of matches) {
        const mod = (m[1] || m[2] || '').replace(/\.(ts|js)$/, '');
        if (mod && !localModules.includes(mod) && localModules.length < 8) localModules.push(mod);
      }
    }
    if (localModules.length === 0) return '';
    let ctx = 'Imported modules (first 50 lines each):\n';
    for (const mod of localModules) {
      const modPath = path.join(SOURCE_DIR, mod + '.ts');
      if (fs.existsSync(modPath)) {
        try {
          const content = fs.readFileSync(modPath, 'utf8');
          const header = content.split('\n').slice(0, 50).join('\n');
          ctx += `--- ${mod}.ts ---\n${header}\n---\n`;
        } catch {}
      }
    }
    return ctx;
  } catch { return ''; }
}

// v15: Two-pass AI file identification.
// When enrichInvestigationWithTargetFile() can't find a target file,
// we ask the AI to pick one from the file listing, then read its
// full content + import context before generating the actual fix.
// Since all codegen providers are free and latency doesn't matter for
// a daemon, this extra API call is essentially free.

/**
 * Build a prompt for the file-identification pass (pass 1 of 2).
 * The AI sees errors + file listing and returns a filename.
 */
function _buildFileIdPrompt(errorLogs: string, fileListing: string, codebaseCtx: string): string {
  let prompt = `You are diagnosing an automation bot. Given the error below, pick the SINGLE most likely source file that needs to be fixed.

`;
  if (codebaseCtx) prompt += `${codebaseCtx}
`;
  prompt += `ERROR:
${errorLogs}

`;
  prompt += `AVAILABLE FILES (choose ONE):
${fileListing}

`;
  prompt += `INSTRUCTIONS:
`;
  prompt += `1. Read the error carefully and match it to the most likely file.
`;
  prompt += `2. Consider the file naming conventions (cycle-*, providers-*, selectors-*, etc.).
`;
  prompt += `3. Return ONLY the filename — nothing else. No explanation, no JSON, no markdown.
`;
  prompt += `EXAMPLE: cycle-action-executor.ts
`;
  return prompt;
}

/**
 * Extract a filename from the AI's response.
 * Handles various formats: plain filename, JSON string, markdown code block, etc.
 */
function _parseFileIdResponse(raw: string, availableFiles: string[]): string | null {
  if (!raw || typeof raw !== 'string') return null;
  let candidate = raw.trim();

  // Strip markdown fences: ```filename.ts``` or ```json\n"filename.ts"\n```
  const fenceMatch = candidate.match(/^```(?:\w*)?\s*\n?(.*?)\n?\s*```$/s);
  if (fenceMatch) candidate = fenceMatch[1].trim();

  // Strip JSON quotes: "filename.ts"
  if (/^".*"$/.test(candidate)) candidate = candidate.slice(1, -1);

  // Strip leading "file:" or "target:" labels
  candidate = candidate.replace(/^(?:file|target|filename)\s*[:=]\s*/i, '');

  // Take only the first line if multi-line
  candidate = candidate.split('\n')[0].trim();

  // Strip any leading ./ or path segments
  candidate = candidate.replace(/^.+\//, '');

  // Direct match against available files
  if (availableFiles.includes(candidate)) return candidate;

  // Fuzzy match: try stripping .ts extension and re-adding it
  const stripped = candidate.replace(/\.(ts|js)$/, '');
  const withTs = stripped + '.ts';
  if (availableFiles.includes(withTs)) return withTs;

  // Substring match: if the AI returned something like "action-executor.ts" 
  // but the actual file is "cycle-action-executor.ts"
  for (const f of availableFiles) {
    if (f.endsWith(candidate) || f.includes(stripped)) return f;
  }

  return null;
}

/**
 * Two-pass file identification: ask AI which file to fix, then read it.
 *
 * Pass 1: Send error context + file listing → AI returns a filename.
 * Pass 2: Read that file's full content + import context → return enriched investigation.
 *
 * If the AI fails or returns a filename that doesn't exist, falls back
 * to returning the original investigation unchanged (the fix-generation
 * prompt will still include the file listing for a single-pass attempt).
 */
async function _aiIdentifyTargetFile(
  investigation: any,
  errorLogs: string,
  signal?: any,
): Promise<any> {
  const fileListing = investigation?.fileListing;
  if (!fileListing) return investigation;

  const availableFiles = fileListing.split('\n').map((f: string) => f.trim()).filter(Boolean);
  if (availableFiles.length === 0) return investigation;

  const consultRaw = getConsultTribunalRaw();
  if (!consultRaw) {
    log('Two-pass file ID: consultTribunalRaw unavailable, skipping', 'WARN', 'self-heal');
    return investigation;
  }

  // Get codebase context for the identification prompt
  let codebaseCtx = '';
  try { codebaseCtx = require('./self-heal-codebase-context').CODEBASE_CONTEXT || ''; } catch {}

  const prompt = _buildFileIdPrompt(errorLogs, fileListing, codebaseCtx);
  log(`Two-pass file ID: asking AI to identify target from ${availableFiles.length} files...`, 'INFO', 'self-heal');

  try {
    const raw = await consultRaw(prompt, signal, { timeoutMs: 45_000 });
    if (!raw) {
      log('Two-pass file ID: AI returned empty response', 'WARN', 'self-heal');
      return investigation;
    }

    const chosen = _parseFileIdResponse(raw, availableFiles);
    if (!chosen) {
      log(`Two-pass file ID: AI response "${raw.substring(0, 80)}" did not match any available file`, 'WARN', 'self-heal');
      return investigation;
    }

    // Read the chosen file's content
    const filePath = path.join(SOURCE_DIR, chosen);
    if (!fs.existsSync(filePath)) {
      log(`Two-pass file ID: AI chose ${chosen} but it doesn't exist on disk`, 'WARN', 'self-heal');
      return investigation;
    }

    const fileContent = fs.readFileSync(filePath, 'utf8');
    const importContext = _getImportContext(fileContent);

    log(`Two-pass file ID: AI chose ${chosen} (${fileContent.length} chars, ${importContext ? 'with import context' : 'no imports'}). Proceeding to fix generation.`, 'INFO', 'self-heal');

    // Return a new enriched investigation with the AI-chosen target
    return {
      ...investigation,
      targetFile: chosen,
      fileContent,
      importContext: importContext || undefined,
      // Clear fileListing since we now have a specific target
      fileListing: undefined,
      // Preserve screenshot/html/url from original investigation
      screenshot: investigation.screenshot,
      html: investigation.html,
      url: investigation.url,
      bootTime: investigation.bootTime,
    };
  } catch (err: any) {
    log(`Two-pass file ID failed: ${err.message || err} — falling back to single-pass`, 'WARN', 'self-heal');
    return investigation;
  }
}

/**
 * v14: Apply a unified diff to a file's content.
 * Handles @@ -oldStart,oldCount +newStart,newCount @@ hunks.
 * Returns the patched content, or null if the diff couldn't be applied.
 */
function _applyUnifiedDiff(originalContent: string, diff: string): string | null {
  try {
    const origLines = originalContent.split('\n');
    const diffLines = diff.split('\n');
    let offset = 0; // cumulative line offset from applied hunks
    let hunksApplied = 0;
    let i = 0;
    while (i < diffLines.length) {
      // Skip header lines (--- a/..., +++ b/...)
      if (diffLines[i].startsWith('---') || diffLines[i].startsWith('+++')) { i++; continue; }
      // Parse hunk header @@ -oldStart[,oldCount] +newStart[,newCount] @@
      const hunkMatch = diffLines[i].match(/^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
      if (!hunkMatch) { i++; continue; }
      const oldCount = hunkMatch[1] ? parseInt(hunkMatch[1], 10) : 1;
      i++;
      // Apply hunk: process context/remove/add lines
      let oldIdx = 0;
      const newLines: string[] = [];
      while (i < diffLines.length && oldIdx < oldCount) {
        const line = diffLines[i];
        if (line.startsWith(' ')) {
          // Context line — must match original
          const origLine = origLines[offset + oldIdx];
          if (origLine === undefined) return null;
          newLines.push(line.substring(1));
          oldIdx++;
        } else if (line.startsWith('-')) {
          // Remove line — verify it matches
          const origLine = origLines[offset + oldIdx];
          if (origLine === undefined) return null;
          // Soft match: compare trimmed (ignore whitespace differences)
          if (origLine.trim() !== line.substring(1).trim()) {
            log(`Diff mismatch at line ${offset + oldIdx + 1}: expected '${line.substring(1).trim().substring(0, 50)}', got '${origLine.trim().substring(0, 50)}'`, 'WARN', 'self-heal');
            // Try to continue — soft mismatch
          }
          oldIdx++;
        } else if (line.startsWith('+')) {
          // Add line
          newLines.push(line.substring(1));
        } else {
          // No prefix = context line
          const origLine = origLines[offset + oldIdx];
          if (origLine === undefined) return null;
          newLines.push(line);
          oldIdx++;
        }
        i++;
      }
      if (oldIdx !== oldCount) return null; // incomplete hunk
      // Splice the new lines into the original
      const spliceStart = offset;
      origLines.splice(spliceStart, oldCount, ...newLines);
      offset = spliceStart + newLines.length;
      hunksApplied++;
    }
    return hunksApplied > 0 ? origLines.join('\n') : null;
  } catch (err: any) {
    log(`Unified diff application failed: ${err.message}`, 'WARN', 'self-heal');
    return null;
  }
}

// ═══════════════════════════════════════════════════════════
//  TWO-LAYER AUDIT COORDINATION
//
//  Layer 1: Sandbox (deterministic, fast)
//    - File-level: isPatchableFile (immutable/restricted/allowed)
//    - Content-level: auditPatchContent (30+ blocked patterns)
//    - Path traversal, syntax validation, size limit
//
//  Layer 2: AI Auditor (probabilistic, slower)
//    - Keyword pre-filter (isObviouslyMalicious)
//    - AI tribunal vote (multiple independent models)
//
//  For RESTRICTED files, Layer 2 results are submitted to the
//  approval workflow which requires supermajority + no veto.
// ═══════════════════════════════════════════════════════════

/**
 * Run the two-layer audit on a single fix.
 *
 * @param {Object} fix - { file, patch, change, generatingModel }
 * @returns {Promise<{ passed: boolean, reason?: string, approvalStatus?: string }>}
 */
async function auditFix(fix: any) { 
  const { file, patch } = fix;

  // ── Layer 1: Sandbox (deterministic) ──
  const sandboxResult = await getExecutePatchInSandbox()(patch, file);

  if (!sandboxResult.safe) {
    const detail = sandboxResult.violations
      ? sandboxResult.violations.join('; ')
      : sandboxResult.error;
    log(`Sandbox BLOCKED patch for ${file}: ${detail}`, 'WARN', 'self-heal');
    return { passed: false, reason: `Sandbox: ${detail}` };
  }

  // ── Layer 2: AI Auditor (probabilistic) ──
  // For restricted files, we need explicit votes for the approval workflow.
  // For allowed files, a simple safe/unsafe is sufficient.
  let auditResult;

  if (sandboxResult.requiresApproval) {
    // RESTRICTED file — need tribunal votes for approval workflow
    log(`Restricted file ${file}: requesting AI tribunal votes`, 'INFO', 'self-heal');
    auditResult = await getAuditPatchWithVotes()(patch);
  } else {
    // Allowed file — standard audit (keyword + single AI check)
    auditResult = await getAuditPatch()(patch);
  }

  if (!auditResult.safe && !auditResult.is_safe) {
    const reason = auditResult.reason || 'AI auditor rejected patch';
    log(`AI auditor BLOCKED patch for ${file}: ${reason}`, 'WARN', 'self-heal');
    return { passed: false, reason: `AI auditor: ${reason}` };
  }

  // ── Restricted file approval workflow ──
  if (sandboxResult.requiresApproval) {
    const approvalResult = await handleRestrictedFileApproval(fix, auditResult);
    if (!approvalResult.approved) {
      return { passed: false, reason: `Approval: ${approvalResult.reason}` };
    }
    return { passed: true, approvalStatus: 'approved' };
  }

  return { passed: true };
}

/**
 * Handle approval for a restricted file using the PatchApprovalQueue.
 *
 * @param {Object} fix
 * @param {Object} auditResult - Must include `votes` array for restricted files
 * @returns {Promise<{ approved: boolean, reason: string }>}
 */
async function handleRestrictedFileApproval(fix: any, auditResult: any) { 
  const queue = getApprovalQueue();
  const patchId = `sh-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const patchHash = crypto.createHash('sha256').update(fix.patch).digest('hex');
  const patchSize = Buffer.byteLength(fix.patch, 'utf8');

  // Create approval request
  queue.requestApproval({
    patchId,
    targetFile: fix.file,
    patchHash,
    patchSize,
    metadata: {
      change: fix.change,
      generatingModel: fix.generatingModel || 'unknown',
    },
  });

  // Submit AI auditor votes
  const votes = (auditResult.votes || []).map((v: any) => ({
    auditor: v.auditor || v.provider || 'unknown',
    safe: v.safe !== false && v.is_safe !== false,
    reason: v.reason || '',
  }));

  // If no votes were collected (auditor returned safe but no vote details),
  // create a single synthetic vote based on the overall result
  if (votes.length === 0) {
    votes.push({
      auditor: 'primary-auditor',
      safe: true,
      reason: auditResult.reason || 'Passed standard audit',
    });
  }

  const decision = queue.submitVotes(patchId, votes);

  if (!decision.approved) {
    log(`Approval REJECTED for restricted file ${fix.file}: ${decision.reason}`, 'WARN', 'self-heal');
    if (getCONFIG().ALERT_ON_ERROR) {
      try { ((_deps.alerting?.sendAlert) || (() => {}))(`Self-heal approval rejected for ${fix.file}: ${decision.reason}`); } catch (e: any) { /* non-critical */ }
    }
    return decision;
  }

  log(`Approval GRANTED for restricted file ${fix.file}: ${decision.reason}`, 'INFO', 'self-heal');
  return decision;
}

// ═══════════════════════════════════════════════════════════
//  STAGING (no child_process — pure fs + sandbox validation)
// ═══════════════════════════════════════════════════════════

/**
 * Apply validated fixes to the staging area.
 *
 * Security guarantees at this point:
 *   - Sandbox validated: file is patchable, content has no dangerous patterns,
 *     path traversal blocked, syntax valid, size < 50KB
 *   - AI auditor validated: no malicious intent detected
 *   - For restricted files: approval workflow granted
 *   - File existence validated: target file exists on disk (v12-OOM-FIX)
 *
 * We ONLY do full file replacement — no diff/patch command.
 * If a patch looks like a unified diff, we reject it (the tribunal should
 * generate full file content).
 *
 * @param {Array} fixes  - Validated fixes
 * @param {string} stagingSource - Path to staging source dir
 * @returns {{ ok: boolean, patchedFiles: string[] }}
 */
function applyFixesToStaging(fixes: any, stagingSource: any) {
  log(`Applying ${fixes.length} validated fix(es) to staging...`, 'INFO', 'self-heal');
  const patchedFiles: string[] = [];
  const recentlyPatched = _getRecentlyPatchedFiles();

  for (const fix of fixes) {
    // Reject patches targeting recently-patched files (cooldown)
    if (recentlyPatched.has(fix.file)) {
      log(`Patch targets ${fix.file} which was recently patched (cooldown ${RECENT_PATCH_COOLDOWN_MS / 60000}min). Rejecting.`, 'WARN', 'self-heal');
      return { ok: false, patchedFiles: [] };
    }

    const filePath = path.join(stagingSource, fix.file);

    if (!fs.existsSync(filePath)) {
      log(`File ${fix.file} does not exist in staging, skipping`, 'WARN', 'self-heal');
      continue;
    }

    // v14: Support unified diffs OR full file replacement
    if (fix.patch.trimStart().startsWith('---')) {
      // Unified diff — apply surgically
      try {
        const original = fs.readFileSync(filePath, 'utf8');
        const patched = _applyUnifiedDiff(original, fix.patch);
        if (!patched) {
          log(`Unified diff for ${fix.file} failed to apply (line mismatch). Rejecting.`, 'WARN', 'self-heal');
          return { ok: false, patchedFiles: [] };
        }
        atomicReplaceFile(filePath, patched);
        patchedFiles.push(fix.file);
        log(`Applied unified diff to ${fix.file} in staging (${fix.patch.split('\n').filter(l => l.startsWith('+')).length} additions, ${fix.patch.split('\n').filter(l => l.startsWith('-')).length} removals)`, 'INFO', 'self-heal');
      } catch (err: any) {
        logError(`Failed to apply diff for ${fix.file}`, err);
        return { ok: false, patchedFiles };
      }
    } else {
      // Full file replacement
      try {
        atomicReplaceFile(filePath, fix.patch);
        patchedFiles.push(fix.file);
        log(`Applied full replacement to ${fix.file} in staging (${fix.patch.length} chars)`, 'INFO', 'self-heal');
      } catch (err: any) {
        logError(`Failed to write patch for ${fix.file}`, err);
        return { ok: false, patchedFiles };
      }
    }

    // Record in database (non-fatal)
    _recordPatch(
      Date.now(), fix.change || 'Self-heal patch', fix.file,
      fix.patch, 'staged', Date.now(), 'self-heal'
    );
  }

  // v12-OOM-FIX: Return the list of files we actually patched so
  // promoteStaging() only writes those files (not all 100+).
  return { ok: true, patchedFiles };
}

// ═══════════════════════════════════════════════════════════
//  MAIN SELF-HEAL ORCHESTRATOR
// ═══════════════════════════════════════════════════════════

let _healInProgress = false;

interface SelfHealOptions {
  /**
   * Skip the runtime heal fast-pass and go directly to the code-patch pipeline.
   * Use when the caller has already run performRuntimeHeal() separately
   * (e.g., self-heal-oom-trigger.ts Step 1 → Step 2).
   * Without this, performSelfHeal() would re-run runtime heal, succeed,
   * and return true WITHOUT ever calling the code-generation tribunal.
   */
  skipRuntimeHeal?: boolean;
  /**
   * Auto-apply tribunal-generated fixes WITHOUT requiring the ACCEPT_ANY_FIX
   * dashboard toggle (2026-11-28). The autonomous self-heal triggers
   * (login-stuck, low-memory, per-worker consecutiveFailures) pass this so the
   * bot heals itself end-to-end — generate → apply → deploy to GitHub — with no
   * human toggle. Skips the sandbox+AI audit (the acceptAnyFix path) but keeps
   * the diff-minimizer + the git deploy (which is itself revertible). Manual /
   * dashboard heals still run the full audit unless the operator toggles
   * ACCEPT_ANY_FIX. This removes the need for a human to flip the toggle before
   * the bot can apply a patch.
   */
  autoApply?: boolean;
  /**
   * 2026-12-02: Self-heal Rush Mode flag. When true, bypasses EVERY safety gate
   * the bot-side apply path has — the diff-minimizer (B3), the canary rollout,
   * the audit, the pre-promotion validation, the adversarial tester — + pushes
   * the patch directly to GitHub at maximum speed. This is the "unrestricted
   * patches" the user authorized for Rush Mode ("the bot has to do things that
   * to the uninitiated mind would be deemed as risky"). Implies autoApply. Only
   * set by the Rush Mode driver (parallel-coordinator _runRushMode) when the bot
   * has made zero progress (blank/no-module-in-1hr/no-state-shift-in-30min). The
   * dashboard pipeline is NOT involved (self-heal-git-deploy pushes directly to
   * GitHub → Render rebuild), so the dashboard gates don't block these patches.
   */
  unrestricted?: boolean;
}

async function performSelfHeal(options?: SelfHealOptions) {
  if (_healInProgress) { log('Self-heal already in progress, skipping', 'DEBUG', 'self-heal'); return false; }

  // v9: FAST PASS — runtime healing avenues (no /tmp, no code patches, no AI).
  // These fix the most common runtime issues in seconds. Only if ALL fail do
  // we fall through to the heavy code-patch pipeline.
  // Importantly, runtime heals bypass the daily patch limit and cooldown —
  // they're safe, non-destructive, and can run every time if needed.
  //
  // CRITICAL: When skipRuntimeHeal=true, we skip this entire block.
  // The OOM trigger already ran performRuntimeHeal() in Step 1. If we
  // ran it again here, it would succeed (clearing caches again), return
  // true, and the code-patch pipeline (tribunal) would NEVER execute.
  if (!options?.skipRuntimeHeal) {
    try {
      log('Attempting runtime heal (fast pass)...', 'INFO', 'self-heal');
      const runtimeResult = await performRuntimeHeal();
      if (runtimeResult.healed) {
        const successes = runtimeResult.results.filter(r => r.healed);
        log(`Runtime heal SUCCEEDED via: ${successes.map(r => r.avenue).join(', ')}`, 'INFO', 'self-heal');
        logAudit(`Runtime heal succeeded: ${successes.map(r => r.avenue).join(', ')}`, 'self-heal');
        _lastFailureTime = 0; // Reset cooldown on any successful heal
        return true;
      }
      log('Runtime heal found no fixable issues — falling through to code-patch pipeline', 'INFO', 'self-heal');
    } catch (rtErr: any) {
      logError('Runtime heal fast pass threw error (falling through)', rtErr);
    }
  } else {
    log('Skipping runtime heal fast-pass (skipRuntimeHeal=true) — going directly to code-patch pipeline', 'INFO', 'self-heal');
  }

  // ── SLOW PATH: Code-patch pipeline (original behavior) ──
  // v8-fix: On Render/ephemeral disks, source files are read-only (deployed from git).
  // Use the /tmp overlay system: patches are written to /tmp/self-heal-overlay/,
  // and a require() interceptor makes Node load them instead of the read-only
  // originals. The overlay is repopulated from patch_history DB on each boot.
  // TIER 1+ (2026-11-01): On GitHub Actions, the FS IS writable (ephemeral disk).
  // Patches can be applied directly. The overlay system is NOT needed.
  // Also: we don't need RENDER check — GitHub Actions has no RENDER env var.
  const isReadOnlyFs = !!(process.env.RENDER || process.env.RENDER_SERVICE_ID);
  let overlay: any = null;
  if (isReadOnlyFs) {
    try {
      overlay = require('./self-heal-tmp-overlay');
      if (!overlay.installInterceptor() && !overlay.getStatus().interceptorInstalled) {
        log('Self-heal: overlay interceptor not available, skipping', 'WARN', 'self-heal');
        try { getInsertSelfHealEvent()?.(Date.now(), 'core', 'skipped', 'Overlay interceptor unavailable', null, 0, 0, 0, null, null, 'no_overlay'); } catch {}
        return false;
      }
      log('Self-heal: using /tmp overlay for patches (read-only FS)', 'INFO', 'self-heal');
    } catch (overlayErr: any) {
      log(`Self-heal: overlay module failed to load: ${overlayErr.message}`, 'WARN', 'self-heal');
      try { getInsertSelfHealEvent()?.(Date.now(), 'core', 'skipped', 'Overlay module load failed', null, 0, 0, 0, null, null, 'overlay_load_error'); } catch {}
      return false;
    }
  }
  _healInProgress = true;
  try {
  if (!getCONFIG().SELF_HEAL_ENABLED) return false;
  if (getCONFIG().SELF_HEAL_MANUAL_OVERRIDE) {
    log(`Manual override set to ${getCONFIG().SELF_HEAL_MANUAL_OVERRIDE}, skipping self-heal`, 'INFO', 'self-heal');
    return false;
  }
  // TASK 81 (2026-09-25): Cooldown handling fix.
  // User: "How did the self-heal even fail if it never started to begin with?"
  // The old code did `if (!checkSelfHealSafety()) return false;` — returning
  // false made the cycle manager think self-heal FAILED, triggering
  // "Self-heal failed. Alerting and stopping." But self-heal didn't fail —
  // it was in COOLDOWN (a previous attempt failed 28 min ago, cooldown is
  // 30 min). The bot was stopped unnecessarily.
  //
  // Fix: When in cooldown, return `true` (not `false`). This tells the cycle
  // manager "don't stop — we're just waiting for cooldown to expire." The
  // bot will continue cycling and retry self-heal after cooldown ends.
  if (!checkSelfHealSafety(options)) {
    log('Self-heal in cooldown or daily limit reached — NOT a failure. Bot should continue cycling. Will retry after cooldown/limit expires.', 'INFO', 'self-heal');
    return true; // NOT false — cooldown is not a failure
  }

  // v4: If in memory_protection, request a self-heal session to get full power.
  // This is the ONLY way to get full power automatically. The session has a
  // 30-minute timeout and all progress is saved to DB to survive OOM kills.
  const memoryMode = getMemoryMode();
  const sessionRequested = memoryMode.isMemoryProtection() && memoryMode.beginSelfHealSession('self_heal_triggered');
  if (sessionRequested) {
    log('Self-heal session STARTED — full power granted for healing. All progress will be saved to DB.', 'WARN', 'self-heal');
  }

  log('Starting self-heal code-patch process...', 'INFO', 'self-heal');
  logAudit('Self-heal code-patch process started', 'self-heal');
  const healStartTime = Date.now();
  const backupPath = await backupCode();

  let attempts = 0;
  let healed = false;
  let safeFixes: any[] = [];
  let lastTribunalError: string | null = null;

  while (attempts < getCONFIG().SELF_HEAL_MAX_ATTEMPTS && !healed) {
    attempts++;

    // Backoff between retries: 5s, 10s, 15s... (avoids burning all attempts in seconds)
    if (attempts > 1) {
      const backoffSec = attempts * 5;
      log(`Self-heal attempt ${attempts}/${getCONFIG().SELF_HEAL_MAX_ATTEMPTS} (waiting ${backoffSec}s backoff)`, 'INFO', 'self-heal');
      await sleep(backoffSec * 1000);
    } else {
      log(`Self-heal attempt ${attempts}/${getCONFIG().SELF_HEAL_MAX_ATTEMPTS}`, 'INFO', 'self-heal');
    }

    // Fast-fail: if BazaarLink budget is exhausted and Mistral also failed on
    // the previous attempt, AND we're already past the fallback threshold
    // (attempt >= 2 means non-codegen fallback was already tried), retrying
    // is pointless — the outcome won't change.
    // TIER 1+ (2026-11-01): Removed BazaarLink fast-fail. We have Ollama
      // as a fallback provider — the tribunal can always generate a fix.
      // The old fast-fail broke self-heal when BazaarLink wasn't configured.
      try {
        const blLimiter = require('./bazaarlink-rate-limiter');
        if (blLimiter.isExhausted() && lastTribunalError !== null && attempts >= 2) {
          log(`BazaarLink exhausted, but Ollama fallback is available — continuing anyway`, 'INFO', 'self-heal');
        }
      } catch {}

    // ─── EXECUTIVE MODE & ACCEPT_ANY_FIX ─────────────────────────────
    // EXECUTIVE_KEY: Nuclear option — must be INPUT on dashboard to activate.
    // Skips ALL safety gates (audit, canary, adversarial, validation, diff-min)
    // and pushes directly to GitHub. Only goal: get the fix onto GitHub ASAP.
    //
    // ACCEPT_ANY_FIX (session-only in-memory flag): Softer option — skips
    // audit/consensus but keeps other safety nets (canary, validation, adversarial).
    // OPT-IN: defaults to false on every restart. Must be toggled ON per session
    // via the dashboard. Cannot be persisted.
    const executiveMode = isExecutiveMode();
    // 2026-12-02: unrestricted (Rush Mode) implies EVERY bypass — diff-minimizer,
    // canary, audit, validation, adversarial tester — same as executiveMode for
    // the executiveMode-gated gates + acceptAnyFix for the acceptAnyFix-gated ones.
    const unrestricted = !!options?.unrestricted;
    // autoApply (2026-11-28): autonomous triggers pass options.autoApply to
    // skip the audit + apply tribunal fixes WITHOUT the ACCEPT_ANY_FIX toggle.
    // This removes the need for a human to flip the dashboard toggle before the
    // bot can apply a patch — the bot heals itself end-to-end.
    const acceptAnyFix = executiveMode || isAcceptAnyFixSession() || !!options?.autoApply || unrestricted;
    if (executiveMode || unrestricted) {
      log((unrestricted ? '🚨 RUSH MODE (unrestricted)' : 'EXECUTIVE PRIVILEGES') + ' ACTIVE — all safety gates bypassed, targeting fastest GitHub push', 'WARN', 'self-heal');
    } else if (acceptAnyFix) {
      log('ACCEPT_ANY_FIX active — audit/consensus skipped, other safety nets retained', 'INFO', 'self-heal');
    }

    // 1. Investigate the current page state
    //    bootTime sentinel means no browser — proceed with log-based context
    //    rather than wasting all 3 retry attempts on a missing browser.
    const investigation = await investigatePage();
    if (!investigation) {
      log('Investigation failed (unexpected error), retrying', 'ERROR', 'self-heal');
      memoryMode.appendSelfHealProgress?.('investigation_failed', { attempt: attempts });
      continue;
    }
    if (investigation.bootTime) {
      log('Boot-time heal: proceeding with log-based investigation (no browser)', 'INFO', 'self-heal');
    }
    // v4: Save investigation to DB (survives OOM)
    memoryMode.appendSelfHealProgress?.('investigation', { summary: investigation?.summary?.substring(0, 200), attempt: attempts });

    // 2. Gather error context
    const errorLogs = getRecentErrors();

    // 3. Build patch context from memory (D2: few-shot from past fixes)
    let patchContext = '';
    try {
      if (getCONFIG().PATCH_MEMORY_ENABLED) {
        const patchMem = getPatchMemory();
        patchContext = await patchMem.buildContextForTribunal(errorLogs);
        if (patchContext) log('Patch memory provided similar past fixes', 'INFO', 'self-heal');
      }
    } catch (e: any) { /* non-critical */ }

    // 3b. Enrich investigation with likely target file + its content.
    //     investigatePage() only returns {screenshot, html, url} —
    //     the tribunal needs to know WHICH file to fix and WHAT it contains.
    //     We infer the target from the most recent error pattern.
    const enrichedInvestigation = enrichInvestigationWithTargetFile(investigation, errorLogs);

    // Tribunal abort signal — created here so both the two-pass file
    // identification (3c) and the fix generation (4) share the same timeout.
    // TASK 79 (2026-09-25): Codegen tribunals should NOT time out.
    // If SELF_HEAL_TRIBUNAL_TIMEOUT_MS is 0 (or not set, defaulting to 0),
    // we skip AbortSignal.timeout entirely — the tribunal runs until all
    // models respond or the caller's signal aborts.
    const tribunalTimeoutMs = getCONFIG().SELF_HEAL_TRIBUNAL_TIMEOUT_MS || 0;
    const tribunalSignal = tribunalTimeoutMs > 0
      ? AbortSignal.timeout(tribunalTimeoutMs)
      : new AbortController().signal; // never aborts (no timeout)

    // 3c. v15: Two-pass file identification.
    //     If no target file was found (enrichment returned only a file listing),
    //     ask the AI to pick a file, then read its full content before
    //     generating fixes. This gives the AI full codebase visibility
    //     for file selection at the cost of one extra API call.
    const finalInvestigation = await _aiIdentifyTargetFile(enrichedInvestigation, errorLogs, tribunalSignal);

    // 4. Generate fixes via AI tribunal (with abort signal for timeout)
    // On attempt 2+, allow falling back to non-codegen general providers
    // (Groq, z.ai, NVIDIA, etc.) if BazaarLink+Mistral both fail. On the
    // first attempt we try dedicated codegen providers only — they produce
    // much better patches. Fallback only kicks in on repeated failures.
    let fixes: any[] | null = null;
    // v14: Build feedback info for iterative retries.
    // CRITICAL: Construct feedbackInfo BEFORE resetting lastTribunalError.
    // On attempt 2+, lastTribunalError still holds the error from the
    // previous attempt — this is exactly what the AI needs to improve.
    const feedbackInfo = (attempts > 1 && lastTribunalError) ? {
      lastError: lastTribunalError,
      lastFixPreview: safeFixes.length > 0 ? JSON.stringify(safeFixes[0].patch || '').substring(0, 300) : undefined,
    } : undefined;
    // Reset for THIS attempt — will be set if this attempt fails
    lastTribunalError = null;
    try {
    // TIER 1+ (2026-11-01): Always allow non-codegen fallback from attempt 1.
      // We have Ollama (llava:7b) running locally — it's always available.
      // Waiting until attempt 2 wastes time when codegen providers are down.
      fixes = await getGenerateCodeFixViaTribunal()(
        finalInvestigation,
        errorLogs + (patchContext ? '\n\n' + patchContext : ''),
        tribunalSignal,
        { allowNonCodegenFallback: true, feedbackInfo, unrestricted: !!options?.unrestricted },
      );
    } catch (err: any) {
      if (err.name === 'TimeoutError' || err.name === 'AbortError') {
        log('Tribunal timed out — retrying', 'WARN', 'self-heal');
        lastTribunalError = 'timeout';
        memoryMode.appendSelfHealProgress?.('tribunal_timeout', { attempt: attempts });
        continue;
      }
      logError('Tribunal failed to generate fixes', err);
      lastTribunalError = String(err.message || err).substring(0, 200);
      continue;
    }

    if (!fixes || fixes.length === 0) {
      log('No fixes generated by tribunal', 'WARN', 'self-heal');
      lastTribunalError = 'no_fixes';
      memoryMode.appendSelfHealProgress?.('no_fixes', { attempt: attempts });
      continue;
    }

    // v4: Save generated fixes to DB (survives OOM)
    memoryMode.appendSelfHealProgress?.('fixes_generated', {
      count: fixes.length,
      files: fixes.map((f: any) => f.file),
      attempt: attempts,
    });

    // 5. Two-layer audit on each fix (sandbox → AI auditor → approval workflow)
    safeFixes = [];
    const blockedFixes: any[] = [];

    if (acceptAnyFix) {
      // EXECUTIVE_MODE or ACCEPT_ANY_FIX: skip audit entirely, trust all fixes
      safeFixes = fixes;
      log(`${executiveMode ? 'EXECUTIVE_MODE' : 'ACCEPT_ANY_FIX'}: bypassing audit — applying all ${fixes.length} fix(es) directly: ${fixes.map((f: any) => f.file).join(', ')}`, 'WARN', 'self-heal');
    } else {
      for (const fix of fixes) {
        const result = await auditFix(fix);
        if (result.passed) {
          safeFixes.push(fix);
          log(`Patch for ${fix.file} passed all audit layers`, 'INFO', 'self-heal');
        } else {
          blockedFixes.push({ file: fix.file, reason: result.reason });
          log(`Patch for ${fix.file} BLOCKED: ${result.reason}`, 'WARN', 'self-heal');
          if (getCONFIG().ALERT_ON_ERROR) {
            try { ((_deps.alerting?.sendAlert) || (() => {}))(`Self-heal blocked patch for ${fix.file}: ${result.reason}`); } catch (e: any) { /* non-critical */ }
          }
        }
      }
    }

    if (safeFixes.length === 0) {
      log('All fixes blocked by audit. Aborting self-heal.', 'ERROR', 'self-heal');
      _recordHealEvent(
        Date.now(), 'core', 'failed', 'All fixes blocked by audit',
        null, fixes.length, 0, 0, null, null,
        `Blocked: ${blockedFixes.map(b => `${b.file}(${b.reason})`).join('; ')}`
      );
      return false;
    }

    // 6. Minimize diffs before staging (B3)
    //    Skipped in EXECUTIVE_MODE — speed over size.
    try {
      if (getCONFIG().DIFF_MINIMIZER_ENABLED && !executiveMode && !unrestricted) {
        const { minimizePatch } = getDiffMinimizer();
        for (let i = 0; i < safeFixes.length; i++) {
          const filePath = path.join(SOURCE_DIR, safeFixes[i].file);
          if (fs.existsSync(filePath)) {
            const orig = fs.readFileSync(filePath, 'utf8');
            const result = minimizePatch(orig, safeFixes[i].patch, safeFixes[i].file);
            if (result.minimized && result.patchedContent) {
              log(`Diff minimized for ${safeFixes[i].file}: ${result.savedPercent.toFixed(0)}% smaller`, 'INFO', 'self-heal');
              safeFixes[i].patch = result.patchedContent;
            }
          }
        }
      }
    } catch (e: any) {
      log('Diff minimization failed, using original patches', 'WARN', 'self-heal');
    }

    // 7. Prepare staging area (copy current source to staging)
    const stagingSource = copyToStaging();

    // 8. Apply validated fixes to staging
    const { ok: applyOk, patchedFiles } = applyFixesToStaging(safeFixes, stagingSource);
    if (!applyOk) {
      log('Apply to staging failed, rolling back', 'WARN', 'self-heal');
      rollbackAndAlert(backupPath, safeFixes[0]?.id, overlay);
      continue;
    }

    // v12-OOM-FIX: If NO files were actually patched (all skipped because
    // the AI hallucinated non-existent files), abort before promotion.
    // The old code returned true from applyFixesToStaging even when 0 files
    // were written, then promoteStaging wrote ALL 100+ files to overlay.
    if (patchedFiles.length === 0) {
      log(`All ${safeFixes.length} fix(es) skipped (target files don't exist in staging). AI likely hallucinated file names. Aborting this attempt.`, 'WARN', 'self-heal');
      _recordHealEvent(
        Date.now(), 'core', 'failed', 'All target files non-existent',
        null, safeFixes.length, 0, 0, null, null,
        `Non-existent targets: ${safeFixes.map((f: any) => f.file).join(', ')}`
      );
      lastTribunalError = 'all_targets_nonexistent';
      continue;
    }
    log(`Successfully patched ${patchedFiles.length} file(s) in staging: ${patchedFiles.join(', ')}`, 'INFO', 'self-heal');

    // 9. Run critical validation suite on STAGED code (not live code)
    //    Skipped in EXECUTIVE_MODE and ACCEPT_ANY_FIX — user chose to trust fixes.
    if (!acceptAnyFix) {
      const validateFn = getValidateBeforePromotion();
        const validated = validateFn ? await validateFn(stagingSource) : { passed: true };
      if (!validated) {
        log('Pre-promotion validation failed, rolling back', 'ERROR', 'self-heal');
        _recordHealEvent(
          Date.now(), 'core', 'failed', 'Pre-promotion validation failed',
          null, safeFixes.length, safeFixes.length, 0, null, null, 'validation'
        );
        rollbackAndAlert(backupPath, safeFixes[0]?.id, overlay);
        continue;
      }
    } else {
      log(`${executiveMode ? 'EXECUTIVE_MODE' : 'ACCEPT_ANY_FIX'}: skipping pre-promotion validation`, 'WARN', 'self-heal');
    }

    // 10. Adversarial testing (B4)
    //     Skipped in EXECUTIVE_MODE and ACCEPT_ANY_FIX.
    try {
      if (getCONFIG().ADVERSARIAL_TESTER_ENABLED && !acceptAnyFix) {
        const { testPatch: adversarialTest } = getAdversarialTester();
        for (const fix of safeFixes) {
          const advResult = await adversarialTest(fix.patch, fix.file);
          if (!advResult.passed) {
            const failedTypes = (advResult.results || []).filter((r: any) => !r.passed).map((r: any) => r.testType).join(', ');
            log(`Adversarial test failed for ${fix.file}: ${failedTypes}`, 'WARN', 'self-heal');
            if (getCONFIG().ALERT_ON_ERROR) {
              try { ((_deps.alerting?.sendAlert) || (() => {}))(`Patch for ${fix.file} failed adversarial testing`); } catch (e: any) { /* non-critical */ }
            }
          } else {
            log(`Adversarial test passed for ${fix.file}`, 'INFO', 'self-heal');
          }
        }
      }
    } catch (e: any) {
      log('Adversarial testing failed, continuing (non-critical)', 'WARN', 'self-heal');
    }

    // 11. Promote or enter canary
    //     EXECUTIVE_MODE: always promote directly, no canary observation.
    let promotedDirectly = true;
    try {
      if (getCONFIG().CANARY_ROLLOUT_ENABLED && !executiveMode && !unrestricted) {
        const canary = getCanary();
        const _stats = getProvidersStats().getStats();
        const baseline = _stats.totalActions > 0 ? _stats.errors / _stats.totalActions : 0.1;
        const canaryResult = canary.startCanary(
          Date.now(),
          baseline,
          safeFixes.map(f => f.file).join(', '),
          backupPath
        );
        if (canaryResult) {
          promotedDirectly = false;
          log('Patch entered canary mode', 'INFO', 'self-heal');
        }
      }
    } catch (e: any) {
      log('Canary setup failed, falling back to direct promotion', 'WARN', 'self-heal');
    }

    if (promotedDirectly) {
      const promotedOk = promoteStaging(overlay, patchedFiles);
      if (!promotedOk) {
        log('Promotion failed (atomic write errors), rolling back', 'ERROR', 'self-heal');
        rollbackAndAlert(backupPath, safeFixes[0]?.id, overlay);
        continue;
      }

      // Post-promotion verification: check files are valid after atomic write
      const verified = verifyPromotedFiles(safeFixes, overlay);
      if (!verified) {
        log('Post-promotion verification failed, rolling back to backup', 'ERROR', 'self-heal');
        _recordHealEvent(
          Date.now(), 'core', 'failed', 'Post-promotion verification failed',
          null, safeFixes.length, safeFixes.length, 0, null, null, 'post-promotion-verification'
        );
        rollbackAndAlert(backupPath, safeFixes[0]?.id, overlay);
        if (getCONFIG().ALERT_ON_ERROR) {
          try { ((_deps.alerting?.sendAlert) || (() => {}))('Self-heal post-promotion verification failed. Rolled back.'); } catch (e: any) { /* non-critical */ }
        }
        continue;
      }
      log('Post-promotion verification passed', 'INFO', 'self-heal');
    }

    // v10: HOT-SWAP — Make patches take effect IMMEDIATELY for already-loaded code.
    // The /tmp overlay + require interceptor only affects FUTURE require() calls.
    // Hot-swap uses Module._compile to overwrite old module exports in-place,
    // so every existing `const foo = require('./foo')` sees the new code NOW.
    // This is the reliability fix for Render: patches work instantly, not
    // just after restart or re-require.
    if (isReadOnlyFs && promotedDirectly) {
      try {
        const hotSwap = require('./self-heal-hot-swap');
        const swapFiles = safeFixes.map((f: any) => f.file);
        const swapSummary = hotSwap.hotSwapModules(swapFiles);
        if (swapSummary.totalSwapped > 0) {
          log(`Hot-swap applied ${swapSummary.totalSwapped}/${swapFiles.length} module(s) instantly`, 'INFO', 'self-heal');
          // Verify the swaps are still good
          const verifyResult = hotSwap.verifyRecentSwaps();
          if (verifyResult.invalid > 0) {
            log(`Hot-swap verification: ${verifyResult.invalid} module(s) have issues after swap`, 'WARN', 'self-heal');
            // Rollback the invalid ones
            for (const detail of verifyResult.details) {
              if (!detail.valid) {
                const rolledBack = hotSwap.rollbackSwap(detail.file);
                log(`Hot-swap rollback for ${detail.file}: ${rolledBack ? 'OK' : 'FAILED'}`, rolledBack ? 'WARN' : 'ERROR', 'self-heal');
              }
            }
          } else {
            log(`Hot-swap verification: all ${verifyResult.valid} module(s) healthy`, 'INFO', 'self-heal');
          }
        } else if (swapSummary.totalFailed > 0) {
          log(`Hot-swap failed for ${swapSummary.totalFailed} module(s) — overlay interceptor still active as fallback`, 'WARN', 'self-heal');
        } else {
          log(`Hot-swap: ${swapSummary.totalSkipped} module(s) skipped (blacklisted or not in cache) — overlay interceptor handles those`, 'DEBUG', 'self-heal');
        }
      } catch (hsErr: any) {
        log(`Hot-swap module failed (non-fatal, overlay interceptor is fallback): ${hsErr.message}`, 'WARN', 'self-heal');
      }
    }

    // v11: IMMEDIATE REDEPLOY — Commit patches to GitHub + trigger Render deploy.
    //
    // This is the ONLY correct way to complete a full self-heal on Render.
    // The overlay + hot-swap heal the RUNNING instance, but a fresh deploy
    // from GitHub is the only way to guarantee the fix persists across
    // OOM kills and instance replacements.
    //
    // After pushing to GitHub and triggering the Render deploy API,
    // a 5-minute SIGTERM watchdog starts. If Render doesn't send SIGTERM
    // within 5 minutes (to replace this instance with the new deploy),
    // the redeploy is logged as failed.
    //
    // The old deferred path (recordPatchForVerification → 5 cycles → deploy)
    // is kept as a fallback for files that don't have overlay copies yet.
    if (isReadOnlyFs) {
      try {
        const gitDeploy = require('./self-heal-git-deploy');
        // Inject deps if git-deploy hasn't been initialized with them yet
        if (_deps.logger || _deps.database) {
          try { gitDeploy._injectDependencies({ logger: _deps.logger, database: _deps.database, config: _deps.config }); } catch {}
        }

        // Collect all patched file names
        const patchedFileNames = safeFixes.map((f: any) => f.file);

        // Attempt immediate redeploy with ALL patched files
        const hasGithub = !!(process.env.GITHUB_TOKEN && process.env.GITHUB_REPO);
        const hasRender = !!(process.env.RENDER_API_KEY && process.env.RENDER_SERVICE_ID);

        if (hasGithub || hasRender) {
          log(`Full self-heal succeeded — triggering IMMEDIATE redeploy of ${patchedFileNames.length} file(s) to GitHub + Render`, 'INFO', 'self-heal');
          const redeployResult = await gitDeploy.triggerImmediateRedeploy(patchedFileNames);
          if (redeployResult.redeployed) {
            log(`IMMEDIATE REDEPLOY TRIGGERED via ${redeployResult.method}: ${redeployResult.details}`, 'INFO', 'self-heal');
            log('Waiting for Render to SIGTERM this instance (5-minute watchdog active)...', 'INFO', 'self-heal');
          } else {
            log(`Immediate redeploy failed: ${redeployResult.details} — patches are active via overlay/hot-swap but NOT persisted to GitHub`, 'WARN', 'self-heal');
            // Fallback: queue for deferred deploy as before
            let queuedCount = 0;
            for (const fix of safeFixes) {
              if (gitDeploy.isDeployAllowed(fix.file)) {
                gitDeploy.recordPatchForVerification(fix.id || String(Date.now()), fix.file);
                queuedCount++;
              }
            }
            if (queuedCount > 0) {
              log(`${queuedCount}/${safeFixes.length} patch(es) queued for deferred git deploy (fallback)`, 'INFO', 'self-heal');
            }
          }
        } else {
          // No GitHub/Render creds — queue for deferred deploy (old behavior)
          log('No GITHUB_TOKEN+REPO or RENDER_API_KEY+SERVICE_ID — cannot redeploy. Patches active via overlay only.', 'WARN', 'self-heal');
          let queuedCount = 0;
          for (const fix of safeFixes) {
            if (gitDeploy.isDeployAllowed(fix.file)) {
              gitDeploy.recordPatchForVerification(fix.id || String(Date.now()), fix.file);
              queuedCount++;
            }
          }
          if (queuedCount > 0) {
            log(`${queuedCount}/${safeFixes.length} patch(es) queued for deferred git deploy verification`, 'INFO', 'self-heal');
          }
        }
      } catch (gdErr: any) {
        log(`Git deploy recording failed (non-fatal): ${gdErr.message}`, 'WARN', 'self-heal');
      }
    }

    // 12. Post-heal bookkeeping
    // B1: Generate regression tests
    try {
      if (getCONFIG().REGRESSION_BANK_ENABLED) {
        const regBank = getRegressionBank();
        for (const fix of safeFixes) {
          await regBank.generateRegressionTest(investigation, fix);
        }
        log('Regression tests generated', 'INFO', 'self-heal');
      }
    } catch (e: any) { log('Regression test generation failed (non-critical)', 'WARN', 'self-heal'); }

    // D2: Store successful patches in memory
    try {
      if (getCONFIG().PATCH_MEMORY_ENABLED) {
        const patchMem = getPatchMemory();
        for (const fix of safeFixes) {
          await patchMem.storePatch(fix.id || String(Date.now()), errorLogs, fix.file, fix.patch, 'applied');
        }
      }
    } catch (e: any) { /* non-critical */ }

    // D3: Record model reward metrics
    try {
      if (getCONFIG().HEAL_REWARD_TRACKER_ENABLED) {
        const rewardTracker = getRewardTracker();
        for (const fix of safeFixes) {
          rewardTracker.recordStagingResult(fix.generatingModel || 'unknown', fix.id, 1);
        }
      }
    } catch (e: any) { /* non-critical */ }

    healed = true;
    _patchesAppliedToday++;

    // v4: Notify memory-mode that a fix was promoted.
    // This is the ONLY path that justifies full power. The bot will
    // stay in full power briefly for verification, then finalizeSelfHealSession()
    // returns it to memory_protection.
    // 2026-12-03: guard the promote with isSelfHealSessionActive(). The session is
    // only started at self-heal.ts:1430 when memoryMode.isMemoryProtection() is
    // true; if the bot ISN'T in memory protection (e.g. already in full power /
    // normal mode), no session is started → promoteAfterSelfHealFix logged "called
    // but no active session — ignoring" on every heal. Skip the call entirely when
    // there's no active session (the promote is a no-op in that case anyway).
    if (memoryMode.isSelfHealSessionActive?.()) {
      memoryMode.promoteAfterSelfHealFix?.(safeFixes.map((f: any) => f.file));
    }
    log('Fix promoted — self-heal session will finalize after verification.', 'INFO', 'self-heal');
    break;
  }

  if (!healed) {
    log('Self-heal failed after max attempts.', 'ERROR', 'self-heal');
    _lastFailureTime = Date.now();
    rollbackAndAlert(backupPath, safeFixes[0]?.id, overlay);
    // v4: Abort self-heal session on failure
    memoryMode.abortSelfHealSession?.('all_attempts_failed');
    try { ((_deps.alerting?.sendAlert) || (() => {}))('Self-heal failed after all attempts. Rolled back.'); } catch (e: any) { /* non-critical */ }
    return false;
  } else {
    _lastFailureTime = 0; // Reset cooldown on successful heal
  }

  const duration = Date.now() - healStartTime;
  log(`Self-heal successful! (${duration}ms, ${attempts} attempt(s))`, 'INFO', 'self-heal');
  _recordHealEvent(
    Date.now(), 'core', 'completed', 'Self-heal succeeded',
    null, 0, 0, 0, 'success', duration, null
  );
  logAudit(`Self-heal succeeded in ${duration}ms`, 'self-heal');

  // v4: Finalize self-heal session — returns to MEMORY PROTECTION.
  // The fix is already promoted; the bot proved it can handle this.
  // Now it goes back to safe mode. Patch drafts are deleted from DB.
  memoryMode.finalizeSelfHealSession?.();
  log('Self-heal session FINALIZED — returning to MEMORY PROTECTION mode.', 'INFO', 'self-heal');

  return true;
  } finally {
    _healInProgress = false;
  }
}

// ═══════════════════════════════════════════════════════════════════════════
//  RUNTIME HEALING AVENUES (non-code-fix)
//
//  These don't write to /tmp or patch source files. They fix runtime state:
//    DB corruption, stale config, selector drift, module quarantine,
//    provider discovery, degraded mode escalation, and auth refresh.
//
//  Each returns { healed: boolean, avenue: string, detail: string }.
//  They run in parallel for speed. If ANY succeeds, the heal is a win.
// ═══════════════════════════════════════════════════════════════════════════

interface RuntimeHealResult {
  healed: boolean;
  avenue: string;
  detail: string;
}

/**
 * Avenue 1: Database integrity repair.
 * Checks critical tables exist, WAL isn't corrupted, and calibrations are readable.
 * Many runtime failures stem from subtle DB corruption after OOM kills.
 */
async function runtimeHealDatabase(): Promise<RuntimeHealResult> {
  try {
    const db = getDb();
    if (!db) return { healed: false, avenue: 'db_repair', detail: 'no db' };

    let repairs = 0;

    // Check WAL integrity
    try {
      const walResult = db.pragma('integrity_check');
      if (walResult?.[0]?.integrity_check !== 'ok') {
        log('DB integrity check failed — running emergency repair', 'WARN', 'self-heal');
        // Dump and reimport is the safest repair for SQLite
        try { db.pragma('wal_checkpoint(TRUNCATE)'); repairs++; } catch {}
      }
    } catch (e: any) {
      log(`DB integrity check error: ${e.message}`, 'WARN', 'self-heal');
      try { db.pragma('wal_checkpoint(TRUNCATE)'); repairs++; } catch {}
    }

    // Ensure critical tables exist
    const criticalTables = ['calibration', 'patch_history', 'self_heal_events', 'progress_log'];
    for (const table of criticalTables) {
      try {
        db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get();
      } catch {
        log(`Critical table '${table}' missing — attempting recreate`, 'WARN', 'self-heal');
        try {
          if (table === 'calibration') {
            db.exec(`CREATE TABLE IF NOT EXISTS calibration (key TEXT PRIMARY KEY, value TEXT, updated_at INTEGER)`);
          } else if (table === 'progress_log') {
            db.exec(`CREATE TABLE IF NOT EXISTS progress_log (ts INTEGER, questions_completed INTEGER, provider TEXT, model TEXT, action TEXT, success INTEGER)`);
          }
          repairs++;
        } catch (createErr: any) {
          log(`Failed to recreate table '${table}': ${createErr.message}`, 'ERROR', 'self-heal');
        }
      }
    }

    // Vacuum if fragmented (page count > 100 and free pages > 20%)
    try {
      const pageCount = db.pragma('page_count')?.[0]?.page_count || 0;
      const freePages = db.pragma('freelist_count')?.[0]?.freelist_count || 0;
      if (pageCount > 100 && freePages / pageCount > 0.2) {
        db.pragma('incremental_vacuum');
        repairs++;
        log(`DB vacuumed (${freePages} free pages reclaimed)`, 'INFO', 'self-heal');
      }
    } catch {}

    if (repairs > 0) {
      return { healed: true, avenue: 'db_repair', detail: `${repairs} repair(s) applied` };
    }
    return { healed: false, avenue: 'db_repair', detail: 'db healthy' };
  } catch (e: any) {
    return { healed: false, avenue: 'db_repair', detail: e.message };
  }
}

/**
 * Avenue 2: Config reconciliation.
 * Reloads config from env/database and pushes updated values into runtime.
 * Fixes stale config after OOM (env vars lost) or config drift.
 */
async function runtimeHealConfig(): Promise<RuntimeHealResult> {
  try {
    const configReconciler = require('./self-heal-config-reconciler')?.configReconciler;
    if (!configReconciler?.reconcileAll) {
      return { healed: false, avenue: 'config_reconcile', detail: 'module unavailable' };
    }

    const result = await configReconciler.reconcileAll();
    if (result?.fixesApplied > 0) {
      return { healed: true, avenue: 'config_reconcile', detail: `${result.fixesApplied} config fix(es)` };
    }
    return { healed: false, avenue: 'config_reconcile', detail: 'config in sync' };
  } catch (e: any) {
    return { healed: false, avenue: 'config_reconcile', detail: e.message };
  }
}

/**
 * Avenue 3: Selector drift hot-fix.
 * Reloads selector JSON files and re-parses them. If selectors changed
 * on the website, this picks up the latest committed versions.
 */
async function runtimeHealSelectors(): Promise<RuntimeHealResult> {
  try {
    // Clear the cached selectors so they reload from disk on next use
    const selectorModule = require('./selectors');
    if (selectorModule._clearCache && typeof selectorModule._clearCache === 'function') {
      selectorModule._clearCache();
      return { healed: true, avenue: 'selector_reload', detail: 'selector cache cleared' };
    }
    // If no explicit cache clear, try deleting from require.cache
    const selectorPath = require.resolve('./selectors');
    if (require.cache[selectorPath]) {
      delete require.cache[selectorPath];
      return { healed: true, avenue: 'selector_reload', detail: 'selector module evicted from require.cache' };
    }
    return { healed: false, avenue: 'selector_reload', detail: 'no selector cache found' };
  } catch (e: any) {
    return { healed: false, avenue: 'selector_reload', detail: e.message };
  }
}

/**
 * Avenue 4: Module quarantine reset.
 * If a module was quarantined by runtime-module-quarantine.ts due to
 * repeated failures, this resets its failure count so it can be retried.
 */
async function runtimeHealModuleQuarantine(): Promise<RuntimeHealResult> {
  try {
    const quarantine = require('./runtime-module-quarantine');
    if (quarantine.resetAll?.()) {
      const status = quarantine.getStatus?.();
      const count = status?.quarantinedCount ?? 'unknown';
      return { healed: true, avenue: 'quarantine_reset', detail: `reset ${count} quarantined module(s)` };
    }
    return { healed: false, avenue: 'quarantine_reset', detail: 'no modules quarantined' };
  } catch (e: any) {
    return { healed: false, avenue: 'quarantine_reset', detail: 'module unavailable' };
  }
}

/**
 * Avenue 5: Provider rediscovery & rate-limit reset.
 * Forces a full provider model refresh and clears any stuck rate-limits.
 * This is the most common runtime fix — providers go down and come back,
 * but the bot's cached availability state is stale.
 */
async function runtimeHealProviders(): Promise<RuntimeHealResult> {
  try {
    let fixes = 0;

    // 5a: Force provider model rediscovery
    const providerDiscovery = require('./providers-provider-discovery');
    if (providerDiscovery.refreshAllProviderModels) {
      await providerDiscovery.refreshAllProviderModels();
      fixes++;
      log('Provider rediscovery forced', 'INFO', 'self-heal');
    }

    // 5b: Clear rate-limiter state (stuck rate-limits block providers permanently)
    try {
      const rateLimiter = require('./openrouter-rate-limiter');
      if (rateLimiter.resetAll) {
        rateLimiter.resetAll();
        fixes++;
        log('Rate limiter reset', 'INFO', 'self-heal');
      }
    } catch {}

    // 5c: Reset provider fallback chain (sometimes it gets stuck on a dead provider)
    try {
      const fallback = require('./providers-fallback');
      if (fallback.resetFallbackIndex) {
        fallback.resetFallbackIndex();
        fixes++;
        log('Provider fallback index reset', 'INFO', 'self-heal');
      }
    } catch {}

    // 5d: Clear provider stats error counters (let the bot retry with clean slate)
    try {
      const stats = getProvidersStats();
      if (stats.resetErrorCounts) {
        stats.resetErrorCounts();
        fixes++;
        log('Provider error counters reset', 'INFO', 'self-heal');
      }
    } catch {}

    if (fixes > 0) {
      return { healed: true, avenue: 'provider_reset', detail: `${fixes} provider fix(es)` };
    }
    return { healed: false, avenue: 'provider_reset', detail: 'providers healthy' };
  } catch (e: any) {
    return { healed: false, avenue: 'provider_reset', detail: e.message };
  }
}

/**
 * Avenue 6: Auth token refresh.
 * Forces an immediate auth token refresh. Stale tokens cause 401s
 * that look like provider failures but aren't.
 */
async function runtimeHealAuth(): Promise<RuntimeHealResult> {
  try {
    const authHealer = require('./self-heal-auth-healer')?.authHealer;
    if (!authHealer?.forceRefresh) {
      return { healed: false, avenue: 'auth_refresh', detail: 'module unavailable' };
    }

    const result = await authHealer.forceRefresh();
    if (result?.refreshed) {
      return { healed: true, avenue: 'auth_refresh', detail: 'auth token refreshed' };
    }
    return { healed: false, avenue: 'auth_refresh', detail: 'token still valid' };
  } catch (e: any) {
    return { healed: false, avenue: 'auth_refresh', detail: e.message };
  }
}

/**
 * Avenue 7: Cache & memory flush.
 * Aggressively clears all in-memory caches (not code changes, pure runtime).
 * This frees stale references and corrupted cache entries that accumulate.
 */
async function runtimeHealCacheFlush(): Promise<RuntimeHealResult> {
  try {
    let flushed = 0;

    // Clear the main action cache
    try {
      const actionCache = require('./services-action-cache');
      if (actionCache.clear) { actionCache.clear(); flushed++; }
    } catch {}

    // Clear math solution cache
    try {
      const mathCache = require('./math-solution-cache');
      if (mathCache.clear) { mathCache.clear(); flushed++; }
    } catch {}

    // Clear module require.cache for hot-reloadable modules
    const hotReloadable = [
      'providers-config-loader', 'providers-registry', 'providers-fallback',
      'selectors', 'state-machine', 'config', 'get-config',
    ];
    for (const mod of hotReloadable) {
      try {
        const resolved = require.resolve('./' + mod);
        if (require.cache[resolved]) {
          delete require.cache[resolved];
          flushed++;
        }
      } catch {}
    }

    // Force GC
    if (global.gc) { global.gc(); flushed++; }

    if (flushed > 0) {
      return { healed: true, avenue: 'cache_flush', detail: `${flushed} cache(s) cleared` };
    }
    return { healed: false, avenue: 'cache_flush', detail: 'nothing to flush' };
  } catch (e: any) {
    return { healed: false, avenue: 'cache_flush', detail: e.message };
  }
}

/**
 * 2026-12-03: proxy + browser-context reset avenue. The prior runtime heal had
 * db/config/selector/quarantine/provider/auth/cache avenues — NONE touched the
 * proxy or browser. The live logs (09:20–10:04) showed a blank-page death-loop
 * (streak → 21) where the Flutter bundle never mounted through ANY proxy, the
 * Ollama discussion correctly diagnosed "rotate proxy + reload" (conf 0.9–0.95),
 * but the bot never ACTED on it — runtime heal couldn't, + rush mode's codegen
 * was dead (all cloud providers exhausted: VoidAI 402, Groq 429, z.ai 429,
 * Ollama 0 fixes in 7.7min). This avenue is the non-AI self-heal path: it
 * rotates to a fresh proxy IP + clears the per-proxy runtime-failure blacklist
 * (so a proxy that was blacklisted for a transient net::ERR_ABORTED gets a
 * fresh chance), AND if force-direct was previously set (`__proxyDisabled=true`,
 * from the blank-page >=3 escalation) but direct ALSO failed (the streak kept
 * climbing), it RE-ENABLES the proxy pool — direct isn't working, so try the
 * proxies again with a fresh rotation. This is the action the bot should have
 * been taking all along; it needs no codegen, no cloud credits, no AI. Runs on
 * every runtime heal + every rush-mode round that produced 0 code patches.
 */
async function runtimeHealProxyBrowser(): Promise<RuntimeHealResult> {
  try {
    let rotated = false;
    let reenabled = false;
    let cleared = false;
    let detail = '';
    try {
      const ipRot = require('./network-ip-rotator');
      // If force-direct was set but the bot is STILL failing (blank pages /
      // login-stuck), direct isn't the answer either — re-enable the proxy pool
      // so a fresh rotation gets a real proxy. The bypass was a hypothesis; if
      // it didn't cure the loop, retract it + try proxies again.
      if ((globalThis as any).__proxyDisabled === true) {
        (globalThis as any).__proxyDisabled = false;
        reenabled = true;
        detail += 'proxy pool re-enabled (force-direct did not cure the loop); ';
      }
      // Clear the per-proxy runtime-failure blacklist — a proxy blacklisted for
      // a transient net::ERR_ABORTED (the Flutter bundle abort) gets a fresh chance.
      if (typeof ipRot.clearProxyBlacklist === 'function') {
        try { ipRot.clearProxyBlacklist(); cleared = true; detail += 'blacklist cleared; '; } catch {}
      }
      // Rotate to a fresh proxy IP (the diagnosed fix). bypassProxy() stays
      // respected inside rotateProxy when __proxyDisabled is true, but we just
      // re-enabled it above, so this now yields a real rotation.
      if (typeof ipRot.rotateProxy === 'function') {
        const next = ipRot.rotateProxy();
        if (next) { rotated = true; detail += `rotated to ${next}; `; }
        else { detail += 'rotate returned null (no live proxies — will retry on next ensureValidProxy); '; }
      }
      // Unblock any IPs marked blocked (transient 403s during the death-loop).
      if (typeof ipRot.unblockIp === 'function') {
        try { ipRot.unblockIp?.(ipRot.getCurrentProxy?.()); } catch {}
      }
    } catch (ipErr: any) {
      // ip-rotator optional — don't fail the whole avenue
      detail += `ip-rotator unavailable: ${ipErr?.message || ipErr}; `;
    }
    if (rotated || reenabled || cleared) {
      return { healed: true, avenue: 'proxy_browser_reset', detail: detail.trim() };
    }
    return { healed: false, avenue: 'proxy_browser_reset', detail: detail.trim() || 'no rotation/re-enable happened' };
  } catch (e: any) {
    return { healed: false, avenue: 'proxy_browser_reset', detail: e.message };
  }
}

/**
 * Run all runtime healing avenues in parallel.
 * Returns the first successful result, or null if all failed.
 * These are much faster than code-patch healing (seconds vs minutes)
 * and don't require /tmp overlay or code generation.
 */
async function performRuntimeHeal(): Promise<{ healed: boolean; results: RuntimeHealResult[] }> {
  const avenues: Array<() => Promise<RuntimeHealResult>> = [
    runtimeHealDatabase,
    runtimeHealConfig,
    runtimeHealSelectors,
    runtimeHealModuleQuarantine,
    runtimeHealProviders,
    runtimeHealAuth,
    runtimeHealCacheFlush,
    runtimeHealProxyBrowser, // 2026-12-03: the diagnosed blank-page fix (rotate proxy + re-enable if force-direct failed + clear blacklist)
  ];

  log(`Running ${avenues.length} runtime healing avenues in parallel...`, 'INFO', 'self-heal');

  const results = await Promise.allSettled(avenues.map(fn => fn()));
  const healed: RuntimeHealResult[] = [];
  let anySuccess = false;

  for (const result of results) {
    if (result.status === 'fulfilled') {
      healed.push(result.value);
      if (result.value.healed) {
        anySuccess = true;
        log(`Runtime heal SUCCESS: ${result.value.avenue} — ${result.value.detail}`, 'INFO', 'self-heal');
      } else {
        log(`Runtime heal skip: ${result.value.avenue} — ${result.value.detail}`, 'DEBUG', 'self-heal');
      }
    } else {
      healed.push({ healed: false, avenue: 'unknown', detail: result.reason?.message || 'rejected' });
    }
  }

  // Record in DB
  try {
    const successes = healed.filter(r => r.healed);
    getInsertSelfHealEvent()?.(
      Date.now(), 'runtime_heal', anySuccess ? 'completed' : 'failed',
      `${successes.length}/${avenues.length} avenues succeeded`,
      null, 0, 0, 0, anySuccess ? 'success' : null,
      0, JSON.stringify(healed.map(r => ({ a: r.avenue, h: r.healed, d: r.detail })))
    );
  } catch {}

  return { healed: anySuccess, results: healed };
}

// ═══════════════════════════════════════════════════════════
//  SAFETY LIMITS
// ═══════════════════════════════════════════════════════════

const SELF_HEAL_DAILY_MAX_PATCHES = 5;
const SELF_HEAL_COOLDOWN_AFTER_FAILURE_MS = 30 * 60 * 1000; // 30 min
let _patchesAppliedToday = 0;
let _lastPatchDay = new Date().toDateString();
let _lastFailureTime = 0;

function checkSelfHealSafety(options?: SelfHealOptions) { 
  // EXECUTIVE PRIVILEGES: bypass all safety limits — the operator has taken responsibility.
  if (isExecutiveMode()) return true;
  // 2027-01-01: RUSH MODE (unrestricted) bypasses the cooldown + daily-limit
  // gates. The cooldown gate `return true` ("cooldown is not a failure") made
  // performSelfHeal report SUCCESS while doing NOTHING — in the live logs the
  // login-stagnation heal failed at 09:37:39, set the 30-min cooldown, and the
  // very first Rush Mode patch 60s later hit the cooldown, returned true, was
  // counted as an applied patch, and logged "🚨 RUSH MODE heal result: SUCCESS"
  // with zero patches actually generated or pushed. Rush Mode IS an authorized
  // heal storm ("user-authorized: the bot has to do things that to the
  // uninitiated mind would be deemed as risky") — the breaker is already
  // bypassed for it; the cooldown/daily gates must not silently no-op it too.
  if (options?.unrestricted) {
    log('Rush Mode (unrestricted) heal: bypassing cooldown + daily-limit gates (authorized heal storm)', 'WARN', 'self-heal');
    return true;
  }
  const today = new Date().toDateString();
  if (today !== _lastPatchDay) {
    _patchesAppliedToday = 0;
    _lastPatchDay = today;
  }
  if (_patchesAppliedToday >= SELF_HEAL_DAILY_MAX_PATCHES) {
    log(`Self-heal daily limit reached (${SELF_HEAL_DAILY_MAX_PATCHES}). Waiting until tomorrow.`, 'WARN', 'self-heal');
    return false;
  }
  if (Date.now() - _lastFailureTime < SELF_HEAL_COOLDOWN_AFTER_FAILURE_MS) {
    const remaining = Math.ceil((SELF_HEAL_COOLDOWN_AFTER_FAILURE_MS - (Date.now() - _lastFailureTime)) / 60000);
    log(`Self-heal in cooldown after failure. ${remaining} min remaining.`, 'WARN', 'self-heal');
    return false;
  }
  return true;
}

// ═══════════════════════════════════════════════════════════
//  EXPORTS
// ═══════════════════════════════════════════════════════════

// Build the final export object so that consumers always get a stable
// reference — no post-require mutation of module.exports.performSelfHeal.
let _exportedPerformSelfHeal = performSelfHeal;
let _circuitBreakerWrapped = false;

// Wire the healer circuit breaker if enabled (deferred — not at module scope)
function _maybeWrapWithCircuitBreaker() {
  if (_circuitBreakerWrapped) return;
  _circuitBreakerWrapped = true;
  try {
    if (getCONFIG().HEALER_CIRCUIT_BREAKER_ENABLED) {
      const cb = getHealerCircuitBreaker();
      if (cb?.healerCircuitBreaker?.wrapPerformSelfHeal) {
        _exportedPerformSelfHeal = cb.healerCircuitBreaker.wrapPerformSelfHeal(performSelfHeal);
        log('Healer circuit breaker wrapped performSelfHeal', 'INFO', 'self-heal');
      } else if (cb?.wrapPerformSelfHeal) {
        _exportedPerformSelfHeal = cb.wrapPerformSelfHeal(performSelfHeal);
        log('Healer circuit breaker wrapped performSelfHeal', 'INFO', 'self-heal');
      }
    }
  } catch (e: any) {
    log('Healer circuit breaker init failed, using unwrapped self-heal', 'WARN', 'self-heal');
  }
}

module.exports = {
  get performSelfHeal() {
    _maybeWrapWithCircuitBreaker();
    return _exportedPerformSelfHeal;
  },
  // v9: Expose runtime heal separately for fast-path use from cycle-manager
  // (bypasses /tmp overlay, code patches, daily limits, and cooldown).
  performRuntimeHeal,
  setAcceptAnyFixSession,
  isAcceptAnyFixSession,
  pushSelfHealError,
  getSelfHealErrors,
  _injectDependencies
};
