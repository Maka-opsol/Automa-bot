'use strict';
const types = ['document', 'script', 'style', 'font', 'image', 'media', 'other'];
const outcomes = ['ok', 'failed', 'blocked', 'timeout', 'other'];
function summarizeResources(events) {
  const counts = {};
  let seen = 0, failed = 0;
  if (Array.isArray(events)) for (const event of events.slice(0, 200)) {
    const type = event && types.includes(event.type) ? event.type : 'other';
    const outcome = event && outcomes.includes(event.outcome) ? event.outcome : 'other';
    const key = type + ':' + outcome;
    counts[key] = (counts[key] || 0) + 1;
    seen += 1;
    if (outcome === 'failed' || outcome === 'blocked' || outcome === 'timeout') failed += 1;
  }
  return { seen, failed, counts };
}
module.exports = { summarizeResources };