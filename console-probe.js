'use strict';
const levels = ['log', 'info', 'warn', 'error', 'debug', 'other'];
function summarizeConsoleEvents(events) {
  const counts = {};
  let seen = 0;
  if (Array.isArray(events)) for (const event of events.slice(0, 200)) {
    const level = event && levels.includes(event.level) ? event.level : 'other';
    counts[level] = (counts[level] || 0) + 1;
    seen += 1;
  }
  return { seen, counts };
}
module.exports = { summarizeConsoleEvents };