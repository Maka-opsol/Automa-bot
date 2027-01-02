// Optional passive diagnostics. Never log URL, origin, path, header value, or raw error.
// All output values are from fixed allowlists; no page content is collected.
export function attachRenderDiagnostics(page: any, workerId: number, log: any): void {
  let emitted = 0;
  let summaries = 0;
  const safeId = Number.isSafeInteger(workerId) && workerId >= 0 && workerId <= 999 ? workerId : 0;
  const maxEvents = 20;
  const maxSummaries = 20;
  function emit(message: string): void {
    if (emitted >= maxEvents) return;
    emitted++;
    try { log(`[WORKER-${safeId}] [render-diag] ${message}`, 'DEBUG', 'parallel'); } catch {}
  }
  // Only the newly added summaries are bounded; existing warnings remain intact.
  function emitWarn(message: string): void {
    try { log(`[WORKER-${safeId}] [render-diag] ${message}`, 'WARN', 'parallel'); } catch {}
  }
  function emitSummary(message: string): void {
    if (summaries >= maxSummaries) return;
    summaries++;
    emitWarn(message);
  }
  function kind(url: string, resourceType: string): string | null {
    try {
      const path = new URL(url).pathname.toLowerCase();
      const name = path.slice(path.lastIndexOf('/') + 1);
      // Classification only; none of the path is ever returned or logged.
      if (/^(?:pdf(?:js|\.worker)?)(?:\.min)?\.(?:js|mjs)$/.test(name)) return 'pdf-script';
      // Recognize fixed Flutter asset basenames only; never emit a path.
      if (name === 'flutter.js' || name === 'flutter_bootstrap.js' || name === 'main.dart.js' ||
          name === 'main.dart.mjs' || name === 'canvaskit.js' || name === 'skwasm.js') return 'flutter-script';
      if (name === 'main.dart.wasm' || name === 'canvaskit.wasm' || name === 'skwasm.wasm') return 'flutter-engine';
      return resourceType === 'script' ? 'other-script' : null;
    } catch { return resourceType === 'script' ? 'other-script' : null; }
  }
  function flutterArtifact(url: string): string | null {
    try {
      const path = new URL(url).pathname.toLowerCase();
      const name = path.slice(path.lastIndexOf('/') + 1);
      if (name === 'flutter.js') return 'loader';
      if (name === 'flutter_bootstrap.js') return 'bootstrap';
      if (name === 'main.dart.js') return 'main-dart-js';
      if (name === 'main.dart.mjs') return 'main-dart-mjs';
      if (name === 'main.dart.wasm') return 'main-dart-wasm';
      if (name === 'canvaskit.js') return 'canvaskit-js';
      if (name === 'canvaskit.wasm') return 'canvaskit-wasm';
      if (name === 'skwasm.js') return 'skwasm-js';
      if (name === 'skwasm.wasm') return 'skwasm-wasm';
    } catch {}
    return null;
  }
  function origin(request: any): string {
    try {
      const target = new URL(request.url());
      const frame = new URL(request.frame().url());
      if (!['http:', 'https:'].includes(target.protocol) || !['http:', 'https:'].includes(frame.protocol)) return 'unknown';
      return target.origin === frame.origin ? 'same' : 'external';
    } catch { return 'unknown'; }
  }
  function statusGroup(status: number): string {
    if (status >= 200 && status < 300) return '2xx';
    if (status >= 300 && status < 400) return '3xx';
    if (status >= 400 && status < 500) return '4xx';
    if (status >= 500 && status < 600) return '5xx';
    return 'other';
  }
  function statusResult(status: number): string {
    if (status >= 200 && status < 300) return 'success';
    if (status >= 300 && status < 400) return 'redirect';
    if (status >= 400 && status < 600) return 'failure';
    return 'unknown';
  }
  function failureGroup(text: any): string {
    // Exact, fixed error names only. Never emit the input, even on malformed data.
    const codes: Record<string, string> = {
      'net::ERR_ABORTED': 'aborted', 'net::ERR_BLOCKED_BY_CLIENT': 'client-block',
      'net::ERR_BLOCKED_BY_RESPONSE': 'response-block', 'net::ERR_BLOCKED_BY_CSP': 'csp-block',
      'net::ERR_NAME_NOT_RESOLVED': 'dns', 'net::ERR_NAME_RESOLUTION_FAILED': 'dns',
      'net::ERR_TIMED_OUT': 'timeout', 'net::ERR_CONNECTION_TIMED_OUT': 'timeout',
      'net::ERR_CONNECTION_REFUSED': 'connection', 'net::ERR_CONNECTION_RESET': 'connection',
      'net::ERR_CONNECTION_CLOSED': 'connection', 'net::ERR_CONNECTION_FAILED': 'connection-failed',
      'net::ERR_SOCKET_CONNECTION_FAILED': 'socket-connection',
      'net::ERR_CERT_AUTHORITY_INVALID': 'tls', 'net::ERR_CERT_DATE_INVALID': 'tls',
      'net::ERR_CERT_COMMON_NAME_INVALID': 'tls', 'net::ERR_CERT_WEAK_SIGNATURE_ALGORITHM': 'tls',
      'net::ERR_FAILED': 'generic-failed', 'net::ERR_INVALID_RESPONSE': 'invalid-response',
      'net::ERR_EMPTY_RESPONSE': 'empty-response', 'net::ERR_ADDRESS_UNREACHABLE': 'unreachable',
      'net::ERR_NETWORK_CHANGED': 'network-changed', 'net::ERR_INTERNET_DISCONNECTED': 'disconnected',
      'net::ERR_FILE_NOT_FOUND': 'not-found', 'net::ERR_TOO_MANY_REDIRECTS': 'redirect-loop',
      'net::ERR_INVALID_HTTP_METHOD': 'invalid-method', 'net::ERR_CACHE_MISS': 'cache-miss',
      'net::ERR_SSL_PROTOCOL_ERROR': 'tls', 'net::ERR_PROXY_CONNECTION_FAILED': 'proxy-connection',
      'net::ERR_TUNNEL_CONNECTION_FAILED': 'proxy-tunnel',
      'net::ERR_MANDATORY_PROXY_CONFIGURATION_FAILED': 'proxy-misconfigured'
    };
    return typeof text === 'string' && Object.prototype.hasOwnProperty.call(codes, text) ? codes[text] : 'other';
  }
  function cspFlags(value: any): string {
    if (typeof value !== 'string' || !value) return 'absent';
    const names = new Set(value.slice(0, 16384).split(';').slice(0, 100).map(v => v.trim().split(/\s+/, 1)[0].toLowerCase()));
    return `present,script-src=${names.has('script-src') ? 1 : 0},script-src-elem=${names.has('script-src-elem') ? 1 : 0},default-src=${names.has('default-src') ? 1 : 0}`;
  }
  try {
    // A browser-console CSP violation is a hint, not proof: page code can forge console text.
    // Inspect only a bounded prefix and emit neither the text nor any policy values.
    page.on('console', (msg: any) => {
      try {
        if (msg.type() !== 'error') return;
        const text = msg.text().slice(0, 4096);
        if (text.includes('violates the following Content Security Policy directive'))
          emit(`csp-violation hint=console kind=${text.includes('script-src') ? 'script' : 'other'}`);
      } catch {}
    });
    page.on('requestfailed', (request: any) => {
      try {
        const type = request.resourceType();
        const isMainDocument = type === 'document' && request.frame() === page.mainFrame();
        const label = isMainDocument ? 'document' : kind(request.url(), type);
        if (!label) return;
        emitWarn(`request-failed kind=${label} origin=${origin(request)} reason=${failureGroup(request.failure()?.errorText)}`);
      } catch {}
    });
    page.on('response', (response: any) => {
      try {
        const request = response.request();
        const type = request.resourceType();
        if (type === 'document' && request.frame() === page.mainFrame()) {
          const docStatus = Number(response.status());
          const docGroup = statusGroup(docStatus);
          emitSummary(`document status=${docGroup} result=${statusResult(docStatus)}`);
          // Asynchronous metadata only. The app is never delayed by header collection.
          Promise.resolve(response.headers()).then((headers: any) => {
            try { emit(`csp enforced=${cspFlags(headers?.['content-security-policy'])} report-only=${cspFlags(headers?.['content-security-policy-report-only'])}`); } catch {}
          }).catch(() => {});
        }
        const label = kind(request.url(), type);
        if (!label) return;
        const status = Number(response.status());
        const artifact = label === 'flutter-script' || label === 'flutter-engine' ? flutterArtifact(request.url()) : null;
        if (artifact) {
          const group = statusGroup(status);
          emitSummary(`flutter kind=${artifact} status=${group} result=${statusResult(status)}`);
        }
        // Successes for generic scripts are noise; preserve PDF/Flutter status.
        if (label === 'other-script' && status < 400) return;
        // Elevate non-2xx flutter/pdf responses to WARN (visible) — a 4xx/5xx on
        // main.dart.js / canvaskit / flutter.js / pdf.min.mjs explains a
        // non-mounting app (the bundle loaded-but-failed).
        if (status >= 400) emitWarn(`response kind=${label} origin=${origin(request)} status=${statusGroup(status)}`);
        else emit(`response kind=${label} origin=${origin(request)} status=${statusGroup(status)}`);
      } catch {}
    });
    // pageerror (2026-11-25): uncaught JS errors. The bot's mounting failure
    // (flutterLoaded=true, flutterBootstrap=true, scripts=8, bodyLen=1478) means
    // flutter.js ran + _flutter was set, but _flutter.loader.loadEntrypoint never
    // loaded main.dart.js — most likely because loadEntrypoint or main.dart.js
    // THREW an uncaught error. This was previously invisible (no pageerror
    // capture). Emit a CLASSIFIED summary only (type + token hints) — never the
    // raw message, which may contain URLs/page content.
    page.on('pageerror', (err: any) => {
      try {
        const msg = String((err && err.message) || err || '').slice(0, 4096);
        // Error constructors can be supplied by page code; emit only built-in labels.
        const type = err instanceof TypeError ? 'TypeError'
          : err instanceof ReferenceError ? 'ReferenceError'
          : err instanceof SyntaxError ? 'SyntaxError'
          : err instanceof RangeError ? 'RangeError'
          : err instanceof URIError ? 'URIError'
          : err instanceof EvalError ? 'EvalError'
          : 'Error';
        const lower = msg.toLowerCase();
        const hints: string[] = [];
        if (/pdfjslib/.test(lower)) hints.push('pdfjsLib');
        if (/loadentrypoint/.test(lower)) hints.push('loadEntrypoint');
        if (/_flutter/.test(lower)) hints.push('_flutter');
        if (/canvaskit/.test(lower)) hints.push('canvaskit');
        if (/main\.dart/.test(lower)) hints.push('main.dart');
        if (/is not defined/.test(lower)) hints.push('not-defined');
        if (/unexpected token/.test(lower)) hints.push('syntax');
        if (/failed to fetch/.test(lower)) hints.push('fetch-failed');
        emitWarn(`pageerror type=${type}${hints.length ? ' hints=' + hints.join(',') : ''}`);
      } catch {}
    });
    // Fixed labels only, with the existing shared summary cap.
    try { page.on('domcontentloaded', () => emitSummary('lifecycle=domcontentloaded')); } catch {}
    try { page.on('load', () => emitSummary('lifecycle=load')); } catch {}
    try { page.on('crash', () => emitSummary('lifecycle=renderer-crash')); } catch {}
    // Only coarse request timing for the main document and Flutter scripts.
    const started = new WeakMap<object, { at: number; label: string }>();
    try { page.on('request', (request: any) => {
      try {
        const type = request.resourceType();
        const label = type === 'document' && request.frame() === page.mainFrame() ? 'document'
          : kind(request.url(), type) === 'flutter-script' ? 'flutter-script' : null;
        if (label) started.set(request, { at: Date.now(), label });
      } catch {}
    }); } catch {}
    const timing = (request: any, outcome: string) => {
      try {
        const record = started.get(request);
        if (!record) return;
        started.delete(request);
        const elapsed = Math.max(0, Date.now() - record.at);
        const bucket = elapsed < 250 ? 'lt250ms' : elapsed < 1000 ? '250-999ms' : elapsed < 4000 ? '1-3s' : 'ge4s';
        emitSummary(`request-timing kind=${record.label} outcome=${outcome} elapsed=${bucket}`);
      } catch {}
    };
    try { page.on('requestfinished', (request: any) => timing(request, 'finished')); } catch {}
    try { page.on('requestfailed', (request: any) => timing(request, 'failed')); } catch {}
    emit('attach-setup-reached rev=render-diag-v1');
  } catch {}
}