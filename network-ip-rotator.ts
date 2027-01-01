// Resilience R15: IP Rotation Awareness — mathu-bot-resilience-worklog.md
'use strict';

// ═══════════════════════════════════════════════════════════════
// network-ip-rotator.ts — ProxyScrape Integration + IP Rotation
// ═══════════════════════════════════════════════════════════════
// Fetches South African proxies from ProxyScrape API on startup,
// rotates through them when the current IP is blocked or when
// manual rotation is requested.
//
// ProxyScrape API:
//   https://api.proxyscrape.com/v4/free-proxy-list/get?request=display_proxies
//   &proxy_format=protocolipport&format=json&protocol=http,socks4,socks5&country=za
//
// Integration:
//   - container-subsystem-runner.ts calls checkIp() at startup
//   - providers-base.ts reports 403s for IP block detection
//   - browser.ts uses getCurrentProxy() for Chrome --proxy-server flag
// ═══════════════════════════════════════════════════════════════

let _deps: Record<string, any> = {};

function _injectDependencies(deps: Record<string, any>) {
  _deps = deps;
}

function getCONFIG(): Record<string, any> {
  return (_deps as any).config || {};
}

function log(msg: string, level: string = 'INFO', mod: string = 'ip-rotator') {
  try {
    const logger = (_deps as any).logger;
    if (logger?.log) { logger.log(msg, level, mod); return; }
  } catch { /* fall through */ }
  console.log(`[${level}] [${mod}] ${msg}`);
}

// ─── Constants ───
const DEFAULT_IP_CHECK_URL = 'https://api.ipify.org?format=json';
const DEFAULT_IP_BLOCK_THRESHOLD = 3;
const PROXYSCRAPE_API_URL = 'https://api.proxyscrape.com/v4/free-proxy-list/get?request=display_proxies&proxy_format=protocolipport&format=json&protocol=http%2Csocks4%2Csocks5&country=za';
const PROXY_REFRESH_INTERVAL_MS = 10 * 60 * 1000; // refresh proxy list every 10 min

// ─── State ───
let _currentIp: string | null = null;
let _previousIp: string | null = null;
let _proxyUrls: string[] = [];
let _currentProxyIndex = -1;  // -1 = no proxy (direct)
let _consecutive403s = 0;
let _isIpBlocked = false;
let _ipChecked = false;
let _started = false;
let _proxyRefreshTimer: ReturnType<typeof setInterval> | null = null;

// ─── Proxy outcome / network error tracking (for dashboard) ───
// These are surfaced to the dashboard via `__setLatestProxyOutcome` and
// `__setLatestNetworkError` globals (set by render-free-plan.ts).
interface ProxyOutcome {
  timestamp: number;
  action: 'validated' | 'rotated' | 'bypassed' | 'failed' | 'disabled';
  proxy?: string | null;
  reason?: string;
  testUrl?: string;
  latencyMs?: number;
}

interface NetworkErrorRecord {
  timestamp: number;
  errorType: string;        // e.g. 'ERR_CONNECTION_CLOSED', 'NAV_TIMEOUT'
  url?: string;
  proxy?: string | null;
  message: string;
  cycleCount?: number;
}

let _latestProxyOutcome: ProxyOutcome | null = null;
let _latestNetworkError: NetworkErrorRecord | null = null;
let _networkErrorHistory: NetworkErrorRecord[] = [];   // bounded ring buffer
const MAX_NETWORK_ERROR_HISTORY = 20;
// Per-proxy runtime failure tracking + blacklisting (2026-12-02). The rotator
// validates each proxy before assignment (curl -I / TCP-CONNECT), but a proxy
// that passes that cheap header probe can still drop the real HTTPS CONNECT
// mid-bundle → ERR_TUNNEL_CONNECTION_FAILED / ERR_TIMED_OUT / ERR_ABORTED at
// runtime. recordNetworkError logged those into a dashboard-only ring buffer
// that _rotateProxy never consulted, so a dead proxy was re-selected every
// round-robin cycle — the root cause of 968 consecutive login failures (every
// proxy in the 13-proxy pool was cycled ~24× while none could actually tunnel
// to the app host). These track per-proxy runtime failures and blacklist a
// proxy after PROXY_FAIL_THRESHOLD fails within PROXY_FAIL_WINDOW_MS, skipping
// it in _rotateProxy for PROXY_BLACKLIST_MS.
const PROXY_FAIL_THRESHOLD = 3;                // 3 runtime fails → blacklist
const PROXY_FAIL_WINDOW_MS = 5 * 60 * 1000;    // within a 5-min rolling window
const PROXY_BLACKLIST_MS = 10 * 60 * 1000;     // blacklist for 10 min
const _proxyFailures = new Map<string, number[]>();       // proxy → [fail timestamps]
const _proxyBlacklistUntil = new Map<string, number>();   // proxy → skip-until ms
function _isProxyBlacklisted(proxy: string, now: number = Date.now()): boolean {
  const until = _proxyBlacklistUntil.get(proxy);
  return !!until && until > now;
}

// ─── HOST-aware failure tracking (2027-01-01) ───────────────────────────────
// Live logs (2027-01-01 09:12–09:38): the "rotated" 24-proxy pool was actually
// N ports on ONE host — every rotation landed on 20.33.10.79 (:9400, :80, …)
// and every login/navigation attempt failed identically with
// ERR_TUNNEL_CONNECTION_FAILED / ERR_CONNECTION_RESET / ERR_TIMED_OUT. The
// bot burned 25+ minutes cycling ports of a single dead host while all 3
// workers sat in `logging_in`, because per-PROXY blacklisting needs 3 fails
// × 24 ports and then 3 full pool-exhaustion events before the DIRECT
// escalation — roughly 1.5+ hours worst case. Track failures per HOST too:
// 3 tunnel-class failures on ANY port of a host blacklists the WHOLE host,
// and a pool whose few distinct hosts are all dead escalates to DIRECT on the
// first exhaustion event instead of the third. clearProxyBlacklist() wipes
// per-PROXY entries (transient ERR_ABORTED forgiveness) but deliberately does
// NOT wipe host evidence — a dead host is not transient.
const PROXY_HOST_FAIL_THRESHOLD = 3;                // 3 tunnel-class fails on any port of the host
const PROXY_HOST_FAIL_WINDOW_MS = 10 * 60 * 1000;  // within a 10-min rolling window
const PROXY_HOST_BLACKLIST_MS = 15 * 60 * 1000;    // blacklist the whole host 15 min
const PROXY_HOST_MIN_DISTINCT_FOR_EVENTS = 2;      // pools with <=2 distinct hosts escalate immediately
const _hostFailures = new Map<string, number[]>();
const _hostBlacklistUntil = new Map<string, number>();

function _proxyHostOf(proxyUrl: string): string {
  try { return new URL(proxyUrl).hostname.toLowerCase(); }
  catch { return String(proxyUrl).replace(/^\w+:\/\//, '').split(/[:/]/)[0].toLowerCase(); }
}
function _isHostBlacklisted(proxyUrl: string, now: number = Date.now()): boolean {
  const until = _hostBlacklistUntil.get(_proxyHostOf(proxyUrl));
  return !!until && until > now;
}
function _distinctProxyHosts(): Set<string> {
  return new Set(_proxyUrls.map(_proxyHostOf));
}
// Drop failure timestamps outside the rolling window; return the survivors.
function _pruneProxyFailures(proxy: string, now: number): number[] {
  const ts = (_proxyFailures.get(proxy) || []).filter(t => now - t < PROXY_FAIL_WINDOW_MS);
  _proxyFailures.set(proxy, ts);
  return ts;
}
// 2026-12-02 (user directive): "If the proxies keep on failing, skip to a direct
// connection." The blacklist-clear-and-retry in _rotateProxy gives the pool a
// fresh chance when every proxy is blacklisted, but if the network/proxies are
// systematically down (the log's 968-consecutive-login-failure scenario) it
// just loops forever burning round-robin cycles. These escalate: after
// PROXY_EXHAUSTION_CLEARS "all blacklisted" events within a window, bypass to a
// DIRECT connection for PROXY_DIRECT_COOLDOWN_MS, then auto-re-enable rotation
// so a transient outage doesn't permanently strand the bot on direct.
const PROXY_EXHAUSTION_CLEARS = 3;              // 3 all-blacklisted events → escalate
const PROXY_EXHAUSTION_WINDOW_MS = 10 * 60 * 1000;  // within 10 min
const PROXY_DIRECT_COOLDOWN_MS = 15 * 60 * 1000;    // stay direct 15 min, then retry proxies
const _allBlacklistedClearTs: number[] = [];   // timestamps of all-blacklisted events
let _directUntil = 0;                          // ms until which direct is forced (0 = off)

function _recordProxyOutcome(outcome: ProxyOutcome): void {
  _latestProxyOutcome = outcome;
  try {
    const setter = (globalThis as any).__setLatestProxyOutcome;
    if (typeof setter === 'function') setter(outcome);
  } catch { /* dashboard not loaded yet */ }
}

function _recordNetworkError(rec: NetworkErrorRecord): void {
  _latestNetworkError = rec;
  _networkErrorHistory.push(rec);
  if (_networkErrorHistory.length > MAX_NETWORK_ERROR_HISTORY) {
    _networkErrorHistory.shift();
  }
  try {
    const setter = (globalThis as any).__setLatestNetworkError;
    if (typeof setter === 'function') setter(rec);
  } catch { /* dashboard not loaded yet */ }
}

function getLatestProxyOutcome(): ProxyOutcome | null {
  return _latestProxyOutcome;
}

function getLatestNetworkError(): NetworkErrorRecord | null {
  return _latestNetworkError;
}

function getNetworkErrorHistory(): NetworkErrorRecord[] {
  return _networkErrorHistory.slice();
}

// ─── ProxyScrape Integration ───

/**
 * Fetch South African proxies from ProxyScrape API.
 * Returns an array of proxy URLs like ["socks4://105.214.0.91:5678", "http://102.68.98.94:3128"].
 */
async function _fetchProxyScrapeProxies(): Promise<string[]> {
  try {
    log('[IP] Fetching ZA proxies from ProxyScrape API...', 'INFO');
    const response = await fetch(PROXYSCRAPE_API_URL, {
      signal: AbortSignal.timeout(15000),
    });

    if (!response.ok) {
      log(`[IP] ProxyScrape API returned HTTP ${response.status}`, 'WARN');
      return [];
    }

    const data = await response.json();
    if (!data?.proxies || !Array.isArray(data.proxies)) {
      log('[IP] ProxyScrape API returned no proxies array', 'WARN');
      return [];
    }

    // Extract alive proxies with their city for sorting
    const aliveProxies: Array<{ url: string; city: string }> = [];
    for (const p of data.proxies) {
      if (p.alive && p.proxy) {
        const city = (p.ip_data?.city || '').toLowerCase();
        aliveProxies.push({ url: p.proxy, city });
      }
    }

    // Sort: Johannesburg first, then other Gauteng cities, then everything else
    const gautengCities = ['johannesburg', 'pretoria', 'centurion', 'midrand', 'sandton', 'randburg', 'roodepoort', 'germiston', 'kempton park', 'boksburg', 'springs', 'benoni', 'brakpan', 'vanderbijlpark', 'vereeniging', 'krugersdorp', 'soweto'];
    aliveProxies.sort((a, b) => {
      const aJoburg = a.city === 'johannesburg';
      const bJoburg = b.city === 'johannesburg';
      if (aJoburg && !bJoburg) return -1;
      if (!aJoburg && bJoburg) return 1;
      const aGauteng = gautengCities.includes(a.city);
      const bGauteng = gautengCities.includes(b.city);
      if (aGauteng && !bGauteng) return -1;
      if (!aGauteng && bGauteng) return 1;
      return 0;
    });

    const proxies = aliveProxies.map(p => p.url);
    const joburgCount = aliveProxies.filter(p => p.city === 'johannesburg').length;
    const gautengCount = aliveProxies.filter(p => gautengCities.includes(p.city)).length;
    log(`[IP] ProxyScrape returned ${data.proxies.length} proxies, ${proxies.length} alive (${joburgCount} Johannesburg, ${gautengCount} Gauteng, ${proxies.length - gautengCount} other)`, 'INFO');
    return proxies;
  } catch (err) {
    log(`[IP] ProxyScrape API fetch failed: ${(err as Error).message}`, 'WARN');
    return [];
  }
}

/**
 * Load proxies from ProxyScrape API + PROXY_URLS env var.
 */
async function _loadProxyUrls(): Promise<void> {
  // First, check for manual PROXY_URLS env var (static list)
  const CONFIG = getCONFIG();
  const proxyEnv = String(CONFIG.PROXY_URLS || process.env.PROXY_URLS || '');
  if (proxyEnv.trim()) {
    _proxyUrls = proxyEnv.split(',').map(u => u.trim()).filter(u => u.length > 0);
    log(`[IP] Loaded ${_proxyUrls.length} proxy URLs from PROXY_URLS env var`, 'INFO');
    return;
  }

  // Otherwise, fetch from ProxyScrape API
  const scrapeProxies = await _fetchProxyScrapeProxies();
  if (scrapeProxies.length > 0) {
    _proxyUrls = scrapeProxies;
    log(`[IP] Loaded ${_proxyUrls.length} ZA proxies from ProxyScrape`, 'INFO');
  } else {
    _proxyUrls = [];
    log('[IP] No proxies available (ProxyScrape returned empty)', 'WARN');
  }
}

// ─── Core API ───

/**
 * Validate a proxy by attempting a TCP socket connection to the proxy's
 * host:port. This is the fastest and most reliable way to verify a proxy
 * is alive — it works for HTTP, SOCKS4, and SOCKS5 proxies alike, and
 * doesn't depend on undici or proxy-agent packages.
 *
 * We don't try to route an actual HTTP request through the proxy here
 * because:
 *   1. SOCKS proxies require the `socks-proxy-agent` package which may not
 *      be installed.
 *   2. The Playwright browser will do the actual routing test when it
 *      tries to navigate. If the proxy is alive (TCP connects) but can't
 *      route, the navigation retry logic in cycle-cycle-manager will
 *      rotate to a different proxy.
 *
 * So `validateProxy` is a fast pre-filter: "is this proxy's port open?"
 * The full routing validation happens during `page.goto`.
 */
/**
 * Validate a proxy by making an actual HTTP request through it via curl.
 * This tests the FULL stack: proxy → CONNECT/TLS → HTTP → response.
 * Much more accurate than TCP/CONNECT alone — catches proxies that tunnel
 * quickly but transfer data too slowly for real page loads.
 * Works for both HTTP and SOCKS5 proxies (curl -x handles both natively).
 * Returns null if curl is not available (caller falls back to TCP/CONNECT).
 */
async function validateProxyViaCurl(
  proxyUrl: string,
  testUrl: string,
  timeoutMs: number,
): Promise<{ ok: boolean; latencyMs?: number; reason?: string; statusCode?: number } | null> {
  const { execFile } = require('child_process');
  const start = Date.now();
  const timeoutSec = Math.ceil(timeoutMs / 1000);

  return new Promise((resolve) => {
    execFile(
      'curl',
      [
        '-x', proxyUrl,           // use proxy
        '-I',                     // HEAD request (headers only — lighter than GET)
        '--max-time', String(timeoutSec),  // overall timeout
        '--connect-timeout', String(Math.min(timeoutSec, 5)),  // connection timeout
        '--silent',               // don't show progress
        '--show-error',           // but DO show errors on stderr
        '--insecure',             // don't fail on cert issues (proxy may intercept)
        '-o', '/dev/null',        // discard body
        '-w', '%{http_code}',     // output just the status code
        testUrl,
      ],
      { encoding: 'utf8', timeout: (timeoutSec + 2) * 1000 },
      (err: any, stdout: string, stderr: string) => {
        const latencyMs = Date.now() - start;
        if (err) {
          // If curl binary is not found (ENOENT), return null so the caller
          // falls back to the TCP+CONNECT test instead of failing the proxy.
          if (err.code === 'ENOENT' || /spawn curl ENOENT/i.test(err.message)) {
            resolve(null);
            return;
          }
          // curl exited non-zero — proxy failed (timeout, connection refused, etc.)
          const reason = stderr?.trim() || err.message || 'curl failed';
          resolve({ ok: false, latencyMs, reason: reason.substring(0, 120) });
          return;
        }
        const statusCode = parseInt(stdout.trim(), 10);
        if (statusCode > 0) {
          resolve({ ok: true, latencyMs, statusCode });
        } else {
          resolve({ ok: false, latencyMs, reason: `curl returned status ${stdout.trim()}` });
        }
      },
    );
  });
}

async function validateProxy(
  proxyUrl: string,
  testUrl?: string,
  timeoutMs: number = 8000
): Promise<{ ok: boolean; latencyMs?: number; reason?: string; statusCode?: number }> {
  const start = Date.now();
  let host: string | null = null;
  let port: number | null = null;

  // Parse the proxy URL to extract host and port
  try {
    const parsed = new URL(proxyUrl);
    host = parsed.hostname;
    port = parseInt(parsed.port, 10);
    // FIX (2026-11-25): new URL() STRIPS default ports — parsed.port is "" for
    // "http://host:80" and "https://host:443" (the URL API omits default ports
    // for the scheme). parseInt("") = NaN → bogus "invalid host/port: host:NaN"
    // rejection. The logs showed exactly this: proxy http://20.33.10.79:80
    // failed with "invalid host/port: 20.33.10.79:NaN". Infer the default port
    // from the protocol when the URL API stripped it.
    if (!port || isNaN(port)) {
      port = parsed.protocol === 'https:' ? 443 : 80;
    }
    if (!host || !port || port <= 0 || port > 65535) {
      return { ok: false, latencyMs: 0, reason: `invalid host/port: ${host}:${port}` };
    }
  } catch (e: any) {
    return { ok: false, latencyMs: 0, reason: `URL parse failed: ${e.message}` };
  }

  // FIX (2026-11-17): If testUrl is provided, use curl for a FULL-STACK
  // validation (proxy → TLS → HTTP response). The previous CONNECT-only test
  // was insufficient — proxy 20.33.10.79:443 passed CONNECT (can tunnel) but
  // every page load through it timed out at 60s (too slow for data transfer).
  // curl tests actual response time, catching slow proxies CONNECT misses.
  // If curl isn't available, falls through to TCP+CONNECT below.
  if (testUrl) {
    const curlResult = await validateProxyViaCurl(proxyUrl, testUrl, timeoutMs);
    if (curlResult !== null) {
      return curlResult;
    }
  }

  // Use Node's built-in `net` module to open a TCP socket
  const net = require('net');
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;
    const cleanup = () => {
      if (settled) return;
      settled = true;
      try { socket.destroy(); } catch { /* best effort */ }
    };
    const timer = setTimeout(() => {
      cleanup();
      const latencyMs = Date.now() - start;
      resolve({ ok: false, latencyMs, reason: `connect timeout after ${timeoutMs}ms` });
    }, timeoutMs);

    socket.once('connect', () => {
      clearTimeout(timer);
      const latencyMs = Date.now() - start;

      // FIX (2026-11-17): For HTTP proxies with an HTTPS testUrl, verify the
      // proxy can actually tunnel to the target via CONNECT. The old code only
      // checked TCP port-open — proxy 196.251.222.170:1080 passed (port open in
      // 2350ms) but every navigation through it timed out at 60s. The proxy
      // could accept TCP but couldn't route HTTPS to app.mathu.co.za.
      // SOCKS5 proxies keep the TCP-only check (CONNECT handshake is complex).
      const isHttpProxy = proxyUrl.startsWith('http://') || proxyUrl.startsWith('https://');
      if (isHttpProxy && testUrl) {
        try {
          const target = new URL(testUrl);
          const targetHost = target.hostname;
          const targetPort = target.port || (target.protocol === 'https:' ? '443' : '80');

          // Send CONNECT request to establish an HTTPS tunnel through the proxy
          socket.write(`CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\n\r\n`);

          const connectTimer = setTimeout(() => {
            cleanup();
            resolve({ ok: false, latencyMs: Date.now() - start, reason: `CONNECT tunnel timeout after ${timeoutMs}ms (proxy too slow for ${targetHost})` });
          }, timeoutMs);

          let responseData = '';
          socket.on('data', (data: Buffer) => {
            responseData += data.toString();
            // Wait for the full HTTP status line + headers (ends with \r\n\r\n)
            if (responseData.includes('\r\n\r\n') || responseData.length > 512) {
              clearTimeout(connectTimer);
              cleanup();
              if (/HTTP\/1\.[01]\s+200/.test(responseData)) {
                resolve({ ok: true, latencyMs: Date.now() - start, statusCode: 200 });
              } else {
                const firstLine = responseData.split('\r\n')[0] || 'unknown';
                resolve({ ok: false, latencyMs: Date.now() - start, reason: `CONNECT rejected: ${firstLine}` });
              }
            }
          });
        } catch (e: any) {
          cleanup();
          resolve({ ok: false, latencyMs: Date.now() - start, reason: `CONNECT test failed: ${e.message}` });
        }
      } else {
        // For SOCKS5 proxies or no testUrl: TCP check is sufficient (existing behavior)
        cleanup();
        // Connection succeeded — proxy port is open and accepting connections.
        resolve({ ok: true, latencyMs, statusCode: 0 });
      }
    });

    socket.once('error', (err: any) => {
      clearTimeout(timer);
      const latencyMs = Date.now() - start;
      cleanup();
      const code = err?.code || err?.errno || 'UNKNOWN';
      const msg = String(err?.message || err);
      // Common errors: ECONNREFUSED, ECONNRESET, ETIMEDOUT, EHOSTUNREACH, ENETUNREACH
      resolve({ ok: false, latencyMs, reason: `${code}: ${msg.substring(0, 100)}` });
    });

    try {
      socket.connect(port, host);
    } catch (e: any) {
      clearTimeout(timer);
      cleanup();
      const latencyMs = Date.now() - start;
      resolve({ ok: false, latencyMs, reason: `socket.connect failed: ${e.message}` });
    }
  });
}

/**
 * Rotate to the next validated proxy. Tries each proxy in the list with
 * `validateProxy` until one passes, then activates it. If all proxies fail
 * validation, returns null (caller should fall back to direct connection).
 *
 * `maxToTry` bounds the number of proxies we test (default: 5) so we don't
 * spend 30s+ testing a long proxy list.
 */
async function rotateToValidatedProxy(maxToTry: number = 50): Promise<string | null> {
  if (_proxyUrls.length === 0) {
    log('[IP] rotateToValidatedProxy: no proxies available', 'WARN');
    return null;
  }
  // FIX (2026-11-25): default was 5 — ProxyScrape returns 7-12 ZA proxies, so
  // the rotation gave up after testing only 5, leaving working proxies untried.
  // Default now 50 (effectively "test all available" since the list is <50).
  // Each failed proxy costs ~5s (curl timeout), so testing 12 ≈ 60s worst case —
  // acceptable vs. falling back to a direct connection that can't reach the
  // geo-restricted site at all.
  // Start from the next proxy in the list
  const tried: string[] = [];
  const triedReasons: Array<{ proxy: string; reason: string; latencyMs?: number }> = [];
  for (let i = 0; i < Math.min(maxToTry, _proxyUrls.length); i++) {
    const candidate = _rotateProxy();
    if (!candidate || tried.includes(candidate)) continue;
    tried.push(candidate);
    // FIX (2026-11-17): Pass APP_URL as testUrl so validateProxy runs the
    // CONNECT tunnel test for HTTP proxies. Without this, rotation only did
    // a TCP port-open check — the rotated proxy passed but couldn't actually
    // tunnel HTTPS to app.mathu.co.za, causing 60s navigation timeouts.
    const result = await validateProxy(candidate, getCONFIG().APP_URL || 'https://app.mathu.co.za');
    if (result.ok) {
      _recordProxyOutcome({
        timestamp: Date.now(),
        action: 'rotated',
        proxy: candidate,
        reason: `validated after ${tried.length} attempt(s)`,
        testUrl: getCONFIG().APP_URL || 'https://app.mathu.co.za',
        latencyMs: result.latencyMs,
      });
      log(`[IP] Validated proxy ${candidate} in ${result.latencyMs}ms (HTTP ${result.statusCode || '?'})`, 'INFO');
      // Update env vars so HTTP clients that read them (e.g. fetch in Node) use the new proxy
      process.env.HTTP_PROXY = candidate;
      process.env.HTTPS_PROXY = candidate;
      return candidate;
    }
    triedReasons.push({ proxy: candidate, reason: result.reason || 'unknown', latencyMs: result.latencyMs });
    log(`[IP] Proxy ${candidate} FAILED validation (${result.reason || 'unknown'}, ${result.latencyMs}ms)`, 'DEBUG');
  }
  // All tested proxies failed
  _recordProxyOutcome({
    timestamp: Date.now(),
    action: 'failed',
    proxy: null,
    reason: `all ${tried.length} tested proxies failed validation`,
    testUrl: getCONFIG().APP_URL || 'https://app.mathu.co.za',
  });
  log(`[IP] rotateToValidatedProxy: all ${tried.length} tested proxies failed. Reasons: ${JSON.stringify(triedReasons)}`, 'WARN');
  return null;
}

/**
 * Bypass the proxy — FULLY shut it down so no code path uses it anymore.
 *
 * BUG FIX (2026-09-09): The old `bypassProxy()` only set `__proxyDisabled = true`
 * but did NOT clear:
 *   - `process.env.HTTP_PROXY` / `process.env.HTTPS_PROXY` — Node's `fetch()`
 *     (used by vision providers, self-heal, ip-rotator's own validateProxy, etc.)
 *     respects these env vars and STILL routes through the dead proxy.
 *   - `_currentProxyIndex` — `getCurrentProxy()` still returns the old proxy URL,
 *     so any code that checks it thinks a proxy is active.
 *
 * This was causing `ERR_PROXY_CONNECTION_FAILED` and `ERR_EMPTY_RESPONSE` even
 * AFTER the proxy was "disabled" — the bot kept using the dead proxy via env vars.
 *
 * Now `bypassProxy()` is the SINGLE canonical way to disable the proxy. It:
 *   1. Sets `__proxyDisabled = true` (stops Playwright context from using proxy)
 *   2. Clears `process.env.HTTP_PROXY` / `HTTPS_PROXY` (stops Node fetch)
 *   3. Resets `_currentProxyIndex = -1` (stops `getCurrentProxy()` from returning stale proxy)
 *   4. Records the bypass in the proxy outcome log
 */
function bypassProxy(reason: string): void {
  const wasActive = !!(globalThis as any).__proxyDisabled === false && getCurrentProxy();
  if (!(globalThis as any).__proxyDisabled) {
    (globalThis as any).__proxyDisabled = true;
    log(`[IP] Proxy BYPASSED — reason: ${reason}. Fully shutting down proxy (env vars + state).`, 'WARN');
  }
  // Clear environment variables so Node's fetch() / HTTP clients stop using the proxy
  if (process.env.HTTP_PROXY) {
    const _oldProxy = process.env.HTTP_PROXY;
    delete process.env.HTTP_PROXY;
    log(`[IP] Cleared process.env.HTTP_PROXY (was: ${_oldProxy})`, 'DEBUG');
  }
  if (process.env.HTTPS_PROXY) {
    delete process.env.HTTPS_PROXY;
    log('[IP] Cleared process.env.HTTPS_PROXY', 'DEBUG');
  }
  if (process.env.NO_PROXY) {
    delete process.env.NO_PROXY;
    log('[IP] Cleared process.env.NO_PROXY', 'DEBUG');
  }
  // Reset the ip-rotator state so getCurrentProxy() returns null
  const _oldIndex = _currentProxyIndex;
  _currentProxyIndex = -1;
  if (wasActive || _oldIndex >= 0) {
    log(`[IP] Reset _currentProxyIndex from ${_oldIndex} to -1 (no proxy active)`, 'DEBUG');
  }
  _recordProxyOutcome({
    timestamp: Date.now(),
    action: 'bypassed',
    proxy: null, // proxy is now null — fully shut down
    reason,
  });
}

/**
 * Validate the current proxy (or rotate to a new one if it fails).
 * Called by `browser.ts` `setupContext` BEFORE creating the browser context.
 *
 * Returns:
 *   - 'current'   — current proxy passed validation, use it
 *   - 'rotated'   — current proxy failed, rotated to a new validated one
 *   - 'bypassed'  — all proxies failed, fall back to direct connection
 *   - 'direct'    — no proxy was active (already on direct)
 */
async function ensureValidProxy(): Promise<'current' | 'rotated' | 'bypassed' | 'direct'> {
  // If proxies are already disabled (e.g. by chrome-error handler), don't re-enable
  // — UNLESS the bypass was an escalation (time-limited via _directUntil) whose
  // cooldown has elapsed, in which case re-enable rotation so a transient outage
  // doesn't permanently strand the bot on a direct connection (2026-12-02).
  if ((globalThis as any).__proxyDisabled) {
    if (_directUntil && Date.now() >= _directUntil) {
      _directUntil = 0;
      (globalThis as any).__proxyDisabled = false;
      _proxyBlacklistUntil.clear();
      _proxyFailures.clear();
      _allBlacklistedClearTs.length = 0;
      log('[IP] Direct-connection cooldown elapsed — re-enabling proxy rotation', 'INFO', 'ip-rotator');
      // fall through to normal validation/rotation
    } else {
      return 'direct';
    }
  }

  const currentProxy = getCurrentProxy();
  if (!currentProxy) {
    // No proxy active — try to activate one
    if (_proxyUrls.length === 0) return 'direct';
    const validated = await rotateToValidatedProxy();
    if (validated) return 'rotated';
    bypassProxy('all proxies failed validation during ensureValidProxy');
    return 'bypassed';
  }

  // Validate the current proxy
  // FIX (2026-11-17): Validate against APP_URL (app.mathu.co.za), NOT the
  // default api.ipify.org. The proxy passed the IP check but failed with
  // ERR_TUNNEL_CONNECTION_FAILED when navigating to app.mathu.co.za — the
  // proxy can reach ipify but can't tunnel HTTPS to the actual target.
  // Validating against the real target ensures dead-for-mathu proxies get
  // rotated before the bot wastes 30s navigation timeouts on them.
  const appUrl = getCONFIG().APP_URL || 'https://app.mathu.co.za';
  const result = await validateProxy(currentProxy, appUrl);
  if (result.ok) {
    _recordProxyOutcome({
      timestamp: Date.now(),
      action: 'validated',
      proxy: currentProxy,
      reason: 'pre-launch validation passed',
      testUrl: getCONFIG().APP_URL || 'https://app.mathu.co.za',
      latencyMs: result.latencyMs,
    });
    log(`[IP] Pre-launch validation: current proxy OK (${currentProxy}, ${result.latencyMs}ms, HTTP ${result.statusCode})`, 'INFO');
    return 'current';
  }

  // Current proxy failed — try to rotate
  log(`[IP] Pre-launch validation: current proxy FAILED (${currentProxy}, ${result.reason}, ${result.latencyMs}ms). Rotating...`, 'WARN');
  const newProxy = await rotateToValidatedProxy();
  if (newProxy) return 'rotated';

  // All proxies failed
  bypassProxy(`current proxy failed validation (${result.reason}); rotation exhausted`);
  return 'bypassed';
}

/**
 * Report a network error (called by cycle manager when navigation fails).
 * Categorizes the error and records it for dashboard display.
 */
function recordNetworkError(error: any, context?: { url?: string; cycleCount?: number }): void {
  const msg = String(error?.message || error);
  let errorType = 'UNKNOWN';

  // Categorize common Playwright / Node network errors
  if (/ERR_CONNECTION_CLOSED/i.test(msg)) errorType = 'ERR_CONNECTION_CLOSED';
  else if (/ERR_CONNECTION_RESET/i.test(msg)) errorType = 'ERR_CONNECTION_RESET';
  else if (/ERR_CONNECTION_REFUSED/i.test(msg)) errorType = 'ERR_CONNECTION_REFUSED';
  else if (/ERR_CONNECTION_TIMED_OUT|ERR_TIMED_OUT/i.test(msg)) errorType = 'ERR_CONNECTION_TIMED_OUT';
  else if (/ERR_NAME_NOT_RESOLVED/i.test(msg)) errorType = 'ERR_NAME_NOT_RESOLVED';
  else if (/ERR_PROXY_CONNECTION_FAILED/i.test(msg)) errorType = 'ERR_PROXY_CONNECTION_FAILED';
  else if (/ERR_TUNNEL_CONNECTION_FAILED/i.test(msg)) errorType = 'ERR_TUNNEL_CONNECTION_FAILED';
  else if (/ERR_INTERNET_DISCONNECTED/i.test(msg)) errorType = 'ERR_INTERNET_DISCONNECTED';
  else if (/ERR_BLOCKED_BY_CLIENT/i.test(msg)) errorType = 'ERR_BLOCKED_BY_CLIENT';
  else if (/ERR_CERT/i.test(msg)) errorType = 'ERR_CERT';
  else if (/chrome-error/i.test(msg)) errorType = 'CHROME_ERROR_PAGE';
  else if (/Timeout \d+ms exceeded/i.test(msg)) errorType = 'NAV_TIMEOUT';
  else if (/Target closed|Target page.*closed/i.test(msg)) errorType = 'TARGET_CLOSED';
  else if (/net::ERR/i.test(msg)) {
    const m = msg.match(/net::(ERR_[A-Z_]+)/i);
    if (m) errorType = m[1];
  }

  const rec: NetworkErrorRecord = {
    timestamp: Date.now(),
    errorType,
    url: context?.url,
    proxy: getCurrentProxy(),
    message: msg.substring(0, 300),
    cycleCount: context?.cycleCount,
  };
  _recordNetworkError(rec);
  // 2026-12-02: track per-proxy runtime failures + blacklist repeat offenders
  // so _rotateProxy skips them instead of re-selecting every round-robin cycle.
  // Only tunnel/proxy-class errors indicate the proxy itself is bad; transient
  // NAV_TIMEOUT / TARGET_CLOSED are not blamed on the proxy.
  const _proxyFault = errorType === 'ERR_TUNNEL_CONNECTION_FAILED'
    || errorType === 'ERR_PROXY_CONNECTION_FAILED'
    || errorType === 'ERR_CONNECTION_TIMED_OUT'
    || errorType === 'ERR_CONNECTION_RESET'
    || errorType === 'ERR_CONNECTION_CLOSED'
    || errorType === 'ERR_EMPTY_RESPONSE';
  if (_proxyFault && rec.proxy) {
    const now = Date.now();
    const ts = _pruneProxyFailures(rec.proxy, now);
    ts.push(now);
    _proxyFailures.set(rec.proxy, ts);
    if (ts.length >= PROXY_FAIL_THRESHOLD && !_isProxyBlacklisted(rec.proxy, now)) {
      _proxyBlacklistUntil.set(rec.proxy, now + PROXY_BLACKLIST_MS);
      log(`[IP] Proxy ${rec.proxy} blacklisted for ${PROXY_BLACKLIST_MS / 1000}s after ${ts.length} runtime failures (${errorType}) — will be skipped by rotation`, 'WARN', 'ip-rotator');
    }
    // 2027-01-01: HOST-level failure accounting. Three tunnel-class failures on
    // ANY port of a host blacklist the ENTIRE host — a pool of 24 ports on one
    // machine is ONE failure domain, not 24 chances.
    const host = _proxyHostOf(rec.proxy);
    if (host) {
      const hts = (_hostFailures.get(host) || []).filter(t => now - t < PROXY_HOST_FAIL_WINDOW_MS);
      hts.push(now);
      _hostFailures.set(host, hts);
      if (hts.length >= PROXY_HOST_FAIL_THRESHOLD && !_isHostBlacklisted(rec.proxy, now)) {
        _hostBlacklistUntil.set(host, now + PROXY_HOST_BLACKLIST_MS);
        const hostEntries = _proxyUrls.filter(p => _proxyHostOf(p) === host).length;
        log(`[IP] HOST ${host} blacklisted for ${PROXY_HOST_BLACKLIST_MS / 1000}s after ${hts.length} tunnel-class failures across its ports (${hostEntries} of ${_proxyUrls.length} pool entries share this host) — rotation now skips this host entirely`, 'WARN', 'ip-rotator');
      }
    }
  }
  log(`[IP] Network error recorded: ${errorType}${context?.url ? ' @ ' + context.url : ''}${rec.proxy ? ' (via ' + rec.proxy + ')' : ''}`, 'WARN', 'ip-rotator');
}

/**
 * Check the current server IP and compare with previous.
 * Call at startup.
 */
async function checkIp(): Promise<string | null> {
  try {
    // If we have a proxy active, check IP through the proxy
    const proxy = getCurrentProxy();
    const fetchOptions: any = { signal: AbortSignal.timeout(10000) };

    const response = await fetch(_getIpCheckUrl(), fetchOptions);

    if (!response.ok) {
      log(`[IP] IP check failed: HTTP ${response.status}`, 'WARN');
      return _currentIp;
    }

    const data = await response.json();
    const ip = data.ip || String(data);

    _previousIp = _currentIp;
    _currentIp = ip;
    _ipChecked = true;

    // Store in DB
    try {
      const db = (_deps as any).database;
      if (db?.upsertCalibration) {
        db.upsertCalibration('server_ip', ip);
        db.upsertCalibration('server_ip_checked_at', String(Date.now()));
      }
    } catch { /* non-critical */ }

    if (_previousIp && _previousIp !== ip) {
      log(`[IP] IP changed: ${_previousIp} → ${ip}`, 'WARN');
    } else {
      log(`[IP] Current IP: ${ip}${proxy ? ' (via proxy ' + proxy + ')' : ''}`, 'INFO');
    }

    return ip;
  } catch (err) {
    log(`[IP] IP check failed: ${(err as Error).message}`, 'WARN');
    return _currentIp;
  }
}

function _getIpCheckUrl(): string {
  const CONFIG = getCONFIG();
  return String(CONFIG.IP_CHECK_URL || DEFAULT_IP_CHECK_URL);
}

function _getIpBlockThreshold(): number {
  const CONFIG = getCONFIG();
  const val = Number(CONFIG.IP_BLOCK_THRESHOLD);
  return (val > 0 && Number.isFinite(val)) ? val : DEFAULT_IP_BLOCK_THRESHOLD;
}

/**
 * Report a 403 error from a provider (for IP block detection).
 */
function report403(providerName: string): void {
  _consecutive403s++;

  log(
    `[IP] 403 from "${providerName}" (consecutive: ${_consecutive403s}/${_getIpBlockThreshold()})`,
    _consecutive403s >= _getIpBlockThreshold() ? 'ERROR' : 'WARN'
  );

  // Stealth signal: low-weight per-403. The threshold-crossing event
  // in _declareIpBlocked() carries the heavy weight that escalates level.
  try {
    const stealth = require('./stealth-operations');
    if (stealth?.reportSignal) {
      stealth.reportSignal(
        'ip_block', `providers:${providerName}`,
        `403 consecutive=${_consecutive403s}/${_getIpBlockThreshold()}`,
        20  // low weight per-403; threshold-crossing event carries the heavy weight
      );
    }
  } catch { /* stealth unavailable */ }

  if (_consecutive403s >= _getIpBlockThreshold() && !_isIpBlocked) {
    _declareIpBlocked();
  }
}

function reset403Count(): void {
  _consecutive403s = 0;
}

function _declareIpBlocked(): void {
  _isIpBlocked = true;

  log(
    `[IP] IP BLOCKED: ${_consecutive403s} providers returned 403. Current IP: ${_currentIp || 'unknown'}`,
    'ERROR'
  );

  // Stealth signal: IP is definitively blocked — escalate to MAXIMUM-fast.
  // High weight + long TTL so a single block drives the level up for ~30 min.
  try {
    const stealth = require('./stealth-operations');
    if (stealth?.reportSignal) {
      stealth.reportSignal(
        'ip_block', 'network-ip-rotator',
        `IP ${_currentIp || 'unknown'} blocked after ${_consecutive403s}x403`,
        80,                       // very high weight — single event should drive level up
        30 * 60 * 1000            // 30-min TTL (matches DEFAULT_COOLDOWN_MS)
      );
    }
  } catch { /* stealth unavailable */ }

  // Try proxy rotation
  if (_proxyUrls.length > 0) {
    const nextProxy = _rotateProxy();
    if (nextProxy) {
      // BUGFIX: Respect the bypass flag — if bypassProxy() was called (e.g.
      // on Render where proxies deliver blank pages), do NOT re-activate the
      // proxy here. Re-activating would set process.env.HTTP_PROXY again,
      // and the browser (already launched) would inherit those env vars
      // and route all navigations through the broken proxy → ERR_EMPTY_RESPONSE.
      if ((globalThis as any).__proxyDisabled === true) {
        log(`[IP] Would rotate to ${nextProxy} but __proxyDisabled is true — bypassing proxy rotation`, 'WARN');
      } else {
        log(`[IP] Rotating to proxy: ${nextProxy}`, 'INFO');
        process.env.HTTP_PROXY = nextProxy;
        process.env.HTTPS_PROXY = nextProxy;
      }
      return;
    }
  }

  // No proxy available — alert
  try {
    const alerting = (_deps as any).alerting;
    if (alerting?.sendAlert) {
      alerting.sendAlert(
        'IP Blocked',
        `Server IP ${_currentIp || 'unknown'} has been blocked by ${_consecutive403s} providers. ` +
        `No proxies available. ProxyScrape may be down or returned empty list.`
      );
    }
  } catch { /* non-critical */ }
}

function _rotateProxy(): string | null {
  if (_proxyUrls.length === 0) return null;

  // 2026-12-02: skip blacklisted proxies (repeat runtime-fail offenders). Walk
  // the full list once starting after the current index; if every proxy is
  // blacklisted, clear the blacklist so they all get a fresh chance (the network
  // may have recovered, or the list may have refreshed) rather than returning
  // null and forcing a bypass.
  // 2027-01-01: also skip proxies whose HOST is blacklisted — a pool of N ports
  // on one machine (live logs: 24 × 20.33.10.79) is one failure domain, and the
  // per-port walk must not re-land on the same dead host 23 more times.
  const now = Date.now();
  let chosen = -1;
  for (let i = 0; i < _proxyUrls.length; i++) {
    const idx = (_currentProxyIndex + 1 + i) % _proxyUrls.length;
    if (!_isProxyBlacklisted(_proxyUrls[idx], now) && !_isHostBlacklisted(_proxyUrls[idx], now)) { chosen = idx; break; }
  }
  if (chosen === -1) {
    const bl = _proxyUrls.filter(p => _isProxyBlacklisted(p, now)).length;
    // 2026-12-02 (user directive: "If the proxies keep on failing, skip to a
    // direct connection"): track each all-blacklisted event; after
    // PROXY_EXHAUSTION_CLEARS within the window, escalate to a DIRECT connection
    // instead of looping forever on a systematically-dead pool.
    _allBlacklistedClearTs.push(now);
    while (_allBlacklistedClearTs.length && now - _allBlacklistedClearTs[0] > PROXY_EXHAUSTION_WINDOW_MS) {
      _allBlacklistedClearTs.shift();
    }
    // 2027-01-01: escalate IMMEDIATELY (first exhaustion event, not the third)
    // when (a) the pool has few distinct hosts — a 1-2-host pool has no real
    // diversity to keep cycling for, or (b) at least one HOST is blacklisted and
    // every distinct host in the pool is now covered by proxy- or host-level
    // blacklists — the failure is at the HOST level, so "clear the blacklist and
    // retry the same hosts" would burn PROXY_BLACKLIST_MS × 3 more rounds before
    // the old 3-event rule noticed. In the live logs this turns a 25+ minute
    // all-workers-stuck death loop into a ~1-minute recovery.
    const distinctHosts = _distinctProxyHosts();
    const hostBlacklisted = _proxyUrls.some(p => _isHostBlacklisted(p, now));
    const allHostsCovered = distinctHosts.size > 0
      && _proxyUrls.every(p => _isProxyBlacklisted(p, now) || _isHostBlacklisted(p, now));
    const escalateNow = _allBlacklistedClearTs.length >= PROXY_EXHAUSTION_CLEARS
      || distinctHosts.size <= PROXY_HOST_MIN_DISTINCT_FOR_EVENTS
      || (hostBlacklisted && allHostsCovered);
    if (escalateNow) {
      const clears = _allBlacklistedClearTs.length;
      _allBlacklistedClearTs.length = 0;
      _directUntil = now + PROXY_DIRECT_COOLDOWN_MS;
      const why = distinctHosts.size <= PROXY_HOST_MIN_DISTINCT_FOR_EVENTS
        ? `pool has only ${distinctHosts.size} distinct host(s) (${Array.from(distinctHosts).join(', ')}) — no diversity to rotate to`
        : (hostBlacklisted ? 'every distinct host is blacklisted (host-level outage)' : `${clears}× blacklist exhaustion in ${PROXY_EXHAUSTION_WINDOW_MS / 1000}s`);
      log(`[IP] All proxy paths exhausted (${why}) — escalating to DIRECT connection for ${PROXY_DIRECT_COOLDOWN_MS / 1000}s (per user directive: skip to direct when proxies keep failing); rotation re-enables after the cooldown`, 'WARN', 'ip-rotator');
      bypassProxy(`all proxy paths exhausted (${why}) — escalating to direct connection`);
      return null;
    }
    log(`[IP] All ${_proxyUrls.length} proxies blacklisted (${bl} active) — clearing blacklist + retrying (network may have recovered) [all-blacklisted event ${_allBlacklistedClearTs.length}/${PROXY_EXHAUSTION_CLEARS}]`, 'WARN', 'ip-rotator');
    _proxyBlacklistUntil.clear();
    _proxyFailures.clear();
    chosen = (_currentProxyIndex + 1) % _proxyUrls.length;
  }
  _currentProxyIndex = chosen;
  const proxy = _proxyUrls[_currentProxyIndex];
  log(`[IP] Rotated to proxy ${_currentProxyIndex + 1}/${_proxyUrls.length}: ${proxy}`, 'INFO');
  return proxy;
}

function getCurrentProxy(): string | null {
  return _currentProxyIndex >= 0 ? _proxyUrls[_currentProxyIndex] : null;
}

function isIpBlocked(): boolean {
  return _isIpBlocked;
}

function unblockIp(): void {
  _isIpBlocked = false;
  _consecutive403s = 0;
  log('[IP] IP block manually cleared.', 'INFO');
}

/**
 * Manually clear the per-proxy runtime-failure blacklist (2026-12-02). Useful
 * after a network/proxy-list refresh so previously-dead proxies get re-tried.
 * 2027-01-01: deliberately does NOT clear HOST-level evidence
 * (_hostFailures/_hostBlacklistUntil). The runtime-heal proxy avenue calls this
 * every round to forgive transient net::ERR_ABORTED blips per proxy — but a
 * host whose ports keep failing tunnel-class errors (24 × 20.33.10.79 in the
 * live logs) is NOT transient, and wiping it would re-open the same death loop
 * the host blacklist just closed. Host evidence expires on its own timer
 * (PROXY_HOST_BLACKLIST_MS) and via a real proxy-list refresh (start()).
 */
function clearProxyBlacklist(): void {
  const n = _proxyBlacklistUntil.size;
  _proxyBlacklistUntil.clear();
  _proxyFailures.clear();
  const hosts = Array.from(_hostBlacklistUntil.keys());
  log(`[IP] Proxy blacklist cleared (${n} entries removed) — all proxies eligible again${hosts.length ? ' (host-level blacklists stay: ' + hosts.join(', ') + ')' : ''}`, 'INFO', 'ip-rotator');
}

/**
 * Manually rotate to the next proxy.
 */
function rotateProxy(): string | null {
  return _rotateProxy();
}

/**
 * Get diagnostic status.
 */
function getStatus(): Record<string, any> {
  return {
    currentIp: _currentIp,
    previousIp: _previousIp,
    ipChanged: _previousIp !== null && _previousIp !== _currentIp,
    proxyCount: _proxyUrls.length,
    currentProxyIndex: _currentProxyIndex,
    currentProxy: getCurrentProxy(),
    consecutive403s: _consecutive403s,
    ipBlockThreshold: _getIpBlockThreshold(),
    isIpBlocked: _isIpBlocked,
    ipChecked: _ipChecked,
    proxySource: _proxyUrls.length > 0 ? 'proxyscrape' : 'none',
    // New: dashboard surface
    proxyDisabled: !!(globalThis as any).__proxyDisabled,
    latestProxyOutcome: _latestProxyOutcome,
    latestNetworkError: _latestNetworkError,
    networkErrorCount: _networkErrorHistory.length,
    // 2026-12-02: per-proxy runtime-failure blacklist surface (dashboard).
    blacklistedProxies: _proxyUrls.filter(p => _isProxyBlacklisted(p)),
    proxyFailureCounts: Object.fromEntries(
      Array.from(_proxyFailures.entries()).map(([p, ts]) => [p, ts.length])
    ),
    // 2027-01-01: host-level failure surface (dashboard).
    distinctProxyHosts: Array.from(_distinctProxyHosts()),
    blacklistedHosts: Array.from(_hostBlacklistUntil.keys())
      .filter(h => (_hostBlacklistUntil.get(h) || 0) > Date.now()),
    hostBlacklistedUntil: Object.fromEntries(_hostBlacklistUntil),
    hostFailureCounts: Object.fromEntries(
      Array.from(_hostFailures.entries()).map(([h, ts]) => [h, ts.length])
    ),
  };
}

/**
 * Start the IP rotator.
 */
async function start(): Promise<void> {
  if (_started) return;
  _started = true;

  // Load proxies FIRST (before checking IP)
  await _loadProxyUrls();

  // BUGFIX: If bypassProxy() was called BEFORE start() finishes (which is
  // exactly what happens on Render — render-free-plan calls bypassProxy()
  // at startup, then network-ip-rotator.start() runs later and re-enables
  // the proxy by setting process.env.HTTP_PROXY below), we MUST NOT
  // re-enable the proxy here. The bypass flag is the single source of truth.
  //
  // Symptom before this fix: bypassProxy() clears env vars at 16:50:27,
  // then start() re-sets them at 16:50:28 ("Activated proxy before IP
  // check"), the browser launches with those env vars still set, and all
  // navigations go through the broken proxy → ERR_EMPTY_RESPONSE → blank
  // screenshots. The "Proxy DISABLED (mode=direct)" log later is the
  // browser's own internal flag, NOT the env vars.
  const isBypassed = (globalThis as any).__proxyDisabled === true;
  if (isBypassed) {
    log('[IP] start() called but __proxyDisabled is true — skipping proxy activation (bypass was requested before start completed)', 'WARN');
  } else if (_proxyUrls.length > 0) {
    // If we have proxies, activate the first one immediately (before IP check)
    // so the IP check goes through the proxy
    _currentProxyIndex = 0;
    const firstProxy = _proxyUrls[0];
    process.env.HTTP_PROXY = firstProxy;
    process.env.HTTPS_PROXY = firstProxy;
    log(`[IP] Activated proxy before IP check: ${firstProxy}`, 'INFO');
  } else {
    log('[IP] No proxies available — using direct connection', 'WARN');
  }

  log('[IP] IP rotator started', 'INFO');

  // Check IP (will go through the proxy if one is active)
  // If bypassed, this will use the direct connection.
  await checkIp();

  // BUGFIX: After the IP check completes, if a proxy was activated just for
  // the check, clear the env vars again so the browser (launched later)
  // doesn't inherit them. The proxy should only be active during explicit
  // IP checks, not during normal browser navigation — UNLESS the bypass
  // flag is unset AND the bot is configured to use the proxy for browsing.
  // On Render, bypass is always set, so we always clear here.
  if (isBypassed) {
    // Already cleared by bypassProxy() — but re-clear defensively in case
    // any code path re-set them during the IP check.
    if (process.env.HTTP_PROXY) {
      delete process.env.HTTP_PROXY;
      log('[IP] Re-cleared process.env.HTTP_PROXY after IP check (bypass active)', 'DEBUG');
    }
    if (process.env.HTTPS_PROXY) {
      delete process.env.HTTPS_PROXY;
      log('[IP] Re-cleared process.env.HTTPS_PROXY after IP check (bypass active)', 'DEBUG');
    }
    _currentProxyIndex = -1;
  }

  // Set up periodic proxy list refresh (every 10 min)
  _proxyRefreshTimer = setInterval(async () => {
    try {
      log('[IP] Refreshing proxy list from ProxyScrape...', 'DEBUG');
      const oldCount = _proxyUrls.length;
      await _loadProxyUrls();
      if (_proxyUrls.length !== oldCount) {
        log(`[IP] Proxy list refreshed: ${oldCount} → ${_proxyUrls.length} proxies`, 'INFO');
      }
    } catch { /* non-critical */ }
  }, PROXY_REFRESH_INTERVAL_MS);
  if (_proxyRefreshTimer && typeof (_proxyRefreshTimer as any).unref === 'function') {
    (_proxyRefreshTimer as any).unref();
  }

  // Stealth coupling: when level escalates to MAXIMUM, force-rotate the
  // proxy immediately. The bot is being actively blocked — sitting on
  // the same IP will only make it worse. Idempotent (start() runs once).
  // Bypass guard: __proxyDisabled means platform-level proxy block (Render);
  // we still rotate because stealth MAXIMUM means we're being blocked on
  // the current IP regardless of platform.
  try {
    const stealth = require('./stealth-operations');
    if (stealth?.onLevelChange && typeof rotateProxy === 'function') {
      stealth.onLevelChange('network-ip-rotator', (newLevel: string, prevLevel: string) => {
        if (newLevel === 'MAXIMUM' && prevLevel !== 'MAXIMUM') {
          log('[IP] Stealth level escalated to MAXIMUM — force-rotating proxy', 'WARN');
          const next = rotateProxy();
          if (next) {
            process.env.HTTP_PROXY = next;
            process.env.HTTPS_PROXY = next;
            log(`[IP] Stealth MAXIMUM: rotated to ${next}`, 'INFO');
          } else {
            log('[IP] Stealth MAXIMUM: no proxies available to rotate to', 'WARN');
          }
        }
      });
    }
  } catch { /* stealth unavailable */ }
}

module.exports = {
  _injectDependencies,
  checkIp,
  report403,
  reset403Count,
  getCurrentProxy,
  isIpBlocked,
  unblockIp,
  rotateProxy,
  getStatus,
  start,
  // New: proxy validation + recovery
  validateProxy,
  rotateToValidatedProxy,
  ensureValidProxy,
  bypassProxy,
  // New: network error tracking
  recordNetworkError,
  getLatestProxyOutcome,
  getLatestNetworkError,
  getNetworkErrorHistory,
  // 2026-12-02: per-proxy runtime-failure blacklist
  clearProxyBlacklist,
};
