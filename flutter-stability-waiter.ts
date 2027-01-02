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
            .map((entry: any) => ({ name: entry.name, startTime: entry.startTime }));
          return {
            urlKind,
            scriptTagCount,
            flutterMarkedScriptCount,
            readyState: document.readyState,
            bodyTextLen: (document.body?.innerText || '').length,
            flutterView: !!document.querySelector('flutter-view'),
            glassPane: !!document.querySelector('flt-glass-pane'),
            canvasCount: document.querySelectorAll('canvas').length,
            canvasSamples,
            resourceTotal: resourceEntries.length,
            resourceSamples,
            navigationStatus: typeof navigationEntry?.responseStatus === 'number' ? navigationEntry.responseStatus : null,
            paintSamples,
            height: document.body?.offsetHeight ?? 0,
            visible: document.visibilityState === 'visible',
          };
        }),
        sleep(Math.min(this.EVAL_TIMEOUT_MS, 1000)).then(() => null),
      ]);
      if (pageContext) {
        const documentSummary = summarizeDocument(pageContext);
        const canvasSummary = summarizeCanvases(pageContext.canvasSamples);
        const resourceSummary = summarizeResourceProbe(pageContext);
        const paintSummary = summarizePaintProbe(pageContext);
        log(`Stability page context: urlKind=${pageContext.urlKind} readyState=${pageContext.readyState} scriptTags=${pageContext.scriptTagCount} flutterMarkedScripts=${pageContext.flutterMarkedScriptCount} bodyTextLen=${pageContext.bodyTextLen} flutterView=${pageContext.flutterView} glassPane=${pageContext.glassPane} waiter_rev=timeout-false-v6`, 'WARN', 'stability');
        log(`Stability document summary: readyState=${documentSummary.readyState} bodyText=${documentSummary.bodyTextBucket} flutterView=${documentSummary.flutterView} glassPane=${documentSummary.glassPane} canvases=${documentSummary.canvasCount} height=${documentSummary.heightBucket} visible=${documentSummary.visible}`, 'WARN', 'stability');
        log(`Stability canvas summary: count=${canvasSummary.count} visible=${canvasSummary.visible} sized=${canvasSummary.sized} area=${canvasSummary.areaBucket} contextReady=unknown`, 'WARN', 'stability');
        log(`Stability resource summary: available=true total=${resourceSummary.total} sampled=${resourceSummary.sampled} truncated=${resourceSummary.truncated} documentStatus=${resourceSummary.navigationStatus} types=${JSON.stringify(resourceSummary.types)} status=${JSON.stringify(resourceSummary.statuses)} [waiter_rev=timeout-false-v6]`, 'WARN', 'stability');
        log(`Stability paint summary: entries=${paintSummary.entries} firstPaintMs=${paintSummary.firstPaintMs} firstContentfulPaintMs=${paintSummary.firstContentfulPaintMs} [waiter_rev=timeout-false-v6]`, 'WARN', 'stability');
      } else {
        log('Stability page context unavailable within diagnostic timeout.', 'DEBUG', 'stability');
        log('Stability resource summary: available=false reason=page-context-timeout [waiter_rev=timeout-false-v6]', 'WARN', 'stability');
        log('Stability paint summary: available=false reason=page-context-timeout [waiter_rev=timeout-false-v6]', 'WARN', 'stability');
      }
    } catch (_diagnosticError) {
      log('Stability page context capture failed; preserving timeout result.', 'DEBUG', 'stability');
      log('Stability resource summary: available=false reason=capture-failed [waiter_rev=timeout-false-v6]', 'WARN', 'stability');
      log('Stability paint summary: available=false reason=capture-failed [waiter_rev=timeout-false-v6]', 'WARN', 'stability');
    }

    log('Stability wait timed out; returning false to caller.', 'WARN', 'stability');
    return false;
  }

  /**
   * Capture a multi-signal stability snapshot from the page.
   * Returns null if page.evaluate times out or throws.
   */
  private async _captureSnapshot(page: any, remainingMs?: number): Promise<StabilitySnapshot | null> {
    try {
      const evalTimeoutMs = Math.min(this.EVAL_TIMEOUT_MS, remainingMs ?? this.EVAL_TIMEOUT_MS);
      if (evalTimeoutMs <= 0) return null;
      // Wrap in a race against a per-poll timeout to prevent hangs on frozen pages.
      // On Render free plan, a hung evaluate would waste the entire cycle budget.
      const result = await Promise.race([
        page.evaluate(() => {
          // Signal 1: Flutter semantics node count
          let semanticsCount = 0;
          const flEng = (window as any).flutter?.web?.engine;
          if (flEng?.semantics?._semantics) {
            semanticsCount = Object.keys(flEng.semantics._semantics).length;
          }

          // Signal 2: DOM interactive element count
          const domCount = Array.from(document.querySelectorAll('button, [role="button"], input, a[href], [tabindex]')).filter((el: any) => {
            const style = window.getComputedStyle(el);
            const rect = el.getBoundingClientRect();
            return style.display !== 'none'
              && style.visibility !== 'hidden'
              && style.visibility !== 'collapse'
              && Number(style.opacity) > 0
              && rect.width > 0
              && rect.height > 0;
          }).length;

          // Signal 3: Layout stability — body height
          const bodyHeight = document.body?.offsetHeight ?? 0;

          // Signal 4: Network idle — check if there are pending requests
          // PerformanceObserver-free approach: count open XHRs + active fetch
          let networkIdle = true;
          if ((window as any)._activeXhrCount !== undefined) {
            networkIdle = (window as any)._activeXhrCount === 0;
          } else {
            // Fallback: check performance entries for recent resource timings
            const now = performance.now();
            const recentEntries = performance.getEntriesByType('resource').filter(
              (e: any) => now - (e.responseEnd || e.startTime) < 500
            );
            networkIdle = recentEntries.length === 0;
          }

          return { semanticsCount, domCount, bodyHeight, networkIdle };
        }),
        sleep(evalTimeoutMs).then(() => null),
      ]);

      if (result === null) return null;
      return { ...result, timestamp: Date.now() };
    } catch (_e) {
      return null;
    }
  }

  /**
   * Compare two snapshots. A page is considered stable if:
   *   - Semantics count is unchanged (or both 0 — non-Flutter page)
   *   - DOM count is unchanged
   *   - Body height is unchanged (±5px for sub-pixel rounding on Render free tier)
   *   - Network idle is a soft bonus signal (not a hard gate — Flutter keep-alives
   *     prevent true network idle, so we require 3 of 4 signals to agree)
   */
  private _isStable(prev: StabilitySnapshot, curr: StabilitySnapshot): boolean {
    // Semantics: stable if unchanged, or both zero (non-Flutter fallback)
    const semanticsOk = prev.semanticsCount === curr.semanticsCount
      || (prev.semanticsCount === 0 && curr.semanticsCount === 0);

    // DOM: stable if count unchanged
    const domOk = prev.domCount === curr.domCount;

    // Layout: stable if body height within 5px (sub-pixel rounding on Render free tier)
    const layoutOk = Math.abs(prev.bodyHeight - curr.bodyHeight) <= 5;

    // Network: treated as a soft bonus signal, not a hard gate.
    // Flutter web apps maintain long-polling/keep-alive connections that
    // prevent networkIdle from ever being true, which would block stability
    // declaration indefinitely.
    const netOk = curr.networkIdle;

    // ── Anti-blank guard (v2, 2026-12-01) ──
    // REQUIRE a positive render signal before declaring stability. The old guard
    // only tripped when ALL THREE (semantics, DOM, bodyHeight) were zero — but an
    // empty styled <body> has offsetHeight=784 (CSS reset / viewport min-height),
    // so allZero was FALSE + the waiter declared a blank page "stabilized" (the
    // exact "0 semantics, 0 DOM, height=784, netIdle=true" symptom behind months
    // of blank screenshots). Now: require domCount > 0 OR semanticsCount > 0
    // (real content). bodyHeight is NOT a content signal (it's non-zero on an
    // empty page). This is the smoking-gun fix for the blank-screenshot loop.
    if (curr.domCount === 0 && curr.semanticsCount === 0) {
      return false; // blank — keep polling until real content appears
    }

    // Network is advisory only: resource timing cannot reliably prove idle
    // (especially for long-lived Flutter connections), so it must not replace
    // any of the three structural confirmations.
    void netOk;
    return semanticsOk && domOk && layoutOk;
  }

  /**
   * Adaptive polling: start fast, slow down as stability confidence grows.
   * 150ms → 250ms → 400ms as stableRun increases.
   * On Render free plan, fewer polls = less CPU pressure.
   */
  private _adaptivePoll(stableRun: number): number {
    if (stableRun === 0) return this.BASE_POLL_MS;         // 150ms — fast initial polling
    if (stableRun === 1) return this.BASE_POLL_MS + 100;   // 250ms — first stable confirmation
    return this.BASE_POLL_MS * 2 + 100;                     // 400ms — near-declaration polling
  }
}

module.exports = Object.assign(new FlutterStabilityWaiter(), { _injectDependencies });
