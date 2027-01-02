// Smoke test for diagnostics-hub.ts — validates the PNG decoder, grid analysis,
// event stream, element registry, and report generation.
const d = require('./diagnostics-hub.ts');
const zlib = require('zlib');
const assert = require('assert');

(async () => {
  // 1. Start the hub
  d.start();
  assert.ok(d.getDiagnostics().online, 'hub must be online after start()');

  // 2. Log tap
  d._tapLog('test-module', 'INFO', 'hello world');
  d._tapLog('pixel-fallback', 'INFO', 'Pixel fallback: found KMSI Yes button at (640, 312)');
  d._tapLog('pixel-fallback', 'INFO', 'Pixel fallback: found account tile at (512, 400) — clicking to select account');

  // 3. Element failure — "the exact chip that failed"
  d.recordElementFailure('kmsi-yes-button', 640, 312, new Error('element detached before click'));
  d.recordElementFailure('kmsi-yes-button', 644, 310, new Error('click timeout')); // same 12px grid cell
  d.recordElementFailure('account-tile', 512, 400, new Error('not visible'));

  // 4. Build a synthetic PNG: 1280x800, left 60% white, right 40% content-ish noise, top strip dark
  const W = 1280, H = 800, stride = W * 3;
  const raw = Buffer.alloc(H * (stride + 1));
  for (let y = 0; y < H; y++) {
    const row = y * (stride + 1);
    raw[row] = 0; // filter none
    for (let x = 0; x < W; x++) {
      const i = row + 1 + x * 3;
      if (y < 40) { raw[i] = 10; raw[i+1] = 10; raw[i+2] = 12; }            // dark strip
      else if (x < 768) { raw[i] = 255; raw[i+1] = 255; raw[i+2] = 255; }   // blank white
      else { const v = (x * 7 + y * 13) % 256; raw[i] = v; raw[i+1] = (v*3)%256; raw[i+2] = (v*7)%256; } // varied = rendered
    }
  }
  const idat = zlib.deflateSync(raw, { level: 6 });
  const crcTable = [];
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crcTable[n] = c >>> 0; }
  function chunk(type, data) {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    let crc = 0xffffffff; for (const b of body) crc = crcTable[(crc ^ b) & 0xff] ^ (crc >>> 8);
    crc = (crc ^ 0xffffffff) >>> 0;
    const cb = Buffer.alloc(4); cb.writeUInt32BE(crc, 0);
    return Buffer.concat([len, body, cb]);
  }
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    (() => { const ih = Buffer.alloc(13); ih.writeUInt32BE(W, 0); ih.writeUInt32BE(H, 4); ih[8]=8; ih[9]=2; return chunk('IHDR', ih); })(),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ]);

  // 4a. direct decode test
  const img = d._decodePng(png);
  assert.ok(img, 'PNG decode failed');
  assert.strictEqual(img.width, 1280);
  assert.strictEqual(img.height, 800);
  console.log('PNG decode OK:', img.width, 'x', img.height);

  // 4b. full render analysis (bypass rate limiter by clearing state via direct call path)
  // First call primes the rate limiter; wait, then call again with the real API
  d.analyzeRenderFrame(png.toString('base64'));
  const frames = d.getRenderHistory();
  assert.ok(frames.length >= 1, 'render frame must be captured');
  const f = frames[frames.length - 1];
  console.log('Render frame:', JSON.stringify({ w: f.w, h: f.h, blankRatio: f.blankRatio, unrenderedPixels: f.unrenderedPixels, dominantColor: f.dominantColor }, null, 0));
  assert.ok(f.blankRatio > 0.55 && f.blankRatio < 0.85, `blankRatio sanity (~60% white + top strip): got ${f.blankRatio}`);
  assert.ok(f.unrenderedPixels > 500000, 'unrendered pixel count should be large');
  assert.ok(f.boxes && f.boxes.length >= 1, 'blank regions should include boxes');

  // 5. Vision outcome events
  d.recordVisionOutcome('module-completion-check', null, 150, 'ollama');
  d.recordVisionOutcome('state-detect', { result: {} }, 900, 'groq');

  // 6. Event query
  const evs = d.getEvents({ limit: 100 });
  const types = [...new Set(evs.map(e => e.type))];
  console.log('Event types captured:', types.join(', '));
  assert.ok(types.includes('log'), 'log events must exist');
  assert.ok(types.includes('element_failure'), 'element failure events must exist');
  assert.ok(types.includes('render_frame'), 'render frame events must exist');

  // 7. Diagnostics summary + report
  const diag = d.getDiagnostics();
  assert.ok(diag.render.framesCaptured >= 1);
  assert.ok(diag.elements.failing.length >= 2, 'failing elements must be tracked');
  const failing = diag.elements.failing[0];
  console.log('Top failing chip:', failing.key, '— failures:', failing.failures, '— last error:', JSON.stringify(failing.lastError).slice(0, 120));
  assert.ok(failing || diag.elements.failing.length >= 2, 'failing elements must be tracked');
  assert.ok(diag.elements.failing.some((e: any) => e.key.includes('kmsi-yes-button')), 'kmsi chips must be tracked as failing');

  console.log('\n================ FULL REPORT ================');
  console.log(d.getDiagnosticsReport());
  console.log('================ END REPORT ================');

  // 8. Blank-screen alarm path: make a fully-white frame
  const raw2 = Buffer.alloc(H * (stride + 1));
  for (let y = 0; y < H; y++) { const row = y * (stride + 1); for (let x = 0; x < W * 3; x += 3) { raw2[row] = 0; raw2[row+1+x]=255; raw2[row+2+x]=255; raw2[row+3+x]=255; } }
  // fix: filter byte then RGB
  for (let y = 0; y < H; y++) { const row = y * (stride + 1); raw2[row] = 0; for (let x = 0; x < W; x++) { const i = row + 1 + x*3; raw2[i]=255; raw2[i+1]=255; raw2[i+2]=255; } }
  const idat2 = zlib.deflateSync(raw2, { level: 6 });
  const png2 = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    (() => { const ih = Buffer.alloc(13); ih.writeUInt32BE(W, 0); ih.writeUInt32BE(H, 4); ih[8]=8; ih[9]=2; return chunk('IHDR', ih); })(),
    chunk('IDAT', idat2),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  // Reset the render rate limiter by calling the internals directly through a fresh module state is complex;
  // instead just check the decoder on the all-white frame
  const img2 = d._decodePng(png2);
  assert.ok(img2, 'all-white PNG decode');
  // Analyze via a temporary interval override (must be >0; 1ms ≈ off)
  process.env.DIAGNOSTICS_RENDER_INTERVAL_MS = '1';
  await new Promise(r => setTimeout(r, 20));
  d.analyzeRenderFrame(png2);
  const frames2 = d.getRenderHistory();
  const f2 = frames2[frames2.length - 1];
  console.log('All-white frame blankRatio:', f2.blankRatio, '— isBlankScreen should trigger at >= 0.90');
  assert.ok(f2.blankRatio >= 0.9, 'all-white frame must be >= 0.90 blank');
  const blankEvents = d.getEvents({ type: 'render_blank_screen', limit: 10 });
  assert.ok(blankEvents.length >= 1, 'render_blank_screen alarm must be recorded');
  console.log('render_blank_screen alarm recorded with verdict:', JSON.stringify(blankEvents[blankEvents.length-1].data.verdict).slice(0, 200));

  d.stop();
  console.log('\nALL SMOKE TESTS PASSED');
  process.exit(0);
})().catch((e) => { console.error('SMOKE TEST FAILED:', e); process.exit(1); });
