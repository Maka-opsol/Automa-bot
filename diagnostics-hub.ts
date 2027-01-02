'use strict';

// ═══════════════════════════════════════════════════════════════════════════
// DIAGNOSTICS HUB — the observability module.
// ═══════════════════════════════════════════════════════════════════════════
//
// PURPOSE (2027-01-02): "We can't fix the blank screen and module-completion
// problems because we don't actually know what the issue is."
// This module exists so that we DO know. It captures:
//
//   1. EVERY event the bot performs  — a mirrored tap on the central logger
//      funnels every log line (any module, any level) into a durable event
//      stream (ring buffer + JSONL file). Every action, provider call, state
//      change, self-heal decision, retry — everything, in order.
//   2. THE EXACT CHIP THAT FAILED — an element registry tracks every UI
//      element (chip/button/tile/card/input) the bot sees or touches: its
//      coordinates, size, color signature, sighting count, failure count and
//      last error. When a click fails or an element is never found, the
//      failing element is identified by kind + coordinates, not guessed.
//   3. EVERY PIXEL THAT DIDN'T RENDER — a built-in PNG decoder (zlib, no new
//      deps) analyzes every screenshot that enters the vision pipeline. The
//      frame is downsampled to a 32x20 cell grid; each cell is classified as
//      rendered / blank-white / blank-dark / uniform-color. Output: blank
//      ratio, estimated unrendered-pixel count, the exact blank regions as
//      viewport rectangles, a compact ASCII grid map, and a blank-screen
//      alarm with full evidence when >= 90% of the frame is uniform.
//
// INTEGRATION (all guarded — this module must NEVER break the bot):
//   - logger.ts calls _tapLog(module, level, msg) on every log line.
//   - cycle-action-executor.ts records action_attempt / action_result /
//     action_error with full action payload + duration + failing element.
//   - providers-vision-pipeline.ts hands every screenshot to onVisionFrame()
//     and every outcome to recordVisionOutcome().
//   - container-modules.ts registers this as 'diagnosticsHub' (tagged
//     'longevity' so startSubsystemGroup('longevity') auto-starts it).
//   - dashboard-server.ts exposes /api/diagnostics* endpoints.
//   - parallel-entry.ts exposes /diagnostics on its health server.
//
// Never throws into the host. Never blocks the hot path. All taps are
// try/catch'd; file persistence is async (appendFile); analysis is bounded.
// ═══════════════════════════════════════════════════════════════════════════

let _deps: Record<string, any> = {};
function _injectDependencies(deps: Record<string, any>) { _deps = deps; }
function getCONFIG(): any {
  try { return _deps.config || require('./get-config'); } catch { return {}; }
}
const log = (...args: any[]) => { try { _deps.logger?.log?.(...args); } catch { /* silent */ } };

// ─── Configuration (env-first: diagnostics must work even when CONFIG is frozen) ───
function _envInt(name: string, dflt: number): number {
  const v = parseInt(process.env[name] || '', 10);
  return Number.isFinite(v) && v > 0 ? v : dflt;
}
function _envBool(name: string, dflt: boolean): boolean {
  const v = process.env[name];
  if (v === undefined) return dflt;
  return v === '1' || v === 'true' || v === 'yes';
}
const CFG = {
  ENABLED: () => _envBool('DIAGNOSTICS_ENABLED', true),
  MAX_EVENTS: () => _envInt('DIAGNOSTICS_MAX_EVENTS', 5000),
  LOG_TAP: () => _envBool('DIAGNOSTICS_LOG_TAP', true),
  LOG_TAP_DEBUG: () => _envBool('DIAGNOSTICS_INCLUDE_DEBUG', true),
  PERSIST: () => _envBool('DIAGNOSTICS_PERSIST', true),
  PERSIST_MAX_BYTES: () => _envInt('DIAGNOSTICS_PERSIST_MAX_BYTES', 10 * 1024 * 1024),
  RENDER_INTERVAL_MS: () => _envInt('DIAGNOSTICS_RENDER_INTERVAL_MS', 3000),
  BLANK_RATIO_ALARM: () => {
    const v = parseFloat(process.env.DIAGNOSTICS_BLANK_RATIO || '');
    return Number.isFinite(v) && v > 0 && v <= 1 ? v : 0.90;
  },
  GRID_W: () => Math.min(Math.max(_envInt('DIAGNOSTICS_GRID_W', 32), 8), 64),
  GRID_H: () => Math.min(Math.max(_envInt('DIAGNOSTICS_GRID_H', 20), 8), 48),
  BLANK_ALARM_COOLDOWN_MS: () => _envInt('DIAGNOSTICS_BLANK_ALARM_COOLDOWN_MS', 60000),
  FRAME_HISTORY: () => _envInt('DIAGNOSTICS_FRAME_HISTORY', 120),
};

// ─── State ───
let _seq = 0;
let _startedAt = 0;
let _installed = false;
const _events: any[] = [];               // ring buffer of EVERY event
const _elements = new Map<string, any>(); // elementKey → element record (chips)
const _renderFrames: any[] = [];         // rolling frame metrics history
const _counters: Record<string, number> = {};
let _lastBlankAlarm = 0;
let _blankScreenCount = 0;
let _lastRenderAnalyze = 0;
let _analyzing = false;
let _lastRenderResult: any = null;
let _peakHeapMB = 0;
let _memTimer: any = null;

// ─── Persistence (JSONL in LOG_DIR, rotated) ───
const fs = require('fs');
const path = require('path');
const os = require('os');
const zlib = require('zlib');
function _persistPath(): string {
  try {
    const cfg = getCONFIG();
    const dir = cfg.LOG_DIR || path.join(os.tmpdir(), 'mathu-bot-logs');
    return path.join(dir, 'diagnostics-events.jsonl');
  } catch { return path.join(os.tmpdir(), 'mathu-bot-logs', 'diagnostics-events.jsonl'); }
}
let _persistWrites = 0;
function _persist(event: any) {
  if (!CFG.PERSIST()) return;
  try {
    fs.appendFile(_persistPath(), JSON.stringify(event) + '\n', (err: any) => {
      if (err) return; // silent — persistence is best-effort
      if (++_persistWrites % 500 === 0) {
        try {
          const st = fs.statSync(_persistPath());
          if (st.size > CFG.PERSIST_MAX_BYTES()) {
            // Rotate: truncate (keep it simple + bounded)
            fs.writeFile(_persistPath(), '', () => {});
            _persistWrites = 0;
          }
        } catch { /* ignore */ }
      }
    });
  } catch { /* ignore */ }
}

// ─── Core: record an event ───
function record(type: string, source: string, data: any = null, level: string = 'INFO') {
  if (!CFG.ENABLED()) return;
  try {
    const event = {
      seq: ++_seq,
      ts: Date.now(),
      type: String(type).slice(0, 64),
      source: String(source).slice(0, 64),
      level,
      data: _safeData(data),
    };
    _events.push(event);
    while (_events.length > CFG.MAX_EVENTS()) _events.shift();
    _counters[type] = (_counters[type] || 0) + 1;
    _persist(event);
    return event;
  } catch { /* never throw */ }
  return null;
}

function _safeData(data: any, depth = 0): any {
  try {
    if (depth > 3) return '[DEPTH]';
    if (data === null || data === undefined) return null;
    if (typeof data === 'number' || typeof data === 'boolean') return data;
    if (typeof data === 'string') return data.slice(0, 2000);
    if (data instanceof Error) {
      return { name: data.name, message: String(data.message).slice(0, 1000), stack: String(data.stack || '').split('\n').slice(0, 5).join(' | ') };
    }
    if (Array.isArray(data)) return data.slice(0, 50).map((d: any) => _safeData(d, depth + 1));
    if (typeof data === 'object') {
      const out: any = {};
      for (const [k, v] of Object.entries(data)) {
        if (k === null || String(k).length > 64) continue;
        out[k] = _safeData(v, depth + 1);
      }
      return out;
    }
    return String(data).slice(0, 500);
  } catch { return '[UNSAFE_DATA]'; }
}

// ═══════════════════════════════════════════════════════════════════════════
// 1. LOG TAP — every log line from every module becomes an event
// ═══════════════════════════════════════════════════════════════════════════
function _tapLog(moduleName: string, level: string, message: string) {
  try {
    if (!CFG.LOG_TAP()) return;
    if (level === 'debug' && !CFG.LOG_TAP_DEBUG()) return;
    if (level === 'trace' && !CFG.LOG_TAP_DEBUG()) return;
    const msg = String(message);
    record('log', String(moduleName || 'main'), { m: msg.slice(0, 1000) }, level.toUpperCase());

    // ── Chip detection from pixel-fallback / explorer log patterns ──
    // These lines are the ONLY place the UI elements ("chips") are described
    // with coordinates. Parse them so the element registry knows every chip
    // the bot saw, independent of the action outcome.
    if (msg.includes('Pixel fallback:')) {
      let m: RegExpMatchArray | null;
      if ((m = msg.match(/found KMSI Yes button at \((\d+), (\d+)\)/))) {
        recordElementSighting('kmsi-yes-button', +m[1], +m[2], { via: 'pixel-fallback' });
      } else if ((m = msg.match(/found KMSI dark button at \((\d+), (\d+)\)/))) {
        recordElementSighting('kmsi-dark-button', +m[1], +m[2], { via: 'pixel-fallback' });
      } else if ((m = msg.match(/found account tile at \((\d+), (\d+)\)/))) {
        recordElementSighting('account-tile', +m[1], +m[2], { via: 'pixel-fallback' });
      } else if ((m = msg.match(/found (.*?) at \((\d+), (\d+)\)/))) {
        recordElementSighting(m[1].slice(0, 40), +m[2], +m[3], { via: 'pixel-fallback' });
      }
    }
  } catch { /* never throw */ }
}

// ═══════════════════════════════════════════════════════════════════════════
// 2. ELEMENT REGISTRY — "the exact chip that failed"
// ═══════════════════════════════════════════════════════════════════════════
function _elementKey(kind: string, x: number, y: number): string {
  // 12px snap grid: the same physical chip maps to the same key across jitter
  const gx = Math.round((Number(x) || 0) / 12);
  const gy = Math.round((Number(y) || 0) / 12);
  return `${kind}@${gx},${gy}`;
}

function recordElementSighting(kind: string, x: number, y: number, extra: any = {}) {
  try {
    if (!CFG.ENABLED()) return;
    const key = _elementKey(kind, x, y);
    let el = _elements.get(key);
    if (!el) {
      el = {
        key, kind, x, y,
        firstSeen: Date.now(), lastSeen: Date.now(),
        sightings: 0, failures: 0, lastError: null, lastFailureTs: 0,
        lastClicked: 0, clicks: 0, extra: {},
      };
      _elements.set(key, el);
    }
    el.lastSeen = Date.now();
    el.sightings++;
    Object.assign(el.extra, _safeData(extra) || {});
    record('element_sighting', 'element-registry', { key, kind, x, y });
    if (_elements.size > 2000) {
      // Prune oldest-seen
      let oldest: any = null;
      for (const v of _elements.values()) if (!oldest || v.lastSeen < oldest.lastSeen) oldest = v;
      if (oldest) _elements.delete(oldest.key);
    }
  } catch { /* never throw */ }
}

function recordElementClick(kind: string, x: number, y: number) {
  try {
    const key = _elementKey(kind, x, y);
    const el = _elements.get(key) || _elements.get(_elementKey(kind, x, y));
    if (el) { el.clicks++; el.lastClicked = Date.now(); }
    record('element_click', 'element-registry', { key, kind, x, y });
  } catch { /* never throw */ }
}

function recordElementFailure(kind: string, x: number, y: number, error: any, context: any = {}) {
  try {
    const key = _elementKey(kind, x, y);
    let el = _elements.get(key);
    if (!el) {
      el = {
        key, kind, x, y,
        firstSeen: Date.now(), lastSeen: Date.now(),
        sightings: 0, failures: 0, lastError: null, lastFailureTs: 0,
        lastClicked: 0, clicks: 0, extra: {},
      };
      _elements.set(key, el);
    }
    el.failures++;
    el.lastFailureTs = Date.now();
    el.lastError = _safeData(error);
    record('element_failure', 'element-registry', {
      key, kind, x, y, error: el.lastError, context: _safeData(context),
    }, 'ERROR');
  } catch { /* never throw */ }
}

function getFailingElements(limit = 20): any[] {
  try {
    return [..._elements.values()]
      .filter((e: any) => e.failures > 0)
      .sort((a: any, b: any) => b.failures - a.failures || b.lastFailureTs - a.lastFailureTs)
      .slice(0, limit);
  } catch { return []; }
}

function getRecentElements(limit = 40): any[] {
  try {
    return [..._elements.values()]
      .sort((a: any, b: any) => b.lastSeen - a.lastSeen)
      .slice(0, limit);
  } catch { return []; }
}

// ═══════════════════════════════════════════════════════════════════════════
// 3. RENDER MONITOR — "every pixel that didn't render"
// ═══════════════════════════════════════════════════════════════════════════
// Minimal PNG decoder (no deps): signature + IHDR + IDAT(inflate) + unfilter.
// Supports colorType 0 (gray), 2 (RGB), 4 (gray+alpha), 6 (RGBA), bitDepth 8,
// non-interlaced — exactly what Playwright page.screenshot() emits.

function _decodePng(buf: Buffer): { width: number; height: number; rgb: Uint8Array } | null {
  try {
    if (!buf || buf.length < 8) return null;
    if (buf.readUInt32BE(0) !== 0x89504e47) return null; // PNG signature
    let off = 8;
    let width = 0, height = 0, bitDepth = 0, colorType = 0, interlace = 0;
    const idat: Buffer[] = [];
    while (off + 8 <= buf.length) {
      const len = buf.readUInt32BE(off);
      const type = buf.toString('ascii', off + 4, off + 8);
      const dataStart = off + 8;
      if (type === 'IHDR') {
        width = buf.readUInt32BE(dataStart);
        height = buf.readUInt32BE(dataStart + 4);
        bitDepth = buf[dataStart + 8];
        colorType = buf[dataStart + 9];
        interlace = buf[dataStart + 12];
      } else if (type === 'IDAT') {
        idat.push(buf.subarray(dataStart, dataStart + len));
      } else if (type === 'IEND') break;
      off = dataStart + len + 4; // data + CRC
      if (off > buf.length) break;
    }
    if (!width || !height) return null;
    if (bitDepth !== 8 || interlace !== 0) return null;   // screenshot PNGs are 8-bit non-interlaced
    if (![0, 2, 4, 6].includes(colorType)) return null;
    const channels = colorType === 2 ? 3 : colorType === 6 ? 4 : colorType === 0 ? 1 : 2;
    if (width * height > 4_000_000) return null;           // OOM guard

    const raw = zlib.inflateSync(Buffer.concat(idat));
    const stride = width * channels;
    const px = new Uint8Array(width * height * 3);
    let prev = new Uint8Array(stride);
    let cur = new Uint8Array(stride);
    for (let y = 0; y < height; y++) {
      const rowStart = y * (stride + 1);
      if (rowStart + stride + 1 > raw.length) break;
      const filter = raw[rowStart];
      for (let i = 0; i < stride; i++) {
        const x = raw[rowStart + 1 + i];
        const a = i >= channels ? cur[i - channels] : 0;
        const b = prev[i];
        const c = i >= channels ? prev[i - channels] : 0;
        let v: number;
        switch (filter) {
          case 0: v = x; break;
          case 1: v = x + a; break;
          case 2: v = x + b; break;
          case 3: v = x + ((a + b) >> 1); break;
          case 4: {
            const p = a + b - c;
            const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
            v = x + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
            break;
          }
          default: v = x; break;
        }
        cur[i] = v & 0xff;
      }
      // Expand to RGB
      for (let xPix = 0; xPix < width; xPix++) {
        const si = xPix * channels;
        const di = (y * width + xPix) * 3;
        if (colorType === 2) { px[di] = cur[si]; px[di + 1] = cur[si + 1]; px[di + 2] = cur[si + 2]; }
        else if (colorType === 6) { px[di] = cur[si]; px[di + 1] = cur[si + 1]; px[di + 2] = cur[si + 2]; }
        else if (colorType === 0) { px[di] = px[di + 1] = px[di + 2] = cur[si]; }
        else { px[di] = px[di + 1] = px[di + 2] = cur[si]; }
      }
      const t = prev; prev = cur; cur = t;
    }
    return { width, height, rgb: px };
  } catch { return null; }
}

interface Cell { meanR: number; meanG: number; meanB: number; variance: number; cls: string }

function _analyzeGrid(img: { width: number; height: number; rgb: Uint8Array }): {
  cells: string[]; blankRatio: number; blankCells: number; totalCells: number;
  unrenderedPixels: number; dominantColor: string; boxes: Array<{ x: number; y: number; w: number; h: number }>;
} | null {
  try {
    const GW = CFG.GRID_W(), GH = CFG.GRID_H();
    const cw = Math.max(1, Math.floor(img.width / GW));
    const ch = Math.max(1, Math.floor(img.height / GH));
    const grid: Cell[][] = [];
    const classes: string[] = [];
    let blankCells = 0;
    // Pass 1: per-cell mean + variance (sample every 3rd pixel to bound CPU)
    for (let gy = 0; gy < GH; gy++) {
      const row: Cell[] = [];
      const clsRow: string[] = [];
      for (let gx = 0; gx < GW; gx++) {
        let sr = 0, sg = 0, sb = 0, n = 0, sq = 0;
        const x0 = gx * cw, y0 = gy * ch;
        const x1 = Math.min(x0 + cw, img.width), y1 = Math.min(y0 + ch, img.height);
        for (let y = y0; y < y1; y += 3) {
          for (let x = x0; x < x1; x += 3) {
            const di = (y * img.width + x) * 3;
            const r = img.rgb[di], g = img.rgb[di + 1], b = img.rgb[di + 2];
            const lum = 0.299 * r + 0.587 * g + 0.114 * b;
            sr += r; sg += g; sb += b; sq += lum * lum; n++;
          }
        }
        if (n === 0) { row.push({ meanR: 0, meanG: 0, meanB: 0, variance: 0, cls: 'blank-dark' }); clsRow.push('K'); blankCells++; continue; }
        const meanR = sr / n, meanG = sg / n, meanB = sb / n;
        const meanLum = 0.299 * meanR + 0.587 * meanG + 0.114 * meanB;
        const variance = Math.max(0, sq / n - meanLum * meanLum); // variance of luminance
        const std = Math.sqrt(variance);
        let cls: string;
        if (std < 6) {
          if (meanR >= 235 && meanG >= 235 && meanB >= 235) cls = 'blank-white';
          else if (meanLum <= 18) cls = 'blank-dark';
          else cls = 'uniform-color';
        } else {
          cls = 'rendered';
        }
        if (cls.startsWith('blank')) blankCells++;
        row.push({ meanR, meanG, meanB, variance, cls });
        clsRow.push(cls === 'rendered' ? '.' : cls === 'blank-white' ? 'W' : cls === 'blank-dark' ? 'K' : 'C');
      }
      grid.push(row);
      classes.push(clsRow.join(''));
    }
    const totalCells = GW * GH;
    const blankRatio = blankCells / totalCells;
    // Dominant color of blank area (what color the unrendered pixels are)
    let dR = 0, dG = 0, dB = 0, dn = 0;
    for (const row of grid) for (const c of row) if (c.cls.startsWith('blank')) { dR += c.meanR; dG += c.meanG; dB += c.meanB; dn++; }
    const dominantColor = dn ? `rgb(${Math.round(dR / dn)},${Math.round(dG / dn)},${Math.round(dB / dn)})` : 'n/a';
    // Blank bounding boxes: greedy merge of blank-cell runs into rectangles (grid coords → viewport px)
    const isBlank = (gx: number, gy: number) => gy < GH && gx < GW && grid[gy][gx].cls.startsWith('blank');
    const boxes: Array<{ x: number; y: number; w: number; h: number }> = [];
    const seen = new Set<string>();
    for (let gy = 0; gy < GH; gy++) {
      for (let gx = 0; gx < GW; gx++) {
        if (!isBlank(gx, gy) || seen.has(`${gx},${gy}`)) continue;
        // Grow right then down while the whole span stays blank+unseen
        let w = 1;
        while (isBlank(gx + w, gy) && !seen.has(`${gx + w},${gy}`)) w++;
        let h = 1;
        outer: while (gy + h < GH) {
          for (let i = 0; i < w; i++) {
            if (!isBlank(gx + i, gy + h) || seen.has(`${gx + i},${gy + h}`)) break outer;
          }
          h++;
        }
        for (let yy = gy; yy < gy + h; yy++) for (let xx = gx; xx < gx + w; xx++) seen.add(`${xx},${yy}`);
        boxes.push({ x: Math.round(gx * cw), y: Math.round(gy * ch), w: Math.round(w * cw), h: Math.round(h * ch) });
      }
    }
    boxes.sort((a, b) => (b.w * b.h) - (a.w * a.h));
    const unrenderedPixels = blankCells * cw * ch;
    return {
      cells: classes, blankRatio: +blankRatio.toFixed(4), blankCells, totalCells,
      unrenderedPixels, dominantColor, boxes: boxes.slice(0, 12),
    };
  } catch { return null; }
}

/** Feed a screenshot (base64 or Buffer) into the render monitor. Fire-and-forget. */
function analyzeRenderFrame(image: any) {
  try {
    if (!CFG.ENABLED()) return;
    if (_analyzing) return;                       // bound CPU: skip if busy
    const now = Date.now();
    if (now - _lastRenderAnalyze < CFG.RENDER_INTERVAL_MS()) return; // rate limit
    _lastRenderAnalyze = now;
    _analyzing = true;
    try {
      const buf = Buffer.isBuffer(image) ? image
        : typeof image === 'string' ? Buffer.from(image, 'base64') : null;
      if (!buf || buf.length < 200) return;
      const img = _decodePng(buf);
      if (!img) {
        record('render_frame_undecodable', 'render-monitor', { size: buf.length }, 'WARN');
        return;
      }
      const res = _analyzeGrid(img);
      if (!res) return;
      const frame = {
        ts: now, w: img.width, h: img.height,
        blankRatio: res.blankRatio, blankCells: res.blankCells, totalCells: res.totalCells,
        unrenderedPixels: res.unrenderedPixels, dominantColor: res.dominantColor,
      };
      _renderFrames.push({ ...frame, boxes: res.boxes, cells: res.cells });
      while (_renderFrames.length > CFG.FRAME_HISTORY()) _renderFrames.shift();
      _lastRenderResult = frame;
      record('render_frame', 'render-monitor', frame);
      if (res.blankRatio >= CFG.BLANK_RATIO_ALARM()) {
        _blankScreenCount++;
        const alarm = {
          ...frame,
          blankRegions: res.boxes,
          gridMap: res.cells,               // 32x20 map: '.'=rendered W=white K=dark C=color
          verdict: `BLANK SCREEN: ${(res.blankRatio * 100).toFixed(1)}% of ${img.width}x${img.height} viewport is uniform (${res.dominantColor}); ${res.unrenderedPixels} pixels not rendered`,
        };
        record('render_blank_screen', 'render-monitor', alarm, 'WARN');
        if (now - _lastBlankAlarm > CFG.BLANK_ALARM_COOLDOWN_MS()) {
          _lastBlankAlarm = now;
          log(`[DIAGNOSTICS] BLANK SCREEN detected: ${(res.blankRatio * 100).toFixed(1)}% uniform (${res.dominantColor}), ${res.unrenderedPixels}px unrendered — full grid map captured to diagnostics stream`, 'WARN', 'diagnostics');
        }
      }
    } finally { _analyzing = false; }
  } catch { /* never throw */ }
}

// ═══════════════════════════════════════════════════════════════════════════
// 4. VISION FUNNEL — every screenshot + every AI outcome
// ═══════════════════════════════════════════════════════════════════════════
function onVisionFrame(base64Image: any) {
  try { analyzeRenderFrame(base64Image); } catch { /* never throw */ }
}

function recordVisionOutcome(prompt: string, result: any, latencyMs: number, provider: string) {
  try {
    record('vision_call', 'vision-pipeline', {
      promptName: String(prompt || '').slice(0, 80),
      provider: provider || 'unknown',
      latencyMs,
      outcome: result === null || result === undefined ? 'null' : 'ok',
      resultKeys: result && typeof result === 'object' ? Object.keys(result).slice(0, 8) : null,
    });
  } catch { /* never throw */ }
}

// ═══════════════════════════════════════════════════════════════════════════
// 5. PROCESS SIGNALS — crashes, memory, uptime
// ═══════════════════════════════════════════════════════════════════════════
function _installProcessSignals() {
  try {
    process.on('uncaughtException', (err: any) => {
      record('process_error', 'process', { kind: 'uncaughtException', err }, 'FATAL');
      _writeReportToCalibration('uncaughtException');
    });
    process.on('unhandledRejection', (reason: any) => {
      record('process_error', 'process', { kind: 'unhandledRejection', reason }, 'FATAL');
    });
    _memTimer = setInterval(() => {
      try {
        const heapMB = process.memoryUsage().heapUsed / 1024 / 1024;
        if (heapMB > _peakHeapMB) _peakHeapMB = heapMB;
        record('memory_sample', 'process', { heapMB: +heapMB.toFixed(1), rssMB: +(process.memoryUsage().rss / 1024 / 1024).toFixed(1), peakMB: +_peakHeapMB.toFixed(1) });
      } catch { /* ignore */ }
    }, 60000);
    if (typeof _memTimer.unref === 'function') _memTimer.unref();
  } catch { /* ignore */ }
}

// Durable last-will note: on process error, stash the report in the calibration
// table so the next boot / self-heal round sees WHY the run died.
function _writeReportToCalibration(reason: string) {
  try {
    const db = _deps.database;
    const report = getDiagnosticsReport();
    db?.upsertCalibration?.run?.(`diagnostics_last_report_${reason}`, String(report).slice(0, 4000), Date.now());
  } catch { /* best-effort */ }
}

// ═══════════════════════════════════════════════════════════════════════════
// 6. REPORTING
// ═══════════════════════════════════════════════════════════════════════════
function getEvents(opts: any = {}): any[] {
  try {
    const limit = Math.min(parseInt(opts?.limit, 10) || 200, 2000);
    const type = opts?.type ? String(opts.type) : null;
    const since = parseInt(opts?.since, 10) || 0;
    let evs = _events.filter((e: any) => e.ts >= since && (!type || e.type === type));
    if (opts?.level) evs = evs.filter((e: any) => e.level === String(opts.level).toUpperCase());
    return evs.slice(-limit);
  } catch { return []; }
}

function getRenderHistory(limit = 60): any[] {
  try { return _renderFrames.slice(-Math.max(1, Math.min(limit, 200))); } catch { return []; }
}

function getDiagnostics(): any {
  try {
    const now = Date.now();
    const lastFrame = _renderFrames[_renderFrames.length - 1] || null;
    const byType: any = {};
    // Count only last hour for the "current" picture
    const hourAgo = now - 3600000;
    for (const e of _events) if (e.ts >= hourAgo) byType[e.type] = (byType[e.type] || 0) + 1;
    const lastError = [..._events].reverse().find((e: any) => e.level === 'ERROR' || e.level === 'FATAL') || null;
    return {
      online: _installed && CFG.ENABLED(),
      startedAt: _startedAt || null,
      uptimeSec: _startedAt ? Math.round((now - _startedAt) / 1000) : 0,
      seq: _seq,
      ringSize: _events.length,
      persistPath: CFG.PERSIST() ? _persistPath() : null,
      countsLastHour: byType,
      render: {
        framesCaptured: _renderFrames.length,
        blankScreenCount: _blankScreenCount,
        lastBlankAlarm: _lastBlankAlarm || null,
        lastFrame: lastFrame ? {
          ts: lastFrame.ts, w: lastFrame.w, h: lastFrame.h,
          blankRatio: lastFrame.blankRatio, unrenderedPixels: lastFrame.unrenderedPixels,
          dominantColor: lastFrame.dominantColor,
          blankRegions: (lastFrame.boxes || []).slice(0, 6),
          gridMap: lastFrame.cells || null,
        } : null,
        isBlankScreen: lastFrame ? lastFrame.blankRatio >= CFG.BLANK_RATIO_ALARM() : false,
      },
      elements: {
        tracked: _elements.size,
        failing: getFailingElements(10),
        recent: getRecentElements(15),
      },
      memory: {
        heapMB: +(process.memoryUsage().heapUsed / 1024 / 1024).toFixed(1),
        peakMB: +_peakHeapMB.toFixed(1),
      },
      lastError: lastError ? { ts: lastError.ts, type: lastError.type, source: lastError.source, data: lastError.data } : null,
      recentEvents: getEvents({ limit: 50 }),
    };
  } catch { return { online: false, error: 'getDiagnostics failed' }; }
}

/** Plain-text report — attach to self-heal / bootstrap-failure context. */
function getDiagnosticsReport(): string {
  try {
    const d = getDiagnostics();
    const lines: string[] = [];
    lines.push(`=== DIAGNOSTICS REPORT (uptime ${d.uptimeSec}s, seq ${d.seq}) ===`);
    lines.push(`Render: ${d.render.framesCaptured} frames captured, ${d.render.blankScreenCount} blank-screen alarms. Last frame: ${d.render.lastFrame ? `${(d.render.lastFrame.blankRatio * 100).toFixed(1)}% uniform (${d.render.lastFrame.dominantColor}), ${d.render.lastFrame.unrenderedPixels}px unrendered of ${d.render.lastFrame.w}x${d.render.lastFrame.h}` : 'none captured'}. isBlankScreen=${d.render.isBlankScreen}`);
    if (d.render.lastFrame && d.render.lastFrame.blankRegions && d.render.lastFrame.blankRegions.length) {
      lines.push(`Blank regions (viewport px): ` + d.render.lastFrame.blankRegions.map((b: any) => `(${b.x},${b.y} ${b.w}x${b.h})`).join(' '));
    }
    if (d.render.lastFrame && d.render.lastFrame.gridMap) {
      lines.push(`Render grid map ('.'=rendered W=white K=dark C=color):`);
      for (const row of d.render.lastFrame.gridMap) lines.push(`  ${row}`);
    }
    const failing = d.elements.failing || [];
    lines.push(`Elements: ${d.elements.tracked} tracked, ${failing.length} failing.`);
    for (const el of failing.slice(0, 8)) {
      lines.push(`  FAILING CHIP: ${el.key} — ${el.failures} failures, last: ${JSON.stringify(el.lastError).slice(0, 200)} at ${new Date(el.lastFailureTs).toISOString()}`);
    }
    lines.push(`Memory: heap ${d.memory.heapMB}MB (peak ${d.memory.peakMB}MB)`);
    lines.push(`Event counts (last hour): ${JSON.stringify(d.countsLastHour)}`);
    if (d.lastError) lines.push(`Last error: [${d.lastError.source}] ${JSON.stringify(d.lastError.data).slice(0, 300)}`);
    const errors = _events.filter((e: any) => (e.level === 'ERROR' || e.level === 'FATAL') && e.ts > Date.now() - 3600000).slice(-8);
    if (errors.length) {
      lines.push(`Recent errors (last hour, oldest first):`);
      for (const e of errors) lines.push(`  [${e.source}] ${JSON.stringify(e.data).slice(0, 240)}`);
    }
    return lines.join('\n');
  } catch { return 'diagnostics report generation failed'; }
}

// ═══════════════════════════════════════════════════════════════════════════
// 7. LIFECYCLE
// ═══════════════════════════════════════════════════════════════════════════
function start() {
  try {
    if (_installed) return;
    _installed = true;
    _startedAt = Date.now();
    record('diag_boot', 'diagnostics-hub', {
      pid: process.pid,
      node: process.version,
      config: {
        maxEvents: CFG.MAX_EVENTS(), grid: `${CFG.GRID_W()}x${CFG.GRID_H()}`,
        blankRatioAlarm: CFG.BLANK_RATIO_ALARM(), persist: CFG.PERSIST(),
        renderIntervalMs: CFG.RENDER_INTERVAL_MS(), logTap: CFG.LOG_TAP(),
      },
    });
    _installProcessSignals();
    // Self-test the PNG pipeline with a synthetic 2-color frame so a decoder
    // regression is caught at boot, not mid-incident.
    try {
      const testPng = _makeTestPng();
      const img = _decodePng(testPng);
      const ok = !!img && img.width === 64 && img.height === 32;
      record('diag_selftest', 'diagnostics-hub', { pngDecoder: ok ? 'ok' : 'FAILED' }, ok ? 'INFO' : 'WARN');
    } catch { record('diag_selftest', 'diagnostics-hub', { pngDecoder: 'FAILED' }, 'WARN'); }
    log(`[DIAGNOSTICS] Diagnostics hub online — capturing every event, chip failure, and rendered pixel. Persist: ${CFG.PERSIST() ? _persistPath() : 'off'}`, 'INFO', 'diagnostics');
  } catch { /* never throw */ }
}

function stop() {
  try {
    if (_memTimer) { clearInterval(_memTimer); _memTimer = null; }
    record('diag_shutdown', 'diagnostics-hub', { uptimeSec: _startedAt ? Math.round((Date.now() - _startedAt) / 1000) : 0 });
  } catch { /* ignore */ }
}

/** Build a tiny 2-tone PNG (64x32) for the boot self-test, using zlib deflate. */
function _makeTestPng(): Buffer {
  const W = 64, H = 32;
  const stride = W * 3;
  const raw = Buffer.alloc(H * (stride + 1));
  for (let y = 0; y < H; y++) {
    const row = y * (stride + 1);
    raw[row] = 0; // filter none
    for (let x = 0; x < W; x++) {
      const i = row + 1 + x * 3;
      const white = y < H / 2; // top half white, bottom half red
      raw[i] = white ? 255 : 255;
      raw[i + 1] = white ? 255 : 0;
      raw[i + 2] = white ? 255 : 0;
    }
  }
  const idat = zlib.deflateSync(raw, { level: 6 });
  const chunks: Buffer[] = [];
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  chunks.push(sig);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  chunks.push(_pngChunk('IHDR', ihdr));
  chunks.push(_pngChunk('IDAT', idat));
  chunks.push(_pngChunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(chunks);
}
function _pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crcTable: number[] = [];
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crcTable[n] = c >>> 0; }
  let crc = 0xffffffff;
  for (const b of body) crc = crcTable[(crc ^ b) & 0xff] ^ (crc >>> 8);
  crc = (crc ^ 0xffffffff) >>> 0;
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc, 0);
  return Buffer.concat([len, body, crcBuf]);
}

module.exports = {
  _injectDependencies,
  // lifecycle
  start, stop,
  // taps (called from logger / executor / vision pipeline)
  _tapLog,
  onVisionFrame,
  recordVisionOutcome,
  recordElementSighting, recordElementFailure, recordElementClick,
  // public API
  record,
  getEvents,
  getDiagnostics,
  getDiagnosticsReport,
  getRenderHistory,
  getFailingElements,
  getRecentElements,
  analyzeRenderFrame,
  _decodePng, // exported for tests
};
