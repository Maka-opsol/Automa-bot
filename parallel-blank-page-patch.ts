// ═══════════════════════════════════════════════════════════════════════
// parallel-blank-page-patch.ts — runtime blank-page recovery for
// ParallelCoordinator (2027-01-02, user directive: "I don't want to see
// blank pages ANY MORE. Make the bot work by any means necessary.")
// ═══════════════════════════════════════════════════════════════════════
//
// WHY A PATCH FILE instead of editing parallel-coordinator.ts in place:
// the coordinator source is ~190KB — too large to rewrite reliably through
// the GitHub contents API from a healing session. This file applies the
// recovery to the coordinator's PROTOTYPE at require() time (the repo's
// established hot-patch pattern — cf. self-heal-hot-swap.ts). It is loaded
// from parallel-entry.ts BEFORE the first coordinator require; Node module
// caching guarantees every later require('./parallel-coordinator') sees the
// patched class, and prototype mutation covers every instance.
//
// WHAT IT FIXES (live-log failure modes, 2027-01-02 logs):
//   1. chrome-error pages (document net::ERR_TIMED_OUT through a dead socks5
//      proxy): _waitForFlutterRender polled them for the FULL 120s/15s budget
//      and the caller then screenshotted them 3× (all blank) before any
//      escalation — minutes of waste per login cycle. Now: instant false +
//      forced proxy rotation + context rebind (rate-limited to 1 per 10s).
//   2. Contexts PIN their proxy at creation: when the ip-rotator blacklists
//      a dead host, already-created worker contexts keep dying through it
//      until they are recreated (live logs: the rotator rotated to proxy 5/15
//      at 14:19:12 but the worker kept using socks5://102.33.218.227).
//      New _recreateWorkerContext() rebuilds the worker's context bound to
//      the CURRENT (rotated) proxy state — or direct when bypassed.
//   3. Bundle-loaded-but-not-mounting (flutterBootstrap=true, bodyLen=1478,
//      canvases=0, polls absent=121): after a full-length (>=60s) render
//      wait fails on a page whose Flutter bundle loaded but never mounted,
//      rotate + rebind so the caller's next load goes through a fresh
//      network path instead of the same poisoned proxy hop.
//
// The vision-login escalation ladder (force-direct at streak>=3, hard
// restart at streak>=8, plain reload at streak>=2) is untouched in the
// coordinator source — the patch's instant-bail + rebind path recovers most
// cases BEFORE the ladder's thresholds would fire.
// ═══════════════════════════════════════════════════════════════════════

'use strict';

const _loggerMod: any = (() => { try { return require('./logger'); } catch { return { log: undefined }; } })();
const _patchLog = (msg: string, level: string = 'WARN', mod: string = 'parallel') => {
  try {
    if (typeof _loggerMod.log === 'function') { _loggerMod.log(msg, level, mod); return; }
  } catch { /* fall through */ }
  console.log(`[${level}] [${mod}] ${msg}`);
};
const _getCONFIG = (): any => {
  try { return require('./get-config'); } catch { try { return require('./config'); } catch { return { APP_URL: 'https://app.mathu.co.za/' }; } }
};

// Rate limit: at most one chrome-error rotate+rebind per 10s (the retake loop
// calls the render wait 3× per step; rotating on every call would churn the
// proxy pool and trip the all-blacklisted escalation within seconds).
let _lastChromeErrorRebindAt = 0;
const CHROME_ERROR_REBIND_MIN_INTERVAL_MS = 10000;

let _applied = false;

function applyPatch(): boolean {
  if (_applied) return true;
  let mod: any;
  try { mod = require('./parallel-coordinator'); } catch (e: any) { return false; }
  const ParallelCoordinator = mod.ParallelCoordinator || mod.default || mod;
  if (!ParallelCoordinator || !ParallelCoordinator.prototype) return false;
  const proto = ParallelCoordinator.prototype;
  if (typeof proto._waitForFlutterRender !== 'function') return false;

  const origWaitForFlutterRender = proto._waitForFlutterRender;

  // ─── 1. _recreateWorkerContext (NEW method — pure prototype addition) ───
  // Mirrors _createWorker: closes the worker's page+context, rebuilds them
  // bound to the CURRENT proxy state (or direct when bypassed), re-attaches
  // the fingerprint spoof + request-failure tracking (feeds the ip-rotator's
  // per-proxy/host blacklists) + noise-block routes, then re-navigates to
  // APP_URL and waits for the (patched, fast-failing) render signal.
  if (typeof proto._recreateWorkerContext !== 'function') {
    proto._recreateWorkerContext = async function (
      worker: any,
      id: number,
      opts: { rotateProxy?: boolean; forceDirect?: boolean; userAgent?: string; reason?: string } = {},
    ): Promise<boolean> {
      try {
        if (!worker || !this.browser) return false;
        const reason = opts.reason || 'proxy fault';
        // Pre-step: bypass or rotate before rebuilding so the new context
        // binds the fresh proxy. rotateProxyForced (env rebind) is preferred;
        // on an unpatched ip-rotator fall back to rotateProxy() + manual env
        // rebind. Both respect the direct-mode guard.
        if (opts.forceDirect) {
          try {
            const ipRot: any = require('./network-ip-rotator');
            if (typeof ipRot.bypassProxy === 'function') {
              ipRot.bypassProxy(`worker ${id}: ${reason} — skipping to direct connection`);
            }
          } catch { /* rotator optional */ }
        } else if (opts.rotateProxy) {
          try {
            const ipRot: any = require('./network-ip-rotator');
            if ((globalThis as any).__proxyDisabled !== true) {
              if (typeof ipRot.rotateProxyForced === 'function') {
                ipRot.rotateProxyForced(`worker ${id}: ${reason}`);
              } else if (typeof ipRot.rotateProxy === 'function') {
                const next = ipRot.rotateProxy(`worker ${id}: ${reason}`);
                if (next) { process.env.HTTP_PROXY = next; process.env.HTTPS_PROXY = next; }
              }
            }
          } catch { /* rotator optional */ }
        }
        try { await worker.page?.close?.().catch(() => {}); } catch {}
        try { await worker.context?.close?.().catch(() => {}); } catch {}
        const contextOptions: any = {
          viewport: { width: 1280, height: 800 },
          userAgent: opts.userAgent || 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        };
        let bound = 'direct';
        try {
          const ipRot: any = require('./network-ip-rotator');
          const disabled = !!(globalThis as any).__proxyDisabled;
          const cur = typeof ipRot.getCurrentProxy === 'function' ? ipRot.getCurrentProxy() : null;
          if (!disabled && cur) {
            const proxyUrl = new URL(cur);
            const proxyConfig: any = { server: `${proxyUrl.protocol}//${proxyUrl.hostname}:${proxyUrl.port}` };
            if (proxyUrl.username) proxyConfig.username = decodeURIComponent(proxyUrl.username);
            if (proxyUrl.password) proxyConfig.password = decodeURIComponent(proxyUrl.password);
            contextOptions.proxy = proxyConfig;
            bound = proxyConfig.server;
          }
        } catch {}
        const context = await this.browser.newContext(contextOptions);
        const page = await context.newPage();
        try {
          const spoof = this.browserManager?.getFingerprintSpoofScript?.();
          if (spoof) await page.addInitScript(spoof);
        } catch {}
        page.setDefaultTimeout(30000);
        page.setDefaultNavigationTimeout(120000);
        // Request-failure tracking (mirror _createWorker) so the recreated
        // context keeps feeding the ip-rotator's blacklists, + noise-block
        // routes (atlassian widget, google fonts) that burn proxy bandwidth.
        let failedReqs = 0;
        try {
          page.on('requestfailed', (req: any) => {
            try {
              if (failedReqs >= 10) return;
              let type = 'unknown';
              try { type = req.resourceType(); } catch {}
              if (['image', 'media', 'font', 'stylesheet'].includes(type)) return;
              let host = 'unknown';
              try { host = new URL(req.url()).host; } catch {}
              if (host.endsWith('atlassian.net') || host.endsWith('gstatic.com') || host.endsWith('googleapis.com')) return;
              failedReqs++;
              const reason2 = (req.failure() && req.failure().errorText) || 'unknown';
              _patchLog(`[WORKER-${id}] [request-failed] type=${type} host=${host} reason=${reason2}`, 'WARN');
              const reasonStr = String(reason2);
              const urlStr = String(req.url());
              const isBundleUrl = /[?#&/](?:main\.dart\.js|flutter\.js|canvaskit|flutter_canvaskit|pdf\.js|pdf\.worker|\.wasm|service_worker)/i.test(urlStr);
              if (/ERR_TUNNEL_CONNECTION_FAILED|ERR_PROXY_CONNECTION_FAILED|ERR_CONNECTION_TIMED_OUT|ERR_TIMED_OUT|ERR_CONNECTION_RESET|ERR_CONNECTION_CLOSED|ERR_EMPTY_RESPONSE/i.test(reasonStr)
                  || (isBundleUrl && /ERR_ABORTED/i.test(reasonStr))) {
                try {
                  const ipRot2: any = require('./network-ip-rotator');
                  if (typeof ipRot2.recordNetworkError === 'function') ipRot2.recordNetworkError(new Error(reasonStr), { url: urlStr });
                } catch {}
              }
            } catch {}
          });
        } catch {}
        try { await page.route(/^https?:\/\/[^/]*\.atlassian\.net\//, (r: any) => r.abort()); } catch {}
        try { await page.route(/^https?:\/\/[^/]*(?:fonts\.gstatic\.com|www\.gstatic\.com|fonts\.googleapis\.com)\//, (r: any) => r.abort()); } catch {}
        worker.context = context;
        worker.page = page;
        await page.goto(_getCONFIG().APP_URL, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
        try { await this._waitForFlutterRender(page, id, 60000); } catch {}
        _patchLog(`[WORKER-${id}] Context recreated → ${bound} (${reason}) — page reloaded + render wait done`, 'WARN');
        return true;
      } catch (err: any) {
        _patchLog(`[WORKER-${id}] Context recreate failed: ${err?.message || err}`, 'ERROR');
        return false;
      }
    };
  }

  // ─── 2. _waitForFlutterRender override ───
  // chrome-error fast-fail (+ rate-limited rotate/rebind) and the
  // bundle-loaded-but-not-mounting rebind after full-length failed waits.
  proto._waitForFlutterRender = async function (
    page: any,
    workerId: number,
    maxWaitMs: number = 60000,
  ): Promise<boolean> {
    // (a) chrome-error fast-fail: a navigation-failure page will NEVER render
    // a canvas. Polling it for 120s/15s and screenshotting it 3× is pure
    // waste — bail out immediately.
    try {
      const url = (typeof page?.url === 'function' ? String(page.url()) : '') || '';
      if (url.startsWith('chrome-error://')) {
        const now = Date.now();
        if (now - _lastChromeErrorRebindAt > CHROME_ERROR_REBIND_MIN_INTERVAL_MS) {
          _lastChromeErrorRebindAt = now;
          _patchLog(`[WORKER-${workerId}] Render wait aborted: chrome-error page — navigation failed (dead proxy/DNS); no canvas will EVER appear. Rotating proxy + recreating context before retry.`, 'WARN');
          try {
            const worker = this.workers?.get?.(workerId);
            if (worker && worker.page === page) {
              await this._recreateWorkerContext(worker, workerId, { rotateProxy: true, reason: 'chrome-error page (navigation failed)' });
            }
          } catch {}
        } else {
          _patchLog(`[WORKER-${workerId}] Render wait aborted: chrome-error page — navigation failed (rebind rate-limited; instant bail)`, 'WARN');
        }
        return false;
      }
    } catch {}

    const ok = await origWaitForFlutterRender.call(this, page, workerId, maxWaitMs);
    if (ok) return ok;

    // (b) Full-length wait failed on a page whose Flutter bundle LOADED but
    // the app never mounted (flutterBootstrap=true / bodyLen=1478 / canvases=0
    // for 120s+): the network path is poisoned (slow/aborting proxy hop).
    // Rotate + rebind so the caller's next load goes through a fresh path.
    // Only for the LONG (>=60s) waits — the 15s retake calls stay light so
    // the in-method escalation ladder keeps its cadence.
    if (maxWaitMs >= 60000 && Date.now() - _lastChromeErrorRebindAt > CHROME_ERROR_REBIND_MIN_INTERVAL_MS) {
      try {
        const stuck = await page.evaluate(() => {
          try {
            const fv = !!document.querySelector('flutter-view');
            const canvas = document.querySelector('canvas');
            const entries = (performance.getEntriesByType ? performance.getEntriesByType('resource') : []) as any[];
            const bundleLoaded = entries.some((e: any) => /main\.dart|canvaskit|flutter\.js/i.test(e.name || ''));
            return { mounted: fv || !!canvas, bundleLoaded };
          } catch { return null; }
        }).catch(() => null);
        if (stuck && !stuck.mounted && stuck.bundleLoaded) {
          _lastChromeErrorRebindAt = Date.now();
          _patchLog(`[WORKER-${workerId}] Render wait failed with the Flutter bundle LOADED but the app not mounting — rotating proxy + recreating context (stuck network path)`, 'WARN');
          try {
            const worker = this.workers?.get?.(workerId);
            if (worker && worker.page === page) {
              await this._recreateWorkerContext(worker, workerId, { rotateProxy: true, reason: 'bundle loaded but not mounting (stuck network path)' });
            }
          } catch {}
        }
      } catch {}
    }
    return ok;
  };

  _applied = true;
  _patchLog('[PARALLEL] blank-page recovery patch applied to ParallelCoordinator (chrome-error fast-fail + forced proxy rotation + context rebind) [patch_rev=blank-page-v1]', 'INFO');
  return true;
}

// Auto-apply on require: parallel-entry.ts only needs one require line.
const applied = applyPatch();

module.exports = { applyPatch, applied };
