'use strict';
function summarizeCanvases(items) {
  let count = 0, visible = 0, sized = 0, contextReady = 0, maxArea = 0;
  if (Array.isArray(items)) for (const item of items.slice(0, 50)) {
    const x = item && typeof item === 'object' ? item : {};
    count += 1;
    if (x.visible === true) visible += 1;
    const w = typeof x.width === 'number' && Number.isFinite(x.width) ? Math.max(0, Math.min(4096, x.width)) : 0;
    const h = typeof x.height === 'number' && Number.isFinite(x.height) ? Math.max(0, Math.min(4096, x.height)) : 0;
    if (w > 0 && h > 0) sized += 1;
    if (x.contextReady === true) contextReady += 1;
    maxArea = Math.max(maxArea, w * h);
  }
  const areaBucket = maxArea === 0 ? 'zero' : maxArea < 10000 ? 'tiny' : maxArea < 250000 ? 'small' : 'large';
  return { count, visible, sized, contextReady, areaBucket };
}
module.exports = { summarizeCanvases };