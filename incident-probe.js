'use strict';
function buildIncidentSummary(input) {
  const x = input && typeof input === 'object' ? input : {};
  const nav = x.navigation || {}, doc = x.document || {}, paint = x.paint || {}, resources = x.resources || {}, modules = x.modules || {};
  const signals = [];
  if ((nav.maxElapsedMs || 0) >= 10000 || (nav.counts && nav.counts.timeout > 0)) signals.push('navigation-slow-or-timeout');
  if (doc.bodyTextBucket === 'empty' && doc.flutterView !== true) signals.push('document-not-mounted');
  if ((resources.failed || 0) > 0) signals.push('resource-load-failures');
  if (paint.sampleCount === 0 || (paint.longGapCount || 0) > 0) signals.push('paint-stalled-or-unobserved');
  if (modules.counts && modules.counts['module-start'] === 0) signals.push('module-not-started');
  return { schemaVersion: 1, signals: signals.slice(0, 5), evidenceCount: signals.length };
}
module.exports = { buildIncidentSummary };