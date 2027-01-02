'use strict';
const stages = ['start', 'commit', 'dom-ready', 'load', 'timeout', 'other'];
function summarizeNavigation(events) {
  const counts = {};
  let seen = 0, maxElapsedMs = 0, invalidTimes = 0;
  if (Array.isArray(events)) for (const event of events.slice(0, 100)) {
    const stage = event && stages.includes(event.stage) ? event.stage : 'other';
    counts[stage] = (counts[stage] || 0) + 1;
    seen += 1;
    const ms = event && event.elapsedMs;
    if (typeof ms === 'number' && Number.isFinite(ms) && ms >= 0) maxElapsedMs = Math.max(maxElapsedMs, Math.min(ms, 120000));
    else invalidTimes += 1;
  }
  return { seen, counts, maxElapsedMs, invalidTimes };
}
module.exports = { summarizeNavigation };