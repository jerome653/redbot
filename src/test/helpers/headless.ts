/**
 * Skip a browser-driven suite when Playwright's Chromium is not installed on this box.
 *
 * WHY THIS EXISTS. Two suites (composer-detection, composer-usable) launch a real Chromium in
 * their `before()` hook, because the facts they pin — a composer with no layout box, what
 * `isEditable()` throws on — are the browser's and cannot be faked. CI installs the browser
 * (`npx playwright install chromium`, windows-latest), so there they run for real. A box without
 * the browser — a fresh clone, a machine that never ran `playwright install` — makes
 * `chromium.launch()` throw `Executable doesn't exist` in the hook, which failed every test in
 * the suite and polluted the whole run with environment noise that had to be argued away by name.
 *
 * This probes ONLY for the browser's absence. When the browser is present the suites run exactly
 * as before and a real behaviour break still fails loudly — the skip is conditional on a missing
 * executable and nothing else. The probe honours PLAYWRIGHT_BROWSERS_PATH, which is how it is
 * exercised in both directions without uninstalling anything.
 */
import { existsSync } from 'node:fs';
import { chromium } from 'playwright';

/**
 * A skip-reason string when a headless Chromium cannot be launched here, or `false` when it can.
 * Pass the result straight into node:test's `{ skip }` option.
 */
export function headlessSkipReason(): string | false {
  let path: string;
  try {
    path = chromium.executablePath();
  } catch (err) {
    return `Playwright reports no Chromium executable path (${(err as Error).message}); `
      + `browser suites skipped. Install it with \`npx playwright install chromium\`.`;
  }
  if (!path || !existsSync(path)) {
    return `Playwright Chromium is not installed at ${path || '(empty path)'}; browser suites `
      + `skipped. Install it with \`npx playwright install chromium\`.`;
  }
  return false;
}
