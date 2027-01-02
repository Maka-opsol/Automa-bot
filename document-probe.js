'use strict';
const readyStates = ['loading', 'interactive', 'complete', 'unknown'];
function bucketLength(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 'unknown';
  if (value === 0) return 'empty';
  if (value < 300) return 'small';
  if (value < 3000) return 'medium';
  return 'large';
}
function summarizeDocument(sample) {
  const s = sample && typeof sample === 'object' ? sample : {};
  const readyState = readyStates.includes(s.readyState) ? s.readyState : 'unknown';
  const count = typeof s.canvasCount === 'number' && Number.isFinite(s.canvasCount) ? Math.max(0, Math.min(20, Math.floor(s.canvasCount))) : 0;
  const height = typeof s.height === 'number' && Number.isFinite(s.height) ? Math.max(0, Math.min(5000, s.height)) : 0;
  return {
    readyState,
    bodyTextBucket: bucketLength(s.bodyTextLen),
    flutterView: s.flutterView === true,
    glassPane: s.glassPane === true,
    canvasCount: count,
    heightBucket: height === 0 ? 'zero' : height < 300 ? 'short' : height < 1000 ? 'normal' : 'tall',
    visible: s.visible === true
  };
}
module.exports = { summarizeDocument };