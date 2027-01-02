'use strict';
function compareRecovery(before, after) {
  const a = before && typeof before === 'object' ? before : {};
  const b = after && typeof after === 'object' ? after : {};
  const numeric = x => typeof x === 'number' && Number.isFinite(x) ? Math.max(0, Math.min(1000000, x)) : null;
  const beforeModules = numeric(a.modulesCompleted), afterModules = numeric(b.modulesCompleted);
  return {
    documentChanged: (a.documentClass || 'unknown') !== (b.documentClass || 'unknown'),
    paintChanged: (a.paintClass || 'unknown') !== (b.paintClass || 'unknown'),
    moduleProgress: beforeModules !== null && afterModules !== null ? Math.max(0, afterModules - beforeModules) : null,
    improved: (b.documentClass === 'mounted' && a.documentClass !== 'mounted') || (afterModules !== null && beforeModules !== null && afterModules > beforeModules)
  };
}
module.exports = { compareRecovery };