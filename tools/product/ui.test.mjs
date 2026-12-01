/**
 * The product console's UI contract — what must still work after a redesign.
 *
 * WHY THIS EXISTS. `server.test.mjs` covers the HTTP surface and asserts nothing about the
 * page. Every screen, every button and every polling loop in `index.html` had no regression
 * net at all, so a restyle could silently delete the send flow, the ignored-filter or the
 * live log and the suite would stay green.
 *
 * WHAT IT ASSERTS ON, DELIBERATELY: user-visible text, and the network calls a click makes.
 * NOT class names or DOM shape — those are exactly what a redesign is allowed to change. A
 * test pinned to `.card-q` would have to be rewritten alongside the thing it is meant to
 * police, which makes it worthless as a net.
 *
 * State comes from `ui-fixture.mjs` through Playwright route interception, not from Postgres:
 * live data has 0 drafts and 0 certifications, so Review — the screen with the most to lose —
 * cannot be exercised against it at all.
 *
 *   node --test tools/product/ui.test.mjs
 *   REDBOT_UI_SHOTS=<dir> node --test tools/product/ui.test.mjs      (where to write captures)
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { chromium } from 'playwright';
import { makeState, makePulse, OPERATORS, RUN_LOG_IDLE, RUN_HISTORY, SETUP, DEPENDENCIES, CHROME_PROFILES, PORTS } from './ui-fixture.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');
const SHOTS = process.env.REDBOT_UI_SHOTS || join(HERE, '.ui-shots');

/** Frozen so `ago()` and the fixture timestamps render identically on every run. */
const NOW = Date.parse('2026-07-28T12:00:00.000Z');

let child = null, browser = null, PORT = 0, DATA = '';

const freePort = () => new Promise((res, rej) => {
  const s = createServer();
  s.on('error', rej);
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); });
});

before(async () => {
  mkdirSync(SHOTS, { recursive: true });
  PORT = await freePort();
  DATA = mkdtempSync(join(tmpdir(), 'redbot-ui-'));
  child = spawn(process.execPath, [join(HERE, 'server.mjs'), '--port', String(PORT)],
                // REDBOT_DATA is a throwaway directory (a fresh install); REDBOT_DB is inherited
                // from --env-file and takes precedence, so the child still uses the test DATABASE
                // rather than creating an empty unmigrated one inside the temp directory.
                { cwd: ROOT,
                  // The update check is pointed at a repository that cannot exist so this suite
                  // never asks GitHub anything: a render test must not depend on what was
                  // published this morning, and 75 screens must not spend a rate limit.
                  env: { ...process.env, REDBOT_DATA: DATA,
                         REDBOT_UPDATE_REPO: 'redbot-tests/does-not-exist-9f3a' },
                  stdio: ['ignore', 'pipe', 'pipe'] });
  let banner = '';
  await new Promise((res, rej) => {
    const timer = setTimeout(() => rej(new Error(`console did not start in 20s. stdout: ${banner}`)), 20_000);
    child.stdout.on('data', (d) => {
      banner += String(d);
      if (banner.includes(`${PORT}`)) { clearTimeout(timer); res(); }
    });
    child.on('error', (e) => { clearTimeout(timer); rej(e); });
    child.on('exit', (c) => { clearTimeout(timer); rej(new Error(`console exited ${c}`)); });
  });
  /**
   * `npm ci` installs the playwright PACKAGE, not its browsers, so a machine where
   * `npx playwright install` has never run has nothing for `chromium.launch()` to start and this
   * whole file fails before its first assertion. REDBOT_UI_CHANNEL points it at a browser that IS
   * installed — `chrome` uses the system Google Chrome, which this app already requires. Unset,
   * nothing changes and the bundled chromium is used exactly as before.
   */
  browser = await chromium.launch(
    process.env.REDBOT_UI_CHANNEL ? { channel: process.env.REDBOT_UI_CHANNEL } : {});
});

after(async () => {
  try { await browser?.close(); } catch { /* already gone */ }
  try { child?.kill(); } catch { /* already gone */ }
  try { rmSync(DATA, { recursive: true, force: true }); } catch { /* best effort */ }
});

/**
 * A page with every backend call answered from the fixture.
 *
 * `calls` records each POST so a test can assert what a click actually asked the server to do
 * — the only honest way to check that a redesigned button is still wired to the same endpoint.
 * `errors` collects console output, because a screen that renders and throws is not working.
 */
async function open(opts = {}) {
  const {
    state = makeState(NOW), pulse = makePulse(NOW), runLog = RUN_LOG_IDLE,
    seenGuide = true, viewport = { width: 1600, height: 1000 }, theme = 'dark'
  } = opts;

  const context = await browser.newContext({
    viewport,
    colorScheme: theme === 'light' ? 'light' : 'dark',
    permissions: ['clipboard-write']
  });
  const calls = [];
  const errors = [];

  if (seenGuide) {
    await context.addInitScript(() => {
      try { localStorage.setItem('redbot.seenGuide', '1'); } catch { /* private mode */ }
    });
  }

  /**
   * The desktop update bridge, faked.
   *
   * `UPDATES` is `window.redbotDesktop.updates` (index.html:5123) and is null in a browser, so the
   * whole desktop update path — the one the Update button drives in the packaged app — is
   * unreachable from this suite without standing the object up. Installed as an init script so it
   * exists before the page's own top-level code reads it, which it does once, at load.
   */
  if (opts.desktopUpdates) {
    await context.addInitScript((state) => {
      const answer = async () => state;
      window.redbotDesktop = {
        updates: {
          snapshot: answer, check: answer, apply: answer,
          /* The real name is onStatus (index.html:5282); a wrong one here is a TypeError at load. */
          onStatus: () => () => {}
        }
      };
    }, opts.desktopUpdates);
  }

  const page = await context.newPage();
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(String(e)));

  const json = (route, body) => route.fulfill({
    status: 200, contentType: 'application/json; charset=utf-8', body: JSON.stringify(body)
  });

  await page.route('**/api/**', async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (req.method() === 'POST') {
      let body = {};
      try { body = JSON.parse(req.postData() || '{}'); } catch { /* not json */ }
      calls.push({ path, body });
      /* Every mutating endpoint answers the way the client's happy path expects. A test that
         needs a refusal overrides this by adding its own route first. */
      if (path === '/api/run') return json(route, { ok: true, code: 0, ms: 10, output: 'done', command: 'redbot x' });
      if (path === '/api/publish') return json(route, { ok: true, code: 0, recorded: true, output: 'published' });
      if (path === '/api/status') return json(route, { ok: true, statuses: {} });
      if (path === '/api/sources/add') return json(route, { ok: true, value: 'Added', storedIn: 'database' });
      if (path === '/api/sources/remove') return json(route, { ok: true });
      if (path === '/api/account/create') return json(route, { ok: true, account: { handle: 'New_Acct', profileDir: 'chrome-profile-c', debugPort: 9224 }, storedIn: 'database' });
      if (path === '/api/account/open') return json(route, { ok: true, handle: 'New_Acct', port: 9224 });
      if (path === '/api/auto/start') return json(route, { ok: true, running: true, account: 'docs-architect', everyMinutes: 60, startedAt: new Date(NOW).toISOString(), log: [] });
      if (path === '/api/auto/stop') return json(route, { ok: true, running: false, account: null, everyMinutes: null, startedAt: null, log: [] });
      if (path === '/api/operator/select') return json(route, { ok: true, selected: body.name || null });
      return json(route, { ok: true });
    }
    /**
     * Paging is a GET, so it has to be recorded here rather than in the POST branch above —
     * and what a Next click ASKS FOR (which list, which offset) is the only way to tell real
     * server-side paging from a browser slicing an array it already had.
     */
    if (path === '/api/page') {
      const q = Object.fromEntries(new URL(req.url()).searchParams);
      calls.push({ path, query: q, body: {} });
      const offset = Number(q.offset) || 0, limit = Number(q.limit) || 25;
      const total = opts.pageTotal ?? 4812;
      const count = Math.max(0, Math.min(limit, total - offset));
      return json(route, {
        list: q.list, total, offset, limit,
        rows: Array.from({ length: count }, (_, i) => ({
          threadId: `t${offset + i}`, title: `thread number ${offset + i}`,
          permalink: `/r/WordPress/comments/${offset + i}`,
          verdict: 'contribute', score: 90 - i,
          thesis: { whyThread: null, whatNew: `what row ${offset + i} would add`, whyNotSilent: null },
          reasons: ['seeded'], subreddit: 'WordPress', comments: 7, ageText: '2 h ago',
          draftId: null, draftStatus: null
        }))
      });
    }
    /* Recorded with its query: Review's page is a parameter of THIS request, because a review
       card is assembled here and there is no lighter thing to ask for. */
    if (path === '/api/state') {
      calls.push({ path, query: Object.fromEntries(new URL(req.url()).searchParams), body: {} });
      return json(route, state);
    }
    if (path === '/api/operators') return json(route, OPERATORS);
    if (path === '/api/pulse') return json(route, pulse);
    if (path === '/api/run/log') return json(route, runLog);
    if (path === '/api/run/history') return json(route, RUN_HISTORY);
    if (path === '/api/actions') return json(route, { running: null, actions: [] });
    /* Overridable, like `opts.ports`: which provider is selected changes which half of step 4
       is built, and that is a property of the payload, not something the page can be clicked into
       while the fixture keeps answering with the same static object. */
    if (path === '/api/setup') return json(route, opts.setup || SETUP);
    if (path === '/api/dependencies') return json(route, DEPENDENCIES);
    if (path === '/api/chrome/profiles') return json(route, CHROME_PROFILES);
    if (path === '/api/ports') return json(route, opts.ports || PORTS);
    return json(route, {});
  });

  await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'domcontentloaded' });
  /* The first paint is driven by load(); wait for a number the fixture guarantees. */
  await page.waitForFunction(() => document.querySelector('#nRev')?.textContent === '3', null, { timeout: 15_000 });
  return { context, page, calls, errors };
}

/** Switch screen through the real tab button, the way a person does. */

/**
 * Open "Where redbot looks".
 *
 * Sources, the add-a-source form and the Collect button moved into a dialog: choosing where redbot
 * looks is done once and revisited rarely, while READING what it collected is the daily job, and
 * the panel took a third of the Threads screen permanently.
 *
 * Idempotent, so a test can call it without knowing whether an earlier step already opened it.
 */
async function openSources(page) {
  if (await page.isHidden('#dialog')) {
    await page.locator('#v-discovery button', { hasText: 'Where redbot looks' }).first().click();
    await page.waitForSelector('#dialog:not([hidden])', { timeout: 5000 });
  }
}

/** Open "Add an account", which moved into a dialog for the same reason. */
async function openAddAccount(page) {
  if (await page.isHidden('#dialog')) {
    await page.locator('#v-accounts button', { hasText: 'Add an account' }).first().click();
    await page.waitForSelector('#dialog:not([hidden])', { timeout: 5000 });
  }
}


/** Open the walkthrough at a section, the way the ? button does. */
async function guideSection(page) {
  /* Through the ? button, the way a person opens it — the page's own functions are not reachable
     from page.evaluate here. Every section is in the DOM once it is open, so a text assertion does
     not need the section to be the highlighted one. */
  if (await page.isHidden('#guide')) {
    await page.click('#help');
    await page.waitForSelector('#guide:not([hidden])', { timeout: 5000 });
  }
}

/** Open Settings and expand the "Run it on its own" fold, where the loop now lives. */
async function openLoop(page) {
  await tab(page, 'setup');
  const fold = page.locator('#v-setup details.fold').filter({ hasText: 'Run it on its own' }).first();
  if (!(await fold.evaluate((n) => n.open))) await fold.locator('summary').click();
  await fold.locator('text=Start the loop, text=Stop the loop').first().waitFor({ timeout: 5000 }).catch(() => {});
}

async function tab(page, v) {
  /**
   * Setup is no longer a tab. It is the Settings panel behind the gear, so "go to setup" is now a
   * different gesture — and it is routed here rather than fixed at each call site, because every
   * caller means the same thing by it: put that screen in front of me.
   *
   * The wait is on the PANEL, not on `#v-setup`: the section lives inside the panel and is no
   * longer `hidden` itself, so waiting on it would pass before the panel had opened.
   */
  if (v === 'setup') {
    await page.click('#settingsBtn');
    await page.waitForSelector('#settings:not([hidden])', { timeout: 5000 });
    /* The eight-step wizard is folded now — it is a first-run surface, and after setup it is a
       wall of ticks between you and everything else in Settings. Opened here so the tests that
       drive its steps keep meaning what they meant. */
    const wiz = page.locator('#v-setup details.fold').filter({ hasText: 'Setup' }).first();
    if (await wiz.count() && !(await wiz.evaluate((n) => n.open))) {
      await wiz.locator('summary').first().click();
    }
    return;
  }
  /**
   * Log is not a tab either. It is a button inside Settings — it is where you go when something
   * has gone wrong, not five times a day, and a permanent tab cost every other tab a share of a
   * row that is now divided equally.
   *
   * Routed here rather than at nine call sites, because every one of them means the same thing:
   * put that screen in front of me. The button closes the panel itself, so the wait is on the
   * screen, exactly as it is for a real tab.
   */
  if (v === 'logs') {
    await page.click('#settingsBtn');
    await page.waitForSelector('#settings:not([hidden])', { timeout: 5000 });
    /* The Run log section folds now, so its button is present but not visible until the
       disclosure is open. Clicking the summary first is what a person does. */
    const fold = page.locator('#v-setup details.fold').filter({ hasText: 'Run log' }).first();
    if (!(await fold.evaluate((n) => n.open))) await fold.locator('summary').click();
    await page.locator('#v-setup button', { hasText: 'Open the run log' }).first().click();
    await page.waitForFunction(() => !document.querySelector('#v-logs')?.hidden,
                               null, { timeout: 5000 });
    return;
  }
  /**
   * 4.0.0: the HUD is the only page and the tab strip is hidden (`#steps` display:none). The
   * other screens still exist — a card's Review / Threads buttons drill into them and the logo
   * returns to the HUD. The hidden tab buttons keep their handlers (they call the same `go(v)`
   * router those drill-down buttons call, and `go` itself is private to the page's IIFE), so the
   * hidden tab is clicked through the DOM. A Playwright click would time out on visibility; the
   * real click is used only if a build shows the strip again.
   */
  const step = page.locator(`.step[data-v="${v}"]`);
  if (await step.isVisible()) await step.click();
  else await step.evaluate((n) => n.click());
  await page.waitForFunction((k) => !document.querySelector('#v-' + k)?.hidden, v, { timeout: 5000 });
}

/**
 * Open a Setup wizard step by its title, the way a person does.
 *
 * The wizard collapses finished steps and opens only the current one, so a control can be present
 * and correct while being hidden — which is exactly how it should behave, and exactly what makes a
 * test that assumes a step is open fragile. Two tests below drive controls inside "Sign in to the
 * model"; without this they passed only because that step happened to be the first unfinished one,
 * and inserting any step before it would have broken them for no real reason.
 *
 * Idempotent: a step that is already open is left alone.
 */
async function openStep(page, title) {
  const head = page.locator('#v-setup .wiz-h').filter({ hasText: title }).first();
  await head.waitFor({ state: 'visible', timeout: 20000 });
  /* The setup view re-renders on every pulse poll, and under test-runner load a tab's first
     render can be CPU-starved past a tight deadline. Poll click-until-open instead of a single
     click + single wait, tolerant of a header detached by a concurrent re-render. */
  const expanded = () => page.evaluate((t) => {
    const h = [...document.querySelectorAll('#v-setup .wiz-h')].find((x) => x.textContent.includes(t));
    return !!h && h.getAttribute('aria-expanded') === 'true';
  }, title);
  const t0 = Date.now();
  while (!(await expanded())) {
    if (Date.now() - t0 > 20000) throw new Error(`setup step "${title}" never opened`);
    try {
      if ((await head.getAttribute('aria-expanded')) !== 'true') await head.click({ timeout: 2000 });
    } catch { /* header detached by a concurrent re-render; retry */ }
    await new Promise((r) => setTimeout(r, 120));
  }
}

const shot = (page, name) => page.screenshot({ path: join(SHOTS, name + '.png') });

/** Did a click reach this endpoint at all? */
const hit = (calls, path) => calls.filter((c) => c.path === path);

/**
 * Poll a condition evaluated in NODE, not in the page.
 *
 * `calls` lives in this process, so `page.waitForFunction` cannot see it — and
 * `waitForFunction(() => true)` resolves on the first tick, which is no wait at all. Several
 * assertions below check what a click ASKED THE SERVER TO DO, and those requests land over
 * the following few hundred milliseconds.
 */
async function until(fn, label, ms = 10_000) {
  const t0 = Date.now();
  for (;;) {
    if (await fn()) return;
    if (Date.now() - t0 > ms) throw new Error(`timed out after ${ms}ms waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 40));
  }
}

/** Wait until at least `n` requests have reached `path`. */
const untilHit = (calls, path, n = 1, ms) =>
  until(() => hit(calls, path).length >= n, `${n} request(s) to ${path}`, ms);

/* ================================================================== *
 * The shell: badges, banner, health, theme, guide, routing
 * ================================================================== */

test('the bar reports every screen\'s count, and the banner says nothing has been sent', async () => {
  const { context, page, errors } = await open();
  try {
    /* Today's badge counts outstanding ACTIONS, not accounts: 2 accounts, one karma-checked
       2 days ago (>= 7d not due) — the arithmetic lives in load(). Asserted as "a number",
       because pinning the formula here would make this test a copy of the implementation. */
    assert.match(await page.textContent('#nTod'), /^\d+$/);
    assert.equal(await page.textContent('#nRev'), '3', 'three pending, the ignored one excluded');
    assert.equal(await page.textContent('#nDisc'), '16');
    assert.equal(await page.textContent('#nAcc'), '2');
    /* The number is still written (this read), but a zero count shows no pill. */
    assert.equal(await page.textContent('#nOut'), '0');
    /* 4.0.0 hides the whole strip, so visibility says nothing about the badge; the badge's own
       `hidden` flag (set by badge() in index.html) is the mechanism, and it is what is pinned. */
    assert.ok(await page.$eval('#nOut', (n) => n.hidden), 'a zero count must not wear a badge');
    assert.ok(!(await page.$eval('#nAcc', (n) => n.hidden)), 'a real count must');

    const banner = await page.textContent('#banner');
    assert.match(banner, /Nothing has been sent yet/i,
      'published === 0 must read as "nothing sent", never as a zero that looks measured');

    await shot(page, '00-shell-dark');
    assert.deepEqual(errors, [], 'the shell must render with a clean console');
  } finally { await context.close(); }
});

/**
 * Everything above the active screen — the bar, and whatever strip carries the headline
 * figures. Walks the live children rather than cloning, because innerText on a DETACHED node
 * falls back to textContent and drags in the whole <script> body.
 */
const chromeText = (page) => page.evaluate(() =>
  [...document.body.children]
    .filter((n) => n.tagName !== 'SECTION' && n.tagName !== 'SCRIPT'
                   && !['guide', 'settings', 'scrim', 'toast'].includes(n.id))
    .map((n) => n.innerText || '')
    .join(' ')
    .replace(/\s+/g, ' ')
    .toLowerCase());

test('the HUD is the one page: every account on it, the tab strip hidden, and the logo the way home', async () => {
  /**
   * 4.0.0 REPLACED THE TAB STRIP WITH THE HUD, AND THIS TEST NOW PINS WHAT REPLACED IT.
   *
   * The headline figures used to be badges on the tabs. The tabs are hidden now (`#steps`
   * display:none) and the HUD — one card per account with its karma, limits and buttons — is
   * the page the app opens on. The contract underneath survives: the state of the fleet is
   * readable without choosing a screen, a card's Review button takes you to that account's
   * work, and there is one obvious way back (the logo).
   */
  const { context, page, errors } = await open();
  try {
    assert.ok(await page.isVisible('#v-hud'), 'the app must open on the HUD');
    assert.ok(await page.isHidden('#steps'), 'the tab strip is hidden in the HUD build');

    const hudTxt = await page.textContent('#v-hud');
    for (const handle of ['docs-architect']) {
      assert.match(hudTxt, new RegExp(handle), `the HUD must list ${handle}; got: ${hudTxt}`);
    }
    assert.match(hudTxt, /212/, 'a measured account shows its karma on the HUD');

    /* The version still sits beside the name, from the SERVER, not a page constant. */
    const txt = await chromeText(page);
    assert.match(txt, /v9\.9\.9/, `the running version must be shown in the chrome; got: ${txt}`);

    /* A card's Review button is the drill-down; the logo is the way back. */
    await page.locator('#v-hud button', { hasText: /^Review$/ }).first().click();
    await page.waitForFunction(() => !document.querySelector('#v-review')?.hidden, null, { timeout: 5000 });
    assert.ok(await page.isHidden('#v-hud'), 'Review must replace the HUD, not stack under it');
    await page.click('#homeBtn');
    await page.waitForFunction(() => !document.querySelector('#v-hud')?.hidden, null, { timeout: 5000 });
    assert.ok(await page.isHidden('#v-review'), 'the logo must lead back to the HUD');
    assert.deepEqual(errors, [], 'the HUD round trip must not throw');
  } finally { await context.close(); }
});

test('the health chip shows the problem the pulse reports, and names it on click', async () => {
  const { context, page } = await open();
  try {
    await page.waitForFunction(() => /problem/.test(document.querySelector('#pulseChip')?.textContent || ''),
                               null, { timeout: 8000 });
    const chip = await page.textContent('#pulseChip');
    assert.match(chip, /1 problem/, 'one problem in the fixture must surface in the bar');
    const title = await page.getAttribute('#pulseChip', 'title');
    assert.match(title, /browser folder is missing/, 'the chip must carry the reason, not just a count');

    /* Clicking names the problems in a toast that holds ~5s — one line per account is a real
       read, and the 1.9s default vanished mid-sentence. Still up at 3s, gone by ~6s. */
    await page.click('#pulseChip');
    await page.waitForFunction(() => /browser folder is missing/.test(document.querySelector('#toast')?.textContent || ''),
                               null, { timeout: 5000 });
    await page.waitForTimeout(3000);
    assert.ok(await page.evaluate(() => document.querySelector('#toast').classList.contains('show')),
      'the problems toast must still be readable at 3s');
    await page.waitForFunction(() => !document.querySelector('#toast').classList.contains('show'),
                               null, { timeout: 4000 });
  } finally { await context.close(); }
});

test('the update button wears a dot once a newer release is known', async () => {
  const { context, page } = await open();
  try {
    /* The suite's server points its update check at a repository that cannot exist, so at
       boot nothing newer is known and the dot must be absent. */
    assert.ok(await page.isHidden('#updateBtn .dot'), 'no dot before anything newer is known');

    /* Page routes outrank the context fixture: the next check finds a newer release. */
    await page.route('**/api/update*', (route) => route.fulfill({
      status: 200, contentType: 'application/json; charset=utf-8',
      body: JSON.stringify({
        ok: true, newer: true, current: '9.9.9', latest: '10.0.0',
        release: { tag: 'v10.0.0', url: 'https://example.invalid/rel', prerelease: false, download: null }
      })
    }));
    await page.click('#updateBtn');
    await page.waitForSelector('#updateBtn .dot', { state: 'visible', timeout: 5000 });

    /* Dismissing the BAR must not dismiss the FACT: the dot stays. */
    await page.click('#updateBar .updx');
    assert.ok(await page.isHidden('#updateBar'), 'the bar can be waved away');
    assert.ok(await page.isVisible('#updateBtn .dot'), 'the dot must survive the dismissal');
  } finally { await context.close(); }
});

test('F5 is the app\'s own refresh, not a page navigation', async () => {
  const { context, page } = await open();
  try {
    /* A window flag survives an in-place repaint and dies with a real navigation — so the
       toast proves the refresh RAN and the flag proves the page was not torn down. */
    await page.evaluate(() => { window.__noReload = 1; });
    await page.keyboard.press('F5');
    await page.waitForFunction(() => /Refreshed/.test(document.querySelector('#toast')?.textContent || ''),
                               null, { timeout: 5000 });
    assert.equal(await page.evaluate(() => window.__noReload), 1,
      'bare F5 must repaint in place, never navigate');
  } finally { await context.close(); }
});

test('the theme toggle flips the document theme both ways', async () => {
  const { context, page } = await open();
  try {
    /* CHANGED INTENT (2026-08-02): the toggle moved from the bar to the head of the Settings
       panel — flipping the look is configuration, not part of any day's work — so the flow
       is now open-Settings-then-press. Same id, same handler. */
    await page.click('#settingsBtn');
    await page.waitForSelector('#settings:not([hidden])', { timeout: 5000 });
    await page.click('#theme');
    const a = await page.getAttribute('html', 'data-theme');
    assert.ok(a === 'light' || a === 'dark', `expected a theme, got ${a}`);
    await page.click('#theme');
    const b = await page.getAttribute('html', 'data-theme');
    assert.notEqual(b, a, 'a second press must flip it back');
  } finally { await context.close(); }
});

/**
 * The guide never opens itself — not even on a first visit.
 *
 * This assertion is the REVERSE of the one it replaces, and the reversal is the point. The
 * walkthrough used to open on a first visit, which in a desktop app means every reinstall and
 * every freshly handed-over machine begins with a full-screen overlay in front of the screen the
 * person opened the app to look at. `seenGuide: false` is left in deliberately: it is the exact
 * condition that used to trigger it, so this test fails the moment the behaviour comes back.
 */
test('the guide never opens unasked, not even on a first visit', async () => {
  const first = await open({ seenGuide: false });
  try {
    /* Given time to do the wrong thing rather than checked instantly — an overlay that appears
       after the first render would otherwise pass. */
    await first.page.waitForTimeout(2500);
    assert.ok(await first.page.isHidden('#guide'), 'the walkthrough opened by itself');
    await shot(first.page, '01-no-guide-on-first-visit');
  } finally { await first.context.close(); }

  const again = await open({ seenGuide: true });
  try {
    assert.ok(await again.page.isHidden('#guide'), 'it must not reopen unasked');
  } finally { await again.context.close(); }
});

test('the guide answers ? and Escape, and reports the fact-checker\'s real record', async () => {
  const { context, page } = await open();
  try {
    await page.keyboard.press('?');
    await page.waitForSelector('#guide:not([hidden])', { timeout: 5000 });

    /* The figures in the guide are read from state, so the explanation cannot drift from
       the evidence. Fixture: 4 runs over 3 drafts, 1 certified. */
    const stat = await page.textContent('#g-argus');
    assert.match(stat, /4/, 'the guide must report the real run count');
    assert.match(stat, /3 different replies/, 'and how many drafts those runs covered');

    /* state:'hidden' is load-bearing — waitForSelector defaults to waiting for VISIBLE, so
       '#guide[hidden]' would wait for a hidden element to become visible and always time out. */
    await page.keyboard.press('Escape');
    await page.waitForSelector('#guide', { state: 'hidden', timeout: 5000 });
  } finally { await context.close(); }
});

test('every screen is reachable and renders its own heading', async () => {
  const { context, page, errors } = await open();
  try {
    for (const [v, expect] of [
      ['today', /Growing the accounts/i],
      ['accounts', /Accounts/i],
      ['discovery', /Threads redbot found/i],
      ['outcomes', /What happened after sending/i],
      ['logs', /command has run|probe-karma/i],
      ['review', /what they asked/i]
    ]) {
      await tab(page, v);
      const txt = await page.textContent(`#v-${v}`);
      assert.match(txt, expect, `screen "${v}" did not render its own content`);
    }
    assert.deepEqual(errors, [], 'navigating every screen must not throw');
  } finally { await context.close(); }
});

/* ================================================================== *
 * Review — the screen with the most to lose
 * ================================================================== */

test('the summary tab rolls up fleet karma', async () => {
  const { context, page, errors } = await open();
  try {
    await tab(page, 'summary');
    const txt = await page.textContent('#v-summary');
    assert.match(txt, /Fleet net karma/i, 'the summary names the fleet net');
    assert.match(txt, /213/, 'net karma = 212 + 1 across the two fixture accounts');
    assert.match(txt, /docs-architect/, 'the roll-up lists accounts');
    assert.deepEqual(errors, [], 'the summary must render with a clean console');
  } finally { await context.close(); }
});

test('the queue hides ignored replies behind a toggle that says how many', async () => {
  const { context, page } = await open();
  try {
    await tab(page, 'review');
    const list = await page.textContent('#stackList');
    assert.ok(!list.includes('Which page builder'), 'an ignored reply must leave the queue');
    assert.match(list, /show 1 ignored/i, 'and the toggle must say how many are hidden');

    await page.click('text=show 1 ignored');
    await page.waitForFunction(
      () => document.querySelector('#stackList')?.textContent.includes('Which page builder'),
      null, { timeout: 5000 });
    assert.match(await page.textContent('#stackList'), /hide 1 ignored/i,
      'the toggle must offer the way back');
  } finally { await context.close(); }
});

test('Review puts the verdict before the reply, and shows the asker\'s own words', async () => {
  const { context, page, errors } = await open();
  try {
    await tab(page, 'review');
    const body = await page.textContent('#split');

    /* Their side: the question, its metadata, and the comments already on the thread. */
    assert.match(body, /Every time I import our staging database/, 'the thread body must be shown');
    assert.match(body, /r\/Wordpress/, 'with where it came from');
    assert.match(body, /11 comments/);
    assert.match(body, /Host will not let me touch my\.cnf/, 'and the replies already on it');
    assert.match(body, /the asker/, 'a comment by the original poster must be marked as theirs');

    /* Our side: plain English, not the engine's vocabulary. */
    assert.match(body, /Do not send/, 'REJECT must render as plain English');
    assert.ok(!/REJECT/.test(body), 'the engine\'s own word must not reach the screen');
    assert.match(body, /6 separate statements/);
    assert.match(body, /1 shown to be wrong/);

    /* The findings, grouped and truncated to the first whole sentence. */
    assert.match(body, /Proven wrong/, 'the rule must be named in words');
    assert.match(body, /The default is 16M on the 5\.7 line/, 'lead with the first whole sentence');
    assert.match(body, /the technical detail/, 'the rest stays one click away');

    /* Verdict must precede the reply in document order — the whole thesis of this screen.
       Lower-cased first: the section labels are text-transform:uppercase, so innerText
       returns "THE REPLY ITSELF" and an exact match silently finds nothing. */
    const order = await page.evaluate(() => {
      const t = document.querySelector('#split').innerText.toLowerCase();
      return { verdict: t.indexOf('do not send'), reply: t.indexOf('the reply itself') };
    });
    assert.ok(order.verdict > -1 && order.reply > -1, 'both must be present');
    assert.ok(order.verdict < order.reply,
      'the verdict must come BEFORE the reply — reading the reply first makes you judge how it sounds');

    /* The reply itself, and the three gates. */
    assert.match(body, /split the dump so no single statement is oversized/, 'the reply text must be shown');
    assert.match(body, /does not mention our company anywhere/);
    assert.match(body, /fact-check: do not send/);

    await shot(page, '02-review-reject');
    assert.deepEqual(errors, [], 'Review must render with a clean console');
  } finally { await context.close(); }
});

test('a reply checked twice reports the spread instead of one number', async () => {
  const { context, page } = await open();
  try {
    await tab(page, 'review');
    const body = await page.textContent('#split');
    assert.match(body, /checked 2 times/, 'a repeated check must be disclosed');
    assert.match(body, /6, 9/, 'and the differing claim counts named');
  } finally { await context.close(); }
});

test('the other two verdicts render in plain English too', async () => {
  const { context, page } = await open();
  try {
    await tab(page, 'review');

    await page.click('text=Checkout intermittently 502s under load');
    await page.waitForFunction(() => /Needs a look/.test(document.querySelector('#split')?.textContent || ''),
                               null, { timeout: 5000 });
    const esc = await page.textContent('#split');
    assert.match(esc, /Needs a look/, 'ESCALATE');
    assert.match(esc, /1 thing\(s\) flagged by the safety check/, 'a lint issue must be reported honestly');
    await shot(page, '03-review-escalate');

    await page.click('text=Why does wp_options keep growing?');
    await page.waitForFunction(() => /Holds up/.test(document.querySelector('#split')?.textContent || ''),
                               null, { timeout: 5000 });
    const ok = await page.textContent('#split');
    assert.match(ok, /Holds up/, 'CERTIFIED');
    assert.match(ok, /You still decide/, 'and it must not read as permission');
    await shot(page, '04-review-certified');
  } finally { await context.close(); }
});

test('the workflow marks post the draft id and the status they claim', async () => {
  const { context, page, calls } = await open();
  try {
    await tab(page, 'review');
    await page.click('text=Mark as read');
    await untilHit(calls, '/api/status');
    const posts = hit(calls, '/api/status');
    assert.ok(posts.length >= 1, 'marking must reach /api/status');
    assert.equal(posts[0].body.draftId, 'draft-reject-1');
    assert.equal(posts[0].body.status, 'read');
  } finally { await context.close(); }
});

test('Fact-check it runs the check for THIS draft, with the override', async () => {
  const { context, page, calls } = await open();
  try {
    await tab(page, 'review');
    await page.click('text=Check it again');
    await until(() => hit(calls, '/api/run').some((c) => c.body.key === 'check'), 'the check to run');
    const runs = hit(calls, '/api/run').filter((c) => c.body.key === 'check');
    assert.ok(runs.length >= 1, 'the button must reach /api/run with key=check');
    assert.equal(runs[0].body.draftId, 'draft-reject-1', 'and name the draft on screen');
    assert.equal(runs[0].body.override, true);
  } finally { await context.close(); }
});

/* ---------------------------------------------------------------------------
 * The one-click Send, added 2026-10-05 on explicit instruction.
 *
 * It exists so the OPERATOR'S manual send is never blocked while the unattended loop stays
 * gated, and it gets there by performing both halves of the overrule handshake itself
 * (src/commands/reply.ts:311 refuses an approval that has not acknowledged the advisories found
 * after it, and prints their names for a console to send back in `overrule`).
 *
 * That is a safety property being spent deliberately, so it is pinned: the gates must be NAMED
 * in the second call and in the reason, or the audit trail cannot say what was published over.
 * ------------------------------------------------------------------------- */

test('one-click Send carries the override, and names every gate it crossed', async () => {
  const { context, page, calls } = await open();
  try {
    /* First call refuses with advisories — what the server really does when gates object after
       the approval. Second call, carrying `overrule`, succeeds. Added BEFORE open()'s own route
       so it wins, per the note on that handler. */
    let seen = 0;
    await page.route('**/api/publish', async (route) => {
      const body = JSON.parse(route.request().postData() || '{}');
      calls.push({ path: '/api/publish', body });
      seen++;
      const refuse = seen === 1;
      return route.fulfill({
        status: 200, contentType: 'application/json; charset=utf-8',
        body: JSON.stringify(refuse
          ? { ok: false, error: 'gates objected', advisories: ['health', 'warming:pace'], output: 'refused' }
          : { ok: true, code: 0, recorded: true, output: 'published' })
      });
    });

    await tab(page, 'review');
    /* Exact text: 'Send' as a substring also matches the guarded 'Send it…' beside it. */
    /* Exact text: 'Send' as a substring also matches the guarded 'Send it…' beside it. */
    await page.click('button:text-is("Send")');
    await untilHit(calls, '/api/publish');
    await page.waitForFunction(() => true);
    /* Two calls, not one: the retry is the whole point. */
    await page.waitForTimeout(1200);

    const pub = hit(calls, '/api/publish');
    assert.equal(pub.length, 2, 'one click must make the first call AND the overruling retry');

    assert.equal(pub[0].body.confirm, 'SEND');
    assert.equal(pub[0].body.overrule, undefined,
      'the first call must NOT pre-override — the gates are not known until it is refused');

    assert.deepEqual(pub[1].body.overrule, ['health', 'warming:pace'],
      'the retry must carry exactly the gates the server named, and no others');
    assert.equal(pub[1].body.confirm, 'SEND');
    assert.match(pub[1].body.reason, /operator overruled: health, warming:pace/,
      'the reason is the audit trail — it must name every gate crossed');
  } finally { await context.close(); }
});

test('sending needs the typed word, and refuses without it', async () => {
  const { context, page, calls } = await open();
  try {
    await tab(page, 'review');
    await page.click('text=Send it…');
    await page.waitForSelector('input[placeholder="SEND"]', { timeout: 5000 });

    /* The refusal path first: an empty box must not publish. A fixed pause, not a poll —
       the assertion is that nothing happens, so there is no event to wait for. */
    await page.click('text=Confirm and send');
    await page.waitForTimeout(800);
    assert.equal(hit(calls, '/api/publish').length, 0,
      'an unconfirmed send must never reach /api/publish');

    /* A REJECT verdict must warn before it obeys. */
    const panel = await page.textContent('#split');
    assert.match(panel, /The fact-check says do not send this one/i);

    await page.fill('input[placeholder="SEND"]', 'SEND');
    await page.fill('input[placeholder="why you are sending it"]', 'checked by hand');
    await page.click('text=Confirm and send');
    await untilHit(calls, '/api/publish');

    const pub = hit(calls, '/api/publish');
    assert.equal(pub.length, 1, 'the confirmed send must reach /api/publish exactly once');
    assert.equal(pub[0].body.draftId, 'draft-reject-1');
    assert.equal(pub[0].body.confirm, 'SEND');
    assert.equal(pub[0].body.reason, 'checked by hand', 'the reason must be carried, not dropped');
    await shot(page, '05-review-send');
  } finally { await context.close(); }
});

/* ================================================================== *
 * Threads
 * ================================================================== */

test('Threads counts its funnel and finds each source\'s threads whatever the casing', async () => {
  const { context, page, errors } = await open();
  try {
    await tab(page, 'discovery');
    const txt = await page.textContent('#v-discovery');
    assert.match(txt, /48 collected/);
    assert.match(txt, /16 looked at/);
    assert.match(txt, /9 worth answering/);

    /* The per-source counts moved with the sources themselves, into "Where redbot looks" —
       choosing where to look is done once, reading what came back is the daily job. The defect
       below is about the source list, so that is where it is now asserted. */
    await openSources(page);
    const srcTxt = await page.textContent('#dialogBody');

    /* The pinned defect: a source added as "wordpress" is stored by Reddit as "Wordpress",
       and an exact-key lookup reported "0 on file" above the very threads it had collected. */
    assert.match(srcTxt, /16 on file/, 'r/wordpress must find its 16 threads despite the casing');
    assert.match(srcTxt, /9 on file/, 'and r/woocommerce its 9');
    assert.ok(!/0 on file/.test(srcTxt), 'no configured source may report zero while holding threads');

    assert.match(txt, /Site dies on import/, 'the assessment table must list its rows');
    assert.match(txt, /answer it/);
    assert.match(txt, /leave it/);
    await shot(page, '06-threads');
    assert.deepEqual(errors, [], 'Threads must render with a clean console');
  } finally { await context.close(); }
});

test('a source can be added, and the collect button runs every switched-on source then scores', async () => {
  const { context, page, calls } = await open();
  try {
    await tab(page, 'discovery');
    await openSources(page);
    await page.fill('input[aria-label="Subreddit name or search phrase"]', 'Wordpress_Help');
    await openSources(page);
    await page.click('text=Add it');
    await untilHit(calls, '/api/sources/add');
    const added = hit(calls, '/api/sources/add');
    assert.equal(added.length, 1, 'Add it must reach /api/sources/add');
    assert.equal(added[0].body.value, 'Wordpress_Help');

    /* Two subreddits and one search are switched on in the fixture; crm is off.
       Collecting is a CHAIN — read, read, search, then score — so the wait is for the last
       link. Asserting after the first would pass against a button that stopped early, which
       is precisely the regression worth catching. */
    await openSources(page);
    await page.click('text=/Collect from \\d+ sources?/');
    await until(() => hit(calls, '/api/run').some((c) => c.body.key === 'score'),
                'the collect chain to reach scoring');

    const runs = hit(calls, '/api/run');
    const reads = runs.filter((c) => c.body.key === 'find-threads').map((c) => c.body.subreddit);
    const searches = runs.filter((c) => c.body.key === 'find-search').map((c) => c.body.query);
    const scored = runs.filter((c) => c.body.key === 'score');

    assert.deepEqual(reads, ['wordpress', 'woocommerce'], 'only switched-on subreddits are read');
    assert.ok(!reads.includes('crm'), 'a source switched off must not be collected');
    assert.deepEqual(searches, ['mysql server has gone away wordpress']);
    assert.equal(scored.length, 1, 'scoring must run once, after the collecting');

    /**
     * Every browser-driving call must NAME the account it runs as.
     *
     * These calls carried no account at all, so the child fell through to config.browser's
     * default debug port — 9222, which on the machine this was found on was answered by
     * Lenovo Vantage's Edge. Collection drove THAT browser and reported "0 post links" as
     * though Reddit had served nothing. The server refuses the omission now; this asserts the
     * console does not rely on being refused.
     */
    const drives = runs.filter((c) => c.body.key === 'find-threads' || c.body.key === 'find-search');
    assert.ok(drives.length > 0, 'precondition: the chain made browser-driving calls');
    for (const c of drives) {
      assert.equal(c.body.account, 'docs-architect',
                   `${c.body.key} must carry the account, defaulting to the first configured one`);
    }
  } finally { await context.close(); }
});

test('collecting runs as the account picked, not a hidden default', async () => {
  const { context, page, calls } = await open();
  try {
    await tab(page, 'discovery');
    /* The picker is the only thing that decides whose Chrome gets driven, so a change to it
       must reach the wire. Asserted on the request, not on the selected option. */
    await openSources(page);
    await page.selectOption('select[aria-label="Which account collects"]', 'sgen-support');
    await openSources(page);
    await page.click('text=/Collect from \\d+ sources?/');
    await until(() => hit(calls, '/api/run').some((c) => c.body.key === 'score'),
                'the collect chain to reach scoring');

    const drives = hit(calls, '/api/run')
      .filter((c) => c.body.key === 'find-threads' || c.body.key === 'find-search');
    assert.ok(drives.length > 0, 'precondition: the chain made browser-driving calls');
    for (const c of drives) {
      assert.equal(c.body.account, 'sgen-support', 'the picked account must be the one sent');
    }
  } finally { await context.close(); }
});

test('an account card opens an editor, and saving sends only the descriptive fields', async () => {
  const { context, page, calls, errors } = await open();
  try {
    await tab(page, 'accounts');

    // Closed until asked for — the card is a read-out first, a form second.
    assert.equal(await page.locator('input[aria-label="Role for docs-architect"]').count(), 0,
                 'the editor must not be open before Edit is pressed');

    await page.click('button[aria-label="Edit docs-architect"]');
    await page.waitForSelector('input[aria-label="Role for docs-architect"]', { timeout: 5000 });

    /* Pre-filled from the record: an editor that opens blank invites someone to wipe a field
       they only meant to leave alone. */
    assert.equal(await page.inputValue('input[aria-label="Role for docs-architect"]'), 'docs engineer');
    assert.equal(await page.inputValue('input[aria-label="Subreddits for docs-architect"]'),
                 'WordPress, Wordpress_Help');
    assert.equal(await page.inputValue('input[aria-label="Quiet hours for docs-architect"]'), '23-7');

    // The two that must NOT be editable here.
    assert.equal(await page.locator('input[aria-label="Sign-in folder for docs-architect"]').count(), 0);
    assert.equal(await page.locator('input[aria-label="Daily ceiling for docs-architect"]').count(), 1);

    await page.fill('input[aria-label="Role for docs-architect"]', 'docs lead');
    await page.fill('input[aria-label="Subreddits for docs-architect"]', 'woocommerce, WordPress');
    await page.fill('input[aria-label="Daily ceiling for docs-architect"]', '3');
    await page.click('text=Save changes');
    await untilHit(calls, '/api/account/update');

    const sent = hit(calls, '/api/account/update')[0].body;
    assert.equal(sent.handle, 'docs-architect', 'the edit must name the account it belongs to');
    assert.equal(sent.role, 'docs lead');
    assert.deepEqual(sent.subreddits, ['woocommerce', 'WordPress'], 'a comma list becomes a real list');
    assert.equal(sent.dailyCeiling, 3, 'a ceiling is sent as a number, not a string');
    assert.deepEqual(sent.quietHours, [23, 7]);
    /* Never sent, so a bug in the server's allow-list could not be reached from here anyway. */
    assert.ok(!('debugPort' in sent), 'the debug port must not be sent from the browser');
    assert.ok(!('profileDir' in sent), 'the profile folder must not be sent from the browser');
    assert.ok(!('karma' in sent), 'a measured fact is not an editable field');

    assert.deepEqual(errors, [], 'editing must run with a clean console');
  } finally { await context.close(); }
});

test('the editor says where the un-editable fields are changed instead', async () => {
  const { context, page } = await open();
  try {
    await tab(page, 'accounts');
    await page.click('button[aria-label="Edit docs-architect"]');
    await page.waitForSelector('input[aria-label="Role for docs-architect"]', { timeout: 5000 });
    const txt = await page.textContent('#v-accounts');
    /* Leaving them out silently reads as "these cannot be changed at all", which is false. */
    assert.match(txt, /not editable here/i, 'the omission must be explained');
    assert.match(txt, /accounts\.json/, 'and it must say where they ARE changed');
    assert.match(txt, /signed out/i, 'and why it is not a button');
  } finally { await context.close(); }
});

test('Cancel closes the editor without sending anything', async () => {
  const { context, page, calls } = await open();
  try {
    await tab(page, 'accounts');
    await page.click('button[aria-label="Edit docs-architect"]');
    await page.waitForSelector('input[aria-label="Role for docs-architect"]', { timeout: 5000 });
    await page.fill('input[aria-label="Role for docs-architect"]', 'discarded');
    await page.click('text=Cancel');
    await page.waitForFunction(
      () => !document.querySelector('input[aria-label="Role for docs-architect"]'), null, { timeout: 5000 });
    assert.equal(hit(calls, '/api/account/update').length, 0, 'Cancel must not save');
  } finally { await context.close(); }
});

test('no screen offers a Chrome-profile picker, because none of them drive one', async () => {
  const { context, page, errors } = await open();
  try {
    await tab(page, 'accounts');

    /* The wizard had one for a while. It recorded an answer that nothing ever read: redbot
       attaches to its OWN Chrome on debugPort with --user-data-dir=profileDir, and no code
       path consults the everyday-profile answer. A control that changes nothing reads as one
       that does — it invites "so is my real login being used?", and the answer was always no. */
    assert.equal(await page.locator('select[aria-label*="Chrome profile"]').count(), 0,
                 'the wizard must not offer a picker that drives nothing');

    await page.click('button[aria-label="Edit docs-architect"]');
    await page.waitForSelector('input[aria-label="Role for docs-architect"]', { timeout: 5000 });
    assert.equal(await page.locator('select[aria-label*="Chrome profile"]').count(), 0,
                 'and neither must the editor');

    /* What DOES decide the browser is still stated on the card, and still not editable. */
    const txt = await page.textContent('#v-accounts');
    assert.match(txt, /Sign-in folder/, 'the folder that is actually driven stays visible');
    assert.match(txt, /not editable here/i);

    assert.deepEqual(errors, [], 'the accounts screen must render clean without it');
    await shot(page, 'accounts-editor-no-chrome-picker');
  } finally { await context.close(); }
});

/**
 * A folder that exists is not a folder anybody is signed in to.
 *
 * redbot now CREATES the Chrome profile folder when it allocates the name, which fixed a pulled
 * account reporting `Sign-in folder chrome-profile-c missing` — but it also broke the old reading
 * of "exists". A directory made a second ago holds no Reddit session, and `src/push/accounts.ts`
 * warns in as many words against anything that "looks ready and cannot post". Both fixture accounts
 * have `profileExists: true`; only one has ever been used, and the screen must not call them the
 * same thing.
 */
test('the accounts screen separates a signed-in profile from an empty folder', async () => {
  /**
   * Its OWN state, rather than a change to the shared fixture.
   *
   * The first version of this flipped `sgen-support` to the `empty` state in ui-fixture.mjs, which
   * silently stole the only account covering "a profile folder that is not on disk must be
   * flagged" — that assertion went from meaningful to unsatisfiable and the suite failed. One
   * fixture account cannot demonstrate two mutually exclusive states, so this test brings its own.
   */
  const state = makeState(NOW);
  state.accounts = state.accounts.map((a) => (a.handle === 'sgen-support'
    ? { ...a, profileExists: true, profileState: 'empty' }
    : a));

  const { context, page, errors } = await open({ state });
  try {
    await tab(page, 'accounts');
    const txt = await page.textContent('#v-accounts');

    /**
     * THE WORDING CHANGED, AND THE REASON IS THE POINT OF THIS TEST.
     *
     * `used` was rendered as "signed-in profile", which was a fair inference while only a person
     * ever opened the browser. Boot opening every account's Chrome ended that: Chrome writes
     * `Local State` and `Default` the moment it starts, so a folder nobody has logged into is
     * `used` after the first launch. Measured — chrome-profile-a held Local State, Default and
     * Crashpad while the window sat on reddit.com/login, and the card claimed a session.
     *
     * The disk cannot answer "is this signed in"; only the running browser can. So the label now
     * says what the disk proves. These assertions pin the honest wording — and the negative one
     * below is the load-bearing half: `used` must never again claim a session.
     */
    assert.match(txt, /Chrome has used this folder/, 'a used folder must be reported as exactly that');
    assert.doesNotMatch(txt, /signed-in profile/,
      'the disk cannot prove a Reddit session — only the running browser can');
    assert.match(txt, /created, never opened/,
      'an empty folder must NOT be reported as ready just because it exists');
    /* And it must say what to do about it, not merely label it. */
    assert.match(txt, /Chrome has never written to it/);

    const cards = await page.evaluate(() => [...document.querySelectorAll('#v-accounts .card')]
      .map((c) => ({
        handle: c.querySelector('.chead b')?.textContent ?? '',
        text: c.textContent ?? ''
      })));
    const used = cards.find((c) => c.handle === 'docs-architect');
    const empty = cards.find((c) => c.handle === 'sgen-support');
    assert.ok(used && empty, 'both accounts should render');
    assert.match(used.text, /Chrome has used this folder/);
    assert.doesNotMatch(used.text, /created, never opened/,
      'a folder a browser has written to must not be labelled as untouched');
    assert.match(empty.text, /created, never opened/);
    assert.doesNotMatch(empty.text, /signed-in profile/,
      'an unused folder must not claim a session');

    assert.deepEqual(errors, [], 'the accounts screen must render clean');
    await shot(page, 'accounts-profile-states');
  } finally { await context.close(); }
});

/**
 * The third state, on the shared fixture: a folder that is not there at all.
 *
 * Kept beside the test above so the pair is obvious — `missing` and `empty` are different facts
 * and the screen must not collapse them. This is the state a dashboard pull used to leave behind.
 */
test('a profile folder that was never created still reads as missing', async () => {
  const { context, page, errors } = await open();
  try {
    await tab(page, 'accounts');
    const txt = await page.textContent('#v-accounts');
    assert.match(txt, /missing/, 'an absent folder must be flagged as absent');
    assert.doesNotMatch(txt, /created, not signed in yet/,
      'an absent folder must not be described as one redbot made');
    assert.deepEqual(errors, [], 'the accounts screen must render clean');
  } finally { await context.close(); }
});

/* ------------------------------------------------------------------ *
 * The port, and what is on it, on the account card
 * ------------------------------------------------------------------ */

test('each card says which port it is on and whether that port is really its browser', async () => {
  const { context, page, errors } = await open();
  try {
    await tab(page, 'accounts');
    await page.waitForSelector('button[aria-label="Stop docs-architect"]', { timeout: 5000 });
    const txt = await page.textContent('#v-accounts');

    assert.match(txt, /9222/, 'the port must be on the card, not only in a config file');
    assert.match(txt, /running/, 'the account whose own browser holds the port reads as running');

    /* The case the screen exists for. A port that answers the debugging protocol but belongs
       to another program looks healthy to anything that only checks reachability. */
    assert.match(txt, /taken by something else/i, 'a stranger must be named as a stranger');
    assert.match(txt, /msedgewebview2\.exe/, 'and identified, so it can be dealt with');
    assert.match(txt, /signed out/i, 'with the consequence stated');

    assert.deepEqual(errors, [], 'the accounts screen must render clean');
    await shot(page, 'accounts-port-status');
  } finally { await context.close(); }
});

test('a running account offers Stop, a stopped one offers Start', async () => {
  const { context, page, calls } = await open();
  try {
    await tab(page, 'accounts');
    await page.waitForSelector('button[aria-label="Stop docs-architect"]', { timeout: 5000 });

    /* docs-architect is running in the fixture, sgen-support's port is held by a stranger —
       so neither offers the other's button, and neither is offered a meaningless one. */
    assert.equal(await page.locator('button[aria-label="Start docs-architect"]').count(), 0,
                 'a browser already running must not offer to start again');
    assert.equal(await page.locator('button[aria-label="Stop sgen-support"]').count(), 0,
                 'and a port held by a stranger must never offer a Stop that would kill it');

    await page.click('button[aria-label="Stop docs-architect"]');
    await untilHit(calls, '/api/account/stop');
    assert.equal(hit(calls, '/api/account/stop')[0].body.handle, 'docs-architect',
                 'stop must name the account, never just the port');
  } finally { await context.close(); }
});

/**
 * The exit line — which address an account leaves from.
 *
 * Every state is asserted rather than just the happy one, because the whole value of this line is
 * that its states are DIFFERENT. A card that printed "exit 198.51.100.20" whenever a row existed
 * would read as protection over a browser using the operator's own connection, which is the
 * wrong reassurance the feature exists to remove.
 *
 * `proxies` is the RECORD (what was vetted); `relays` is the LIVE FACT (what is carrying traffic
 * now). The two are fed separately here so a mix-up between them fails.
 */
test('the exit line says what is actually carrying the browser, state by state', async () => {
  const base = { at: PORTS.at, suggestion: 9299, machine: 'test-laptop', boundHere: null };
  const port = (handle, p, extra = {}) => ({
    handle, port: p, state: 'free', ours: false, profileOnDisk: true,
    detail: `Nothing is listening on ${p}.`, ...extra
  });
  const exit = (handle, over = {}) => ({
    handle, enabled: true, host: '198.51.100.9', port: 12323, label: 'IPRoyal ISP · 30d',
    pinnedExitIp: '198.51.100.20', country: 'US', region: 'New York',
    asn: 'AS64500', rdns: null, vettedAt: '2026-08-03T10:00:00.000Z', relayPort: 9400, ...over
  });

  const ports = {
    ...base,
    ports: [port('none-acct', 9222), port('unvetted-acct', 9223), port('ready-acct', 9224),
            port('live-acct', 9225), port('drift-acct', 9226),
            port('stranded-acct', 9227, { state: 'running', ours: true, pid: 999 })],
    proxies: [
      exit('unvetted-acct', { pinnedExitIp: null, relayPort: null }),
      exit('ready-acct'),
      exit('live-acct'),
      exit('drift-acct'),
      exit('stranded-acct')
    ],
    relays: [
      { handle: 'live-acct', port: 9400, running: true, requests: 12, lastError: null,
        exitIp: '198.51.100.20', matchedPin: true, checkedAt: PORTS.at, startedAt: PORTS.at },
      { handle: 'drift-acct', port: 9401, running: true, requests: 3, lastError: null,
        exitIp: '203.0.113.99', matchedPin: false, checkedAt: PORTS.at, startedAt: PORTS.at }
    ]
  };
  /* Every handle above must exist as an account, or no card is drawn to hold the line. */
  const state = makeState(NOW);
  state.accounts = ports.ports.map((p) => ({
    handle: p.handle, configured: true, role: 'support engineer', speaks: '',
    knows: [], subreddits: ['WordPress'], timezone: 'America/New_York',
    quietHours: [0, 8], dailyCeiling: 1, note: null,
    profileDir: `chrome-profile-${p.handle}`, debugPort: p.port,
    profileExists: true, profileState: 'used',
    karma: 10, karmaMeasuredAt: null, karmaVector: 'comment', karmaNote: null,
    observations: 0, published: 0, stage: 'established'
  }));

  const { context, page } = await open({ ports, state });
  try {
    await tab(page, 'accounts');
    await page.waitForFunction(() => document.querySelectorAll('#v-accounts .exit-line').length >= 5,
                               null, { timeout: 10_000 });

    /* Read each line off ITS OWN card. A single querySelector would assert five states against
       whichever card happened to be first, and would pass while every line was identical. */
    const byHandle = await page.$$eval('#v-accounts .card', (cards) => {
      const out = {};
      for (const c of cards) {
        const h = c.querySelector('.chead b')?.textContent?.trim();
        const l = c.querySelector('.exit-line');
        if (h && l) out[h] = l.innerText.replace(/\s+/g, ' ').trim();
      }
      return out;
    });

    assert.match(byHandle['none-acct'] ?? '', /no proxy/i,
                 'an account with no exit must say so — silence would read as protected');
    assert.match(byHandle['unvetted-acct'] ?? '', /not verified/i,
                 'a configured but unchecked exit must never read like a working one');
    assert.match(byHandle['ready-acct'] ?? '', /exit ready.*198\.51\.100\.20.*New York, US/i,
                 'a vetted exit with no relay up is a plan, and shows the address and country');
    assert.match(byHandle['live-acct'] ?? '', /exit live.*198\.51\.100\.20.*New York, US.*9400/i,
                 'a live relay shows the address, the country and the port carrying it');
    assert.match(byHandle['drift-acct'] ?? '', /exit changed.*203\.0\.113\.99/i,
                 'a drifted exit names the address that answered');
    assert.ok(!/New York/.test(byHandle['drift-acct'] ?? ''),
              'the vetted country must NOT be printed beside an address nothing has checked');
    assert.match(byHandle['stranded-acct'] ?? '', /exit down/i,
                 'a running browser with no relay is broken, and the card has to say which half');
  } finally { await context.close(); }
});

test('an account whose browser is not running offers to start it', async () => {
  /* Same screen, one state changed — the fixture is the only difference. */
  const ports = {
    at: PORTS.at, suggestion: 9225,
    ports: [{ handle: 'docs-architect', port: 9222, state: 'free', ours: false, profileOnDisk: true,
              detail: "Nothing is listening on 9222. This account's browser is not running." }]
  };
  const { context, page, calls } = await open({ ports });
  try {
    await tab(page, 'accounts');
    await page.waitForSelector('button[aria-label="Start docs-architect"]', { timeout: 5000 });
    assert.match(await page.textContent('#v-accounts'), /not running/i);

    await page.click('button[aria-label="Start docs-architect"]');
    await untilHit(calls, '/api/account/open');
    assert.equal(hit(calls, '/api/account/open')[0].body.handle, 'docs-architect');
  } finally { await context.close(); }
});

test('changing a port offers a free one, and sends what was typed', async () => {
  const { context, page, calls } = await open();
  try {
    await tab(page, 'accounts');
    await page.waitForSelector('button[aria-label="Change port for docs-architect"]', { timeout: 5000 });
    await page.click('button[aria-label="Change port for docs-architect"]');

    const box = 'input[aria-label="New port for docs-architect"]';
    await page.waitForSelector(box, { timeout: 5000 });
    /* Pre-filled with a port the server has already checked is free, so the ordinary path is
       "press the button", not "guess a number and be told no". */
    assert.equal(await page.inputValue(box), '9225', 'the suggestion must be offered, not left blank');

    await page.fill(box, '9310');
    await page.click('button[aria-label="Use this port for docs-architect"]');
    await untilHit(calls, '/api/account/port');
    const sent = hit(calls, '/api/account/port')[0].body;
    assert.equal(sent.handle, 'docs-architect');
    assert.equal(sent.port, 9310, 'the port must be sent as a number, not a string');
  } finally { await context.close(); }
});

test('“Pick a free one” asks the server to choose rather than guessing in the browser', async () => {
  const { context, page, calls } = await open();
  try {
    await tab(page, 'accounts');
    await page.waitForSelector('button[aria-label="Change port for docs-architect"]', { timeout: 5000 });
    await page.click('button[aria-label="Change port for docs-architect"]');
    await page.waitForSelector('button[aria-label="Pick a free port for docs-architect"]', { timeout: 5000 });
    await page.click('button[aria-label="Pick a free port for docs-architect"]');

    await untilHit(calls, '/api/account/port');
    const sent = hit(calls, '/api/account/port')[0].body;
    assert.equal(sent.auto, true, 'only the server can bind-test a port; the browser must not pretend to');
    assert.equal('port' in sent, false, 'and it must not send a number it invented');
  } finally { await context.close(); }
});

test('a refused port keeps the form open and offers the one that would work', async () => {
  const { context, page } = await open();
  try {
    await page.route('**/api/account/port', (route) => route.fulfill({
      status: 400, contentType: 'application/json',
      body: JSON.stringify({ ok: false, error: 'Port 80 is already in use on this machine. Chrome would not be able to take it.', suggestion: 9226 })
    }));

    await tab(page, 'accounts');
    await page.click('button[aria-label="Change port for docs-architect"]');
    const box = 'input[aria-label="New port for docs-architect"]';
    await page.waitForSelector(box, { timeout: 5000 });
    await page.fill(box, '80');
    await page.click('button[aria-label="Use this port for docs-architect"]');

    /* A refusal that leaves you where you were, with a number that works, is a form you can
       finish. Closing on failure would mean re-opening it to try again. */
    await page.waitForFunction(() => /already in use/i.test(document.querySelector('#v-accounts').textContent),
                               null, { timeout: 5000 });
    await page.waitForFunction(
      () => document.querySelector('input[aria-label="New port for docs-architect"]')?.value === '9226',
      null, { timeout: 5000 });
    await shot(page, 'accounts-port-refused');
  } finally { await context.close(); }
});

test('an account shared from another machine says so, and offers to set itself up here', async () => {
  /* The state a second computer is in: the description arrived through the shared database,
     the Reddit session did not — it is locked to the machine it was made on. */
  const ports = {
    at: PORTS.at, suggestion: 9225, machine: 'test-laptop',
    boundHere: ['docs-architect'],
    ports: [
      PORTS.ports[0],
      { handle: 'sgen-support', port: 9223, state: 'free', ours: false, profileOnDisk: false,
        detail: 'Nothing is listening on 9223.' }
    ]
  };
  const { context, page, calls, errors } = await open({ ports });
  try {
    await tab(page, 'accounts');
    await page.waitForSelector('button[aria-label="Set up sgen-support on this machine"]', { timeout: 5000 });

    const txt = await page.textContent('#v-accounts');
    assert.match(txt, /not set up on this machine/i, 'the card must not imply a browser it has not got');
    assert.match(txt, /cannot travel/i, 'and must say why signing in again is unavoidable');

    /* The dangerous button. Start would open a signed-out window on a folder that holds no
       login, and look like it worked. */
    assert.equal(await page.locator('button[aria-label="Start sgen-support"]').count(), 0,
                 'an account with no browser here must not offer to start one');
    /* The account that IS bound here is unaffected — same screen, both states at once. */
    assert.equal(await page.locator('button[aria-label="Stop docs-architect"]').count(), 1);

    await page.click('button[aria-label="Set up sgen-support on this machine"]');
    await untilHit(calls, '/api/account/setup-here');
    assert.equal(hit(calls, '/api/account/setup-here')[0].body.handle, 'sgen-support');

    assert.deepEqual(errors, [], 'the shared-account state must render clean');
    await shot(page, 'accounts-not-set-up-here');
  } finally { await context.close(); }
});

test('a console that cannot ask which accounts are bound claims nothing', async () => {
  /* boundHere is null when the database could not be reached. "I could not tell" is not "no" —
     showing every account as unavailable because a query failed would be a worse lie than the
     one this feature removes. */
  const ports = { at: PORTS.at, suggestion: 9225, machine: 'test-laptop', boundHere: null, ports: PORTS.ports };
  const { context, page } = await open({ ports });
  try {
    await tab(page, 'accounts');
    await page.waitForSelector('button[aria-label="Stop docs-architect"]', { timeout: 5000 });
    const txt = await page.textContent('#v-accounts');
    assert.doesNotMatch(txt, /not set up on this machine/i,
                        'an unanswerable question must not be reported as a negative answer');
  } finally { await context.close(); }
});

/* ------------------------------------------------------------------ *
 * Paging — the screen must show a page, not a table
 * ------------------------------------------------------------------ */

/** A state whose Threads screen reports thousands of rows but carries only the first page. */
function bigThreads(now, pageRows = 25, total = 4812, offset = 0) {
  const state = makeState(now);
  state.discovery = {
    ...state.discovery,
    threadsCollected: total, assessed: total, contribute: total - 900, skip: 900,
    gapsAnalysed: 120, drafted: 40,
    total, offset, limit: 25,
    items: Array.from({ length: pageRows }, (_, i) => ({
      threadId: `t${offset + i}`,
      title: `thread number ${offset + i}`,
      permalink: `/r/WordPress/comments/${offset + i}`,
      verdict: i % 3 === 0 ? 'skip' : 'contribute',
      score: 90 - i,
      thesis: { whyThread: null, whatNew: `what row ${offset + i} would add`, whyNotSilent: null },
      reasons: ['seeded'],
      subreddit: 'WordPress', comments: 7, ageText: '2 h ago',
      draftId: null, draftStatus: null
    }))
  };
  return state;
}

test('the Threads screen renders one page and says how many there are altogether', async () => {
  const { context, page, errors } = await open({ state: bigThreads(NOW) });
  try {
    await tab(page, 'discovery');

    /* The assertion that separates paging from hiding: 4,812 rows exist, 25 are in the DOM.
       Rendering them all is what made a big table unloadable in the first place. */
    const rendered = await page.locator('#v-discovery tbody tr').count();
    assert.equal(rendered, 25, `one page must be rendered, got ${rendered} rows`);

    const txt = await page.textContent('#v-discovery');
    /* A page of 25 with no total reads as "there are 25". The count is the whole point. */
    assert.match(txt, /Showing 1–25 of 4,812/, 'the range and the true total must both be shown');

    assert.deepEqual(errors, [], 'the paged screen must render clean');
    await shot(page, 'threads-paged');
  } finally { await context.close(); }
});

test('Newer is disabled on the first page, and Older asks the server for the next one', async () => {
  const { context, page, calls } = await open({ state: bigThreads(NOW) });
  try {
    await tab(page, 'discovery');
    /* Disabled rather than absent: a control that vanishes at the ends moves the other one
       under the pointer just as you reach for it. */
    assert.equal(await page.locator('button[aria-label="Previous page of threads"]').isDisabled(), true);
    assert.equal(await page.locator('button[aria-label="Next page of threads"]').isDisabled(), false);

    await page.click('button[aria-label="Next page of threads"]');
    await until(async () => calls.some((c) => c.path === '/api/page'), 'the next page to be requested');

    /* The page is cut by the DATABASE. A browser that asked for everything and sliced it would
       have made this request unnecessary — and would still be loading the whole table. */
    const req = calls.find((c) => c.path === '/api/page');
    assert.equal(req.query.list, 'threads');
    assert.equal(req.query.offset, '25', 'Older must advance by exactly one page');
    assert.equal(req.query.limit, '25');
  } finally { await context.close(); }
});

test('the last page disables Older, and the range reports the tail honestly', async () => {
  /* 4,812 rows, 25 to a page: the final page starts at 4,800 and holds 12. */
  const { context, page } = await open({ state: bigThreads(NOW, 12, 4812, 4800) });
  try {
    await tab(page, 'discovery');
    const txt = await page.textContent('#v-discovery');
    assert.match(txt, /Showing 4,801–4,812 of 4,812/, 'a short last page must not claim a full one');
    assert.equal(await page.locator('button[aria-label="Next page of threads"]').isDisabled(), true);
    assert.equal(await page.locator('button[aria-label="Previous page of threads"]').isDisabled(), false);
  } finally { await context.close(); }
});

test('a list that fits on one page shows no pager at all', async () => {
  const { context, page } = await open({ state: bigThreads(NOW, 4, 4, 0) });
  try {
    await tab(page, 'discovery');
    /* Controls that can only ever be disabled are noise. */
    assert.equal(await page.locator('button[aria-label="Next page of threads"]').count(), 0);
    assert.equal(await page.locator('button[aria-label="Previous page of threads"]').count(), 0);
    assert.match(await page.textContent('#v-discovery'), /thread number 0/, 'the rows are still there');
  } finally { await context.close(); }
});

/* ------------------------------------------------------------------ *
 * The rest of the tabs — Results, Review, and the log's real limit
 * ------------------------------------------------------------------ */

function bigOutcomes(now, pageRows = 25, total = 1340, offset = 0) {
  const state = makeState(now);
  state.outcomes = {
    ...state.outcomes,
    observationsTotal: total, observationsOffset: offset, observationsLimit: 25,
    /* Counted over the WHOLE table by the server. The page below holds none of these
       checkpoints, which is exactly the case that used to read "not run". */
    checkpoints: [
      { checkpoint: '24h', taken: 300, latestTs: new Date(now - 3600_000).toISOString() },
      { checkpoint: '7d', taken: 120, latestTs: new Date(now - 7200_000).toISOString() }
    ],
    observations: Array.from({ length: pageRows }, (_, i) => ({
      ts: new Date(now - (offset + i) * 60_000).toISOString(),
      account: 'docs-architect', kind: 'karma', vector: 'comment',
      value: 200 + i, note: `reading ${offset + i}`, checkpoint: null, permalink: null
    }))
  };
  return state;
}

/* ------------------------------------------------------------------ *
 * The busy toast — it stays while the work does
 *
 * The ordinary toast leaves after 1.9s. That is right for "Saved" and wrong for a collect that
 * drives a real Chrome for minutes: the message vanished and left no way to tell "working" from
 * "nothing happened", which is exactly when somebody presses the button again.
 *
 * So these assert the property the feature is FOR — still on screen after the transient toast
 * would have gone — not merely that a toast appeared.
 * ------------------------------------------------------------------ */

/** Hold /api/run open so the click is genuinely mid-flight while we assert. */
async function withSlowRun(page, ms, fn) {
  let release;
  const gate = new Promise((r) => { release = r; });
  await page.route('**/api/run', async (route) => {
    await gate;
    return route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ ok: true, code: 0, ms, output: 'done', command: 'redbot collect' })
    });
  });
  try { return await fn(() => release()); } finally { release(); }
}

test('a slow action keeps its toast up past the point a normal one would have gone', async () => {
  const { context, page } = await open();
  try {
    await tab(page, 'discovery');
    await withSlowRun(page, 90_000, async (finish) => {
      await openSources(page);
      await page.click('text=/Collect from \\d+ source/');
      await page.waitForSelector('#toast.busy', { timeout: 5000 });

      /* The whole point. A transient toast is gone by 1.9s; this one is still here at 3s
         because the work it names has not finished. */
      await page.waitForTimeout(3000);
      assert.equal(await page.locator('#toast.busy').isVisible(), true,
                   'the busy toast must outlive the 1.9s transient timeout');
      assert.equal(await page.getAttribute('#toast', 'aria-busy'), 'true',
                   'and say so to a screen reader, not only visually');
      /* A spinner is what separates "still going" from "stuck on screen" — a motionless
         message that never left looks identical to one that failed to dismiss. */
      assert.equal(await page.locator('#toast .spin').count(), 1, 'it must show it is alive');

      await shot(page, 'toast-busy');
      finish();
    });

    /* And it DOES clear once the work is over — a spinner left up forever is the worse lie. */
    await page.waitForFunction(() => !document.querySelector('#toast.busy'), null, { timeout: 10_000 });
  } finally { await context.close(); }
});

test('the busy toast names the step, so it says what is taking the time', async () => {
  const { context, page } = await open();
  try {
    await tab(page, 'discovery');
    await withSlowRun(page, 90_000, async (finish) => {
      await openSources(page);
      await page.click('text=/Collect from \\d+ source/');
      await page.waitForSelector('#toast.busy', { timeout: 5000 });
      await until(async () => /r\/|Reading|Collect/i.test(await page.textContent('#toast')),
                  'the toast to name the step it is on');
      finish();
    });
  } finally { await context.close(); }
});

test('a finished message never steals the screen from work still running', async () => {
  /* Two things at once is the ordinary case — a poll landing mid-collect. If the transient
     toast could overwrite the busy one, the run would look finished while it was still going. */
  const { context, page } = await open();
  try {
    await tab(page, 'discovery');
    await withSlowRun(page, 90_000, async (finish) => {
      await openSources(page);
      await page.click('text=/Collect from \\d+ source/');
      await page.waitForSelector('#toast.busy', { timeout: 5000 });

      /* A REAL transient toast, through the path a person would take: pressing "Add it" with
         an empty box answers "Type a name first". Reaching into the page's internals would
         test the helper; this tests the screen. */
      await openSources(page);
      await page.click('text=Add it');
      await page.waitForTimeout(400);
      assert.equal(await page.locator('#toast.busy').count(), 1,
                   'a transient toast must not replace one that is still working');
      assert.doesNotMatch(await page.textContent('#toast'), /Type a name first/,
                          'nor overwrite its text');
      finish();
    });
  } finally { await context.close(); }
});

test('a failed action clears the spinner instead of leaving it spinning forever', async () => {
  const { context, page } = await open();
  try {
    await page.route('**/api/run', (route) => route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ ok: false, error: 'the collector could not start' })
    }));
    await tab(page, 'discovery');
    await openSources(page);
    await page.click('text=/Collect from \\d+ source/');

    /* Fail-closed for the UI: an error path that forgot to end the toast would hang a spinner
       on screen permanently, which reads as "still working" forever. */
    await page.waitForFunction(() => !document.querySelector('#toast.busy'), null, { timeout: 15_000 });
    assert.equal(await page.locator('#toast .spin').count(), 0, 'no spinner may survive a failure');
  } finally { await context.close(); }
});

test('starting a browser holds a toast for the whole open-and-recheck', async () => {
  /* Not a doAction path — this one had no feedback at all, and it spawns a process then
     re-reads who owns the port, which costs seconds. */
  const { context, page } = await open({
    ports: { at: PORTS.at, suggestion: 9225, machine: 'test', boundHere: ['docs-architect'],
             ports: [{ handle: 'docs-architect', port: 9222, state: 'free', ours: false,
                       profileOnDisk: true, detail: 'Nothing is listening on 9222.' }] }
  });
  try {
    let release;
    const gate = new Promise((r) => { release = r; });
    await page.route('**/api/account/open', async (route) => {
      await gate;
      return route.fulfill({ status: 200, contentType: 'application/json',
                             body: JSON.stringify({ ok: true, handle: 'docs-architect', port: 9222 }) });
    });

    await tab(page, 'accounts');
    await page.click('button[aria-label="Start docs-architect"]');
    await page.waitForSelector('#toast.busy', { timeout: 5000 });
    assert.match(await page.textContent('#toast'), /Opening Chrome/i,
                 'it must say which slow thing is happening');
    release();
    await page.waitForFunction(() => !document.querySelector('#toast.busy'), null, { timeout: 10_000 });
  } finally { await context.close(); }
});


test('the busy toast offers Stop, and Stop asks the server to kill the run', async () => {
  const { context, page, calls } = await open();
  try {
    await tab(page, 'discovery');
    await withSlowRun(page, 90_000, async (finish) => {
      await openSources(page);
      await page.click('text=/Collect from \\d+ source/');
      await page.waitForSelector('#toast.busy', { timeout: 5000 });

      const stop = page.locator('#toast .stopbtn');
      assert.equal(await stop.count(), 1, 'a long run must be interruptible from where it is announced');
      await stop.click();

      /* The browser cannot cancel this by dropping its fetch — the run is a process on the
         machine. Stopping has to be a request of its own, or the work carries on unwatched. */
      await untilHit(calls, '/api/run/stop');
      assert.equal(await stop.textContent(), 'Stopping…', 'and it must say it heard you');
      assert.equal(await stop.isDisabled(), true, 'pressed twice is still one kill');
      finish();
    });
  } finally { await context.close(); }
});

test('a stopped run reads as stopped, not as a failure', async () => {
  const { context, page } = await open();
  try {
    /* What the server sends back once the child it killed has closed. */
    await page.route('**/api/run', (route) => route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ ok: false, stopped: true, code: 1, error: 'Stopped.', output: '' })
    }));
    await tab(page, 'discovery');
    await openSources(page);
    await page.click('text=/Collect from \\d+ source/');

    await page.waitForFunction(() => !document.querySelector('#toast.busy'), null, { timeout: 15_000 });
    /* The run-log panel hangs off the button that started the run, and Collect now lives in the
       "Where redbot looks" dialog — so that is where the log renders. */
    const txt = await page.textContent('#dialogBody');
    /* Reporting a person's own decision back to them as an error is the thing to avoid. */
    assert.match(txt, /Stopped/, 'the run log must say it stopped');
    assert.doesNotMatch(txt, /Failed: Stopped/, 'and never dress that up as a failure');
  } finally { await context.close(); }
});

test('the send flow offers no Stop at all', async () => {
  /* Submitting and confirming are two steps. A kill between them leaves a live comment on
     Reddit that redbot has no record of — so there is nothing here to press, and the server
     refuses it too. A button that only ever gets refused is a button that lies. */
  const { context, page } = await open();
  try {
    let release;
    const gate = new Promise((r) => { release = r; });
    await page.route('**/api/publish', async (route) => {
      await gate;
      return route.fulfill({ status: 200, contentType: 'application/json',
                             body: JSON.stringify({ ok: true, recorded: true, output: 'sent' }) });
    });

    await tab(page, 'review');
    await page.click('text=Send it…');
    await page.fill('input[aria-label="Type SEND to confirm"]', 'SEND');
    await page.click('text=Confirm and send');
    await page.waitForSelector('#toast.busy', { timeout: 5000 });

    assert.equal(await page.locator('#toast .stopbtn').count(), 0,
                 'a reply mid-send must not offer a Stop that cannot be honoured');
    await shot(page, 'toast-send-no-stop');
    release();
  } finally { await context.close(); }
});

test('a refused Stop puts the button back rather than lying about it', async () => {
  const { context, page } = await open();
  try {
    await page.route('**/api/run/stop', (route) => route.fulfill({
      status: 409, contentType: 'application/json',
      body: JSON.stringify({ ok: false, error: 'A reply that is being sent cannot be stopped part-way.' })
    }));
    await tab(page, 'discovery');
    await withSlowRun(page, 90_000, async (finish) => {
      await openSources(page);
      await page.click('text=/Collect from \\d+ source/');
      await page.waitForSelector('#toast .stopbtn', { timeout: 5000 });
      await page.click('#toast .stopbtn');

      /* Refused means still running. Leaving it disabled on "Stopping…" would show work as
         being torn down when it is carrying on. */
      await page.waitForFunction(
        () => { const b = document.querySelector('#toast .stopbtn'); return b && !b.disabled; },
        null, { timeout: 8000 });
      assert.equal(await page.locator('#toast .stopbtn').textContent(), 'Stop');
      assert.equal(await page.locator('#toast.busy').count(), 1, 'and the run is still announced');
      finish();
    });
  } finally { await context.close(); }
});


/*
 * REMOVED 2026-10-05 — two tests for the Threads "Dropped" panel, deleted on request to give
 * the thread list and its per-row Reply cell the width the right rail was holding.
 *
 *   - the Dropped panel names which rule caught the threads, and what is merely unread
 *   - with no reasons on record it says so rather than showing an empty split
 *
 * They did not fail; they asserted a panel that no longer exists. Noted rather than silently
 * dropped, because the aggregate per-rule COUNTS went with the panel — the per-row reason is
 * still on every row of the "Collected, not assessed" table below it (covered by its own test),
 * and `redbot insights` still prints the funnel. If the panel ever comes back, these are the
 * tests it needs.
 */


test('Results renders one page of measurements and says how many exist', async () => {
  const { context, page, errors } = await open({ state: bigOutcomes(NOW) });
  try {
    await tab(page, 'outcomes');
    const rows = await page.locator('#v-outcomes tbody tr').count();
    assert.equal(rows, 25, `one page must be rendered, got ${rows}`);
    assert.match(await page.textContent('#v-outcomes'), /Showing 1–25 of 1,340/);
    assert.deepEqual(errors, [], 'the paged Results screen must render clean');
    await shot(page, 'outcomes-paged');
  } finally { await context.close(); }
});

test('a checkpoint whose readings are off-page still reads as taken, not "not run"', async () => {
  /* THE TRAP. This panel used to derive from the observation list, so once that became one
     page a checkpoint with three hundred readings — none of them recent enough to be on it —
     would report "not run". A screen confidently stating the opposite of the record is worse
     than a slow screen, so the tally is a GROUP BY over the whole table. */
  const { context, page } = await open({ state: bigOutcomes(NOW) });
  try {
    await tab(page, 'outcomes');
    const txt = await page.textContent('#v-outcomes');
    assert.match(txt, /420 taken/, 'the header counts every reading, not the page');
    /* The page below holds only `karma` rows with no checkpoint at all, so these two can only
       be reading "read" from the whole-table tally. */
    assert.match(txt, /24hread/, 'a checkpoint with readings off-page must still read as taken');
    assert.match(txt, /7dread/);
    /* And the negative still has to work: these two genuinely have no readings, so reporting
       them as taken would be the opposite mistake. */
    assert.match(txt, /immediatenot run/, 'a checkpoint with no readings must still say so');
    assert.match(txt, /1hnot run/);
  } finally { await context.close(); }
});

test('Older on Results asks the server for the next page of observations', async () => {
  const { context, page, calls } = await open({ state: bigOutcomes(NOW) });
  try {
    await tab(page, 'outcomes');
    await page.click('button[aria-label="Next page of observations"]');
    await until(async () => calls.some((c) => c.path === '/api/page' && c.query?.list === 'observations'),
                'the observations page to be requested');
    const req = calls.find((c) => c.path === '/api/page' && c.query.list === 'observations');
    assert.equal(req.query.offset, '25');
  } finally { await context.close(); }
});

test('Review counts the whole queue, not the page it is showing', async () => {
  /* The one number on that screen a person acts on. A page of 2 drafts out of 340 waiting must
     not say "2" — that is the difference between "I am nearly done" and "I have not started". */
  const state = makeState(NOW);
  state.reviewTotal = 400;
  state.reviewPending = 340;
  state.reviewOffset = 0;
  state.reviewLimit = 25;
  const { context, page } = await open({ state });
  try {
    await tab(page, 'review');
    await page.waitForSelector('#stackN', { timeout: 5000 });
    assert.equal((await page.textContent('#stackN')).trim(), '340',
                 'the queue size comes from the database, not from what is rendered');
  } finally { await context.close(); }
});

test('Review falls back to the page count when the server sends no total', async () => {
  /* An older server, or no database. Showing nothing would be worse than showing the page. */
  const state = makeState(NOW);
  delete state.reviewPending;
  const { context, page } = await open({ state });
  try {
    await tab(page, 'review');
    await page.waitForSelector('#stackN', { timeout: 5000 });
    const shown = Number((await page.textContent('#stackN')).trim());
    assert.ok(Number.isFinite(shown), 'it must still show a number rather than blank');
  } finally { await context.close(); }
});

test('paging Review asks /api/state for that page, since the cards are assembled there', async () => {
  const state = makeState(NOW);
  state.reviewTotal = 400; state.reviewPending = 340; state.reviewOffset = 0; state.reviewLimit = 25;
  const { context, page, calls } = await open({ state });
  try {
    await tab(page, 'review');
    await page.waitForSelector('button[aria-label="Next page of review"]', { timeout: 5000 });
    await page.click('button[aria-label="Next page of review"]');
    /* A review card carries its certification, its thread and its assessment — all assembled by
       /api/state — so the page is a parameter of that request, not a lighter separate one. */
    await until(async () => calls.some((c) => c.path === '/api/state' && c.query?.reviewOffset === '25'),
                'the next review page to be requested');
  } finally { await context.close(); }
});

/* ------------------------------------------------------------------ *
 * Removing an account
 * ------------------------------------------------------------------ */

test('removing an account asks first, and says the sign-in folder is kept', async () => {
  const { context, page, calls, errors } = await open();
  try {
    await tab(page, 'accounts');
    await page.click('button[aria-label="Edit docs-architect"]');
    await page.waitForSelector('button[aria-label="Remove docs-architect"]', { timeout: 5000 });

    await page.click('button[aria-label="Remove docs-architect"]');
    await page.waitForSelector('button[aria-label="Confirm removing docs-architect"]', { timeout: 5000 });

    /* The folder holds the only copy of that Reddit session — no password is stored anywhere.
       A person deciding whether to press this needs to know it is not what they are deleting. */
    const txt = await page.textContent('#v-accounts');
    assert.match(txt, /record only/i, 'it must say what is removed');
    assert.match(txt, /chrome-profile-a/, 'and name the folder it keeps');
    assert.match(txt, /stays on disk/i, 'and say plainly that it stays');

    assert.equal(hit(calls, '/api/account/remove').length, 0, 'asking must not have removed anything yet');
    await shot(page, 'accounts-remove-confirm');

    await page.click('button[aria-label="Confirm removing docs-architect"]');
    await untilHit(calls, '/api/account/remove');
    const sent = hit(calls, '/api/account/remove')[0].body;
    assert.equal(sent.handle, 'docs-architect');
    assert.notEqual(sent.confirm, true, 'the first press must not pre-confirm destroying history');

    assert.deepEqual(errors, [], 'removing must run with a clean console');
  } finally { await context.close(); }
});

test('“Keep it” backs out of a removal without sending anything', async () => {
  const { context, page, calls } = await open();
  try {
    await tab(page, 'accounts');
    await page.click('button[aria-label="Edit docs-architect"]');
    await page.waitForSelector('button[aria-label="Remove docs-architect"]', { timeout: 5000 });
    await page.click('button[aria-label="Remove docs-architect"]');
    await page.waitForSelector('button[aria-label="Confirm removing docs-architect"]', { timeout: 5000 });
    await page.click('text=Keep it');
    await page.waitForFunction(
      () => !document.querySelector('button[aria-label="Confirm removing docs-architect"]'), null, { timeout: 5000 });
    assert.equal(hit(calls, '/api/account/remove').length, 0, 'backing out must not remove anything');
  } finally { await context.close(); }
});

test('an account with history reports what would be destroyed before it is', async () => {
  const { context, page, calls, errors } = await open();
  try {
    /* The server answers 409 with real counts. Registered before the catch-all so this test
       sees the refusal path rather than the happy one. */
    await page.route('**/api/account/remove', async (route) => {
      const body = JSON.parse(route.request().postData() || '{}');
      calls.push({ path: '/api/account/remove', body });
      if (body.confirm === true) {
        return route.fulfill({ status: 200, contentType: 'application/json',
          body: JSON.stringify({ ok: true, handle: 'docs-architect', removedFrom: ['database', 'seed-file'], profileDirKept: 'chrome-profile-a' }) });
      }
      return route.fulfill({ status: 409, contentType: 'application/json',
        body: JSON.stringify({ ok: false, needsConfirm: true, handle: 'docs-architect',
          dependents: { jobs: 47, drafts: 12 },
          error: 'docs-architect has history: 47 job records would be deleted with it, 12 drafts would stop saying who wrote them. Nothing has been removed.' }) });
    });

    await tab(page, 'accounts');
    await page.click('button[aria-label="Edit docs-architect"]');
    await page.waitForSelector('button[aria-label="Remove docs-architect"]', { timeout: 5000 });
    await page.click('button[aria-label="Remove docs-architect"]');
    await page.click('button[aria-label="Confirm removing docs-architect"]');

    await page.waitForSelector('button[aria-label="Remove docs-architect anyway"]', { timeout: 5000 });
    const txt = await page.textContent('#v-accounts');
    /* A real count, not a scary maybe — the number is what makes the decision possible. */
    assert.match(txt, /47 job records/, 'the count must be shown, not summarised');
    assert.match(txt, /12 drafts/);
    assert.match(txt, /kept either way/i, 'and the folder must still be accounted for');
    await shot(page, 'accounts-remove-history-warning');

    await page.click('button[aria-label="Remove docs-architect anyway"]');
    await untilHit(calls, '/api/account/remove', 2);
    assert.equal(hit(calls, '/api/account/remove')[1].body.confirm, true,
                 'only the second press may carry the confirmation');

    /* Chromium logs EVERY non-2xx fetch as a console error, so the 409 this test exists to
       exercise shows up here by definition. Filtering exactly that one line keeps the real
       assertion — nothing threw, and the refusal was handled rather than crashed through —
       instead of dropping the check because a deliberate refusal made it noisy. */
    const thrown = errors.filter((e) => !/status of 409/.test(e));
    assert.deepEqual(thrown, [], 'a refusal must be an answer the screen handles, not a fault');
  } finally { await context.close(); }
});

/* ================================================================== *
 * Setup — what an install needs before it can run at all
 * ================================================================== */

test('Setup names what is missing rather than only what is present', async () => {
  const { context, page, errors } = await open();
  try {
    await tab(page, 'setup');
    const txt = await page.textContent('#v-setup');

    assert.match(txt, /Database/, 'the machine half must be reported');
    assert.match(txt, /Credentials vault/);
    assert.match(txt, /abc123def456/, 'the sealing key id identifies which key opened the vault');
    // The fixture chose the API path and stored no key — the screen must say so, not imply ready.
    assert.match(txt, /Anthropic API key/);
    assert.match(txt, /no key stored/, 'a missing key must be reported as missing');
    assert.match(txt, /not signed in/, 'an operator without a login folder must be flagged');
    assert.deepEqual(errors, [], 'Setup must render with a clean console');
  } finally { await context.close(); }
});

test('storing an API key sends it in the body and never renders it back', async () => {
  const { context, page, calls } = await open();
  const SECRET = 'sk-ant-fixture-not-a-real-key-9999';
  try {
    await tab(page, 'setup');
    await openStep(page, 'Sign in to the model');
    await page.fill('input[aria-label="Anthropic API key"]', SECRET);
    await page.click('text=Store it');
    await untilHit(calls, '/api/vault/key');

    const put = hit(calls, '/api/vault/key');
    assert.equal(put.length, 1, 'Store it must reach /api/vault/key');
    assert.equal(put[0].body.value, SECRET, 'the key travels in the POST body');

    /**
     * The key must not survive anywhere a screenshot or a support ticket could pick it up.
     * `src/commands/vault.ts` refuses to print a stored secret and offers no `get` at all;
     * a console that pasted it back into the DOM would undo that decision.
     */
    /**
     * Read the LIVE DOM, not `page.content()` and not a fresh `inputValue` lookup.
     *
     * Both of those pass whatever the code does, which was the first version of this test:
     * `page.content()` serialises HTML, and a value assigned in JS is not an attribute, so a
     * field still holding the key looks identical to a cleared one; and re-rendering the screen
     * replaces the input, so re-querying the selector always finds an empty new element. The
     * check has to walk every live input's `.value` — that is the thing a screenshot would show.
     *
     * Verified to fail when the clearing is removed, so it is a net rather than decoration.
     */
    await until(async () => await page.evaluate(
      (s) => ![...document.querySelectorAll('input')].some((i) => i.value.includes(s)), SECRET),
      'the key to be gone from every input on the page');

    const leaked = await page.evaluate((s) => ({
      inputs: [...document.querySelectorAll('input')].some((i) => i.value.includes(s)),
      text: document.body.innerText.includes(s),
      html: document.documentElement.outerHTML.includes(s)
    }), SECRET);
    assert.equal(leaked.inputs, false, 'the key must not remain in any input');
    assert.equal(leaked.text, false, 'the key must never be rendered as text');
    assert.equal(leaked.html, false, 'the key must not be written into the markup');
  } finally { await context.close(); }
});

test('choosing the Claude-login path hides the API key form entirely', async () => {
  const { context, page, calls } = await open();
  try {
    await tab(page, 'setup');
    await openStep(page, 'Sign in to the model');
    await page.selectOption('select[aria-label="How redbot reaches the model"]', 'cli');
    await untilHit(calls, '/api/llm/provider');
    assert.equal(hit(calls, '/api/llm/provider')[0].body.provider, 'cli');
  } finally { await context.close(); }
});

test('DeepSeek is offered as a third path, and selecting it is what the server is told', async () => {
  const { context, page, calls } = await open();
  try {
    await tab(page, 'setup');
    await openStep(page, 'Sign in to the model');

    const options = await page.$$eval(
      'select[aria-label="How redbot reaches the model"] option', (os) => os.map((o) => o.value));
    assert.deepEqual(options, ['cli', 'api', 'deepseek'],
                     'all three providers must be reachable from the picker');

    await page.selectOption('select[aria-label="How redbot reaches the model"]', 'deepseek');
    await untilHit(calls, '/api/llm/provider');
    assert.equal(hit(calls, '/api/llm/provider')[0].body.provider, 'deepseek');
  } finally { await context.close(); }
});

test('on the DeepSeek path the key form is DeepSeek’s, and the write names that provider', async () => {
  /**
   * WHAT THIS CATCHES. The two key forms are one function with different arguments, so the field
   * that distinguishes them is `provider` in the POST body — and omitting it is not a visible
   * failure: the server defaults to Anthropic (that default is what keeps the older two-provider
   * callers working), so a DeepSeek key would be sealed under `anthropic_api_key`, the screen
   * would say "stored", and the first run would 401 naming the wrong vendor.
   *
   * The Anthropic field must also be ABSENT — one form on screen at a time, or a person cannot
   * tell which vendor they are pasting a key into.
   */
  const SECRET = 'sk-deepseek-fixture-not-a-real-key-4242';
  const { context, page, calls } = await open({
    setup: { ...SETUP, provider: 'deepseek' }
  });
  try {
    await tab(page, 'setup');
    await openStep(page, 'Sign in to the model');

    const txt = await page.textContent('#v-setup');
    assert.match(txt, /DeepSeek API key/);
    assert.match(txt, /no key stored/, 'an unstored DeepSeek key must be reported as missing');
    assert.match(txt, /402/, 'the one failure the app cannot check for itself is said on screen');

    assert.equal(await page.$('input[aria-label="Anthropic API key"]'), null,
                 'the Anthropic form must not be on screen while DeepSeek is selected');

    await page.fill('input[aria-label="DeepSeek API key"]', SECRET);
    await page.click('text=Store it');
    await untilHit(calls, '/api/vault/key');

    const put = hit(calls, '/api/vault/key');
    assert.equal(put.length, 1);
    assert.equal(put[0].body.value, SECRET, 'the key travels in the POST body');
    assert.equal(put[0].body.provider, 'deepseek',
                 'without this the key is filed under the Anthropic name');

    /* Same rule as the Anthropic path: the value must not survive in the DOM. */
    await until(async () => await page.evaluate(
      (s) => ![...document.querySelectorAll('input')].some((i) => i.value.includes(s)), SECRET),
      'the key to be gone from every input on the page');
    const leaked = await page.evaluate((s) => ({
      inputs: [...document.querySelectorAll('input')].some((i) => i.value.includes(s)),
      text: document.body.innerText.includes(s)
    }), SECRET);
    assert.equal(leaked.inputs, false);
    assert.equal(leaked.text, false);
  } finally { await context.close(); }
});

test('a key path does not leave the Setup screen demanding a Claude operator forever', async () => {
  /**
   * THE DEFECT THIS PINS. Steps 2 and 3 register and select an OPERATOR, which is a Claude login
   * folder. A DeepSeek install never opens one — src/requirements.ts asks that path for a key and
   * nothing else — so marking them required meant a fully working install permanently displayed
   * unfinished required steps with nothing a person could do to clear them.
   *
   * Asserted through the step tags rather than an internal flag: "required" is a word on screen.
   */
  /**
   * Read the tag off each step header: `.wiz-title` and `.tag` are siblings inside `.wiz-h`.
   *
   * The FIRST version of this walked every node for text starting with the step title and passed
   * on nothing, because the fixture ships two registered operators and a selected one — so both
   * steps were `done` and the word "required" was never on screen for EITHER provider. A control
   * that cannot fail is not a control, which is why this payload has no operators at all: with
   * `done` false, the tag is exactly the required/optional answer under test.
   */
  const tagsFor = async (page) => page.evaluate(() => {
    const out = {};
    for (const h of document.querySelectorAll('#v-setup .wiz-h')) {
      const title = (h.querySelector('.wiz-title')?.textContent || '').trim();
      const tag = (h.querySelector('.tag')?.textContent || '').trim();
      if (title.startsWith('Register an operator')) out.register = tag;
      if (title.startsWith('Choose who pays')) out.pays = tag;
    }
    return out;
  });

  const unset = { operators: [], selectedOperator: null, operatorReady: false };

  const cli = await open({ setup: { ...SETUP, ...unset, provider: 'cli' } });
  try {
    await tab(cli.page, 'setup');
    const t = await tagsFor(cli.page);
    assert.equal(t.register, 'required', 'the CLI path genuinely needs an operator');
    assert.equal(t.pays, 'required', 'and needs one selected to bill');
  } finally { await cli.context.close(); }

  const ds = await open({ setup: { ...SETUP, ...unset, provider: 'deepseek' } });
  try {
    await tab(ds.page, 'setup');
    const t = await tagsFor(ds.page);
    assert.equal(t.register, 'optional', 'a key path must not demand a Claude login folder');
    assert.equal(t.pays, 'optional', 'nor a choice of which Claude login is billed');
  } finally { await ds.context.close(); }
});

/* ================================================================== *
 * Accounts
 * ================================================================== */

test('Accounts separates what is configured from what has been measured', async () => {
  const { context, page, errors } = await open();
  try {
    await tab(page, 'accounts');
    const txt = await page.textContent('#v-accounts');

    assert.match(txt, /docs-architect/);
    assert.match(txt, /sgen-support/);
    assert.match(txt, /still growing/, 'karma 1 is the warming stage');
    /* The sentence spelling this out moved to the walkthrough — it explains how to READ the
       screen rather than telling you anything to do on it. What must stay on the screen is the
       thing it was explaining: the two facts, still separate. */
    assert.match(txt, /chrome-profile/, 'the folders are still named on the cards');
    assert.match(txt, /never measured|karma/i, 'and measurement is still reported per account');
    assert.match(txt, /Under 10 karma/, 'the account Reddit filters catch must say so');
    assert.match(txt, /chrome-profile-b/);
    assert.match(txt, /missing/, 'a profile folder that is not on disk must be flagged');
    /* The standing rules moved to the walkthrough — they are constraints to know, not something
       you act on while looking at an account card. Asserted where they now live. */
    await guideSection(page);
    assert.match(await page.textContent('#guide'), /The standing rules/,
      'the rules must survive the move off the screen');
    await page.click('#guideX');
    await shot(page, '07-accounts');
    assert.deepEqual(errors, [], 'Accounts must render with a clean console');
  } finally { await context.close(); }
});

test('the operator picker chooses who pays, and can only choose a registered one', async () => {
  const { context, page, calls } = await open();
  try {
    /* The picker moved. "Model calls billed to" on Accounts was a second copy of Settings step 3
       over the same /api/operator/select endpoint — two pickers for one setting is two places to
       look when the wrong operator is billed, and two things to keep in step. Asserted where the
       surviving one lives. */
    await tab(page, 'setup');
    const step = page.locator('#v-setup .wiz').filter({ hasText: 'Choose who pays' }).first();
    const head = step.locator('.wiz-h');
    if ((await head.getAttribute('aria-expanded')) !== 'true') await head.click();
    const txt = await page.textContent('#v-setup');
    assert.match(txt, /who pays/i);

    /**
     * `not-signed-in`, not `shared-box`, and the reason is the point of the change above.
     *
     * The two pickers were fed by DIFFERENT sources — this one from /api/setup, the removed one
     * from /api/operators — and the fixture's two lists do not even hold the same people:
     * `shared-box` exists only in the second. Two controls over one setting, offering different
     * options, is exactly the drift that made the duplicate worth deleting rather than moving.
     */
    await page.selectOption('select[aria-label="Which operator pays"]', 'not-signed-in');
    await untilHit(calls, '/api/operator/select');
    const sel = hit(calls, '/api/operator/select');
    assert.equal(sel.length, 1);
    assert.equal(sel[0].body.name, 'not-signed-in');
  } finally { await context.close(); }
});

/**
 * One field, one button. The dialog used to be three buttons pressed in order (create, open,
 * check karma); the server now runs all of it (POST /api/account/add-auto) and the dialog only
 * polls and ticks. So what is asserted here is: ONE request carries the username, the dialog
 * makes none of the old three calls itself, the checklist reflects the server, and a failure
 * offers a single "Try again" that posts again for the same account.
 */
test('Add account is one field and one button; the checklist ticks itself and Try again resumes', async () => {
  const { context, page, calls } = await open();
  try {
    const steps = (states, detail = {}) => ['create', 'persona', 'open', 'signin', 'karma'].map((key, i) => ({
      key, label: { create: 'Set the account up', persona: 'Give it a voice', open: 'Open its Chrome on the Reddit sign-in page',
                    signin: 'Sign in to Reddit in the Chrome window that just opened', karma: 'Check its karma' }[key],
      state: states[i], detail: detail[key] ?? null
    }));
    let posts = 0, gets = 0;
    await page.route('**/api/account/add-auto**', async (route) => {
      const req = route.request();
      const reply = (b) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(b) });
      if (req.method() === 'POST') {
        posts++;
        calls.push({ path: '/api/account/add-auto', body: JSON.parse(req.postData() || '{}') });
        return reply({ ok: true, flow: { handle: 'New_Acct', status: 'running', steps: steps(['running', 'pending', 'pending', 'pending', 'pending']) } });
      }
      if (!new URL(req.url()).searchParams.get('handle')) return reply({ ok: true, flows: [] });
      gets++;
      /* First run: waits for the sign-in, then fails it. Second run (after Try again): finishes. */
      if (posts === 1 && gets === 1) {
        return reply({ ok: true, flow: { handle: 'New_Acct', status: 'running', steps: steps(['done', 'done', 'done', 'running', 'pending'], { signin: 'waiting for you to sign in…' }) } });
      }
      if (posts === 1) {
        return reply({ ok: true, flow: { handle: 'New_Acct', status: 'failed', failedStep: 'signin',
          error: 'That Chrome window is signed in as someone_else, not New_Acct.',
          steps: steps(['done', 'done', 'done', 'failed', 'pending'], { signin: 'That Chrome window is signed in as someone_else, not New_Acct.' }) } });
      }
      return reply({ ok: true, flow: { handle: 'New_Acct', status: 'done', karma: 5, message: 'Added — New_Acct, karma 5',
        steps: steps(['done', 'done', 'done', 'done', 'done']) } });
    });

    await tab(page, 'accounts');
    await openAddAccount(page);
    const inputs = await page.locator('#dialogBody input:visible').count();
    assert.equal(inputs, 1, 'only the username is on show — the rest is folded under "More"');

    await page.fill('input[aria-label="Their Reddit username"]', 'New_Acct');
    await page.locator('#dialogBody button', { hasText: 'Add account' }).click();
    await page.waitForFunction(
      () => /Sign in to Reddit in the Chrome window that just opened/.test(document.querySelector('#dialogBody')?.textContent || ''),
      null, { timeout: 6000 });
    await page.waitForFunction(
      () => /signed in as someone_else/.test(document.querySelector('#dialogBody')?.textContent || ''),
      null, { timeout: 8000 });
    assert.equal(await page.locator('#dialogBody .add-step[data-step="signin"]').getAttribute('data-state'), 'failed');
    assert.equal(await page.locator('#dialogBody .add-step[data-step="create"]').getAttribute('data-state'), 'done');

    await page.locator('#dialogBody button', { hasText: 'Try again' }).click();
    await page.waitForFunction(
      () => /Added — New_Acct, karma 5/.test(document.querySelector('#dialogBody')?.textContent || ''),
      null, { timeout: 8000 });

    const added = hit(calls, '/api/account/add-auto');
    assert.equal(added.length, 2, 'one press, one Try again');
    assert.equal(added[0].body.handle, 'New_Acct');
    assert.equal(added[1].body.handle, 'New_Acct', 'Try again resumes the same account');
    assert.equal(hit(calls, '/api/account/create').length, 0, 'the dialog no longer drives the steps itself');
    assert.equal(hit(calls, '/api/account/open').length, 0);
    assert.equal(hit(calls, '/api/run').filter((c) => c.body.key === 'check-karma').length, 0);
  } finally { await context.close(); }
});

/* ================================================================== *
 * Today
 * ================================================================== */

test('Today plans per account against measured karma, and never invents a number', async () => {
  const { context, page, errors } = await open();
  try {
    await tab(page, 'today');
    const txt = await page.textContent('#v-today');

    assert.match(txt, /docs-architect/);
    assert.match(txt, /getting known/, 'karma 212 is stage 2');
    /* The measurement and the target it is being planned against must BOTH be on screen;
       how they are worded ("500 needed" vs "212 / 500 karma") is presentation. */
    assert.match(txt, /212/, 'the measured karma must be shown');
    assert.match(txt, /500/, 'and the target it is being planned against');
    assert.match(txt, /brand new/, 'karma 1 is stage 1');
    assert.match(txt, /Write .*comments/, 'the daily instruction must be there');
    assert.match(txt, /signed-out window/, 'the only way to see a quiet removal');
    /* The hard lines moved to the walkthrough: five red rules and a paragraph, at the bottom of
       the screen the app OPENS on, read once and scrolled past every day after. They are still
       the only statement in the product of what it refuses to do, so this asserts they survived
       the move rather than that they sit on Today. */
    await guideSection(page);
    const gTxt = await page.textContent('#guide');
    assert.match(gTxt, /Never, at any point/);
    assert.match(gTxt, /vote manipulation/);
    assert.match(gTxt, /redbot cannot do this part/,
      'the tool must say plainly what it cannot count');
    await shot(page, '08-today');
    assert.deepEqual(errors, [], 'Today must render with a clean console');
  } finally { await context.close(); }
});

/**
 * The day's checklist has to be startable, not just readable.
 *
 * Every line on it was a `<div>` with a `[ ]` in front — "Write 3 comments" is the entire job of
 * the product and it was a caption. This pins the two halves of the fix: the steps redbot CAN
 * start are buttons that land on the screen that does the work, and the one it cannot start
 * honestly (checking a comment from a signed-out browser redbot does not drive) is still text.
 * A button that cannot work is worse than a sentence.
 */
test('the day\'s checklist starts the work, and lands on the screen that does it', async () => {
  const { context, page } = await open();
  try {
    await tab(page, 'today');
    await page.waitForSelector('#v-today button.todo', { timeout: 5000 });

    const write = page.locator('#v-today button.todo').filter({ hasText: /comments/i }).first();
    assert.ok(await write.isVisible(), '"Write N comments" must be a control');

    await write.click();
    await page.waitForFunction(() => !document.querySelector('#v-discovery')?.hidden,
                               null, { timeout: 5000 });
    assert.ok(await page.isHidden('#v-today'), 'it must land on Threads, not just toast');

    /* The account is chosen for the person, so Threads collects as the account whose row they
       clicked rather than as whoever was last used there. */
    const chosen = await page.evaluate(() => localStorage.getItem('redbot.collectAccount'));
    assert.equal(chosen, 'docs-architect', 'the clicked account must be the one Threads collects as');
  } finally { await context.close(); }
});

test('a step redbot cannot honestly start stays text, not a dead button', async () => {
  const { context, page } = await open();
  try {
    await tab(page, 'today');
    await page.waitForSelector('#v-today button.todo', { timeout: 5000 });

    const signedOut = page.locator('#v-today .todo').filter({ hasText: /signed-out window/i }).first();
    assert.ok(await signedOut.isVisible(), 'the signed-out check must still be on the list');
    const tag = await signedOut.evaluate((n) => n.tagName);
    assert.equal(tag, 'DIV', 'it needs a browser redbot does not drive — it must not look clickable');
  } finally { await context.close(); }
});

test('picking an account on the rail narrows the day to it, and widens back', async () => {
  const { context, page } = await open();
  try {
    await tab(page, 'today');
    await page.waitForSelector('#v-today .job', { timeout: 5000 });
    assert.equal(await page.locator('#v-today .job').count(), 2,
      'with nothing picked, the day is planned for every account');

    await page.click('#v-today button.acct:has-text("docs-architect")');
    await page.waitForSelector('#v-today button.acct[aria-pressed="true"]', { timeout: 5000 });
    assert.equal(await page.locator('#v-today .job').count(), 1,
      'picking an account must narrow the checklist to that account');
    assert.match(await page.locator('#v-today .job .jmeta').textContent(), /docs-architect/,
      'and the remaining checklist must be the picked account\'s');

    /* The way back must be visible on the panel itself, not a hidden toggle. */
    await page.click('#v-today button:has-text("Show every account")');
    await page.waitForFunction(
      () => document.querySelectorAll('#v-today .job').length === 2, null, { timeout: 5000 });
    assert.equal(await page.locator('#v-today button.acct[aria-pressed="true"]').count(), 0,
      'widening back must clear the pressed state on the rail');
  } finally { await context.close(); }
});

test('Check karma now probes the account whose card it sits on', async () => {
  const { context, page, calls } = await open();
  try {
    await tab(page, 'today');
    await page.click('text=Check karma now >> nth=1');
    await until(() => hit(calls, '/api/run').some((c) => c.body.key === 'check-karma'),
                'the karma probe');
    const probe = hit(calls, '/api/run').filter((c) => c.body.key === 'check-karma');
    assert.ok(probe.length >= 1);
    assert.equal(probe[0].body.account, 'sgen-support',
      'the second card must probe the second account, not whichever is first');
  } finally { await context.close(); }
});

test('the unattended loop starts with an account and an interval, and never publishes', async () => {
  const { context, page, calls } = await open();
  try {
    /* The loop is configuration — set once, runs for days — so it moved to Settings, in a fold
       that opens itself when the loop is running. */
    await openLoop(page);
    const txt = await page.textContent('#v-setup');
    assert.match(txt, /never publishes/, 'the loop must state its own limit');
    assert.match(txt, /Approving and sending stays yours/);

    /* The default is the rotation over every account (tools/product/rotation.mjs), at any hour —
       it no longer rests through the operator's shift, so the label must not say it does. */
    assert.match(txt, /All accounts, any hour/, 'the rotation option must say it runs at any hour');
    assert.doesNotMatch(txt, /outside the operator shift/, 'the old off-shift-only label is gone');
    assert.match(txt, /skips any account whose Chrome is open during the operator.s shift/);
    await page.click('text=Start the loop');
    await untilHit(calls, '/api/auto/start');
    const started = hit(calls, '/api/auto/start');
    assert.equal(started.length, 1);
    assert.equal(started[0].body.rotate, true, 'the default must rotate every account');
    assert.equal(started[0].body.everyMinutes, 10);
  } finally { await context.close(); }
});

test('the unattended loop can still be started for one chosen account and interval', async () => {
  const { context, page, calls } = await open();
  try {
    await openLoop(page);
    await page.locator('#v-setup details.fold').filter({ hasText: 'Run it on its own' }).first()
      .locator('select.sel').first().selectOption('docs-architect');
    await page.click('text=Start the loop');
    await untilHit(calls, '/api/auto/start');
    const started = hit(calls, '/api/auto/start');
    assert.equal(started.length, 1);
    assert.equal(started[0].body.account, 'docs-architect');
    assert.equal(started[0].body.rotate, undefined);
    assert.equal(started[0].body.everyMinutes, 60, 'the default interval must be carried');
  } finally { await context.close(); }
});

test('the loop shows a stop button and its tail while it is running', async () => {
  const { context, page, calls } = await open({
    pulse: makePulse(NOW, {
      auto: { running: true, account: 'docs-architect', everyMinutes: 60,
              startedAt: new Date(NOW).toISOString(),
              log: ['collecting from r/wordpress', 'scored 4 threads'] }
    })
  });
  try {
    /* The loop moved to Settings, in a fold that opens itself while it is running. */
    await openLoop(page);
    await page.waitForFunction(
      () => /running as/.test(document.querySelector('#v-setup')?.textContent || ''),
      null, { timeout: 8000 });
    /* Read from Settings, where the loop now is — the waitForFunction above already moved to
       `#v-setup` and this line was left behind reading Today. */
    const txt = await page.textContent('#v-setup');
    assert.match(txt, /running as docs-architect/);
    assert.match(txt, /scored 4 threads/, 'the loop\'s own output must be visible');

    await page.click('text=Stop the loop');
    await untilHit(calls, '/api/auto/stop');
    assert.equal(hit(calls, '/api/auto/stop').length, 1);
  } finally { await context.close(); }
});

/* ================================================================== *
 * Results and the Log
 * ================================================================== */

test('Results reports an empty screen rather than a screen of zeroes', async () => {
  const { context, page, errors } = await open();
  try {
    await tab(page, 'outcomes');
    const txt = await page.textContent('#v-outcomes');
    assert.match(txt, /(nothing has been sent|no reply has been published)/i,
      'the screen must state the absence in words');
    /* `exist(s)`: the sentence now has a plural subject ("votes, replies and removals") after the
       two explanatory paragraphs here were cut to one line and the reasoning moved to the
       walkthrough. What this asserts is that the empty state still SAYS WHY it is empty rather
       than being blank — that is the property, not the conjugation. */
    assert.match(txt, /only exists? after something is sent/,
      'the empty state must explain itself, not just be blank');
    assert.match(txt, /karma/, 'what HAS been measured still shows');
    assert.match(txt, /212/);

    /**
     * All four checkpoints must be NAMED even though none has run. "The 24h reading has not
     * been taken" and "there was nothing to take it on" are different facts, and a screen
     * that simply omits the row cannot tell you which one you are looking at.
     */
    for (const cp of ['immediate', '1h', '24h', '7d']) {
      assert.match(txt, new RegExp(cp.replace('.', '\\.')), `checkpoint ${cp} must be listed`);
    }
    assert.equal((txt.match(/not run/g) || []).length, 4,
      'every checkpoint must report "not run" — the fixture has no checkpoint readings');
    assert.ok(!/\b0 votes\b|\bestimated\b|\bprojected\b/i.test(txt),
      'an unreached checkpoint must never be dressed up as a measured zero');
    await shot(page, '09-results');
    assert.deepEqual(errors, [], 'Results must render with a clean console');
  } finally { await context.close(); }
});

test('the Log screen reconstructs the run from the server, and lists past runs', async () => {
  const { context, page, errors } = await open();
  try {
    await tab(page, 'logs');
    await page.waitForFunction(
      () => /karma 212/.test(document.querySelector('#logStream')?.textContent || ''),
      null, { timeout: 8000 });

    assert.match(await page.textContent('#logCmd'), /redbot probe-karma/,
      'the log must name the command that produced it');
    assert.match(await page.textContent('#logMeta'), /finished · exit 0/);
    assert.match(await page.textContent('#logStream'), /attaching to chrome-profile-a/);

    /* Past runs are reachable, and an interrupted one is labelled as such. */
    const opts = await page.$$eval('#logPick option', (n) => n.map((o) => o.textContent));
    assert.match(opts[0], /Live \/ most recent/, 'the useful default stays first');
    assert.ok(opts.some((o) => /interrupted/.test(o)),
      'a run with no footer must be listed as interrupted, not as complete');
    assert.match(await page.textContent('#logCap'), /2 kept \(newest 500\)/);

    await shot(page, '10-logs');
    assert.deepEqual(errors, [], 'the Log must render with a clean console');
  } finally { await context.close(); }
});

test('a run already in flight is picked up on load and followed', async () => {
  const { context, page } = await open({
    runLog: { ...RUN_LOG_IDLE, running: true, done: false, code: null }
  });
  try {
    /* The buffer lives on the server, so a reload must re-attach rather than show an idle
       console — which reads as "it stopped". */
    await page.waitForFunction(() => !document.querySelector('#v-logs')?.hidden,
                               null, { timeout: 8000 });
    assert.equal(await page.textContent('#nLog'), '●', 'the bar must mark a live run');
  } finally { await context.close(); }
});

/* ================================================================== *
 * Responsive — the sweep that caught two shipped defects
 * ================================================================== */

const WIDTHS = [
  { w: 1920, h: 1080, name: '1920' },
  { w: 1280, h: 900, name: '1280' },
  { w: 768, h: 1024, name: '768' },
  { w: 390, h: 844, name: '390' }
];

for (const { w, h, name } of WIDTHS) {
  test(`nothing overflows sideways at ${name}px, on any screen`, async () => {
    const { context, page } = await open({ viewport: { width: w, height: h } });
    try {
      for (const v of ['today', 'accounts', 'review', 'discovery', 'outcomes', 'logs']) {
        await tab(page, v);
        const over = await page.evaluate(() =>
          document.documentElement.scrollWidth - document.documentElement.clientWidth);
        assert.ok(over <= 1, `${v} at ${name}px overflows by ${over}px`);
        await shot(page, `resp-${name}-${v}`);
      }
    } finally { await context.close(); }
  });
}

/**
 * The document-level sweep above cannot see this class of defect, and shipped past it.
 *
 * `body > section.sheet` is `overflow-y:auto`, and CSS computes the OTHER axis to `auto` too
 * when one axis is non-visible. So a child wider than the phone did not grow the document —
 * it scrolled inside the pane, `documentElement.scrollWidth` stayed exactly the viewport
 * width, and every assertion above passed while half the Accounts screen sat off the right
 * edge of a 390px phone.
 *
 * Measured on the shipped CSS at a 360px viewport: `.grid2` was 312px wide while its computed
 * `grid-template-columns` read `1080px`, and `.cards` rendered 1080px wide with its right edge
 * at x=1104 — while `documentElement.scrollWidth` sat at exactly 360.
 *
 * Cause, confirmed by re-arming that one declaration at runtime and watching the overflow come
 * back (0px -> 94px at 390px): the `@media (max-width:1200px)` collapse used
 * `grid-template-columns:1fr`, whose track minimum is `auto` — so the track could not shrink
 * below its content's min-content width. `minmax(0,1fr)` gives it a real zero floor.
 *
 * Asserted on the SECTION, not the document, so the next person to add a wide child inside a
 * scrolling pane hears about it.
 */
for (const { w, h, name } of [{ w: 390, h: 844, name: '390' }, { w: 768, h: 1024, name: '768' }]) {
  test(`no screen scrolls sideways inside its own pane at ${name}px`, async () => {
    const { context, page } = await open({ viewport: { width: w, height: h } });
    try {
      for (const v of ['today', 'accounts', 'review', 'discovery', 'outcomes', 'logs']) {
        await tab(page, v);
        const over = await page.evaluate(() => {
          const sec = [...document.querySelectorAll('body > section')].find((s) => !s.hidden);
          if (!sec) return { id: null, over: 0 };
          return { id: sec.id, over: sec.scrollWidth - sec.clientWidth };
        });
        assert.ok(over.over <= 1,
          `${v} at ${name}px: ${over.id} scrolls sideways by ${over.over}px inside its own pane`);
      }
    } finally { await context.close(); }
  });
}

test('the Threads table is not collapsed to a hairline on a wide screen', async () => {
  /**
   * The shipped defect this pins: `body > section` is a bounded column flex container, and a
   * scroll container's automatic minimum size is 0 — so the table's wrapper was squeezed to
   * 2px tall while rendering at its full width inside. The data was all there and clipped to
   * a hairline, which looked exactly like "no threads collected" under a heading reporting 48.
   *
   * Only reproducible at >= 1200px: below that a media query switches to display:block.
   */
  const { context, page } = await open({ viewport: { width: 1900, height: 1000 } });
  try {
    await tab(page, 'discovery');
    const height = await page.evaluate(() => {
      const t = document.querySelector('#v-discovery table');
      return t ? t.closest('div').getBoundingClientRect().height : -1;
    });
    assert.ok(height > 100, `the table's box collapsed to ${height}px — the hairline defect is back`);
  } finally { await context.close(); }
});

test('a full Threads screen scrolls inside its tables rather than growing without limit', async () => {
  /**
   * The complement to the hairline test above. That one pins the table's box against being
   * squeezed to nothing; this pins it against the opposite failure, which shipped just as long.
   *
   * Measured before the cap, with 25 collected rows and 40 dropped: 6105px of screen inside an
   * 820px pane at 1600x1000, and 20114px on a phone. `.grid3` stretches its three panels to the
   * tallest of them, so the funnel and the drop breakdown were each pulled to 2591px to match a
   * table nobody could see the end of — roughly 2200px of each was empty.
   *
   * Asserts GEOMETRY, not a class name, on purpose: how the cap is implemented is exactly what a
   * redesign is allowed to change. That the screen stays bounded, and that bounding it does not
   * cost a single row, is not.
   */
  const base = makeState(NOW).discovery;
  const heavy = makeState(NOW, {
    discovery: {
      ...base,
      total: 4812, offset: 0, limit: 25,
      items: Array.from({ length: 25 }, (_, i) => ({
        threadId: `t${i}`, title: `Thread number ${i} — a title long enough to wrap its column`,
        permalink: `https://www.reddit.com/r/WordPress/comments/${i}/x/`,
        verdict: 'contribute', score: 99 - i,
        thesis: { whatNew: `what row ${i} would add that nobody on the thread has said` },
        reasons: ['seeded'], subreddit: 'WordPress', comments: 3 + i,
        ageText: `${1 + i} hr ago`, draftId: null, draftStatus: null
      })),
      dropped: Array.from({ length: 40 }, (_, i) => ({
        threadId: `d${i}`, title: `Dropped thread ${i} — refused before any model call`,
        permalink: `https://www.reddit.com/r/WordPress/comments/d${i}/x/`,
        subreddit: 'WordPress', kind: 'too-old',
        detail: `why row ${i} stopped here, in the prefilter's own words`,
        ageText: `${2 + i} hr ago`, commentCount: i
      })),
      /* The page this fixture actually supplies. `droppedLimit` must match `dropped.length` or
         the screen's own pager would caption 40 rendered rows "showing 1-25". */
      droppedTotal: 3612, droppedOffset: 0, droppedLimit: 40
    }
  });

  const { context, page } = await open({ state: heavy, viewport: { width: 1600, height: 1000 } });
  try {
    await tab(page, 'discovery');
    const m = await page.evaluate(() => {
      const sec = document.querySelector('#v-discovery');
      return {
        screenH: sec.scrollHeight,
        rows: sec.querySelectorAll('tbody tr').length,
        tables: [...sec.querySelectorAll('table')].map((t) => {
          const box = t.closest('div');
          return {
            boxH: Math.round(box.getBoundingClientRect().height),
            scrolls: box.scrollHeight > box.clientHeight + 1
          };
        })
      };
    });

    /* Every row is still THERE. A screen that stayed short by rendering fewer rows would pass a
       height assertion on its own and fail the operator, which is the whole point of the list. */
    assert.equal(m.rows, 65, `expected 25 collected + 40 dropped rows, rendered ${m.rows}`);
    assert.ok(m.screenH < 2600,
      `Threads grew to ${m.screenH}px of scroll — its tables are not holding their own height`);
    m.tables.forEach((t, i) => {
      assert.ok(t.scrolls,
        `table ${i} (${t.boxH}px) is not scrolling — its rows are stretching the screen instead`);
      assert.ok(t.boxH > 100, `table ${i} collapsed to ${t.boxH}px`);
    });
  } finally { await context.close(); }
});

test('no caption drops below the readability floor on a phone', async () => {
  /**
   * Measured 2026-07-24: 22 elements rendered between 10.08px and 10.96px at phone widths —
   * the uppercase mono captions that say what the number above them MEANS. The fix must be
   * carried through any restyle, so it is asserted rather than trusted.
   */
  const { context, page } = await open({ viewport: { width: 390, height: 844 } });
  try {
    const offenders = [];
    for (const v of ['today', 'accounts', 'review', 'discovery', 'outcomes']) {
      await tab(page, v);
      const small = await page.evaluate(() => {
        const out = [];
        for (const n of document.querySelectorAll('body *')) {
          if (n.offsetParent === null && n !== document.body) continue;
          const direct = [...n.childNodes]
            .filter((c) => c.nodeType === 3 && c.textContent.trim())
            .map((c) => c.textContent.trim()).join(' ');
          if (!direct) continue;
          const px = parseFloat(getComputedStyle(n).fontSize);
          if (px < 11) out.push({ px: Math.round(px * 100) / 100, text: direct.slice(0, 40) });
        }
        return out;
      });
      for (const s of small) offenders.push(`${v}: ${s.px}px "${s.text}"`);
    }
    assert.deepEqual(offenders, [],
      `text below the 11px floor on a phone:\n  ${offenders.join('\n  ')}`);
  } finally { await context.close(); }
});

test('light theme renders every screen without a console error', async () => {
  const { context, page, errors } = await open({ theme: 'light' });
  try {
    for (const v of ['today', 'accounts', 'review', 'discovery', 'outcomes', 'logs']) {
      await tab(page, v);
      await shot(page, `light-${v}`);
    }
    assert.deepEqual(errors, [], 'the light theme must render as cleanly as the dark one');
  } finally { await context.close(); }
});

/**
 * THE TWO LISTS ON THREADS CARRY THEIR OWN PAGER.
 *
 * "Collected threads" has always had one. "Collected, not assessed" had a caption — "showing the
 * 25 most recent of 3612" — which stated the limit and offered no way past it: the other 3587 were
 * in the database, counted in the heading above them, and unreachable from the screen.
 *
 * The failure this pins is the cheap way to add the second control: pointing it at the first one's
 * position. Then Older on the refusals silently pages the assessed list above it, and the reader
 * loses the row they were looking at to a click on a different table.
 *
 * Driven through the pagers' accessible names rather than their classes, and asserted on the
 * REQUEST each click makes — which is the only way to tell a real second page from a slice of one
 * that had already been fetched.
 */
test('each Threads list pages on its own — the refusals and the assessed do not share a cursor', async () => {
  const base = makeState(NOW).discovery;
  const heavy = makeState(NOW, {
    discovery: {
      ...base,
      total: 4812, offset: 0, limit: 25,
      items: Array.from({ length: 25 }, (_, i) => ({
        threadId: `t${i}`, title: `Assessed thread ${i}`,
        permalink: `https://www.reddit.com/r/WordPress/comments/t${i}/x/`,
        verdict: 'contribute', score: 99 - i, thesis: { whatNew: `row ${i}` },
        reasons: ['seeded'], subreddit: 'WordPress', comments: i,
        ageText: `${1 + i} hr ago`, draftId: null, draftStatus: null
      })),
      dropped: Array.from({ length: 25 }, (_, i) => ({
        threadId: `d${i}`, title: `Refused thread ${i}`,
        permalink: `https://www.reddit.com/r/WordPress/comments/d${i}/x/`,
        subreddit: 'WordPress', kind: 'too-old', detail: `why ${i} stopped`,
        ageText: `${2 + i} hr ago`, commentCount: i
      })),
      droppedTotal: 3612, droppedOffset: 0, droppedLimit: 25
    }
  });

  const { context, page, calls } = await open({ state: heavy, viewport: { width: 1600, height: 1000 } });
  try {
    await tab(page, 'discovery');

    /* Serve each list its OWN rows, so a shared cursor shows up as the wrong titles appearing
       in the wrong table rather than as two identical-looking pages. Registered after open(),
       which is what puts it ahead of the default /api/page handler. */
    await page.route('**/api/page**', async (route) => {
      const q = Object.fromEntries(new URL(route.request().url()).searchParams);
      /* This handler SHADOWS the one open() installed, so the recording has to happen here too
         — `calls` is the same array, and without this the click looks like it asked for nothing. */
      calls.push({ path: '/api/page', query: q, body: {} });
      const offset = Number(q.offset) || 0, limit = Number(q.limit) || 25;
      const dropped = q.list === 'dropped';
      return route.fulfill({
        status: 200, contentType: 'application/json; charset=utf-8',
        body: JSON.stringify({
          list: q.list, total: dropped ? 3612 : 4812, offset, limit,
          rows: Array.from({ length: limit }, (_, i) => (dropped
            ? { threadId: `d${offset + i}`, title: `Refused thread ${offset + i}`,
                permalink: `/r/WordPress/comments/d${offset + i}`, subreddit: 'WordPress',
                kind: 'too-old', detail: `why ${offset + i} stopped`,
                ageText: '3 hr ago', commentCount: i }
            : { threadId: `t${offset + i}`, title: `Assessed thread ${offset + i}`,
                permalink: `/r/WordPress/comments/t${offset + i}`, verdict: 'contribute',
                score: 90 - i, thesis: { whatNew: `row ${offset + i}` }, reasons: ['seeded'],
                subreddit: 'WordPress', comments: 7, ageText: '2 h ago',
                draftId: null, draftStatus: null }))
        })
      });
    });

    /* Both controls must exist. Before this change there was exactly one Older on the screen. */
    const olderDropped = page.getByRole('button', { name: 'Next page of dropped' });
    const olderThreads = page.getByRole('button', { name: 'Next page of threads' });
    assert.equal(await olderDropped.count(), 1, 'the refusals table has no pager of its own');
    assert.equal(await olderThreads.count(), 1, 'the assessed table lost its pager');

    const pageCalls = () => calls.filter((c) => c.path === '/api/page');
    const before = pageCalls().length;

    await olderDropped.click();
    await page.waitForFunction(
      (n) => document.body.textContent.includes('Refused thread 25') || n, null, { timeout: 5000 }
    ).catch(() => {});

    const asked = pageCalls().slice(before);
    assert.ok(asked.length >= 1, 'Older on the refusals asked the server for nothing');
    assert.equal(asked[0].query.list, 'dropped',
      `Older on the refusals asked for "${asked[0].query.list}" — the two lists share a cursor`);
    assert.equal(asked[0].query.offset, '25', 'the refusals did not advance by their own page size');

    /* The assessed list must be exactly where it was left: same first row, same caption. */
    const after = await page.evaluate(() => {
      const sec = document.querySelector('#v-discovery');
      const tables = sec.querySelectorAll('table');
      /* The TITLE LINK, not the row's textContent: a row concatenates its cells with no
         separator ("Refused thread 25" + "3 hr ago" reads as "Refused thread 253 hr ago"),
         which makes every boundary assertion on the whole row a trap. */
      const firstRow = (t) => t?.querySelector('tbody tr a')?.textContent || '';
      return {
        assessedFirst: firstRow(tables[0]),
        refusedFirst: firstRow(tables[1]),
        captions: [...sec.querySelectorAll('[aria-label$="page range"]')].map((e) => e.textContent)
      };
    });
    assert.equal(after.assessedFirst, 'Assessed thread 0',
      `paging the refusals moved the assessed list to "${after.assessedFirst}"`);
    assert.equal(after.refusedFirst, 'Refused thread 25',
      `the refusals did not advance — first row is "${after.refusedFirst}"`);
    assert.ok(after.captions.some((c) => /1–25 of 4,812/.test(c)),
      `the assessed caption moved: ${JSON.stringify(after.captions)}`);
    assert.ok(after.captions.some((c) => /26–50 of 3,612/.test(c)),
      `the refusals caption did not advance: ${JSON.stringify(after.captions)}`);
  } finally { await context.close(); }
});

/**
 * PULLING TAKES ONLY WHAT WAS TICKED.
 *
 * The shared account list is written by whoever else pushes to it, so "Pull accounts" used to mean
 * "create every account on it here" — one Apply button and no way to say that one of them is not
 * this machine's to run. Two people sharing a list could not each keep their own accounts.
 *
 * Asserted on the REQUEST the dialog makes, because that is the only thing that decides what gets
 * written. A dialog that renders switches and then posts the whole list would look identical.
 */
test('Pull accounts asks for the ticked accounts and no others', async () => {
  const { context, page, calls } = await open({ viewport: { width: 1400, height: 1000 } });
  try {
    const PLAN = {
      ok: true, listVersion: 4, actionable: 3,
      plan: [
        { handle: 'Alpha_Acct', action: 'create' },
        { handle: 'Beta_Acct', action: 'update', changed: ['role'] },
        { handle: 'Delta_Acct', action: 'create' },
        { handle: 'Gamma_Acct', action: 'unchanged' }
      ],
      withdrawn: ['Old_Acct']
    };
    /**
     * The "Dashboard sync" fold only exists once sync is configured, and the shared fixture has
     * none — so this supplies it, in the shape server.mjs builds: available, an endpoint, and both
     * tokens present. Without it there is no Pull accounts button to press at all.
     */
    await page.route('**/api/setup*', async (route) => route.fulfill({
      status: 200, contentType: 'application/json; charset=utf-8',
      body: JSON.stringify({
        ...SETUP,
        sync: {
          available: true, url: 'https://dash.example', urlFromEnv: false,
          installId: '6d785e58-f4e0-4380-8713-3ff60c392f69',
          pushToken: { present: true, from: 'vault', hint: 'a1b2' },
          shareToken: { present: true, from: 'vault', hint: 'c3d4' }
        }
      })
    }));

    /* Registered after open(), which is what puts it ahead of the default handler — and it has to
       record into `calls` itself, because shadowing that handler also shadows its recorder. */
    await page.route('**/api/sync/accounts/**', async (route) => {
      const path = new URL(route.request().url()).pathname;
      let body = {};
      try { body = JSON.parse(route.request().postData() || '{}'); } catch { /* not json */ }
      calls.push({ path, body });
      const json = (b) => route.fulfill({
        status: 200, contentType: 'application/json; charset=utf-8', body: JSON.stringify(b)
      });
      if (path.endsWith('/plan')) return json(PLAN);
      /* Answer the way the server does for the selection it was sent. */
      const picked = Array.isArray(body.handles) ? body.handles : [];
      return json({ ok: true, applied: picked.length, selected: picked.length,
                    actionable: 3, remaining: 3 - picked.length, withdrawn: PLAN.withdrawn });
    });

    /* open() has already navigated, and /api/setup is fetched on load — so the routes above were
       registered too late to shape the Settings panel that was built. Reload through them. */
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(
      () => document.querySelector('#nRev')?.textContent === '3', null, { timeout: 15000 });

    await tab(page, 'setup');
    /* 4.0.0 moved Dashboard sync inside the collapsed "Advanced" fold, so two disclosures stand
       between the panel and the button — opened outer first, the way a person does. `.last()`
       is the innermost match: the Advanced fold also contains the text "Dashboard sync". */
    for (const name of ['Advanced', 'Dashboard sync']) {
      const d = page.locator('#v-setup details.fold').filter({ hasText: name }).last();
      if (!(await d.evaluate((n) => n.open))) await d.locator('summary').first().click();
    }
    const fold = page.locator('#v-setup details.fold').filter({ hasText: 'Dashboard sync' }).last();

    await fold.getByRole('button', { name: 'Pull accounts' }).click();
    await page.waitForSelector('#dialog:not([hidden])', { timeout: 5000 });

    /* Only the three that would CHANGE get a switch; the unchanged one is context. */
    const switches = page.locator('#dialogBody .src-row .sw');
    assert.equal(await switches.count(), 3,
      'every account that would change must be individually selectable, and only those');

    const pull = page.getByRole('button', { name: 'Pull selected' });
    assert.equal(await pull.isDisabled(), true,
      'nothing is ticked yet — pulling must not be offered as a one-click default');

    await page.getByRole('button', { name: 'Pull Alpha_Acct onto this machine' }).click();
    await page.getByRole('button', { name: 'Pull Delta_Acct onto this machine' }).click();
    assert.equal(await pull.isDisabled(), false, 'two accounts are ticked and pulling is still refused');

    const before = calls.filter((c) => c.path.endsWith('/apply')).length;
    await pull.click();
    await page.waitForFunction(
      () => !!document.querySelector('#dialogBody .note'), null, { timeout: 5000 });

    const applied = calls.filter((c) => c.path.endsWith('/apply')).slice(before);
    assert.equal(applied.length, 1, 'the dialog did not ask the server to apply anything');
    const sent = applied[0].body.handles;
    assert.deepEqual([...sent].sort(), ['Alpha_Acct', 'Delta_Acct'],
      `the dialog asked for ${JSON.stringify(sent)} — an untouched account was included`);
    assert.ok(!sent.includes('Beta_Acct'), 'an account nobody ticked was requested');
    assert.ok(!sent.includes('Gamma_Acct'), 'an unchanged account was requested');

    /* The receipt names what was left behind, so a partial pull cannot read as a whole one. */
    const receipt = await page.locator('#dialogBody').textContent();
    assert.match(receipt, /2 account\(s\) pulled/);
    assert.match(receipt, /1 account\(s\) on the shared list were left/);
  } finally { await context.close(); }
});

/* ================================================================== *
 * Updating — and the answer a machine that cannot update gives
 * ================================================================== */

test('an installation that cannot self-update is never told it is on the latest', async () => {
  /**
   * THE DEFECT THIS PINS, at the exact line where it reached a person.
   *
   * electron-updater resolves `checkForUpdates()` with NULL — not an error — when its updater is
   * inactive (AppUpdater.js:253). On Linux that is every run not started from an AppImage, which
   * `AppImageUpdater.js:18` keys on `process.env.APPIMAGE`. electron/updater.mjs now turns that
   * into `phase: 'unavailable'` with a reason, but the button handler still had three arms —
   * error, available, and everything else — so 'unavailable' landed in "everything else" and
   * toasted "You are on the latest." A machine that could not update itself gave the most
   * reassuring sentence on the screen, identical to a genuinely current one.
   *
   * Asserted on the TOAST, because the toast is the whole of what the button says.
   */
  const { context, page } = await open({
    desktopUpdates: {
      phase: 'unavailable', current: '3.5.1', latest: null, newer: false, percent: 0,
      supported: true,
      reason: 'in-place update needs the AppImage build, and this process did not start from one '
        + '(APPIMAGE is unset). Download the new AppImage from the release page.'
    }
  });
  try {
    await page.click('#updateBtn');
    /* `#toast` is the app's one announcement element (index.html:1810). It is cleared after
       1.9s, so the text is read the moment it is non-empty rather than after a fixed wait. */
    await page.waitForFunction(() => (document.querySelector('#toast')?.textContent || '').trim().length > 0,
      null, { timeout: 10_000 });
    const toastText = await page.textContent('#toast');

    assert.match(toastText, /AppImage/, 'the toast must name the actual cause');
    assert.doesNotMatch(toastText, /on the latest/i,
      'a machine that cannot update must never be told it is up to date');
  } finally { await context.close(); }
});

test('a genuinely up-to-date desktop install still says so', async () => {
  /* The control for the test above: 'none' must keep its reassuring answer, or the fix has simply
     moved the lie somewhere else. */
  const { context, page } = await open({
    desktopUpdates: { phase: 'none', current: '3.5.1', latest: '3.5.1', newer: false, percent: 0, supported: true, reason: null }
  });
  try {
    await page.click('#updateBtn');
    await page.waitForFunction(() => (document.querySelector('#toast')?.textContent || '').trim().length > 0,
      null, { timeout: 10_000 });
    assert.match(await page.textContent('#toast'), /on the latest/i);
  } finally { await context.close(); }
});

/**
 * THE ZONE ON THE CARD IS A MEASUREMENT, AND AN UNMEASURED ONE SAYS SO.
 *
 * `accounts.timezone` was typed into a box on this screen, and the box defaulted to `Asia/Manila`.
 * On the machine this was found on, EVERY account claimed Manila while the connection left the
 * United States — the property being that not one of the values had been measured, which is what
 * made them all agree with each other and with nothing else. The card could not reveal it: a zone
 * printed on its own looks the same whether a person guessed it or a browser reported it. That indistinguishability IS the defect,
 * which is why the timestamp is asserted here and not treated as trim.
 *
 * BOTH STATES IN ONE RENDER, deliberately. The two cards sit side by side, so the contrast is the
 * assertion — a test that only ever saw the measured one would pass against a renderer that had
 * quietly collapsed the two states into the same line, which is the regression that matters.
 */
test('the card dates the timezone it shows, and says so when nothing has measured one', async () => {
  const state = makeState(NOW);

  /**
   * Real wall-clock, not the frozen NOW. `ago()` reads the BROWSER's clock and this suite does not
   * freeze it (the checkpoint rows above build their timestamps from `Date.now()` for the same
   * reason). Four minutes renders as "4m ago" with minutes of slack for the run's own duration.
   */
  const measuredAt = new Date(Date.now() - 4 * 60_000).toISOString();

  state.accounts = state.accounts.map((a) => (a.handle === 'docs-architect'
    ? { ...a,
        timezone: 'America/Los_Angeles',
        location: { timezone: 'America/Los_Angeles', at: measuredAt,
                    countryCode: 'US', city: 'San Jose', via: 'browser' } }
    /* Left in exactly the state an UNMEASURED account is in — a zone sitting in the column with
       no `account_locations` row behind it. That is the state 0018 was written to clear and the
       one every account reached by the old typed-zone path is in, which is the property worth
       fixturing; how many such accounts exist on any given day is not. The card must not read
       that column back as a finding. */
    : { ...a, timezone: 'Asia/Manila', location: null }));

  const { context, page, errors } = await open({ state });
  try {
    await tab(page, 'accounts');
    const cards = await page.evaluate(() => [...document.querySelectorAll('#v-accounts .card')]
      .map((c) => ({ handle: c.querySelector('.chead b')?.textContent ?? '', text: c.textContent ?? '' })));

    const measured = cards.find((c) => c.handle === 'docs-architect');
    const never = cards.find((c) => c.handle === 'sgen-support');
    assert.ok(measured && never, 'both accounts should render');

    assert.match(measured.text, /America\/Los_Angeles/, 'the measured zone is shown');
    assert.match(measured.text, /measured \d+[smhd] ago/,
                 'with WHEN it was measured — a zone with no timestamp is the old guess');
    assert.doesNotMatch(measured.text, /never measured/,
                        'a measured account must not also carry the unmeasured wording');

    assert.match(never.text, /timezone never measured/,
                 'an account nothing has measured must say exactly that');
    assert.doesNotMatch(never.text, /Asia\/Manila/,
                        'the un-measured column value must never be printed as though it were a finding');

    /* The limits rail beside the cards renders the same fact from the same helper, so one of them
       cannot start disagreeing with the other about the same account. */
    const screen = await page.textContent('#v-accounts');
    assert.ok((screen.match(/timezone never measured/g) || []).length >= 2,
              'the rail says it too — one fact, one rendering');

    assert.deepEqual(errors, [], 'the accounts screen must render with a clean console');
  } finally { await context.close(); }
});

/**
 * And the box itself is gone.
 *
 * Asserted through the editor rather than the source because the source half already lives in
 * `server.test.mjs`; what this adds is that the panel EXPLAINS the absence. A control that
 * disappears with no word reads as a feature that broke, and the editor already takes that posture
 * about the sign-in folder and the port.
 */
test('the account editor no longer offers a Timezone box to type a guess into', async () => {
  const { context, page, calls } = await open();
  try {
    await tab(page, 'accounts');
    await page.click('button[aria-label="Edit docs-architect"]');
    await page.waitForSelector('input[aria-label="Role for docs-architect"]', { timeout: 5000 });

    assert.equal(await page.locator('input[aria-label="Timezone for docs-architect"]').count(), 0,
                 'a measured zone is not an editable field');

    const txt = await page.textContent('#v-accounts');
    assert.match(txt, /measured from the browser/i,
                 'the panel must say where the zone comes from instead');

    /* The load-bearing half: nothing may still SEND a zone, whatever the form shows. */
    await page.click('text=Save changes');
    const t0 = Date.now();
    while (!calls.some((c) => c.path === '/api/account/update')) {
      if (Date.now() - t0 > 5000) throw new Error('the save never reached /api/account/update');
      await new Promise((r) => setTimeout(r, 25));
    }
    const sent = calls.filter((c) => c.path === '/api/account/update')[0].body;
    assert.ok(!('timezone' in sent),
              'a typed zone must not be submitted — the column is written from the measurement');
  } finally { await context.close(); }
});

/**
 * The account list is at the TOP of the Accounts screen.
 *
 * It was appended after the card grid, so on a 13-account install the row naming every account was
 * the last thing on the screen (operator report, 22 Oct 2026: "List of Accounts should be on top").
 * Pinned by document order: the chip row must come before the first account card.
 */
test('the accounts screen lists the accounts above the cards', async () => {
  const { context, page, errors } = await open({ state: makeState(NOW) });
  try {
    await tab(page, 'accounts');
    const order = await page.evaluate(() => {
      const root = document.querySelector('#v-accounts');
      const lens = root.querySelector('.lens-row');
      const card = root.querySelector('.cards .card');
      const head = root.querySelector('h2.sec');
      if (!lens || !card || !head) return { lens: !!lens, card: !!card, head: !!head };
      const before = (a, b) => !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
      return { lens: true, card: true, head: true, lensBeforeCard: before(lens, card), headBeforeLens: before(head, lens),
        chips: [...lens.querySelectorAll('.lenschip')].map((b) => b.textContent) };
    });
    assert.ok(order.lens && order.card, `lens and cards must both render: ${JSON.stringify(order)}`);
    assert.equal(order.headBeforeLens, true, 'the list sits under the Accounts header');
    assert.equal(order.lensBeforeCard, true, 'the account list must come before the first card, not after the grid');
    assert.equal(order.chips[0], 'All');
    assert.deepEqual(errors, [], 'the accounts screen must render clean');
    await shot(page, 'accounts-list-on-top');
  } finally { await context.close(); }
});
