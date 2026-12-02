'use strict';

let _deps: Record<string, any> = {};

function _injectDependencies(deps: Record<string, any>) { _deps = deps; }
function log(msg: string, level?: string, mod?: string) { _deps.logger?.log?.(msg, level, mod) ?? console.log(msg); }
function logError(msg: string, err: Error, ctx?: any) { _deps.logger?.logError?.(msg, err, ctx) ?? console.error(msg, err); }

async function trackModuleProgress(page: any, screenshotBase64: any) {
  let completed = false;
  try {
    const progress = await page.evaluate(() => {
      const progressBar = document.querySelector('[role="progressbar"], .progress-bar, .module-progress');
      if (progressBar) {
        const style = window.getComputedStyle(progressBar);
        const width = parseFloat(style.width) || 0;
        const parentWidth = progressBar.parentElement ? parseFloat(window.getComputedStyle(progressBar.parentElement).width) : 100;
        if (parentWidth > 0 && width / parentWidth >= 0.99) return true;
      }
      const text = document.body.innerText;
      if (text.includes('100%') || text.includes('Completed') || text.includes('Done')) return true;
      return false;
    });
    if (progress) completed = true;
  } catch (_e: any) { /* non-critical, suppressed */ }
  if (!completed) {
    // 2026-12-02 (TOQI await fix — the literal "Promise compared to true" bug):
    // checkModuleCompletionViaVision is ASYNC (providers-detection-module-
    // completion.ts:23 — returns Promise<boolean>). The old `const visionResult
    // = ...; if (visionResult === true)` stored a Promise + compared it to true
    // → ALWAYS false → vision-based module completion was NEVER detected →
    // modules that reached 100% via visual cues (progress-bar fill, "Completed"
    // overlay, checkmark) were never marked done → the bot re-did them or
    // stalled on the completion gate. Await the completion check (the TOQI
    // prescription: "Await completion check | Root cause: Promise compared to
    // true | Change: Await result"). Risk: low — detection may take one vision
    // round-trip longer. await on a non-Promise (undefined when the method is
    // missing) is safe — resolves to undefined → undefined === true → false.
    try {
      const visionResult = await _deps.providers?.checkModuleCompletionViaVision?.(screenshotBase64);
      if (visionResult === true) completed = true;
    } catch { /* vision completion optional — DOM progress check above is primary */ }
  }
  if (completed) {
    const moduleName = await page.evaluate(() => {
      const header = document.querySelector('.module-header, .card-header, h2');
      return header ? header.textContent.trim() : 'Unknown Module';
    });
    if (moduleName && moduleName !== 'Unknown Module' && !_deps.cache?.isModuleCompleted?.(moduleName)) {
      _deps.cache?.addCompletedModule?.(moduleName);
      log(`🎉 Module "${moduleName}" completed.`, 'INFO', 'module-tracking');
    }
  }
}

module.exports = { trackModuleProgress, _injectDependencies };
