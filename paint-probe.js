'use strict';
function summarizePaintTicks(timestamps) {
  const values = Array.isArray(timestamps) ? timestamps.slice(0, 121).filter(x => typeof x === 'number' && Number.isFinite(x) && x >= 0).map(x => Math.min(x, 120000)) : [];
  const gaps = [];
  for (let i = 1; i < values.length; i += 1) {
    const gap = values[i] - values[i - 1];
    if (gap >= 0) gaps.push(gap);
  }
  gaps.sort((a, b) => a - b);
  const middle = gaps.length ? gaps[Math.floor(gaps.length / 2)] : null;
  const maxGapMs = gaps.length ? gaps[gaps.length - 1] : null;
  return { sampleCount: values.length, gapCount: gaps.length, medianGapMs: middle, maxGapMs, longGapCount: gaps.filter(x => x >= 100).length };
}
module.exports = { summarizePaintTicks };