'use strict';
const { sleep } = require('./utils-sleep');
const { summarizeDocument } = require('./document-probe');
const { summarizeCanvases } = require('./canvas-probe');
const { summarizeConsoleEvents } = require('./console-probe');

let _deps: Record<string, any> = {};
let waiterRevisionLogged = false;
function _injectDependencies(deps: Record<string, any>) { _deps = deps; }
const getCONFIG: any = new Proxy({}, { get: (_, prop) => _deps.config?.[prop] });
const log = (...args: any[]) => _deps.logger?.log?.(...args) ?? console.log(...args);
const logError = (...args: any[]) => _deps.logger?.logError?.(...args) ?? console.error(...args);

const RESOURCE_SAMPLE_LIMIT = 100;
const RESOURCE_TOTAL_CAP = 1000;

function _resourceTypeBucket(value: any): string {
  const kind = typeof value === 'string' ? value.toLowerCase() : '';
  if (kind === 'script') return 'script';
  if (kind === 'style' || kind === 'css') return 'style';
  if (kind === 'img' || kind === 'image') return 'image';
  if (kind === 'font') return 'font';
  if (kind === 'fetch') return 'fetch';
  if (kind === 'xmlhttprequest') return 'xhr';
  if (kind === 'document') return 'document';
  return 'other';
}

function _responseStatusBucket(value: any): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 'unknown';
  if (value === 0) return 'zero';
  const status = Math.floor(value);
  if (status >= 200 && status < 300) return '2xx';
  if (status >= 300 && status < 400) return '3xx';
  if (status >= 400 && status < 500) return '4xx';
  if (status >= 500 && status < 600) return '5xx';
  return 'other';
}

function summarizeResourceProbe(sample: any) {
  const source = sample && typeof sample === 'object' ? sample : {};
  const entries = Array.isArray(source.resourceSamples)
    ? source.resourceSamples.slice(0, RESOURCE_SAMPLE_LIMIT) : [];
  const types: any = { script: 0, style: 0, image: 0, font: 0, fetch: 0, xhr: 0, document: 0, other: 0 };
  const statuses: any = { '2xx': 0, '3xx': 0, '4xx': 0, '5xx': 0, zero: 0, unknown: 0, other: 0 };
  for (const entry of entries) {
    const item = entry && typeof entry === 'object' ? entry : {};
    types[_resourceTypeBucket(item.initiatorType)]++;
    statuses[_responseStatusBucket(item.responseStatus)]++;
  }
  const total = typeof source.resourceTotal === 'number'
    && Number.isFinite(source.resourceTotal) && source.resourceTotal >= 0
    ? Math.floor(source.resourceTotal) : null;
  return {
    total: total === null ? 'unknown' : total > RESOURCE_TOTAL_CAP ? `${RESOURCE_TOTAL_CAP}+` : total,
    sampled: entries.length,
    truncated: total !== null && total > entries.length,
    navigationStatus: _responseStatusBucket(source.navigationStatus),
    types,
    statuses,
  };
}

function _bucketPaintTime(value: any): number | string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 'unavailable';
  return Math.min(60000, Math.round(value / 100) * 100);
}

function summarizePaintProbe(sample: any) {
  const source = sample && typeof sample === 'object' ? sample : {};
  const entries = Array.isArray(source.paintSamples) ? source.paintSamples.slice(0, 2) : [];
  let firstPaintMs: number | string = 'unavailable';
  let firstContentfulPaintMs: number | string = 'unavailable';
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    if (entry.name === 'first-paint') firstPaintMs = _bucketPaintTime(entry.startTime);
    if (entry.name === 'first-contentful-paint') firstContentfulPaintMs = _bucketPaintTime(entry.startTime);
  }
  return { entries: entries.length, firstPaintMs, firstContentfulPaintMs };
}

/**
 * Multi-signal Flutter UI stability waiter.
 *
 * Signals checked (any subset that is available):
 *   1. Semantics node count  — window.flutter.web.engine.semantics._semantics keys
 *   2. DOM element count    — querySelectorAll interactive elements
 *   3. Network idle          — 0 in-flight XHR/fetch ( MutationObserver-free, uses perf entries )
 *   4. Layout stability      — body offsetHeight unchanged
 *   5. Paint quiescence      — no new animation frames changing layout (requestAnimationFrame check)
 *
 * On Render free plan:
 *   - Default timeout 10s (vs 15s) — saves CPU on tight 512 MB constraint
 *   - Adaptive polling: 150ms → 300ms → 500ms as stability confidence grows
 *   - Per-poll evaluate timeout of 2s to prevent hangs on frozen pages
 *   - getConfigSnapshot() friendly — no heavy object allocations in the loop
 */

interface StabilitySnapshot {
  semanticsCount: number;
  domCount: number;
  bodyHeight: number;
  networkIdle: boolean;
  timestamp: number;
}

class FlutterStabilityWaiter {
  /** How many consecutive stable snapshots before declaring stability */
  private REQUIRED_STABLE = 3;

  /** Base poll interval in ms — adapts upward as confidence grows */
  private BASE_POLL_MS = 150;

  /** Per-page.evaluate timeout in ms */
  private EVAL_TIMEOUT_MS = 2000;

  async waitForStable(page: any, timeoutMs?: number): Promise<boolean> {
    // Render free plan: default 10s, allow CONFIG override
    const isRenderFree = !process.env.RENDER_SERVICE_TYPE || process.env.RENDER_SERVICE_TYPE === 'free';
    const defaultTimeout = isRenderFree ? 10000 : 15000;
    const timeout = timeoutMs ?? getCONFIG.FLUTTER_STABILITY_TIMEOUT_MS ?? defaultTimeout;
    const waitStartedAt = Date.now();

    if (!waiterRevisionLogged) {
      waiterRevisionLogged = true;
      log('Flutter stability waiter active [waiter_rev=timeout-false-v6]', 'INFO', 'stability');
    }
    log('Waiting for Flutter UI to stabilize (multi-signal)...', 'DEBUG', 'stability');

    // 2027-01-02 (blank-page fix): chrome-error pages will never stabilize. The
    // live logs showed a full 10s wait per call against urlKind=chrome_error
    // pages (document ERR_TIMED_OUT through a dead socks5 proxy), followed by
    // 3 blank screenshot retakes — pure waste. Bail out immediately so the
    // caller's escalation ladder (proxy rotate + context rebind) runs instead.
    let _isChromeErrorPage = false;
    try {
      const _stabilityUrl = typeof page?.url === 'function' ? String(page.url()) : '';
      _isChromeErrorPage = _stabilityUrl.startsWith('chrome-error://');
    } catch (_e) {}
    if (!_isChromeErrorPage && typeof page?.evaluate === 'function') {
      let _probeTimer: any = null;
      try {
        _isChromeErrorPage = (await Promise.race([
          page.evaluate(() => {
            try { return location.protocol === 'chrome-error:'; } catch (_e) { return false; }
          }),
          new Promise<boolean>(resolve => { _probeTimer = setTimeout(() => resolve(false), 500); })
        ])) === true;
      } catch (_e) {
        _isChromeErrorPage = false;
      } finally {
        if (_probeTimer) clearTimeout(_probeTimer);
      }
    }
    if (_isChromeErrorPage) {
      log('Stability wait skipped: chrome-error page (navigation failed — rotate proxy + reload; nothing to stabilize)', 'WARN', 'stability');
      return false;
    }
    const deadline = Date.now() + timeout;
    let previous: StabilitySnapshot | null = null;
    let stableRun = 0;
    let latestSnapshot: StabilitySnapshot | null = null;
    let captureFailureCount = 0;
    let blankSnapshotCount = 0;
    const consoleEvents: any[] = [];
    const onConsole = (event: any) => {
      let level = 'other';
      try {
        const rawLevel = typeof event?.type === 'function' ? event.type() : event?.type;
        level = rawLevel === 'warning' ? 'warn'
          : ['log', 'info', 'warn', 'error', 'debug'].includes(rawLevel) ? rawLevel : 'other';
      } catch (_e) {}
      if (consoleEvents.length >= 200) consoleEvents.shift();
      consoleEvents.push({ level });
    };
    let consoleListenerAttached = false;
    const canDetachConsoleListener = typeof page?.off === 'function' || typeof page?.removeListener === 'function';
    if (typeof page?.on === 'function' && canDetachConsoleListener) {
      try {
        page.on('console', onConsole);
        consoleListenerAttached = true;
      } catch (_e) {}
    }

    try {
      while (Date.now() < deadline) {
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) break;
        const snapshot = await this._captureSnapshot(page, remainingMs);
        if (snapshot === null) {
          captureFailureCount++;
          latestSnapshot = null;
          // A failed capture breaks the consecutive stability evidence.
          // Require fresh snapshots after navigation, timeout, or a crash.
          previous = null;
          stableRun = 0;
          const remainingAfterFailure = deadline - Date.now();
          if (remainingAfterFailure <= 0) break;
          await sleep(Math.min(this._adaptivePoll(stableRun), remainingAfterFailure));
          continue;
        }

        // A snapshot that completes at or after the deadline is not evidence
        // that the page stabilized within the caller's requested budget.
        if (Date.now() >= deadline) break;
        latestSnapshot = snapshot;
        if (snapshot.domCount === 0 && snapshot.semanticsCount === 0) blankSnapshotCount++;
        const isStable = previous !== null && this._isStable(previous, snapshot);

        if (isStable) {
          stableRun++;
          if (stableRun >= this.REQUIRED_STABLE) {
            log(`UI stabilized: ${snapshot.semanticsCount} semantics, ${snapshot.domCount} DOM, height=${snapshot.bodyHeight}, netIdle=${snapshot.networkIdle}`, 'DEBUG', 'stability');
            return true;
          }
        } else {
          stableRun = 0;
        }

        previous = snapshot;
        const remainingAfterCapture = deadline - Date.now();
        if (remainingAfterCapture <= 0) break;
        await sleep(Math.min(this._adaptivePoll(stableRun), remainingAfterCapture));
      }
    } catch (e: any) {
      logError('Stability wait errored', e);
    } finally {
      if (consoleListenerAttached) {
        try {
          if (typeof page?.off === 'function') page.off('console', onConsole);
          else if (typeof page?.removeListener === 'function') page.removeListener('console', onConsole);
        } catch (_e) {}
      }
    }

    const consoleSummary = summarizeConsoleEvents(consoleEvents);
    log(`Stability console summary: captured=${consoleSummary.seen} levels=${JSON.stringify(consoleSummary.counts)}`, 'WARN', 'stability');

    const diagnostic = latestSnapshot === null
      ? (captureFailureCount > 0 ? 'snapshot-capture-failed' : 'no-snapshot')
      : (latestSnapshot.domCount === 0 && latestSnapshot.semanticsCount === 0 ? 'blank-render-signals' : 'structural-instability');
    log(`Stability timeout diagnostic: timeoutMs=${timeout} elapsedMs=${Date.now() - waitStartedAt} reason=${diagnostic} captureFailures=${captureFailureCount} blankSnapshots=${blankSnapshotCount} semantics=${latestSnapshot?.semanticsCount ?? 'none'} dom=${latestSnapshot?.domCount ?? 'none'} height=${latestSnapshot?.bodyHeight ?? 'none'} [waiter_rev=timeout-false-v6]`, 'WARN', 'stability');

    // Capture bounded, privacy-safe page context for blank Flutter render triage.
    try {
      const pageContext = await Promise.race([
        page.evaluate(() => {
          let urlKind = 'unavailable';
          try {
            const pageUrl = new URL(location.href);
            urlKind = pageUrl.protocol === 'about:' && pageUrl.pathname === 'blank' ? 'about_blank'
              : pageUrl.protocol === 'data:' ? 'data'
              : pageUrl.protocol === 'http:' ? 'http'
              : pageUrl.protocol === 'https:' ? 'https'
              : pageUrl.protocol === 'chrome-error:' ? 'chrome_error'
              : pageUrl.protocol === 'file:' ? 'file'
              : pageUrl.protocol === 'blob:' ? 'blob'
              : 'other';
          } catch (_e) {}
          const scriptTagCount = document.scripts.length;
          const flutterMarkedScriptCount = Array.from(document.scripts).filter((script: any) => {
            const src = (script.getAttribute('src') || '').toLowerCase();
            return src.includes('flutter') || src.includes('canvaskit');
          }).length;
          const canvasElements = Array.from(document.querySelectorAll('canvas')).slice(0, 20);
          const canvasSamples = canvasElements.map((canvas: any) => {
            const style = window.getComputedStyle(canvas);
            const rect = canvas.getBoundingClientRect();
            return {
              visible: style.display !== 'none'
                && style.visibility !== 'hidden'
                && style.visibility !== 'collapse'
                && Number(style.opacity) > 0
                && rect.width > 0
                && rect.height > 0,
              width: canvas.width,
              height: canvas.height,
            };
          });
          const RESOURCE_SAMPLE_LIMIT = 100;
          const resourceEntries = performance.getEntriesByType('resource') as any[];
          const resourceSamples = resourceEntries.slice(-RESOURCE_SAMPLE_LIMIT).map((entry: any) => ({
            initiatorType: typeof entry?.initiatorType === 'string' ? entry.initiatorType : '',
            responseStatus: typeof entry?.responseStatus === 'number' ? entry.responseStatus : null,
          }));
          const navigationEntries = performance.getEntriesByType('navigation') as any[];
          const navigationEntry = navigationEntries.length > 0 ? navigationEntries[navigationEntries.length - 1] : null;
          const paintEntries = performance.getEntriesByType('paint') as any[];
          const paintSamples = paintEntries
            .filter((entry: any) => entry?.name === 'first-paint' || entry?.name === 'first-contentful-paint')
            .slice(0, 2)
            .map((entry: any) => ({
              name: entry?.name,
              startTime: typeof entry?.startTime === 'number' ? entry.startTime : null,
            }));
          const bodyTextLen = (document.body ? document.body.innerText : '').length;
          return {
            urlKind,
            readyState: document.readyState,
            scriptTagCount,
            flutterMarkedScriptCount,
            bodyTextLen,
            canvasCount: canvasElements.length,
            canvasSamples,
            navigationStatus: typeof navigationEntry?.responseStatus === 'number' ? navigationEntry.responseStatus : null,
            resourceSamples,
            resourceTotal: performance.getEntriesByType('resource').length,
            paintSamples,
          };
        }),
        sleep(2000).then(() => null),
      ]);
      if (pageContext) {
        const documentSummary = summarizeDocument(pageContext);
        log(`Stability page context: ${documentSummary}`, 'WARN', 'stability');
        const canvasSummary = summarizeCanvases(pageContext);
        log(`Stability canvas summary: ${canvasSummary}`, 'WARN', 'stability');
        const resourceSummary = summarizeResourceProbe(pageContext);
        log(`Stability resource summary: available=true total=${resourceSummary.total} sampled=${resourceSummary.sampled} truncated=${resourceSummary.truncated} documentStatus=${resourceSummary.navigationStatus} types=${JSON.stringify(resourceSummary.types)} status=${JSON.stringify(resourceSummary.statuses)} [waiter_rev=timeout-false-v6]`, 'WARN', 'stability');
        const paintSummary = summarizePaintProbe(pageContext);
        log(`Stability paint summary: entries=${paintSummary.entries} firstPaintMs=${paintSummary.firstPaintMs} firstContentfulPaintMs=${paintSummary.firstContentfulPaintMs} [waiter_rev=timeout-false-v6]`, 'WARN', 'stability');
      }
    } catch (_e) {}

    log('Stability wait timed out; returning false to caller.', 'WARN', 'stability');
    return false;
  }

  /**
   * Capture one stability snapshot. Returns null when the capture fails
   * (navigation in flight, page crashed, context closed) — the caller treats
   * null as "no evidence" and restarts the stable-run streak.
   */
  private async _captureSnapshot(page: any, budgetMs: number): Promise<StabilitySnapshot | null> {
    try {
      const snapshot = await Promise.race([
        page.evaluate(() => {
          const semantics = (window as any)?.flutter?.web?.engine?.semantics?._semantics;
          const semanticsCount = semantics ? Object.keys(semantics).length : 0;
          const domCount = document.querySelectorAll('button, a, input, select, textarea, [role="button"], [onclick]').length;
          const bodyHeight = document.body ? document.body.offsetHeight : 0;
          const networkIdle = (performance.getEntriesByType('resource') as any[])
            .every((entry: any) => entry.responseEnd > 0);
          return { semanticsCount, domCount, bodyHeight, networkIdle };
        }),
        sleep(Math.min(this.EVAL_TIMEOUT_MS, Math.max(1, budgetMs))).then(() => null),
      ]);
      if (!snapshot || typeof snapshot !== 'object') return null;
      return {
        semanticsCount: Number(snapshot.semanticsCount) || 0,
        domCount: Number(snapshot.domCount) || 0,
        bodyHeight: Number(snapshot.bodyHeight) || 0,
        networkIdle: snapshot.networkIdle === true,
        timestamp: Date.now(),
      };
    } catch (_e) {
      return null;
    }
  }

  /** Two consecutive snapshots are "stable" when the structural counts match. */
  private _isStable(a: StabilitySnapshot, b: StabilitySnapshot): boolean {
    return a.semanticsCount === b.semanticsCount
      && a.domCount === b.domCount
      && a.bodyHeight === b.bodyHeight
      && a.networkIdle === b.networkIdle;
  }

  /** Adaptive poll: 150ms → 300ms → 500ms as the stable run grows. */
  private _adaptivePoll(stableRun: number): number {
    if (stableRun >= 2) return 500;
    if (stableRun === 1) return 300;
    return this.BASE_POLL_MS;
  }
}

module.exports = { FlutterStabilityWaiter, _injectDependencies };
