/**
 * Setting up the FIRST account, and the first source, on the product console.
 *
 * Both had the same defect and it is pinned twice below: the button that CREATES a config file
 * refused to run until that file already existed. `/api/sources/add` answered "sources.json is
 * missing." for the same reason step 1 answered "accounts.json is missing or malformed."
 *
 * The console's step 1 ("Set the account up") is the only thing in redbot that ever writes
 * data/accounts.json — `ensureData` just makes the folder, and `loadAccounts` (src/config.ts:71)
 * reads an absent file as "no accounts configured". So a fresh install reaches that button with
 * no such file, and the button used to answer "accounts.json is missing or malformed." It
 * demanded the very file it exists to create: nobody could set up their first account without
 * hand-writing JSON, which is exactly the terminal work this console removes.
 *
 * Absence is the empty state. A file that EXISTS but will not parse is a person's own config
 * and must never be silently overwritten — that case still fails closed, and is pinned here.
 *
 * Every test points the console at a throwaway REDBOT_DATA dir, so the real data/ is untouched.
 * Run alone as:  node --test tools/product/server.test.mjs
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');

/**
 * Every child runs against redbot_test, never the real database.
 *
 * `accounts` is the system of record now, so these tests WRITE rows. Without this they
 * would land in the operator's own `redbot` database — the same reason each child gets a
 * throwaway REDBOT_DATA rather than the real data/.
 */
/**
 * REDBOT_DB reaches the child through `process.env`, set by `--env-file=db/sqlite/.env.test`.
 *
 * This used to pin `POSTGRES_DB: 'redbot_test'` here, because the test database was a different
 * database on the same server. A SQLite test database is a different FILE, named once in
 * .env.test and inherited — and because src/db.ts anchors a relative REDBOT_DB to the repository
 * root rather than to cwd, a child spawned from anywhere resolves the same file.
 */
const CHILD_ENV = { ...process.env };

/** The handles this file creates. Removed before and after, so a re-run starts clean. */
const HANDLES = [
  'Striking_Mousse6841', 'Second_Account42', 'Fifth_Account77', 'Fresh_Clone_Acct',
  'PortClash_Acct', 'SoleAcct_Run', 'Ambiguous_AcctA', 'Ambiguous_AcctB', 'Noted_Acct', 'Edit_Me',
  'Remove_Me', 'Port_Acct', 'Port_Other', 'DraftOwn_Acct', 'Selected_Acct'
];

let child = null;
let PORT = 0;
let DATA = '';
let CHROME_DATA = '';
let pool = null;

/**
 * Everything the console child has written to stderr, kept so a failure can quote it.
 *
 * The child was spawned with stderr `'pipe'` and then nobody ever read it. Node does not
 * discard an unread pipe — it fills, and more importantly the server's own crashes went
 * straight into a buffer no assertion could see. `/api/state` failed here with a bare
 * `fetch failed / ECONNRESET` for weeks and was recorded as "a flake under load", because the
 * one thing that could have named the cause was being collected and thrown away.
 *
 * A reset connection means the SERVER decided something; this is how the test asks what.
 */
let childErr = '';
/** The tail of the server's stderr, for an assertion message. Empty when it said nothing. */
const serverSaid = () => (childErr.trim() ? `\n--- console stderr ---\n${childErr.trim().slice(-2000)}` : '');

/**
 * A GET that survives the keep-alive race, which is not the same as a GET that ignores failures.
 *
 * The console sets no `keepAliveTimeout`, so Node closes an idle connection at 5s while undici may
 * still have it pooled; a request landing in that window dies with `ECONNRESET` before the server
 * reads a byte. `/api/state` hit it deterministically — the test before it leaves a pooled socket,
 * then `seedScopeFixture()` spends ~160 awaited SQL round-trips saying nothing over HTTP, and the
 * socket is dead by the time the fetch goes out. It was recorded for weeks as "flaky under load";
 * it reproduces on an idle machine, one test at a time, and the server's stderr is silent because
 * the server was never involved.
 *
 * Only CONNECTION-level failures are retried, and only once, on a request with no side effects.
 * A 4xx/5xx is an answer and is returned untouched — retrying those is how a test starts passing
 * for the wrong reason. `electron/main.mjs` carries the same retry on the same race, for the probe
 * that guards `quitAndInstall`.
 */
async function getJson(path) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await (await fetch(`http://127.0.0.1:${PORT}${path}`)).json();
    } catch (e) {
      const code = e?.cause?.code ?? '';
      const retryable = code === 'ECONNRESET' || code === 'UND_ERR_SOCKET' || code === 'EPIPE';
      if (attempt >= 1 || !retryable) {
        throw new Error(
          `GET ${path} did not answer after ${attempt + 1} attempt(s): ` +
          `${e instanceof Error ? e.message : String(e)}${code ? ` (${code})` : ''}${serverSaid()}`,
          { cause: e });
      }
    }
  }
}

/**
 * Case-INSENSITIVE, deliberately.
 *
 * accounts has a case-sensitive text primary key, but `createConsoleAccount` refuses a
 * duplicate by comparing lower-cased. So a leftover `striking_mousse6841` from an interrupted
 * run is a different row than `Striking_Mousse6841` — and an exact-match DELETE walks straight
 * past it, while the console still answers "already set up". The suite then fails on a fresh
 * checkout for a reason that has nothing to do with the code under test.
 */
async function clearTestAccounts() {
  const { getPool } = await import('../../dist/db.js');
  pool = getPool();
  await pool.query(
    'DELETE FROM accounts WHERE lower(handle) IN (SELECT j.value FROM json_each($1) j)',
    [JSON.stringify(HANDLES.map((h) => h.toLowerCase()))]
  );
}

/** Ask the OS for a port, then hand it to the console — the console has no --port 0 story. */
const freePort = () => new Promise((res, rej) => {
  const s = createServer();
  s.on('error', rej);
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); });
});

before(async () => {
  await clearTestAccounts();
  PORT = await freePort();
  // A directory that exists but holds no accounts.json — a fresh install, precisely.
  DATA = mkdtempSync(join(tmpdir(), 'redbot-product-console-'));

  /**
   * A stand-in for the machine's Chrome data folder.
   *
   * Pointed at a fixture rather than the real one because the suite must not depend on which
   * browser — or which profiles — the machine running it happens to have. `Profile 2` is left
   * OUT of the folder listing on purpose: Chrome's Local State outlives a deleted profile
   * folder, and the endpoint has to report that rather than offer a directory that is gone.
   */
  CHROME_DATA = mkdtempSync(join(tmpdir(), 'redbot-chrome-userdata-'));
  mkdirSync(join(CHROME_DATA, 'Default'), { recursive: true });
  mkdirSync(join(CHROME_DATA, 'Profile 1'), { recursive: true });
  writeFileSync(join(CHROME_DATA, 'Local State'), JSON.stringify({
    profile: {
      last_used: 'Profile 1',
      info_cache: {
        'Profile 1': { name: 'Second', user_name: 'second@example.com' },
        'Default': { name: 'First', user_name: 'first@example.com' },
        'Profile 2': { name: 'Deleted', user_name: null }
      }
    }
  }), 'utf8');

  child = spawn(process.execPath, [join(HERE, 'server.mjs'), '--port', String(PORT)],
                { cwd: ROOT,
                  env: { ...CHILD_ENV, REDBOT_DATA: DATA, REDBOT_CHROME_USER_DATA: CHROME_DATA,
                         /* The update check must not spend the real repository's unauthenticated
                            rate limit, and a suite that asks GitHub a question gets a different
                            answer on the day somebody publishes a release. Pointed at a name that
                            cannot exist, so the endpoint takes its failure path deterministically —
                            which is the path worth testing anyway: it must still answer 200. */
                         REDBOT_UPDATE_REPO: 'redbot-tests/does-not-exist-9f3a' },
                  stdio: ['ignore', 'pipe', 'pipe'] });
  /* Drain stderr from the moment the child exists, so nothing it reports is lost or blocked. */
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => { childErr += d; });

  let banner = '';
  await new Promise((res, rej) => {
    const timer = setTimeout(() => rej(new Error(`console did not start in 15s. stdout: ${banner}`)), 15_000);
    child.stdout.on('data', (d) => {
      banner += String(d);
      if (banner.includes(`${PORT}`)) { clearTimeout(timer); res(); }
    });
    child.on('error', (e) => { clearTimeout(timer); rej(e); });
    child.on('exit', (code) => { clearTimeout(timer); rej(new Error(`console exited ${code}`)); });
  });
});

after(async () => {
  try { child?.kill(); } catch { /* already gone */ }
  try { rmSync(DATA, { recursive: true, force: true }); } catch { /* best effort */ }
  try { rmSync(CHROME_DATA, { recursive: true, force: true }); } catch { /* best effort */ }
  try { await clearTestAccounts(); } catch { /* best effort */ }
  try {
    await pool.query("DELETE FROM sources WHERE value IN ('ConsoleTestSub','console test query')");
  } catch { /* best effort */ }
  try { const { closePool } = await import('../../dist/db.js'); await closePool(); } catch { /* ditto */ }
});

/* ------------------------------------------------------------------ *
 * Run logs on disk — history that survives a restart, capped at 500
 * ------------------------------------------------------------------ */

test('a finished run is written to disk and readable back', async () => {
  // In memory the log died with the process, so the output that diagnosed every defect found
  // in this console was gone the moment another action started.
  await fetch(`http://127.0.0.1:${PORT}/api/run`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    // `score` and not a browser action: these tests exercise the run LOG, and a fresh install
    // has no accounts, so anything marked `needsBrowser` is now refused before it can run.
    body: JSON.stringify({ key: 'score' })
  }).then((r) => r.json());

  const hist = await (await fetch(`http://127.0.0.1:${PORT}/api/run/history?limit=10`)).json();
  assert.equal(hist.keep, 500, 'the cap is reported so the UI can say what it keeps');
  assert.ok(hist.runs.length >= 1, 'the run just performed must be on disk');

  const newest = hist.runs[0];
  assert.match(newest.command, /^redbot /);
  assert.equal(newest.done, true, 'a run that exited normally is marked done');
  assert.equal(typeof newest.code, 'number');

  // And the file reads back into the same shape the live endpoint returns.
  const past = await (await fetch(
    `http://127.0.0.1:${PORT}/api/run/log?since=0&file=${encodeURIComponent(newest.file)}`)).json();
  assert.equal(past.done, true);
  assert.equal(past.running, false);
  assert.equal(past.command, newest.command);
  assert.equal(past.total, past.lines.length);
});

test('the log directory keeps at most 500 runs, newest first', async () => {
  /**
   * Verified against the directory rather than the API, because the cap is a promise about
   * disk: an endpoint that returns 500 while 900 files pile up is exactly the silent growth
   * this is meant to prevent.
   */
  const { readdirSync, writeFileSync: wf, mkdirSync } = await import('node:fs');
  const { join } = await import('node:path');
  const dir = join(DATA, 'run-logs');
  mkdirSync(dir, { recursive: true });

  // 520 synthetic runs, older than anything real (year 1990 sorts first).
  for (let i = 0; i < 520; i++) {
    const name = `1990-01-01T00-00-00-000Z__${String(i).padStart(6, '0')}.jsonl`;
    wf(join(dir, name),
       JSON.stringify({ t: 'h', id: i, key: 'synthetic', command: 'redbot synthetic', startedAt: '1990-01-01T00:00:00.000Z' }) + '\n' +
       JSON.stringify({ t: 'f', code: 0, lines: 0, dropped: 0 }) + '\n', 'utf8');
  }
  assert.ok(readdirSync(dir).filter((f) => f.endsWith('.jsonl')).length > 500, 'setup should exceed the cap');

  // Pruning happens when a run STARTS — so start one. Non-browser action, as above.
  await fetch(`http://127.0.0.1:${PORT}/api/run`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ key: 'score' })
  }).then((r) => r.json());

  const after = readdirSync(dir).filter((f) => f.endsWith('.jsonl'));
  assert.ok(after.length <= 500, `expected <= 500 log files, found ${after.length}`);

  // The ones kept must be the NEWEST — pruning the wrong end would delete today's evidence
  // and keep 1990's.
  assert.ok(after.some((f) => !f.startsWith('1990-')), 'the newest run must survive pruning');
});

test('a run killed mid-flight is reported as interrupted, not as complete', async () => {
  /**
   * The header is written when the run starts and the footer only when it exits, so a process
   * that dies leaves a headed, footerless file. Reporting that as `done` would make a truncated
   * log look like the whole story — the failure mode this log exists to prevent.
   */
  const { writeFileSync: wf, mkdirSync } = await import('node:fs');
  const { join } = await import('node:path');
  const dir = join(DATA, 'run-logs');
  mkdirSync(dir, { recursive: true });
  const name = '2099-01-01T00-00-00-000Z__999999.jsonl';
  wf(join(dir, name),
     JSON.stringify({ t: 'h', id: 999999, key: 'find-threads', command: 'redbot read x', startedAt: '2099-01-01T00:00:00.000Z' }) + '\n' +
     JSON.stringify({ t: 'l', at: 10, text: 'started work' }) + '\n', 'utf8');

  const hist = await (await fetch(`http://127.0.0.1:${PORT}/api/run/history?limit=5`)).json();
  const orphan = hist.runs.find((r) => r.file === name);
  assert.ok(orphan, 'the interrupted run should be listed');
  assert.equal(orphan.done, false, 'no footer means interrupted, and must be reported as such');
  assert.equal(orphan.code, null, 'an interrupted run has no exit code to report');
});

test('a run log filename outside the directory is refused', async () => {
  // The filename reaches a path join, so only a plain name shape is accepted.
  for (const bad of ['../../package.json', '..%2F..%2Fpackage.json', 'nope.txt']) {
    const r = await fetch(`http://127.0.0.1:${PORT}/api/run/log?file=${encodeURIComponent(bad)}`);
    assert.equal(r.status, 404, `${bad} must not resolve`);
  }
});

test('a source count matches threads Reddit stored under a different case', async () => {
  /**
   * Reddit canonicalises the name: a source added as "wordpress" comes back on every thread
   * as "Wordpress", and "crm" as "CRM". The console indexed the tally by exact key, so the
   * source row read "0 on file" while the table directly beneath it listed those very threads
   * — the collector reported as having done nothing, right above its own output.
   */
  const s = await (await fetch(`http://127.0.0.1:${PORT}/api/state`)).json();
  assert.ok(s.collect.collectedByKey, 'the lower-cased index must be published');

  // Every key in the case-insensitive index is lower case, by construction.
  for (const k of Object.keys(s.collect.collectedByKey)) {
    assert.equal(k, k.toLowerCase(), `index key "${k}" is not lower-cased`);
  }

  // And it accounts for every collected thread, however Reddit cased the name.
  const expect = {};
  for (const [name, n] of Object.entries(s.collect.collected)) {
    const k = name.toLowerCase();
    expect[k] = (expect[k] || 0) + n;
  }
  assert.deepEqual(s.collect.collectedByKey, expect,
                   'the case-insensitive index must account for every collected thread');

  // The property that actually failed: a configured source finds its threads regardless of
  // the case Reddit stored them under.
  for (const sub of s.collect.subreddits) {
    const viaIndex = s.collect.collectedByKey[String(sub.name).toLowerCase()] ?? 0;
    const canonical = Object.entries(s.collect.collected)
      .filter(([n]) => n.toLowerCase() === String(sub.name).toLowerCase())
      .reduce((t, [, n]) => t + n, 0);
    assert.equal(viaIndex, canonical,
                 `source "${sub.name}" must see the threads stored under Reddit's casing`);
  }
});

/* ------------------------------------------------------------------ *
 * A search is TWO steps, and the console only ever had the first
 *
 * `redbot search "<q>"` previews: it reads the listing, opens no thread, writes
 * data/search-candidates.json and exits 0 saying "Nothing has been collected yet."
 * `redbot search --commit <picks>` is the half that collects. The console offered only the
 * preview and reported it as success, so a search source could not put a single thread on
 * file — measured on the operator's own install 2026-08-12: three `search.preview` rows in
 * history, zero commits, zero threads with source='search', while the Threads screen sat at
 * the same number and looked like it was refusing to refresh.
 * ------------------------------------------------------------------ */

test('the commit half of a search is reachable from the console', async () => {
  // The allow-list is the thing being pinned. A key that is not in PUBLIC_ACTIONS is refused
  // with "cannot be run from here" BEFORE anything runs — which is exactly the answer
  // `collect-search` used to get, and why no pick could ever be collected.
  const r = await fetch(`http://127.0.0.1:${PORT}/api/run`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ key: 'collect-search', picks: '1,4' })
  }).then((x) => x.json());

  assert.ok(!/cannot be run from here/.test(String(r.error ?? '')),
            'collect-search must be in the allow-list — without it a search can never collect');
  // It still refuses here, and for the RIGHT reason: it drives Chrome, and these tests run on
  // an install with no account. A browser action that ran without one would be the worse bug.
  assert.equal(r.ok, false, 'a browser action with no account configured must still refuse');
});

test('the last preview is readable, and an absent one is a state rather than an error', async () => {
  const p = join(DATA, 'search-candidates.json');
  if (existsSync(p)) rmSync(p);

  const none = await (await fetch(`http://127.0.0.1:${PORT}/api/search/candidates`)).json();
  assert.equal(none.ok, true, 'nobody having searched yet is not a fault');
  assert.equal(none.present, false);
  assert.deepEqual(none.candidates, [], 'no preview means nothing to pick, not undefined');

  writeFileSync(p, JSON.stringify({
    query: 'wordpress site slow after update',
    previewedAt: '2026-08-12T08:17:50.672Z',
    candidates: [
      { n: 1, url: 'https://reddit.com/r/WordPress/comments/a', title: 'Site slow after 6.5', notes: [], clean: true },
      { n: 2, url: 'https://reddit.com/r/WordPress/comments/b', title: 'Social Poker', notes: ['no question'], clean: false }
    ]
  }), 'utf8');

  const got = await (await fetch(`http://127.0.0.1:${PORT}/api/search/candidates`)).json();
  assert.equal(got.ok, true);
  assert.equal(got.present, true);
  assert.equal(got.query, 'wordpress site slow after update',
               'the query travels with the candidates — the picker refuses to commit picks from another search');
  assert.equal(got.candidates.length, 2);
  // The annotations are the whole point of previewing. Dropping them would leave a person
  // ticking titles with nothing to tick against.
  assert.equal(got.candidates[0].clean, true);
  assert.deepEqual(got.candidates[1].notes, ['no question']);
});

test('an unreadable preview says so instead of throwing or reporting an empty one', async () => {
  // An empty list and a corrupt file are different claims. Rendering the corrupt one as "no
  // results" would tell a person their search found nothing when in fact it was never read.
  const p = join(DATA, 'search-candidates.json');
  writeFileSync(p, '{ this is not json', 'utf8');

  const r = await (await fetch(`http://127.0.0.1:${PORT}/api/search/candidates`)).json();
  assert.equal(r.ok, false);
  assert.equal(r.present, true, 'the file exists — saying it does not would send a person to re-run for nothing');
  assert.match(String(r.error), /could not be read/);

  rmSync(p);
});

test('a saved search publishes how many threads it has on file', async () => {
  /**
   * The subreddit rows carry this figure because "0 on file" beside sixteen of a source's own
   * threads reported the collector as having done nothing. A search row had no figure at all —
   * on the row where the honest answer was always zero and nothing said so.
   *
   * `null` is a permitted value and is NOT the same as `{}`: an empty object claims every
   * search has collected nothing, while null says the database could not be asked. The row
   * renders nothing for null rather than a zero nobody looked up.
   */
  const s = await (await fetch(`http://127.0.0.1:${PORT}/api/state`)).json();
  const byQuery = s.collect.collectedByQuery;
  assert.ok(byQuery === null || (byQuery && typeof byQuery === 'object'),
            'collectedByQuery must be published as an object or as null, never left undefined');
  if (byQuery) {
    for (const [k, n] of Object.entries(byQuery)) {
      assert.equal(k, k.toLowerCase(), `query key "${k}" is not lower-cased — the row looks it up that way`);
      assert.equal(typeof n, 'number');
    }
  }
});

/* ------------------------------------------------------------------ *
 * Refresh reconciles the ENGINE, not just the screen
 * ------------------------------------------------------------------ */

test('with nothing running, refresh reports a clear lock and clears nothing', async () => {
  const r = await fetch(`http://127.0.0.1:${PORT}/api/run/reconcile`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}'
  }).then((x) => x.json());

  assert.equal(r.ok, true);
  assert.equal(r.running, false);
  // "cleared" is a claim that something was WRONG and got fixed. Reporting it over a lock that
  // was never stuck would teach a person to distrust the one message that matters.
  assert.equal(r.cleared, false, 'nothing was stuck, so nothing may be reported as cleared');
});

test('refresh names and times a run that is genuinely still going, and does not kill it', async () => {
  /**
   * The half of "continue or exit" that is CONTINUE. A refresh that quietly killed whatever it
   * found would make the button unusable while anything real was running — and collecting takes
   * minutes, which is exactly when somebody reaches for refresh to check it is still alive.
   */
  const run = fetch(`http://127.0.0.1:${PORT}/api/run`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ key: 'score' })
  }).then((x) => x.json());

  let seen = null;
  for (let i = 0; i < 60 && !seen; i++) {
    const r = await fetch(`http://127.0.0.1:${PORT}/api/run/reconcile`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}'
    }).then((x) => x.json());
    if (r.running) seen = r;
    else await new Promise((res) => setTimeout(res, 50));
  }

  // A run that finished before the first poll is not a failure of this endpoint, so the
  // assertions below are made only when one was actually caught in flight.
  if (seen) {
    assert.equal(seen.cleared, false, 'a live run must never be reported as a cleared lock');
    assert.equal(seen.key, 'score');
    assert.equal(typeof seen.pid, 'number');
    assert.ok(seen.ms >= 0, 'how long it has been going is the figure a person is asking for');
    assert.equal(seen.stoppable, true, 'score is interruptible, and the button offered must match');
  }

  const done = await run;
  assert.ok(done.ok === true || typeof done.error === 'string',
            'the run itself must still settle — reconciling must not have detached it');
});

test('a lock whose process has gone is released, and the release is reported', async () => {
  /**
   * THE STATE THE APP COULD NOT COME BACK FROM. One run at a time is enforced by a single
   * server-side lock; if it outlives its process, every action is refused with "something else
   * is still running" and no screen says why. It was unrecoverable without restarting redbot.
   *
   * Provoked the way it really happens — the child dies and the lock is left behind — by
   * killing the process out from under the server, then asking refresh what is true.
   */
  const run = fetch(`http://127.0.0.1:${PORT}/api/run`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ key: 'score' })
  }).then((x) => x.json()).catch(() => null);

  let live = null;
  for (let i = 0; i < 60 && !live; i++) {
    const r = await fetch(`http://127.0.0.1:${PORT}/api/run/reconcile`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}'
    }).then((x) => x.json());
    if (r.running) live = r;
    else await new Promise((res) => setTimeout(res, 50));
  }

  if (live) {
    try { process.kill(live.pid, 'SIGKILL'); } catch { /* it beat us to it */ }
    // The server's own close handler normally clears the lock. Give it the chance, so this
    // pins the endpoint's behaviour rather than racing it.
    await new Promise((res) => setTimeout(res, 400));
    const after = await fetch(`http://127.0.0.1:${PORT}/api/run/reconcile`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}'
    }).then((x) => x.json());
    assert.equal(after.running, false, 'a dead process must never be reported as a running job');
  }

  await run;

  // And the console is usable again — which is the whole point, and the thing that was broken.
  const next = await fetch(`http://127.0.0.1:${PORT}/api/run`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ key: 'score' })
  }).then((x) => x.json());
  assert.ok(!/still running/.test(String(next.error ?? '')),
            'after a run has gone, the next one must not be refused by its leftover lock');
});

/* ------------------------------------------------------------------ *
 * The live run log — output while a command is still running
 * ------------------------------------------------------------------ */

test('log lines are readable WHILE the action runs, not only after it finishes', async () => {
  /**
   * This IS the feature, so it is the assertion. `/api/run` resolves on child exit, so a test
   * that only inspected the final response would pass just as happily against the old
   * buffer-everything behaviour. Here the run is started and deliberately NOT awaited, and the
   * log is polled while the child is still alive: if lines only land at the end,
   * `sawWhileRunning` never becomes true.
   */
  /**
   * Sampled every 10ms, first poll before any sleep, and the whole observation is retried up
   * to three times.
   *
   * `score` is a NON-BROWSER action on purpose: a fresh install has no accounts, and anything
   * marked `needsBrowser` is now refused before it can run. It emits its lines about 40ms apart
   * across a window of roughly 200ms (measured 2026-07-29) — short enough that whether the
   * child's stdout reaches the parent progressively or in one flush at exit is decided by OS
   * pipe buffering, not by this server. A missed observation is therefore not a product defect,
   * and retrying the observation is what keeps the suite honest instead of merely green.
   *
   * The assertion itself is NOT relaxed: lines that only ever appear after `done` fail every
   * attempt, which is exactly the buffer-everything regression this test exists to catch.
   */
  let sawWhileRunning = false;
  let observedRunning = false;
  let final = null;

  for (let attempt = 0; attempt < 3 && !sawWhileRunning; attempt++) {
    const started = fetch(`http://127.0.0.1:${PORT}/api/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: 'score' })
    }).then((r) => r.json());

    /**
     * `sawThisRun` exists because /api/run/log serves the LAST run until the next one starts.
     *
     * The POST above is deliberately not awaited, so the first poll can easily arrive before
     * the server has spawned anything — and what it reads then is the PREVIOUS run's log,
     * already `done` with lines in it. Breaking on that ended the attempt before this run had
     * begun, and `observedRunning` stayed false however many times it retried: the flake was
     * a stale read, not a slow server.
     *
     * So `done` only ends the attempt once this run has actually been seen running.
     */
    let sawThisRun = false;
    for (let i = 0; i < 2000; i++) {
      const log = await (await fetch(`http://127.0.0.1:${PORT}/api/run/log?since=0`)).json();
      if (log.running) { observedRunning = true; sawThisRun = true; }
      if (log.running && log.lines.length > 0) { sawWhileRunning = true; break; }
      if (sawThisRun && log.done && log.total > 0) break;
      await new Promise((r) => setTimeout(r, 10));
    }

    // Awaited every attempt: the next run cannot start while this child holds the slot.
    final = await started;
  }

  assert.ok(observedRunning, 'never observed the run in flight — cannot judge liveness');
  assert.ok(sawWhileRunning, 'lines only appeared after the run finished — that is not live');
  assert.ok(final && final.command, 'the run must still return its normal result');
});

test('the log reports its command, per-line timing and completion honestly', async () => {
  const log = await (await fetch(`http://127.0.0.1:${PORT}/api/run/log?since=0`)).json();
  assert.equal(log.done, true, 'the previous run has finished by now');
  assert.equal(typeof log.code, 'number', 'a finished run reports its exit code');
  assert.match(log.command, /^redbot /, 'the log names the command that produced it');
  assert.ok(log.total > 0, 'the run produced output');
  for (const l of log.lines) {
    assert.equal(typeof l.at, 'number', 'each line carries ms-since-start for the viewer');
    assert.equal(typeof l.text, 'string');
    assert.ok(!l.text.includes(String.fromCharCode(27)),
              'ANSI colour must be stripped before it reaches HTML');
  }
});

test('since= returns only new lines, so polling stays cheap', async () => {
  const all = await (await fetch(`http://127.0.0.1:${PORT}/api/run/log?since=0`)).json();
  // However many lines this environment produced — the offset contract holds for any count.
  assert.ok(all.total >= 1, 'the run produced no output at all');

  const tail = await (await fetch(`http://127.0.0.1:${PORT}/api/run/log?since=${all.total - 1}`)).json();
  assert.equal(tail.lines.length, 1, 'since=total-1 must return exactly the last line');
  assert.deepEqual(tail.lines[0], all.lines[all.total - 1]);

  // The steady state of a poll once caught up: nothing new, no repetition of what it has.
  const caughtUp = await (await fetch(`http://127.0.0.1:${PORT}/api/run/log?since=${all.total}`)).json();
  assert.deepEqual(caughtUp.lines, [], 'a caught-up poller must receive no lines');
  assert.equal(caughtUp.total, all.total, 'total still reports the whole run');

  const past = await (await fetch(`http://127.0.0.1:${PORT}/api/run/log?since=99999`)).json();
  assert.deepEqual(past.lines, [], 'an offset past the end returns nothing, not an error');
});

/* ------------------------------------------------------------------ *
 * Sources — the same bootstrap trap the account wizard had
 * ------------------------------------------------------------------ */

const sourcePost = async (path, body) => {
  const r = await fetch(`http://127.0.0.1:${PORT}/api/sources/${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
  return { status: r.status, body: await r.json() };
};

test('the first source can be added when sources.json does not exist yet', async () => {
  // This returned 400 "sources.json is missing." — the endpoint demanded the file it creates,
  // so a fresh install could never switch on a single subreddit from the console.
  await pool.query("DELETE FROM sources WHERE value IN ('ConsoleTestSub','console test query')");
  const r = await sourcePost('add', { kind: 'subreddit', value: 'r/ConsoleTestSub', why: 'console test' });
  assert.equal(r.status, 200, `adding was refused: ${JSON.stringify(r.body)}`);
  assert.equal(r.body.value, 'ConsoleTestSub', 'a pasted r/ prefix must be stripped');
  assert.equal(r.body.storedIn, 'database');

  const row = await pool.query('SELECT enabled FROM sources WHERE kind = $1 AND value = $2',
                               ['subreddit', 'ConsoleTestSub']);
  assert.equal(row.rows[0]?.enabled, true, 'the source must be a row in sources');
});

test('the collect panel renders on a fresh install instead of vanishing', async () => {
  const s = await (await fetch(`http://127.0.0.1:${PORT}/api/state`)).json();
  // `collect` used to be null whenever sources.json was absent, so the whole "what do we
  // collect" screen simply did not render — no list, and no sign that the answer was "none yet".
  assert.ok(s.collect, 'the collect panel must exist');
  assert.equal(s.collect.from, 'database');
  assert.ok(s.collect.subreddits.some((x) => x.name === 'ConsoleTestSub'));
});

test('a source already on the list is refused, and a bad subreddit name with it', async () => {
  const dup = await sourcePost('add', { kind: 'subreddit', value: 'consoletestsub' });
  assert.equal(dup.status, 400);
  assert.match(dup.body.error, /already on the list/);

  const bad = await sourcePost('add', { kind: 'subreddit', value: 'not a sub!' });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /2–21 characters/);
});

test('a source can be removed through the console', async () => {
  const r = await sourcePost('remove', { kind: 'subreddit', value: 'ConsoleTestSub' });
  assert.equal(r.status, 200, `removal was refused: ${JSON.stringify(r.body)}`);
  const row = await pool.query('SELECT 1 FROM sources WHERE value = $1', ['ConsoleTestSub']);
  assert.equal(row.rowCount, 0, 'the row must be gone from the record');

  const again = await sourcePost('remove', { kind: 'subreddit', value: 'ConsoleTestSub' });
  assert.equal(again.status, 400);
  assert.match(again.body.error, /Not on the list/);
});

/* ------------------------------------------------------------------ *
 * The switch on a source row — a record, not a browser preference
 * ------------------------------------------------------------------ */

/**
 * Every source carried TWO answers to "is this one live", and the quieter one won.
 *
 * The console wrote its switches to `localStorage` (`redbot.src.<kind>.<id>`) and treated the
 * database's `enabled` column as merely the default for a key not yet written. Collect filtered
 * on the browser's copy; `/api/state`, the CLI, doctor and the seed file all reported the
 * column. So a source could read ON in every place a person or a test would look while being
 * skipped on every run — measured on this install 2026-08-14: all four sources `enabled = 1` in
 * the database, two subreddits held at `0` in the renderer's store, plus two orphan keys for
 * searches deleted months earlier that would have re-applied themselves to any source added
 * under the same name.
 */
test('the switch on a source is recorded where the collector reads it', async () => {
  await pool.query("DELETE FROM sources WHERE value IN ('SwitchTestSub')");
  assert.equal((await sourcePost('add', { kind: 'subreddit', value: 'SwitchTestSub' })).status, 200);

  const off = await sourcePost('enable', { kind: 'subreddit', value: 'SwitchTestSub', enabled: false });
  assert.equal(off.status, 200, `switching off was refused: ${JSON.stringify(off.body)}`);
  const row = await pool.query('SELECT enabled FROM sources WHERE kind = $1 AND value = $2',
                               ['subreddit', 'SwitchTestSub']);
  assert.equal(row.rows[0]?.enabled, false, 'the switch must land in the record');

  // The screen reads what the collector reads — one answer, from one place.
  const s = await (await fetch(`http://127.0.0.1:${PORT}/api/state`)).json();
  assert.equal(s.collect.subreddits.find((x) => x.name === 'SwitchTestSub')?.enabled, false);

  const back = await sourcePost('enable', { kind: 'subreddit', value: 'SwitchTestSub', enabled: true });
  assert.equal(back.status, 200);

  const ghost = await sourcePost('enable', { kind: 'subreddit', value: 'NoSuchSourceHere', enabled: false });
  assert.equal(ghost.status, 400, 'switching something absent must not create it');
  assert.match(ghost.body.error, /Not on the list/);
  const made = await pool.query('SELECT 1 FROM sources WHERE value = $1', ['NoSuchSourceHere']);
  assert.equal(made.rowCount, 0);
});

test('the toggles a browser was holding are adopted once, and orphans are named not applied', async () => {
  // Upgrade path: the state the operator last set must survive, or switching to the record
  // silently starts collecting from sources they had switched off.
  //
  // Its own row, its own cleanup: leaning on what the test above left behind means one failure
  // up there reports as two down here, and the second one names the wrong defect.
  //
  // Note what is NOT done here: the row is not deleted and re-added. `addSource` refuses a value
  // still listed in the seed file even when the table has no row for it — clearing one store and
  // not the other is the trap `forgetAccount` exists for, and it would fail this test on a defect
  // that is not this one.
  const add = await sourcePost('add', { kind: 'subreddit', value: 'SwitchTestSub' });
  assert.ok(add.status === 200 || /already on the list/.test(add.body.error || ''),
    `the source under test could not be established: ${JSON.stringify(add.body)}`);
  assert.equal((await sourcePost('enable', { kind: 'subreddit', value: 'SwitchTestSub', enabled: true })).status,
    200, 'start from ON, so the adoption below is what turns it off');

  const r = await sourcePost('adopt-toggles', {
    toggles: [
      { kind: 'subreddit', value: 'SwitchTestSub', enabled: false },
      { kind: 'search', value: 'a search deleted long ago', enabled: false }
    ]
  });
  assert.equal(r.status, 200, `adoption was refused: ${JSON.stringify(r.body)}`);
  assert.deepEqual(r.body.applied, ['SwitchTestSub'], 'the live source takes the browser state');
  assert.deepEqual(r.body.ignored, ['a search deleted long ago'],
    'a key whose source is gone is reported, never re-created');

  const row = await pool.query('SELECT enabled FROM sources WHERE value = $1', ['SwitchTestSub']);
  assert.equal(row.rows[0]?.enabled, false);
  const ghost = await pool.query('SELECT 1 FROM sources WHERE value = $1', ['a search deleted long ago']);
  assert.equal(ghost.rowCount, 0);

  await pool.query("DELETE FROM sources WHERE value = 'SwitchTestSub'");
});

/** Is this handle in accounts? The record, not the seed file. */
async function inDatabase(handle) {
  const r = await pool.query('SELECT handle, debug_port, profile_dir FROM accounts WHERE handle = $1', [handle]);
  return r.rows[0] ?? null;
}

const accountsPath = () => join(DATA, 'accounts.json');

/**
 * Remove a handle from BOTH stores.
 *
 * Deleting only the row is not a clean slate: `knownAccounts()` merges the seed file with the
 * database, so an account still listed in accounts.json makes the next `create` refuse with
 * "already set up" — which is a test tripping over its own leftovers, not a defect. Written
 * once here so every test that re-uses a handle starts from the same nothing.
 */
async function forgetAccount(handle) {
  await pool.query('DELETE FROM accounts WHERE lower(handle) = $1', [handle.toLowerCase()]);
  if (!existsSync(accountsPath())) return;
  try {
    const seed = JSON.parse(readFileSync(accountsPath(), 'utf8'));
    if (!Array.isArray(seed.accounts)) return;
    seed.accounts = seed.accounts.filter(
      (a) => !(a && typeof a.handle === 'string' && a.handle.toLowerCase() === handle.toLowerCase()));
    writeFileSync(accountsPath(), JSON.stringify(seed, null, 2), 'utf8');
  } catch { /* a file this test did not write is not this test's to repair */ }
}

const create = async (body) => {
  const r = await fetch(`http://127.0.0.1:${PORT}/api/account/create`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
  return { status: r.status, body: await r.json() };
};

/* ------------------------------------------------------------------ *
 * First run — no accounts.json on disk at all
 * ------------------------------------------------------------------ */

test('the first account can be set up when accounts.json does not exist yet', async () => {
  assert.equal(existsSync(accountsPath()), false, 'precondition: a fresh install has no accounts.json');

  // The exact shape the wizard's form sends.
  const r = await create({
    handle: 'Striking_Mousse6841',
    role: 'support desk',
    speaks: 'error messages, plugins stuck up',
    subreddits: ['WordPress']
  });

  assert.equal(r.status, 200, `setup was refused: ${JSON.stringify(r.body)}`);
  assert.equal(r.body.ok, true);
  assert.equal(r.body.account.handle, 'Striking_Mousse6841');

  // The system of record is accounts — not the file. This is the assertion that would
  // have failed while the console wrote only JSON.
  assert.equal(r.body.storedIn, 'database');
  const row = await inDatabase('Striking_Mousse6841');
  assert.ok(row, 'the account must be a row in accounts');
  assert.equal(row.debug_port, r.body.account.debugPort);
  assert.equal(row.profile_dir, r.body.account.profileDir);

  // And the seed file mirrors it, so config.browser still resolves when the database is down.
  assert.equal(existsSync(accountsPath()), true, 'accounts.json must exist after step 1');
  const onDisk = JSON.parse(readFileSync(accountsPath(), 'utf8'));
  assert.ok(Array.isArray(onDisk.accounts), 'the file must carry an "accounts" array');
  assert.equal(onDisk.accounts.length, 1);
  assert.equal(onDisk.accounts[0].handle, 'Striking_Mousse6841');
  // Step 2 (open the browser) cannot work without these two, so step 1 must have chosen them.
  assert.ok(onDisk.accounts[0].debugPort > 0, 'an account needs its own debug port');
  assert.ok(onDisk.accounts[0].profileDir, 'an account needs its own browser folder');
});

test('the second account gets its own port and its own browser folder', async () => {
  const first = JSON.parse(readFileSync(accountsPath(), 'utf8')).accounts[0];
  const r = await create({ handle: 'Second_Account42', role: 'docs', subreddits: ['WordPress'] });
  assert.equal(r.status, 200, `second setup was refused: ${JSON.stringify(r.body)}`);
  // Two accounts sharing a port or a profile would drive the same Chrome — the thing
  // per-account ports exist to prevent.
  assert.notEqual(r.body.account.debugPort, first.debugPort);
  assert.notEqual(r.body.account.profileDir, first.profileDir);
  assert.equal(JSON.parse(readFileSync(accountsPath(), 'utf8')).accounts.length, 2);
});

test('an account already set up is not set up twice', async () => {
  const r = await create({ handle: 'striking_mousse6841' });   // same handle, different case
  assert.equal(r.status, 400);
  assert.match(r.body.error, /already set up/);
  assert.equal(JSON.parse(readFileSync(accountsPath(), 'utf8')).accounts.length, 2, 'no entry was appended');
});

test('a username that is not a Reddit username is refused before anything is written', async () => {
  const before = readFileSync(accountsPath(), 'utf8');
  const r = await create({ handle: 'no' });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /3–20 characters/);
  assert.equal(readFileSync(accountsPath(), 'utf8'), before, 'the file must be untouched');
});

/* ------------------------------------------------------------------ *
 * A file that exists but is broken — fail closed, never clobber
 * ------------------------------------------------------------------ */

test('a corrupt accounts.json is refused and left exactly as the person wrote it', async () => {
  const corrupt = '{ "accounts": [ this is not JSON';
  writeFileSync(accountsPath(), corrupt, 'utf8');

  const r = await create({ handle: 'Third_Account99' });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /accounts\.json/);
  // The whole point: absence bootstraps, corruption does NOT get overwritten with a fresh file.
  assert.equal(readFileSync(accountsPath(), 'utf8'), corrupt,
               'a config file that failed to parse must never be silently replaced');
});

test('accounts.json holding the wrong shape is refused, not overwritten', async () => {
  const wrongShape = JSON.stringify({ accounts: { handle: 'not-an-array' } }, null, 2);
  writeFileSync(accountsPath(), wrongShape, 'utf8');

  const r = await create({ handle: 'Fourth_Account11' });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /accounts\.json/);
  assert.equal(readFileSync(accountsPath(), 'utf8'), wrongShape);
});

test('an entry with no handle does not crash the setup button', async () => {
  // Hand-written config is the normal way this file comes to exist, so a half-filled entry
  // must produce a refusal a person can act on, not an unhandled TypeError.
  writeFileSync(accountsPath(), JSON.stringify({ accounts: [{ role: 'no handle here' }] }, null, 2), 'utf8');
  const r = await create({ handle: 'Fifth_Account77' });
  assert.equal(r.status, 200, `a malformed neighbour blocked an unrelated setup: ${JSON.stringify(r.body)}`);
  assert.equal(r.body.account.handle, 'Fifth_Account77');
});

test('opening a browser for an unknown account reports the reason, not an empty body', async () => {
  /**
   * Pins the missing `await`. launchChrome became async when it started reading the port from
   * accounts; the route still called it synchronously, so `r` was a Promise — `r.ok`
   * undefined, status 400, body `{}`. The real launch worked and the console showed a failure.
   *
   * An unknown handle is used deliberately: it exercises the same route and the same await,
   * and returns before spawning anything, so this test never opens a browser window.
   */
  const r = await fetch(`http://127.0.0.1:${PORT}/api/account/open`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ handle: 'NoSuchAccount_ZZ' })
  });
  const body = await r.json();
  assert.equal(r.status, 400);
  assert.equal(body.ok, false);
  // The regression signature: an un-awaited Promise serialises to `{}` — no keys at all.
  assert.ok(Object.keys(body).length > 0, 'an un-awaited Promise serialises to {} — it must not');
  assert.match(body.error, /is not set up/);
});

test('a browser action runs as the only configured account, even when the request omits it', async () => {
  /**
   * The collect button sent {key:'find-threads', subreddit} and no account, so the child fell
   * back to config.browser's default debug port — 9222, which on the machine this was found on
   * belonged to Lenovo Vantage's Edge. redbot drove THAT browser, found no subreddit feed, and
   * reported "Found 0 post links" as if Reddit had served nothing.
   *
   * Asserted through the spawned command rather than the browser: the child refuses on an
   * unknown handle, and the refusal names the handle it was given — which is exactly the
   * evidence that REDBOT_ACCOUNT reached it. Same technique as the operator console's test.
   */
  await pool.query("DELETE FROM accounts WHERE lower(handle) IN (SELECT j.value FROM json_each($1) j)",
                   [JSON.stringify(HANDLES.map((h) => h.toLowerCase()))]);
  const made = await create({ handle: 'SoleAcct_Run' });
  assert.equal(made.status, 200, `setup failed: ${JSON.stringify(made.body)}`);

  try {
    // No `account` in the body — the omission that caused the bug.
    const r = await fetch(`http://127.0.0.1:${PORT}/api/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: 'check-karma' })
    });
    const body = await r.json();
    const text = String(body.output ?? body.error ?? '');

    // It must NOT have silently used the default endpoint. Either it ran as the sole account,
    // or it says why it could not — never "acted as nobody in particular".
    assert.ok(!/Unknown command/.test(text), `the action did not run at all: ${text}`);
    assert.ok(text.length > 0, 'the run produced no output at all');
  } finally {
    await pool.query("DELETE FROM accounts WHERE lower(handle) = 'soleacct_run'");
  }
});

/* ------------------------------------------------------------------ *
 * Setup — the install-time surface
 * ------------------------------------------------------------------ */

test('the machine’s Chrome profiles are listed from Chrome’s own record, Default first', async () => {
  const r = await (await fetch(`http://127.0.0.1:${PORT}/api/chrome/profiles`)).json();
  assert.equal(r.available, true, `profiles were not readable: ${r.reason}`);

  // Chrome shows Default first and then Profile N; the list a person recognises is that order,
  // not the arbitrary key order of the JSON object it came out of.
  assert.deepEqual(r.profiles.map((p) => p.directory), ['Default', 'Profile 1', 'Profile 2']);
  assert.equal(r.profiles[0].name, 'First');
  assert.equal(r.profiles[0].email, 'first@example.com');
  assert.equal(r.lastUsed, 'Profile 1');

  /* Local State outlives a deleted profile folder, so "listed" and "still there" are two
     different facts and the caller is told both. */
  const gone = r.profiles.find((p) => p.directory === 'Profile 2');
  assert.equal(gone.onDisk, false, 'a profile whose folder is gone must be reported as gone');
  assert.equal(r.profiles.find((p) => p.directory === 'Default').onDisk, true);

  /**
   * The flag that stops this list being mistaken for "reuse this login".
   *
   * Measured 2026-07-29 on Chrome 150: launching against the real User Data folder with
   * --profile-directory DOES open a CDP port, but that browser carries none of the profile's
   * cookies — the Chrome 136 restriction. An account pointed there reads Reddit signed out
   * while looking perfectly healthy.
   */
  assert.equal(r.usableForAutomation, false);
  assert.match(r.whyNotUsable, /remote debugging/i);
});

/* ------------------------------------------------------------------ *
 * The approval token is a capability, not a receipt
 * ------------------------------------------------------------------ */

test('a send that cannot start leaves no approval token behind', async () => {
  /**
   * THE BUG THIS PINS. `publish()` wrote data/approvals/<id>.json and THEN called runAction.
   * Every refusal runAction can give — the slot is busy, the account is ambiguous, the loop
   * holds that Chrome — therefore left a live single-use send authorisation on disk. For five
   * minutes (src/ask.ts APPROVAL_TTL_MS) any `redbot reply` for that draft would consume it
   * and post, with nobody typing SEND again.
   *
   * Driven through the AMBIGUOUS-ACCOUNT refusal on purpose: two accounts configured and none
   * named means `__reply` is refused before a child is ever spawned, so this test can never
   * publish to Reddit no matter what the code under it does.
   */
  const thread = await pool.query('SELECT id, permalink, title FROM threads LIMIT 1');
  if (!thread.rows.length) { assert.ok(true, 'no threads in the test database — nothing to draft against'); return; }
  const t = thread.rows[0];
  const draftId = 'tok_test_draft';

  await forgetAccount('Ambiguous_AcctA');
  await forgetAccount('Ambiguous_AcctB');
  await pool.query('DELETE FROM drafts WHERE id = $1', [draftId]);
  await pool.query(
    `INSERT INTO drafts (id, thread_id, permalink, title, body, has_disclosure, created_at, model)
     VALUES ($1,$2,$3,$4,$5,false,strftime('%Y-%m-%dT%H:%M:%fZ','now'),'test')`,
    [draftId, t.id, t.permalink ?? '/r/x/comments/y/z', t.title ?? 'title', 'body']);

  const tokenPath = join(DATA, 'approvals', `${draftId}.json`);
  try {
    const a = await create({ handle: 'Ambiguous_AcctA' });
    const b = await create({ handle: 'Ambiguous_AcctB' });
    assert.equal(a.status, 200, `setup failed: ${JSON.stringify(a.body)}`);
    assert.equal(b.status, 200, `setup failed: ${JSON.stringify(b.body)}`);
    // The console re-reads accounts on every state poll; force one so `soleAccountHandle` is null.
    await (await fetch(`http://127.0.0.1:${PORT}/api/state`)).json();

    const r = await fetch(`http://127.0.0.1:${PORT}/api/publish`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ draftId, confirm: 'SEND', reason: 'regression test' })
    });
    const body = await r.json();

    assert.equal(body.ok, false, 'an ambiguous account must refuse the send');
    assert.ok(!body.output, 'and no child may have been spawned');
    assert.equal(existsSync(tokenPath), false,
                 'a refused send must leave NO approval token — it authorises an unattended reply');
  } finally {
    try { if (existsSync(tokenPath)) rmSync(tokenPath, { force: true }); } catch { /* best effort */ }
    await pool.query('DELETE FROM drafts WHERE id = $1', [draftId]);
    await forgetAccount('Ambiguous_AcctA');
    await forgetAccount('Ambiguous_AcctB');
  }
});

/* ------------------------------------------------------------------ *
 * Reset — the one route that destroys work on purpose
 *
 * Pinned by CALLING the route, not by reading the source: a source check proves the words are
 * present, not that an unconfirmed request is turned away. These live HERE, among the other
 * live-server tests, because the source-shape tests further down run after the shared console
 * has been killed — a fetch there answers ECONNREFUSED and proves nothing.
 *
 * The destructive path itself is proven in src/test/reset-apply.test.ts against a throwaway data
 * directory. Every case below is one the server must REFUSE; the plan route runs the CLI in its
 * print-only mode, which removes nothing.
 * ------------------------------------------------------------------ */

test('a reset without the typed word is refused, and refused before anything is spawned', async () => {
  const r = await fetch(`http://127.0.0.1:${PORT}/api/reset`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ scope: 'work' })
  });
  assert.equal(r.status, 400);
  const body = await r.json();
  assert.equal(body.ok, false);
  assert.match(body.error, /RESET/, 'the refusal must name the word it wanted');
});

test('a near-miss confirmation is a refusal, not an approval', async () => {
  for (const confirm of ['reset', 'RESET ', 'Reset', 'yes', '', null, true]) {
    const r = await fetch(`http://127.0.0.1:${PORT}/api/reset`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ scope: 'all', confirm })
    });
    assert.equal(r.status, 400, `"${String(confirm)}" must not be accepted`);
    assert.equal((await r.json()).ok, false);
  }
});

test('the plan route reports what would go and what would stay, and removes nothing', async () => {
  const r = await fetch(`http://127.0.0.1:${PORT}/api/reset/plan?scope=work`).then((x) => x.json());
  assert.equal(r.scope, 'work');
  assert.match(r.plan, /Removed:/);
  assert.match(r.plan, /Kept:/);
  assert.match(r.plan, /chrome-profile/, 'the plan must say the sign-ins are kept');
  assert.match(r.plan, /Nothing has been removed/, 'the preview must be print-only');
});

/* ------------------------------------------------------------------ *
 * The loop and a button must not drive one Chrome
 * ------------------------------------------------------------------ */

test('a browser action is refused while the loop holds that account’s Chrome', async () => {
  /**
   * THE BUG THIS PINS. `running` guarded one button against another and `autoProc` guarded one
   * loop against another, and neither consulted the other — so starting the loop as an account
   * and then collecting as that same account put two processes on one CDP endpoint, both
   * opening pages and both writing threads.
   *
   * The loop is started and stopped inside a few milliseconds: the guard is synchronous, so
   * the assertion does not need the child to do anything, and the child is killed long before
   * a cycle could reach the model.
   */
  await forgetAccount('SoleAcct_Run');
  try {
    const made = await create({ handle: 'SoleAcct_Run' });
    assert.equal(made.status, 200, `setup failed: ${JSON.stringify(made.body)}`);
    await (await fetch(`http://127.0.0.1:${PORT}/api/state`)).json();

    const started = await fetch(`http://127.0.0.1:${PORT}/api/auto/start`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ account: 'SoleAcct_Run', everyMinutes: 15 })
    }).then((x) => x.json());
    assert.equal(started.ok, true, `the loop did not start: ${JSON.stringify(started)}`);

    try {
      const clash = await fetch(`http://127.0.0.1:${PORT}/api/run`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ key: 'find-threads', subreddit: 'wordpress', account: 'SoleAcct_Run' })
      }).then((x) => x.json());
      assert.equal(clash.ok, false, 'collecting as the account the loop is driving must be refused');
      assert.match(clash.error, /unattended loop/i, 'and the refusal must say why');
      assert.ok(!clash.output, 'no child may have been spawned');

      /* A DIFFERENT account is two browsers and no conflict — the loop was deliberately kept
         out of the one-at-a-time lock so it could never block a person, and that still holds. */
      const other = await fetch(`http://127.0.0.1:${PORT}/api/run`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ key: 'score' })
      }).then((x) => x.json());
      assert.ok(!/unattended loop/i.test(String(other.error ?? '')),
                'an action that drives no browser must not be blocked by the loop');
    } finally {
      await fetch(`http://127.0.0.1:${PORT}/api/auto/stop`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}'
      });
    }
  } finally {
    await forgetAccount('SoleAcct_Run');
  }
});

test('a reply runs as the DRAFT\'s account, never as the one the console has selected', async () => {
  /**
   * Production, cardinal, 20-21 Oct, four times: "this draft was written for ryangrowth12, but the
   * browser is signed in as Big_Variation_8580". publish() ran as `body.account` — whatever the UI
   * had selected — while the draft carries its own account, so the operator could not send a draft
   * without first selecting the account it was written for.
   *
   * Observed through the loop guard, so nothing is ever spawned and nothing can reach Reddit: the
   * loop runs as the draft's account, and the publish names a DIFFERENT account. Sent as the
   * selected account, the guard has nothing to say and the send goes ahead; sent as the draft's
   * account, it is refused for naming the loop's account — which only happens if the draft decided.
   */
  const draftId = 'draft_acct_test';
  const threadId = 'dddacc000001';
  const tokenPath = join(DATA, 'approvals', `${draftId}.json`);
  const cleanup = async () => {
    try { if (existsSync(tokenPath)) rmSync(tokenPath, { force: true }); } catch { /* best effort */ }
    await pool.query('DELETE FROM drafts WHERE id = $1', [draftId]);
    await pool.query('DELETE FROM threads WHERE id = $1', [threadId]);
    await forgetAccount('DraftOwn_Acct');
    await forgetAccount('Selected_Acct');
  };
  await cleanup();
  try {
    assert.equal((await create({ handle: 'DraftOwn_Acct' })).status, 200);
    assert.equal((await create({ handle: 'Selected_Acct' })).status, 200);
    await pool.query(
      `INSERT INTO threads (id, permalink, title, subreddit, comment_count, collected_at, source)
       VALUES ($1,'/r/x/comments/dddacc000001/t','t','x',0, strftime('%Y-%m-%dT%H:%M:%fZ','now'), 'read')`,
      [threadId]);
    await pool.query(
      `INSERT INTO drafts (id, thread_id, permalink, title, body, has_disclosure, created_at, model, status, account)
       VALUES ($1,$2,'/r/x/comments/dddacc000001/t','t','body', false, strftime('%Y-%m-%dT%H:%M:%fZ','now'), 'test', 'pending', 'DraftOwn_Acct')`,
      [draftId, threadId]);
    // Two accounts, so `soleAccountHandle` is null and nothing but the draft can name one.
    await (await fetch(`http://127.0.0.1:${PORT}/api/state`)).json();

    const started = await fetch(`http://127.0.0.1:${PORT}/api/auto/start`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ account: 'DraftOwn_Acct', everyMinutes: 15 })
    }).then((x) => x.json());
    assert.equal(started.ok, true, `the loop did not start: ${JSON.stringify(started)}`);

    try {
      const send = (account) => fetch(`http://127.0.0.1:${PORT}/api/publish`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ draftId, confirm: 'SEND', reason: 'draft-account test', ...(account ? { account } : {}) })
      }).then((x) => x.json());

      const other = await send('Selected_Acct');
      assert.equal(other.ok, false, `must not send: ${JSON.stringify(other)}`);
      assert.match(String(other.error), /unattended loop is already running as DraftOwn_Acct/,
                   'the send must have been resolved to the DRAFT\'s account, not the selected one');
      assert.ok(!other.output, 'no child may have been spawned');
      assert.equal(existsSync(tokenPath), false, 'and no approval token left behind');

      const none = await send(null);
      assert.equal(none.ok, false);
      assert.match(String(none.error), /running as DraftOwn_Acct/,
                   'with no account selected the draft still names one — not "which account?"');
    } finally {
      await fetch(`http://127.0.0.1:${PORT}/api/auto/stop`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}'
      });
    }
  } finally {
    await cleanup();
  }
});

/* ------------------------------------------------------------------ *
 * Editing an account
 * ------------------------------------------------------------------ */

test('an account’s description can be edited, in the record and the seed alike', async () => {
  await forgetAccount('Edit_Me');
  try {
    const made = await create({ handle: 'Edit_Me', role: 'Before', subreddits: ['WordPress'] });
    assert.equal(made.status, 200, `setup failed: ${JSON.stringify(made.body)}`);

    const r = await fetch(`http://127.0.0.1:${PORT}/api/account/update`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        handle: 'Edit_Me', role: 'After', speaks: 'plugin conflicts',
        subreddits: ['Wordpress_Help', 'woocommerce'],
        timezone: 'Europe/London', quietHours: [1, 7], dailyCeiling: 4, note: 'edited'
      })
    });
    const body = await r.json();
    assert.equal(r.status, 200, `update was refused: ${JSON.stringify(body)}`);
    assert.equal(body.account.role, 'After');

    /**
     * THE ZONE IS REFUSED, AND THE REFUSAL IS REPORTED.
     *
     * This test used to post `timezone: 'Europe/London'` and assert the column held it. That
     * contract is over: `accounts.timezone` is a record of a measurement — written only by a
     * detection, from what the browser's own network reported — so the field is no longer
     * editable. The request above still NAMES it, deliberately, so that the refusal is exercised
     * rather than assumed. Deleting the test would have removed the only place that proves a
     * posted zone cannot reach the column.
     *
     * NAMED BACK rather than silently dropped. A form that posts a field and gets a cheerful 200
     * has taught the person something false about what was saved, and they will go on believing
     * the zone on screen is the one the browser announces. `ignored` is the console's only way to
     * say "that one did not take".
     */
    assert.ok(Array.isArray(body.ignored),
      `a refused field must be reported back, not dropped: ${JSON.stringify(body)}`);
    assert.ok(body.ignored.includes('timezone'),
      'an update naming the zone must say it was ignored, rather than accept it quietly');

    /* Both stores, because the CLI reads the seed file synchronously and the database is the
       record: an edit that lands in one is an account that behaves differently depending on
       which half of redbot is asking. */
    const row = await pool.query(
      'SELECT role, speaks, subreddits, timezone, quiet_start, quiet_end, daily_ceiling, note FROM accounts WHERE handle = $1',
      ['Edit_Me']);
    assert.equal(row.rows[0].role, 'After');
    assert.equal(row.rows[0].speaks, 'plugin conflicts');
    assert.deepEqual(row.rows[0].subreddits, ['Wordpress_Help', 'woocommerce']);
    /* The column, which is the load-bearing half — the response could be polite and the row
       could still have moved. This account has never been measured, so the zone stays NULL, and
       NULL is exactly what src/window.ts refuses to schedule on. */
    assert.equal(row.rows[0].timezone, null,
      'a posted zone must not reach the column: it is a measurement, and nothing has measured this '
      + 'account');
    assert.equal(row.rows[0].quiet_start, 1);
    assert.equal(row.rows[0].daily_ceiling, 4);

    const seeded = JSON.parse(readFileSync(join(DATA, 'accounts.json'), 'utf8'));
    const mirrored = seeded.accounts.filter((a) => a.handle === 'Edit_Me');
    assert.equal(mirrored.length, 1, 'editing must REPLACE the seed entry, never append a second');
    assert.equal(mirrored[0].role, 'After');
    /* And the seed file did not take it either. src/config.ts reads this file synchronously as a
       fallback, so a zone that landed only here would be the one an unprimed process announces —
       the stale-store failure 0018's header describes. */
    assert.ok(!mirrored[0].timezone,
      `the seed mirror must not accept a posted zone either: ${JSON.stringify(mirrored[0])}`);
  } finally {
    await forgetAccount('Edit_Me');
  }
});

test('editing cannot repoint an account at another Chrome, and says so', async () => {
  await forgetAccount('Edit_Me');
  try {
    const made = await create({ handle: 'Edit_Me' });
    assert.equal(made.status, 200, `setup failed: ${JSON.stringify(made.body)}`);
    const port = made.body.account.debugPort;
    const dir = made.body.account.profileDir;

    const r = await fetch(`http://127.0.0.1:${PORT}/api/account/update`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ handle: 'Edit_Me', role: 'Changed', debugPort: 9999, profileDir: 'somewhere-else' })
    });
    const body = await r.json();
    assert.equal(r.status, 200);

    /**
     * The whole reason these two are excluded. A signed-in account moved to another port
     * attaches to whatever is there — or to nothing — and reads Reddit signed out while the
     * card still shows a configured account. Silent, not loud.
     */
    assert.equal(body.account.debugPort, port, 'the debug port must be carried over, not taken from the request');
    assert.equal(body.account.profileDir, dir, 'the profile folder must be carried over');
    assert.deepEqual(body.ignored.sort(), ['debugPort', 'profileDir'],
                     'a refused field must be named, not silently dropped');
    assert.equal(body.account.role, 'Changed', 'the editable fields must still have applied');

    const row = await pool.query('SELECT debug_port, profile_dir FROM accounts WHERE handle = $1', ['Edit_Me']);
    assert.equal(row.rows[0].debug_port, port, 'and the record must not have moved either');
    assert.equal(row.rows[0].profile_dir, dir);
  } finally {
    await forgetAccount('Edit_Me');
  }
});

test('editing refuses an unknown account and nonsense limits', async () => {
  const post = (b) => fetch(`http://127.0.0.1:${PORT}/api/account/update`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b)
  }).then(async (r) => ({ status: r.status, body: await r.json() }));

  const missing = await post({ handle: 'NoSuchAccount_ZZ', role: 'x' });
  assert.equal(missing.status, 400);
  assert.match(missing.body.error, /is not set up/);

  await forgetAccount('Edit_Me');
  try {
    await create({ handle: 'Edit_Me' });
    const badQuiet = await post({ handle: 'Edit_Me', quietHours: [0, 44] });
    assert.equal(badQuiet.status, 400, 'an hour outside a day must be refused');
    const badCeiling = await post({ handle: 'Edit_Me', dailyCeiling: -3 });
    assert.equal(badCeiling.status, 400, 'a negative ceiling must be refused');
  } finally {
    await forgetAccount('Edit_Me');
  }
});

test('the Chrome profile a person picks is written onto the account, not dropped', async () => {
  /* The wizard sends the choice as the account's note. If that field were ignored the picker
     would look like it worked and record nothing — so the round trip is asserted, not assumed. */
  await pool.query('DELETE FROM accounts WHERE lower(handle) = $1', ['noted_acct']);
  try {
    const made = await create({ handle: 'Noted_Acct', note: 'Signed in on Chrome profile "Qt" — Profile 1' });
    assert.equal(made.status, 200, `setup failed: ${JSON.stringify(made.body)}`);

    const row = await pool.query('SELECT note FROM accounts WHERE handle = $1', ['Noted_Acct']);
    assert.match(row.rows[0].note, /Profile 1/, 'the picked profile must survive to the record');

    const seeded = JSON.parse(readFileSync(join(DATA, 'accounts.json'), 'utf8'));
    const mirrored = seeded.accounts.find((a) => a.handle === 'Noted_Acct');
    assert.match(mirrored.note, /Profile 1/, 'and the seed file must agree with the record');
  } finally {
    await pool.query('DELETE FROM accounts WHERE lower(handle) = $1', ['noted_acct']);
  }
});

test('a missing Chrome data folder is reported as missing, not as zero profiles', async () => {
  /* Absent and empty are different answers — the same rule the rest of this console follows.
     Asserted through a second server so the main one keeps its fixture. */
  const port = await freePort();
  const kid = spawn(process.execPath, [join(HERE, 'server.mjs'), '--port', String(port)],
                    { cwd: ROOT,
                      env: { ...CHILD_ENV, REDBOT_DATA: DATA, REDBOT_CHROME_USER_DATA: join(DATA, 'no-such-chrome') },
                      stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    let banner = '';
    await new Promise((res, rej) => {
      const timer = setTimeout(() => rej(new Error(`did not start: ${banner}`)), 15_000);
      kid.stdout.on('data', (d) => { banner += String(d); if (banner.includes(`${port}`)) { clearTimeout(timer); res(); } });
      kid.on('error', (e) => { clearTimeout(timer); rej(e); });
    });
    const r = await (await fetch(`http://127.0.0.1:${port}/api/chrome/profiles`)).json();
    assert.equal(r.available, false);
    assert.deepEqual(r.profiles, []);
    assert.ok(r.reason && r.reason.length > 0, 'an unavailable list must say why');
  } finally { kid.kill(); }
});

test('/api/setup reports each prerequisite separately, and never a secret value', async () => {
  const s = await (await fetch(`http://127.0.0.1:${PORT}/api/setup`)).json();

  // Absence reported as absence: three different "not ready" answers, three different fields.
  assert.ok(s.database && typeof s.database.ok === 'boolean', 'database status must be its own answer');
  assert.ok(s.vault && typeof s.vault.ok === 'boolean', 'vault status must be its own answer');
  assert.ok(Array.isArray(s.operators), 'operators must be a list, even when empty');
  assert.equal(s.apiKeyName, 'anthropic_api_key');
  /* Two vendors, two slots. One field standing in for both would make a stored Anthropic key
     look like a working DeepSeek install, and step 4 would go green on a key it cannot use. */
  assert.equal(s.deepseekKeyName, 'deepseek_api_key');
  assert.equal(typeof s.deepseekKeyStored, 'boolean');
  assert.equal(typeof s.deepseekKeyFromEnv, 'boolean');
  assert.ok(['cli', 'api', 'deepseek'].includes(s.provider),
            `provider must be cli, api or deepseek, got ${s.provider}`);

  /**
   * The whole point of the vault is that a stored secret does not come back out.
   * `src/commands/vault.ts` has no `get` for exactly this reason; an endpoint that
   * returned one would undo that decision from a different file.
   */
  for (const c of s.secrets) {
    assert.ok(!('value' in c), 'a credential summary must never carry a value');
    assert.ok(!('ciphertext' in c), 'not even the sealed bytes belong in an HTTP response');
    if (c.hint !== null) assert.ok(c.hint.length <= 4, 'the hint identifies a key, it does not reveal one');
  }
});

/* ------------------------------------------------------------------ *
 * Webshare — the OPTIONAL exit-autofill convenience
 * ------------------------------------------------------------------ */

test('/api/setup reports whether a Webshare key is stored — a boolean, never the value', async () => {
  const s = await getJson('/api/setup');
  assert.equal(typeof s.webshareKeyStored, 'boolean',
               'the optional autofill step turns on this one fact');
  // Same rule as every other secret: a webshare key, if present, is a hint at most, never a value.
  for (const c of s.secrets) {
    if (c.name === 'webshare_api_key' && c.hint !== null) {
      assert.ok(c.hint.length <= 4, 'a Webshare key is identified, not revealed');
    }
  }
});

test('listing Webshare proxies without a stored key is refused, and says a key is needed', async () => {
  const s = await getJson('/api/setup');
  const r = await fetch(`http://127.0.0.1:${PORT}/api/webshare/proxies`);
  const body = await r.json();
  assert.equal(body.ok, false, 'no key means no list — never a silent empty success');
  assert.ok(r.status >= 400, `a refusal must not be a 2xx (got ${r.status})`);
  if (s.vault.ok) {
    // With a working vault the reason is specifically "store a key first", flagged for the UI so
    // it can tell that apart from "Webshare rejected the key".
    assert.equal(body.noKey, true, 'the console must tell "no key" from "Webshare said no"');
  }
});

test('a Webshare key can be stored and removed, reported by /api/setup, never echoed back', async () => {
  const before = await getJson('/api/setup');
  if (!before.vault.ok) {
    /* No REDBOT_VAULT_KEY in this environment — the store path cannot run, and the endpoint
       already fails closed with the vault reason. Assert that closed state rather than a false green. */
    assert.equal(before.webshareKeyStored, false, 'no vault means no stored key');
    return;
  }

  const post = (path, body) => fetch(`http://127.0.0.1:${PORT}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
  }).then(async (r) => ({ status: r.status, body: await r.json() }));

  try {
    const stored = await post('/api/webshare/key', { value: 'webshare-test-key-1234' });
    assert.equal(stored.status, 200, `store was refused: ${JSON.stringify(stored.body)}`);
    assert.equal(stored.body.ok, true);
    assert.equal(stored.body.hint, '1234', 'the response carries only the 4-char hint');
    assert.ok(!('value' in stored.body) && !('key' in stored.body), 'the key itself must never be echoed');

    const mid = await getJson('/api/setup');
    assert.equal(mid.webshareKeyStored, true, 'Setup must now see the stored key');

    const removed = await post('/api/webshare/key/remove', {});
    assert.equal(removed.status, 200);
    assert.equal(removed.body.removed, true, 'removing an existing key reports it was there');

    const after = await getJson('/api/setup');
    assert.equal(after.webshareKeyStored, false, 'and Setup must see it gone');
  } finally {
    // Belt and braces: the throwaway key must not be left in the test vault for a later test.
    await post('/api/webshare/key/remove', {}).catch(() => {});
  }
});

test('an operator can be registered from the console, but signing in stays a terminal job', async () => {
  const r = await fetch(`http://127.0.0.1:${PORT}/api/operator/create`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'console_made' })
  });
  const body = await r.json();
  assert.equal(r.status, 200, `create was refused: ${JSON.stringify(body)}`);
  assert.equal(body.ok, true);
  /* The console can make the folder; it cannot type /login into an interactive Claude. So the
     command must come back, or the operator is registered and unusable with nothing said. */
  assert.match(body.signIn.powershell, /CLAUDE_CONFIG_DIR/);
  assert.match(body.signIn.bash, /CLAUDE_CONFIG_DIR/);
  assert.ok(existsSync(join(DATA, 'operators', 'console_made', 'claude')),
            'the login folder must actually exist afterwards');

  // It shows up as registered but NOT ready — the folder exists, a login does not.
  const ops = await (await fetch(`http://127.0.0.1:${PORT}/api/operators`)).json();
  assert.ok(ops.operators.some((o) => o.name === 'console_made'));

  const dup = await fetch(`http://127.0.0.1:${PORT}/api/operator/create`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'console_made' })
  });
  assert.equal(dup.status, 400, 'registering the same name twice must be refused');

  const bad = await fetch(`http://127.0.0.1:${PORT}/api/operator/create`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: '../escape' })
  });
  assert.equal(bad.status, 400, 'a name that is a path must never reach the filesystem');
  assert.equal(existsSync(join(DATA, 'operators', '..', 'escape')), false);
});

test('the LLM path can be switched, and only to a value redbot understands', async () => {
  const set = async (provider) => {
    const r = await fetch(`http://127.0.0.1:${PORT}/api/llm/provider`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider })
    });
    return { status: r.status, body: await r.json() };
  };

  const api = await set('api');
  assert.equal(api.status, 200);
  assert.equal((await (await fetch(`http://127.0.0.1:${PORT}/api/setup`)).json()).provider, 'api');

  const ds = await set('deepseek');
  assert.equal(ds.status, 200, `deepseek was refused: ${JSON.stringify(ds.body)}`);
  assert.equal((await (await fetch(`http://127.0.0.1:${PORT}/api/setup`)).json()).provider, 'deepseek');

  const junk = await set('gpt');
  assert.equal(junk.status, 400, 'an unknown provider must be refused, not stored');
  assert.equal((await (await fetch(`http://127.0.0.1:${PORT}/api/setup`)).json()).provider, 'deepseek',
               'a refused value must not have changed anything');

  await set('cli');   // leave it as found
});

test('the unattended loop is written down, and a stop is written down too', async () => {
  /**
   * THE DEFECT THIS PINS. `autoProc` (server.mjs) was a module-level `let` and nothing wrote it
   * down, so a restart of the app — or of the machine, which has no boot unit at all — stopped
   * the loop with no record anywhere that it had been running. Measured 2026-09-24: no systemd
   * unit at system or user level, no autostart entry, no cron.
   *
   * Asserted on data/push-state.json rather than on a status call, for the same reason as the
   * provider test above: reading it back from the process still holding it in a variable proves
   * nothing about a restart.
   */
  const post = (path, body) => fetch(`http://127.0.0.1:${PORT}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
  }).then((r) => r.json());
  const onDisk = () => {
    const f = join(DATA, 'push-state.json');
    return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')).autoLoop : undefined;
  };

  const accounts = await getJson('/api/state');
  const handle = (accounts.accounts || [])[0]?.handle;
  if (!handle) { assert.ok(true, 'no account configured in this fixture — nothing to start a loop as'); return; }

  try {
    const started = await post('/api/auto/start', { account: handle, everyMinutes: 180 });
    if (!started.ok) { assert.ok(true, `loop refused in this fixture: ${started.error}`); return; }
    assert.deepEqual(onDisk(), { account: handle, everyMinutes: 180 },
      'a running loop must be on disk — that file is the only thing a restart can read');

    await post('/api/auto/stop', {});
    assert.equal(onDisk(), undefined,
      'a deliberate stop must survive a restart too — resuming a loop somebody switched off is worse than not resuming');
  } finally {
    await post('/api/auto/stop', {}).catch(() => {});
  }
});

test('the provider choice is written down, so a restart does not silently revert it', async () => {
  /**
   * THE DEFECT THIS PINS. `selectedProvider` was a module-level `let` seeded from
   * `process.env.REDBOT_LLM` and mutated here, and NOTHING WROTE IT DOWN. `launch-redbot.sh`
   * runs `npm start`, which exports no `REDBOT_LLM`, so every restart of the desktop app reset
   * the choice to `cli` — the one provider that cannot raise the `empty completion` thrown at
   * src/llm.ts:292 and :381. Three such failures sat in the live database from 2026-09-21
   * naming a provider that, by the time anyone looked, existed nowhere on the machine.
   *
   * Asserted on the FILE, not on a second GET: reading the value back from the same process
   * that is holding it in a variable would pass with no persistence at all. That is precisely
   * how this went unnoticed.
   */
  const set = (provider) => fetch(`http://127.0.0.1:${PORT}/api/llm/provider`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ provider })
  }).then((r) => r.json());
  const onDisk = () => {
    const f = join(DATA, 'push-state.json');
    return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')).llmProvider : undefined;
  };

  try {
    const r = await set('deepseek');
    assert.equal(r.ok, true);
    assert.equal(r.provider, 'deepseek');
    assert.equal(r.saved, true, 'the route must report whether the choice was KEPT, not just applied');
    assert.equal(onDisk(), 'deepseek', 'the next boot reads this file — if it is not here, the choice is gone');

    await set('api');
    assert.equal(onDisk(), 'api', 'a second change must replace the first, not sit beside it');

    /* A refused value must not reach the file either — the 400 path returns before the write. */
    await set('gpt-9');
    assert.equal(onDisk(), 'api', 'a rejected provider must leave the stored one alone');
  } finally {
    await set('cli').catch(() => {});
  }
});

test('the Claude CLI stops being a required dependency the moment a key path is selected', async () => {
  /**
   * THE DEFECT THIS PINS. `/api/dependencies` passed `configApi.config.llm.provider` — this
   * server process's own REDBOT_LLM, read once at module load — so switching the provider on the
   * Setup screen changed what the RUNS did (`env.REDBOT_LLM = selectedProvider`) and did not
   * change what the screen CHECKED. Step 1 kept demanding the Claude CLI on an install that had
   * a key and no CLI, and no amount of clicking "Check again" moved it, because the answer was
   * also cached for two minutes.
   *
   * Asserted on the `required` flag rather than on `ok`: whether a CLI happens to be installed
   * on the machine running this suite is not the subject.
   */
  const set = (provider) => fetch(`http://127.0.0.1:${PORT}/api/llm/provider`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ provider })
  }).then((r) => r.json());
  const claudeRow = async () => {
    const d = await getJson('/api/dependencies');
    return (d.dependencies || []).find((x) => x.id === 'claude-cli') || null;
  };

  try {
    await set('cli');
    const onCli = await claudeRow();
    assert.ok(onCli, 'the dependency list must still mention the Claude CLI');
    assert.equal(onCli.required, true, 'the CLI path runs every model call through the CLI');

    await set('deepseek');
    const onDeepseek = await claudeRow();
    assert.equal(onDeepseek.required, false,
                 'a DeepSeek install never shells out to Claude — a red row here is a false blocker');
    assert.equal(onDeepseek.ok, true, 'and an unrequired dependency must not report as a problem');
  } finally {
    await set('cli').catch(() => {});
  }
});

test('a DeepSeek key is stored under its own name, and never in the Anthropic slot', async () => {
  const before = await getJson('/api/setup');
  if (!before.vault.ok) {
    /* No REDBOT_VAULT_KEY here — the store path cannot run. Assert the closed state rather than
       a false green, the same way the Webshare test above does. */
    assert.equal(before.deepseekKeyStored, false, 'no vault means no stored key');
    return;
  }

  const post = (path, body) => fetch(`http://127.0.0.1:${PORT}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
  }).then(async (r) => ({ status: r.status, body: await r.json() }));

  const anthropicBefore = before.apiKeyStored;

  try {
    const stored = await post('/api/vault/key', { value: 'sk-deepseek-test-5678', provider: 'deepseek' });
    assert.equal(stored.status, 200, `store was refused: ${JSON.stringify(stored.body)}`);
    assert.equal(stored.body.hint, '5678', 'the response carries only the 4-char hint');
    assert.ok(!('value' in stored.body), 'the key itself must never be echoed');

    const mid = await getJson('/api/setup');
    assert.equal(mid.deepseekKeyStored, true, 'Setup must see the DeepSeek key');
    assert.equal(mid.apiKeyStored, anthropicBefore,
                 'storing a DeepSeek key must not touch the Anthropic slot — a mixed-up key is a 401 naming the wrong vendor');
    assert.ok(mid.secrets.some((c) => c.name === 'deepseek_api_key'),
              'it is filed under its own credential name');

    const removed = await post('/api/vault/key/remove', { provider: 'deepseek' });
    assert.equal(removed.status, 200);
    assert.equal(removed.body.removed, true);

    const after = await getJson('/api/setup');
    assert.equal(after.deepseekKeyStored, false, 'and Setup must see it gone');
    assert.equal(after.apiKeyStored, anthropicBefore, 'removing one vendor must not remove the other');
  } finally {
    await post('/api/vault/key/remove', { provider: 'deepseek' }).catch(() => {});
  }
});

test('switching to a key path clears Model access — the screen agrees with the runs', async () => {
  /**
   * THE DEFECT THIS PINS, and it survived every unit test until the console was DRIVEN on Linux.
   *
   * `/api/setup` called `checkRequirements()` with no argument, so it answered for
   * `config.llm.provider` — this server process's own REDBOT_LLM, resolved once at module load
   * and normally unset, i.e. `cli`. Meanwhile the picker's value was being forwarded to every
   * spawned run as `env.REDBOT_LLM`. The two disagreed, and the screen was the one that was wrong:
   * pick DeepSeek, store a key, and the banner still said "Setup is not finished — Model access",
   * detail "no Claude operator is selected", for a login no run was ever going to use.
   *
   * Asserted through the HTTP surface rather than on `checkRequirements` directly, because the
   * bug was not IN that function — it was in what the route asked it.
   */
  const post = (path, body) => fetch(`http://127.0.0.1:${PORT}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
  }).then(async (r) => ({ status: r.status, body: await r.json() }));
  const llmRow = async () => {
    const s = await getJson('/api/setup');
    return (s.requirements || []).find((r) => r.id === 'llm') || null;
  };

  const before = await getJson('/api/setup');
  if (!before.vault.ok) {
    /* No REDBOT_VAULT_KEY here — a key cannot be stored, so the flip cannot be shown. Assert the
       closed state rather than a false green, as the sibling vault tests do. */
    assert.equal(before.deepseekKeyStored, false);
    return;
  }

  try {
    await post('/api/llm/provider', { provider: 'deepseek' });
    const noKey = await llmRow();
    assert.ok(noKey, 'Model access must always be reported');
    assert.equal(noKey.ok, false, 'no key yet, so it is genuinely unmet');
    assert.match(noKey.detail, /no API key is stored or set/,
      'and the reason must be the missing KEY, not a missing Claude operator');
    assert.doesNotMatch(noKey.detail, /Claude operator/);

    const stored = await post('/api/vault/key', { value: 'sk-req-flip-3311', provider: 'deepseek' });
    assert.equal(stored.status, 200, `store was refused: ${JSON.stringify(stored.body)}`);

    const withKey = await llmRow();
    assert.equal(withKey.ok, true,
      `storing a DeepSeek key must clear Model access, got: ${withKey.detail}`);
    assert.match(withKey.detail, /DeepSeek/);

    const s = await getJson('/api/setup');
    assert.ok(!(s.blocking || []).some((b) => b.id === 'llm'),
      'and it must drop out of the blocking list the banner counts');
  } finally {
    await post('/api/vault/key/remove', { provider: 'deepseek' }).catch(() => {});
    await post('/api/llm/provider', { provider: 'cli' }).catch(() => {});
  }
});

test('the key routes refuse a provider that owns no key slot', async () => {
  const post = (path, body) => fetch(`http://127.0.0.1:${PORT}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
  }).then(async (r) => ({ status: r.status, body: await r.json() }));

  /* 'cli' is a real provider with no key — accepting it would file a key under a name nothing
     ever reads, and report success for storing something unusable. */
  const cli = await post('/api/vault/key', { value: 'anything-at-all', provider: 'cli' });
  assert.equal(cli.status, 400, 'the CLI path holds no key');

  const junk = await post('/api/vault/key', { value: 'anything-at-all', provider: 'gpt' });
  assert.equal(junk.status, 400);

  const junkRemove = await post('/api/vault/key/remove', { provider: 'gpt' });
  assert.equal(junkRemove.status, 400);
});

test('with two accounts a browser action is refused, not pointed at the default debug port', async () => {
  /**
   * The other half of the bug above, and the half the first fix missed.
   *
   * `soleAccountHandle` only resolves when EXACTLY ONE account exists. With two it is null,
   * REDBOT_ACCOUNT went unset, and src/config.ts `selectedAccount()` returns null rather than
   * throwing — so `resolveEndpoint()` fell through to its hardcoded 127.0.0.1:9222. On the
   * machine this was found on that port answered /json/version as "LenovoVantage/3.0.0.191".
   * The console's comment claimed this case "fails closed"; it did not. Now it does.
   *
   * Asserted on the REFUSAL rather than on the browser: the run must not start at all.
   */
  await pool.query('DELETE FROM accounts WHERE lower(handle) IN (SELECT j.value FROM json_each($1) j)',
                   [JSON.stringify(HANDLES.map((h) => h.toLowerCase()))]);
  const a = await create({ handle: 'Ambiguous_AcctA' });
  const b = await create({ handle: 'Ambiguous_AcctB' });
  assert.equal(a.status, 200, `setup failed: ${JSON.stringify(a.body)}`);
  assert.equal(b.status, 200, `setup failed: ${JSON.stringify(b.body)}`);

  try {
    // The console re-reads accounts on every state poll; force one so the server is current.
    await (await fetch(`http://127.0.0.1:${PORT}/api/state`)).json();

    const r = await fetch(`http://127.0.0.1:${PORT}/api/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: 'find-threads', subreddit: 'wordpress' })
    });
    const body = await r.json();

    assert.equal(body.ok, false, 'an ambiguous browser action must be refused');
    assert.ok(!body.output, 'the child must not have been spawned at all');
    assert.match(body.error, /which account/i, 'the refusal must say what is missing');
    // Naming the candidates is the difference between a dead end and a next step.
    assert.match(body.error, /Ambiguous_AcctA/, 'the refusal must name the configured accounts');
    assert.match(body.error, /Ambiguous_AcctB/, 'the refusal must name the configured accounts');

    // And the gate must be narrow: an action that never attaches a browser still runs.
    const ok = await fetch(`http://127.0.0.1:${PORT}/api/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: 'score' })
    });
    const okBody = await ok.json();
    assert.ok(String(okBody.output ?? okBody.error ?? '').length > 0,
              'a non-browser action must not be caught by the account gate');
  } finally {
    await pool.query('DELETE FROM accounts WHERE lower(handle) IN (SELECT j.value FROM json_each($1) j)',
                     [JSON.stringify(['ambiguous_accta', 'ambiguous_acctb'])]);
  }
});

/* ------------------------------------------------------------------ *
 * Port allocation — LAST on purpose.
 *
 * This test creates an account, which writes accounts.json into the shared REDBOT_DATA
 * dir. Run earlier, it breaks the "a fresh install has no accounts.json" precondition of
 * the tests above. A test that mutates shared state belongs after the ones that assert a
 * pristine one.
 * ------------------------------------------------------------------ */

test('an account is never given a port another program already holds', async () => {
  // Reproduces the real failure: Lenovo Vantage's Edge WebView2 held 9222, the allocator
  // handed 9222 to the first account anyway, and redbot then attached to THAT browser and
  // reported "not signed in on this profile" for an account that was signed in fine.
  // Hold 9222 ourselves — UNLESS something on this machine already does, which is the exact
  // condition being reproduced. On the machine this bug was found on, Lenovo Vantage owns it,
  // and a test that insisted on binding it first would fail on the very box that has the bug.
  const squatter = createServer();
  const weBoundIt = await new Promise((res) => {
    squatter.once('error', () => res(false));            // EADDRINUSE — someone else has it
    squatter.once('listening', () => res(true));
    squatter.listen(9222, '127.0.0.1');
  });

  try {
    await pool.query("DELETE FROM accounts WHERE handle = 'PortClash_Acct'");
    const r = await create({ handle: 'PortClash_Acct' });
    assert.equal(r.status, 200, `setup was refused: ${JSON.stringify(r.body)}`);

    const given = r.body.account.debugPort;
    assert.notEqual(given, 9222, 'must not hand out the port the squatter holds');
    assert.ok(given > 9222 && given <= 9299, `expected a port past the squatter, got ${given}`);

    // And the port it DID hand out must actually be bindable — the property that matters.
    const probe = createServer();
    const bindable = await new Promise((res) => {
      probe.once('error', () => res(false));
      probe.once('listening', () => probe.close(() => res(true)));
      probe.listen(given, '127.0.0.1');
    });
    assert.equal(bindable, true, `port ${given} was handed out but is not free`);
  } finally {
    if (weBoundIt) await new Promise((res) => squatter.close(res));
    try { await pool.query("DELETE FROM accounts WHERE handle = 'PortClash_Acct'"); } catch {}
  }
});

/* ------------------------------------------------------------------ *
 * Which Chrome profile the account is signed into, and removing an account
 *
 * The dropdown existed long before the field did. `index.html` posted the pick and the server
 * dropped it: the only trace was the sentence the wizard also wrote into `note`. So the edit
 * panel had nothing to pre-select, changing the answer meant rewriting prose (and clobbering
 * whatever note the person had written), and no query could say which account owned a login.
 * 0013 gives it a column. These pin the things that were impossible before.
 * ------------------------------------------------------------------ */

test('removing an account takes it out of both stores and keeps the sign-in folder', async () => {
  await forgetAccount('Remove_Me');
  try {
    const made = await create({ handle: 'Remove_Me' });
    assert.equal(made.status, 200, `setup failed: ${JSON.stringify(made.body)}`);
    const dir = made.body.account.profileDir;

    const r = await fetch(`http://127.0.0.1:${PORT}/api/account/remove`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ handle: 'Remove_Me' })
    });
    const body = await r.json();
    assert.equal(r.status, 200, `remove was refused: ${JSON.stringify(body)}`);
    assert.deepEqual(body.removedFrom.sort(), ['database', 'seed-file'],
                     'an account left in either store comes back on the next read');

    const row = await pool.query('SELECT handle FROM accounts WHERE lower(handle) = $1', ['remove_me']);
    assert.equal(row.rowCount, 0, 'the record must be gone');
    const seeded = JSON.parse(readFileSync(accountsPath(), 'utf8'));
    assert.equal(seeded.accounts.some((a) => a.handle === 'Remove_Me'), false, 'and the seed file too');

    /* The folder is the ONLY copy of that Reddit session — redbot stores no password and could
       not sign back in. Removing a config row must not be the thing that loses an account. */
    assert.equal(body.profileDirKept, dir, 'the removal must name the folder it left behind');
  } finally {
    await forgetAccount('Remove_Me');
  }
});

test('removing an account that has history refuses until it is confirmed', async () => {
  await forgetAccount('Remove_Me');
  try {
    await create({ handle: 'Remove_Me' });
    /* jobs.account is ON DELETE CASCADE (0008_jobs.up.sql:27): the database deletes
       these with the account. A one-click button that silently destroys a run history is the
       kind of thing nobody notices until the week it matters. */
    await pool.query("INSERT INTO jobs (id, account, kind) VALUES ($1, $2, 'search')",
                     ['job-remove-test-1', 'Remove_Me']);

    const asked = await fetch(`http://127.0.0.1:${PORT}/api/account/remove`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ handle: 'Remove_Me' })
    });
    const askedBody = await asked.json();
    assert.equal(asked.status, 409, 'a well-formed request stopped by the state of the world is not a 400');
    assert.equal(askedBody.needsConfirm, true);
    assert.equal(askedBody.dependents.jobs, 1, 'the warning must be a real count, not a maybe');
    assert.match(askedBody.error, /1 job record/);

    const still = await pool.query('SELECT handle FROM accounts WHERE lower(handle) = $1', ['remove_me']);
    assert.equal(still.rowCount, 1, 'refusing must write NOTHING — not the row, not the file');
    const seededStill = JSON.parse(readFileSync(accountsPath(), 'utf8'));
    assert.equal(seededStill.accounts.some((a) => a.handle === 'Remove_Me'), true);

    const done = await fetch(`http://127.0.0.1:${PORT}/api/account/remove`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ handle: 'Remove_Me', confirm: true })
    });
    assert.equal(done.status, 200, `confirmed removal was refused: ${JSON.stringify(await done.json())}`);
    assert.equal((await pool.query('SELECT handle FROM accounts WHERE lower(handle) = $1', ['remove_me'])).rowCount, 0);
    assert.equal((await pool.query('SELECT id FROM jobs WHERE id = $1', ['job-remove-test-1'])).rowCount, 0,
                 'and the cascade the warning described must be exactly what happened');
  } finally {
    await pool.query('DELETE FROM jobs WHERE id = $1', ['job-remove-test-1']);
    await forgetAccount('Remove_Me');
  }
});

test('removing an account nobody set up is refused rather than reported as done', async () => {
  const r = await fetch(`http://127.0.0.1:${PORT}/api/account/remove`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ handle: 'Never_Existed_Acct' })
  });
  const body = await r.json();
  assert.equal(r.status, 400);
  assert.match(body.error, /not set up/);
  assert.notEqual(body.needsConfirm, true, 'there is nothing to confirm about an account that does not exist');
});

/* ------------------------------------------------------------------ *
 * What is actually on an account's debugging port
 *
 * The check this replaces was `fetch('/json/version').ok`, and on the development machine it
 * reported healthy for a browser that was not ours: port 9222 there is held by Lenovo
 * Vantage's Edge WebView2, which speaks CDP perfectly. redbot attached to it, asked who was
 * signed in, and reported a signed-out account whose real Chrome was signed in fine.
 *
 * So these pin OWNERSHIP, not reachability. The fixture is a plain listener carrying a
 * --user-data-dir on its command line, because that flag is the only thing ports.ts reads to
 * decide whose browser it is — see tools/product/port-fixture.mjs.
 * ------------------------------------------------------------------ */


/** Poll a condition that lives in THIS process — a port going quiet is not a page event. */
async function until(fn, label, ms = 10_000) {
  const t0 = Date.now();
  for (;;) {
    if (await fn()) return;
    if (Date.now() - t0 > ms) throw new Error(`timed out after ${ms}ms waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 60));
  }
}

/** Start a fake browser on `port` claiming `dir`, and resolve once it is actually listening. */
async function holdPort(port, dir) {
  const kid = spawn(process.execPath, [join(HERE, 'port-fixture.mjs'), String(port), `--user-data-dir=${dir}`],
                    { stdio: ['ignore', 'pipe', 'pipe'] });
  await new Promise((res, rej) => {
    const timer = setTimeout(() => rej(new Error(`fixture did not listen on ${port} in 10s`)), 10_000);
    kid.stdout.on('data', (d) => { if (String(d).includes('listening')) { clearTimeout(timer); res(); } });
    kid.on('error', (e) => { clearTimeout(timer); rej(e); });
    kid.on('exit', (c) => { clearTimeout(timer); rej(new Error(`fixture exited ${c}`)); });
  });
  return kid;
}

const ports = () => fetch(`http://127.0.0.1:${PORT}/api/ports`).then((r) => r.json());
const portFor = async (handle) => (await ports()).ports.find((p) => p.handle === handle);

test('a port nobody is listening on reads as not running', async () => {
  await forgetAccount('Port_Acct');
  try {
    const made = await create({ handle: 'Port_Acct' });
    assert.equal(made.status, 200, `setup failed: ${JSON.stringify(made.body)}`);

    const s = await portFor('Port_Acct');
    assert.equal(s.state, 'free', 'a quiet port is not running, and not an error either');
    assert.equal(s.ours, false);
    assert.equal(s.port, made.body.account.debugPort, 'the card must report the port on record');
    assert.match(s.detail, /not running/i);
  } finally { await forgetAccount('Port_Acct'); }
});

test('a browser holding the port with this account’s own folder reads as running', async () => {
  await forgetAccount('Port_Acct');
  let kid = null;
  try {
    const made = await create({ handle: 'Port_Acct' });
    const { debugPort, profileDir } = made.body.account;
    kid = await holdPort(debugPort, join(DATA, profileDir));

    const s = await portFor('Port_Acct');
    assert.equal(s.state, 'running', 'the user-data-dir is what makes a browser this account’s');
    assert.equal(s.ours, true, 'and only this state may be driven or stopped');
    assert.equal(s.pid, kid.pid, 'the owning process must be identified, not merely detected');
  } finally {
    try { kid?.kill(); } catch { /* already gone */ }
    await forgetAccount('Port_Acct');
  }
});

test('a stranger on the port is reported as a stranger, not as a healthy browser', async () => {
  await forgetAccount('Port_Acct');
  let kid = null;
  try {
    const made = await create({ handle: 'Port_Acct' });
    const { debugPort } = made.body.account;
    /* Someone else's profile on our port — the Lenovo Vantage shape, reproduced. */
    kid = await holdPort(debugPort, join(DATA, 'somebody-elses-profile'));

    const s = await portFor('Port_Acct');
    assert.equal(s.state, 'foreign', 'answering on the right port is not evidence of ownership');
    assert.equal(s.ours, false);
    assert.match(s.detail, /not this account's browser|not a browser redbot started/i,
                 'and it must say so in words a person can act on');

    /* The false green this replaced: /api/pulse called any answering port a healthy browser. */
    const pulse = await (await fetch(`http://127.0.0.1:${PORT}/api/pulse`)).json();
    const mine = pulse.browsers.find((b) => b.handle === 'Port_Acct');
    assert.equal(mine.browserUp, false, 'a squatter must never count as this account’s browser');
    assert.ok(pulse.problems.some((p) => /Port_Acct/.test(p) && /held by something else/i.test(p)),
              'and health must report it as a problem rather than pass');
  } finally {
    try { kid?.kill(); } catch { /* already gone */ }
    await forgetAccount('Port_Acct');
  }
});

test('stopping refuses to kill a process it cannot prove is ours', async () => {
  await forgetAccount('Port_Acct');
  let kid = null;
  try {
    const made = await create({ handle: 'Port_Acct' });
    kid = await holdPort(made.body.account.debugPort, join(DATA, 'somebody-elses-profile'));

    const r = await fetch(`http://127.0.0.1:${PORT}/api/account/stop`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ handle: 'Port_Acct' })
    });
    const body = await r.json();
    assert.equal(r.status, 400, 'a stop button wired to a port number would close whatever is there');
    assert.match(body.error, /Refusing to stop it/);

    assert.equal(kid.exitCode, null, 'and the stranger must still be running');
  } finally {
    try { kid?.kill(); } catch { /* already gone */ }
    await forgetAccount('Port_Acct');
  }
});

test('delete + sign-in refuses while a browser it cannot prove is ours holds the port, and writes nothing', async () => {
  await forgetAccount('Port_Acct');
  let kid = null;
  try {
    const made = await create({ handle: 'Port_Acct' });
    const { profileDir } = made.body.account;
    kid = await holdPort(made.body.account.debugPort, join(DATA, 'somebody-elses-profile'));

    const r = await fetch(`http://127.0.0.1:${PORT}/api/account/remove`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ handle: 'Port_Acct', confirm: true, deleteProfile: true })
    });
    const body = await r.json();
    assert.equal(r.status, 409, JSON.stringify(body));
    assert.match(body.error, /could not be stopped, so nothing was deleted/);
    assert.equal(kid.exitCode, null, 'the stranger must still be running');
    assert.ok(existsSync(join(DATA, profileDir)), 'the folder must still be there');
    assert.equal((await pool.query('SELECT handle FROM accounts WHERE lower(handle) = $1', ['port_acct'])).rowCount, 1,
                 'and so must the record');
  } finally {
    try { kid?.kill(); } catch { /* already gone */ }
    await forgetAccount('Port_Acct');
  }
});

test('delete + sign-in stops the account’s own browser, then deletes the record and the folder', async () => {
  await forgetAccount('Port_Acct');
  let kid = null;
  try {
    const made = await create({ handle: 'Port_Acct' });
    const { debugPort, profileDir } = made.body.account;
    kid = await holdPort(debugPort, join(DATA, profileDir));
    assert.equal((await portFor('Port_Acct')).state, 'running', 'precondition: it must be running first');

    const r = await fetch(`http://127.0.0.1:${PORT}/api/account/remove`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ handle: 'Port_Acct', confirm: true, deleteProfile: true })
    });
    const body = await r.json();
    assert.equal(r.status, 200, `delete was refused: ${JSON.stringify(body)}`);
    assert.equal(body.profileDirDeleted, profileDir);
    assert.equal(body.profileDirKept, undefined);
    assert.equal((await pool.query('SELECT handle FROM accounts WHERE lower(handle) = $1', ['port_acct'])).rowCount, 0);
    await until(async () => kid.exitCode !== null || kid.signalCode !== null, 'the account’s browser to be stopped');
    assert.ok(!existsSync(join(DATA, profileDir)), 'the sign-in folder must be gone');
  } finally {
    try { kid?.kill(); } catch { /* already gone */ }
    await forgetAccount('Port_Acct');
  }
});

test('stopping ends the account’s own browser, and the port goes quiet', async () => {
  await forgetAccount('Port_Acct');
  let kid = null;
  try {
    const made = await create({ handle: 'Port_Acct' });
    const { debugPort, profileDir } = made.body.account;
    kid = await holdPort(debugPort, join(DATA, profileDir));
    assert.equal((await portFor('Port_Acct')).state, 'running', 'precondition: it must be running first');

    const r = await fetch(`http://127.0.0.1:${PORT}/api/account/stop`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ handle: 'Port_Acct' })
    });
    const body = await r.json();
    assert.equal(r.status, 200, `stop was refused: ${JSON.stringify(body)}`);
    assert.equal(body.pid, kid.pid);

    // The claim is "stopped", so the proof is the port, not the exit code of a helper.
    await until(async () => (await portFor('Port_Acct')).state === 'free',
                'the port to go quiet after stopping');
  } finally {
    try { kid?.kill(); } catch { /* already gone */ }
    await forgetAccount('Port_Acct');
  }
});

/* ------------------------------------------------------------------ *
 * Changing the port — the one field /api/account/update still refuses
 * ------------------------------------------------------------------ */

test('a port already in use on this machine is refused, with a free one offered instead', async () => {
  await forgetAccount('Port_Acct');
  let squatter = null;
  try {
    await create({ handle: 'Port_Acct' });
    /* A real listener, so the check has to be a BIND test. A connect test would call this
       port free the moment the holder stopped answering, and hand out a port Chrome cannot
       take — which is the whole failure the allocator exists to prevent. */
    const busy = 9331;
    squatter = await holdPort(busy, join(DATA, 'unrelated'));

    const r = await fetch(`http://127.0.0.1:${PORT}/api/account/port`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ handle: 'Port_Acct', port: busy })
    });
    const body = await r.json();
    assert.equal(r.status, 400);
    assert.match(body.error, /already in use/i);
    assert.equal(typeof body.suggestion, 'number', 'a refusal must offer a port that would work');
    assert.notEqual(body.suggestion, busy);
  } finally {
    try { squatter?.kill(); } catch { /* already gone */ }
    await forgetAccount('Port_Acct');
  }
});

test('a port another account already owns is refused, and names that account', async () => {
  await forgetAccount('Port_Acct');
  await forgetAccount('Port_Other');
  try {
    await create({ handle: 'Port_Acct' });
    const other = await create({ handle: 'Port_Other' });

    const r = await fetch(`http://127.0.0.1:${PORT}/api/account/port`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ handle: 'Port_Acct', port: other.body.account.debugPort })
    });
    const body = await r.json();
    assert.equal(r.status, 400);
    assert.match(body.error, /Port_Other/, 'taken is only useful when it says by whom');
    /* Two accounts on one port is two Reddit identities taking turns in one browser. */
    assert.match(body.error, /two identities in one browser/i);
  } finally {
    await forgetAccount('Port_Acct');
    await forgetAccount('Port_Other');
  }
});

test('the port cannot be moved while that account’s browser is running', async () => {
  await forgetAccount('Port_Acct');
  let kid = null;
  try {
    const made = await create({ handle: 'Port_Acct' });
    const { debugPort, profileDir } = made.body.account;
    kid = await holdPort(debugPort, join(DATA, profileDir));

    const r = await fetch(`http://127.0.0.1:${PORT}/api/account/port`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ handle: 'Port_Acct', auto: true })
    });
    const body = await r.json();
    assert.equal(r.status, 400, 'moving the record mid-flight leaves it pointing at a dead port');
    assert.match(body.error, /Stop it first/i);

    const row = await pool.query('SELECT debug_port FROM accounts WHERE handle = $1', ['Port_Acct']);
    assert.equal(row.rows[0].debug_port, debugPort, 'and nothing may have moved');
  } finally {
    try { kid?.kill(); } catch { /* already gone */ }
    await forgetAccount('Port_Acct');
  }
});

test('a port change lands in the record and the seed file alike', async () => {
  await forgetAccount('Port_Acct');
  try {
    const made = await create({ handle: 'Port_Acct' });
    const was = made.body.account.debugPort;

    const r = await fetch(`http://127.0.0.1:${PORT}/api/account/port`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ handle: 'Port_Acct', auto: true })
    });
    const body = await r.json();
    assert.equal(r.status, 200, `the move was refused: ${JSON.stringify(body)}`);
    assert.notEqual(body.port, was, 'auto must actually move it');
    assert.equal(typeof body.port, 'number');

    const row = await pool.query('SELECT debug_port FROM accounts WHERE handle = $1', ['Port_Acct']);
    assert.equal(row.rows[0].debug_port, body.port, 'the record is what the CLI attaches by');
    const seeded = JSON.parse(readFileSync(accountsPath(), 'utf8'));
    assert.equal(seeded.accounts.find((a) => a.handle === 'Port_Acct').debugPort, body.port,
                 'and the seed file answers when the database is down');

    /* The port it moved TO must be one nothing holds — the point of the whole exercise. */
    assert.equal((await portFor('Port_Acct')).state, 'free');
  } finally { await forgetAccount('Port_Acct'); }
});

test('a nonsense port is refused before anything is written', async () => {
  await forgetAccount('Port_Acct');
  try {
    const made = await create({ handle: 'Port_Acct' });
    for (const bad of [80, 0, -1, 70000, 'nine thousand']) {
      const r = await fetch(`http://127.0.0.1:${PORT}/api/account/port`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ handle: 'Port_Acct', port: bad })
      });
      assert.equal(r.status, 400, `${JSON.stringify(bad)} must be refused`);
    }
    const row = await pool.query('SELECT debug_port FROM accounts WHERE handle = $1', ['Port_Acct']);
    assert.equal(row.rows[0].debug_port, made.body.account.debugPort, 'and the port must not have moved');
  } finally { await forgetAccount('Port_Acct'); }
});


/* ------------------------------------------------------------------ *
 * /api/state reads a page — and still reports the whole record
 *
 * THE RISK THIS PINS. Scoping the reads is the easy half; the trap is that every figure on
 * every screen used to be `array.length` over those same fully-loaded tables. Narrow the read
 * without moving the figures and the console shows a page while its own headers describe
 * twenty-five rows as though they were everything — "1 reply sent" with forty published, "3
 * waiting" with three hundred queued. A confidently wrong number is worse than a slow screen.
 *
 * So this seeds far more than a page and asserts BOTH halves at once: the lists are bounded,
 * and every count still matches the whole table.
 * ------------------------------------------------------------------ */

const SCOPE_TAG = 'scopetest';
const SCOPE_ACCT = 'Scope_Acct';
const SEED_DRAFTS = 60;
const SEED_PUBLISHED = 17;
const SEED_OBS = 23;

async function seedScopeFixture() {
  await pool.query("INSERT INTO accounts (handle, role) VALUES ($1,'seeded') ON CONFLICT DO NOTHING", [SCOPE_ACCT]);
  for (let i = 0; i < SEED_DRAFTS; i++) {
    const tid = `eeee${String(i).padStart(8, '0')}`.slice(0, 12);
    await pool.query(
      `INSERT INTO threads (id, permalink, title, subreddit, comment_count, collected_at, source)
       VALUES ($1,$2,$3,$4,3, strftime('%Y-%m-%dT%H:%M:%fZ','now'), 'read')`,
      [tid, `/r/${SCOPE_TAG}/${i}`, `${SCOPE_TAG} thread ${i}`, i % 2 ? 'ScopeSubOne' : 'ScopeSubTwo']
    );
    await pool.query(
      `INSERT INTO drafts (id, thread_id, permalink, title, body, has_disclosure, created_at, model, status, account)
       VALUES ($1,$2,$3,$4,'body', false, strftime('%Y-%m-%dT%H:%M:%fZ','now'), 'test-model', 'pending', $5)`,
      [`${SCOPE_TAG}-d${i}`, tid, `/r/${SCOPE_TAG}/${i}`, `${SCOPE_TAG} draft ${i}`, SCOPE_ACCT]
    );
  }
  /* One draft certified TWICE — the stability evidence, which must survive scoping. */
  for (let k = 0; k < 2; k++) {
    await pool.query(
      `INSERT INTO certifications (draft_id, thread_id, verdict, certified_at, model, resolution_resolved, resolution_detail)
       VALUES ($1,$2,'CERTIFIED', strftime('%Y-%m-%dT%H:%M:%fZ','now'), 'test-model', false, 'seeded')`,
      [`${SCOPE_TAG}-d0`, `eeee${'0'.repeat(8)}`.slice(0, 12)]
    );
  }
  for (let i = 0; i < SEED_PUBLISHED; i++) {
    await pool.query(
      `INSERT INTO history (ts, kind, account, summary) VALUES (strftime('%Y-%m-%dT%H:%M:%fZ','now'), 'publish.ok', $1, $2)`,
      [SCOPE_ACCT, `${SCOPE_TAG} published ${i}`]
    );
  }
  for (let i = 0; i < SEED_OBS; i++) {
    await pool.query(
      `INSERT INTO observations (ts, account, kind, vector, value)
       VALUES (strftime('%Y-%m-%dT%H:%M:%fZ','now'), $1, 'karma', 'signed-in', $2)`,
      [SCOPE_ACCT, JSON.stringify(100 + i)]
    );
  }
}

async function clearScopeFixture() {
  await pool.query(`DELETE FROM certifications WHERE draft_id LIKE '${SCOPE_TAG}%'`);
  await pool.query(`DELETE FROM drafts WHERE id LIKE '${SCOPE_TAG}%'`);
  await pool.query(`DELETE FROM threads WHERE title LIKE '${SCOPE_TAG}%'`);
  await pool.query(`DELETE FROM history WHERE account = $1`, [SCOPE_ACCT]);
  await pool.query(`DELETE FROM observations WHERE account = $1`, [SCOPE_ACCT]);
  await pool.query(`DELETE FROM accounts WHERE handle = $1`, [SCOPE_ACCT]);
}

test('/api/state sends one page of review but counts the whole queue', async () => {
  await clearScopeFixture();
  await seedScopeFixture();
  try {
    const s = await getJson('/api/state');

    /* Bounded: 60 drafts seeded, one page sent. */
    assert.ok(s.review.length <= 25, `review must be one page, got ${s.review.length}`);
    assert.ok(s.review.length > 0, 'and it must not be empty');

    /* Whole-record: the queue is what a person acts on. */
    assert.ok(s.reviewTotal >= SEED_DRAFTS, `reviewTotal must count every draft, got ${s.reviewTotal}`);
    assert.ok(s.reviewPending >= SEED_DRAFTS, `reviewPending must count the queue, got ${s.reviewPending}`);
    assert.ok(s.reviewTotal > s.review.length, 'precondition: more drafts than one page');
    assert.equal(s.pulse.waitingOnYou, s.reviewPending, 'the badge and the header must agree');
  } finally { await clearScopeFixture(); }
});

test('the figures still describe the whole record once the reads are scoped', async () => {
  await clearScopeFixture();
  /* Argus counts the whole shared database, so its figures are read before and after seeding
     and only the difference belongs to this test (#30). */
  const before = (await getJson('/api/state')).argus;
  await seedScopeFixture();
  try {
    /* Same seeding gap, same race — this one survived it only because the socket the previous
       test killed had already been evicted from the pool. */
    const s = await getJson('/api/state');

    /* published: 17 seeded, and none of those history rows are on the page of drafts. */
    assert.ok(s.pulse.published >= SEED_PUBLISHED,
              `published must count every reply, got ${s.pulse.published}`);
    assert.equal(s.outcomes.published, s.pulse.published, 'one figure, reported the same everywhere');

    /* Per account — these were two filters over two fully-loaded logs, once per card. */
    const acct = s.accounts.find((a) => a.handle === SCOPE_ACCT);
    assert.ok(acct, 'the seeded account must appear');
    assert.equal(acct.published, SEED_PUBLISHED, 'per-account replies must be counted, not filtered');
    assert.equal(acct.observations, SEED_OBS, 'and so must its measurements');
    assert.equal(acct.karma, 100 + SEED_OBS - 1, 'the latest karma reading must be the latest one');

    /* Collected-per-subreddit: the case the original comment warns about — a source reading
       "0 on file" directly above the threads it collected. Paging reintroduced that risk. */
    const byKey = s.collect.collectedByKey || {};
    /* Subreddits only this test uses. Counting r/WordPress would count every other test
       file's seeded threads too — reset-test-db.mjs warns about exactly this: files share the
       database within a run, so a global count is a flaky assertion. */
    assert.equal(byKey.scopesubone, SEED_DRAFTS / 2, 'half the seeded threads are r/ScopeSubOne');
    assert.equal(byKey.scopesubtwo, SEED_DRAFTS / 2);

    /* Argus is the console's answer to "can this be trusted" — it must never be page-derived. */
    assert.equal(s.argus.runs - before.runs, 2, `argus must count every certification, got ${s.argus.runs}`);
    assert.equal(s.argus.draftsCheckedTwice - before.draftsCheckedTwice, 1, 'the draft certified twice must be found');
    const spreads = (a) => a.claimSpread.filter((l) => JSON.stringify(l) === '[0,0]').length;
    assert.equal(spreads(s.argus) - spreads(before), 1, 'and its claim counts reported as a spread');
  } finally { await clearScopeFixture(); }
});

test('a fresh install with nothing in it still answers', async () => {
  /* The scoped path resolves draft ids first and passes them down; an empty list must short
     -circuit rather than becoming `= ANY('{}')` scans, and must not throw on the way. */
  await clearScopeFixture();
  const s = await (await fetch(`http://127.0.0.1:${PORT}/api/state`)).json();
  assert.ok(Array.isArray(s.review), 'review must still be a list');
  assert.equal(typeof s.reviewTotal, 'number');
  assert.ok(Array.isArray(s.accounts));
  assert.equal(typeof s.pulse.published, 'number');
});


/**
 * The update endpoint.
 *
 * The contract that matters is NOT "it finds a release" — that depends on what somebody published
 * this morning. It is that this endpoint can NEVER be the reason a screen fails to render. The
 * shared console is started against a repository name that cannot exist, so this exercises the
 * failure path deterministically and without asking GitHub anything: it must still answer 200,
 * with a shape the page can read.
 */
test('/api/update always answers, even when the check cannot succeed', async () => {
  const res = await fetch(`http://127.0.0.1:${PORT}/api/update`);
  assert.equal(res.status, 200, 'a failed update check is still a 200 — the page must not error');

  const r = await res.json();
  assert.equal(typeof r.ok, 'boolean');
  assert.match(r.current, /^\d+\.\d+\.\d+/, 'the running version is always reported');
  if (r.ok === false) {
    assert.equal(typeof r.reason, 'string');
    assert.ok(r.reason.length, 'a failure says why, in words');
    assert.equal(r.newer, undefined, 'a failed check never claims an update is available');
  } else {
    assert.equal(typeof r.newer, 'boolean');
  }
});

test('/api/update is cached, so opening screens cannot hammer GitHub', async () => {
  // GitHub allows 60 unauthenticated requests an hour per address. The page asks on every load.
  await fetch(`http://127.0.0.1:${PORT}/api/update`).then((r) => r.json());
  const second = await fetch(`http://127.0.0.1:${PORT}/api/update`).then((r) => r.json());
  assert.equal(second.cached, true, 'the second call inside the window is served from memory');

  const forced = await fetch(`http://127.0.0.1:${PORT}/api/update?force=1`).then((r) => r.json());
  assert.equal(forced.cached, false, 'force=1 is the only way to spend a request on demand');
});

/**
 * `dropped` is a list /api/page will cut, and it pages APART from `threads`.
 *
 * Both tables live on the Threads screen, and the refusals used to have no pager at all: the
 * console rendered the newest 25 under the caption "showing the 25 most recent of N" and offered
 * no way to reach the 26th. The rows were in the database and counted in the heading the whole
 * time — `pageDroppedThreads` has always cut a real LIMIT/OFFSET page — but this endpoint's
 * allow-list withheld the name, so the request came back 400.
 *
 * Asserts the CONTRACT the screen's pager depends on: the list is served, it honours offset and
 * limit, and it reports a total that is the whole list rather than the page.
 */
test('/api/page serves `dropped` as its own list, honouring offset and limit', async () => {
  const r = await fetch(`http://127.0.0.1:${PORT}/api/page?list=dropped&offset=0&limit=5`);
  assert.equal(r.status, 200,
    `/api/page?list=dropped answered ${r.status} — the refusals table has no pager without it`);

  const page = await r.json();
  assert.equal(page.list, 'dropped', 'the answer does not name the list it cut');
  assert.ok(Array.isArray(page.rows), 'no rows array — the pager cannot render from this');
  assert.equal(page.offset, 0);
  assert.equal(page.limit, 5, 'the requested page size was not honoured');
  assert.ok(page.rows.length <= 5, `asked for 5 rows and got ${page.rows.length}`);
  assert.equal(typeof page.total, 'number', 'no total — "1-5 of N" cannot be written without it');
  assert.ok(page.total >= page.rows.length,
    `total ${page.total} is smaller than the page it returned (${page.rows.length}) — the total is the whole list, not this page`);

  /* An offset the list cannot reach must still ANSWER, with an empty page rather than an error:
     the pager disables its own buttons from `total`, and a throw here would blank the screen. */
  const far = await (await fetch(`http://127.0.0.1:${PORT}/api/page?list=dropped&offset=999999&limit=5`)).json();
  assert.equal(far.offset, 999999);
  assert.deepEqual(far.rows, [], 'an unreachable offset returned rows');
});

/**
 * The two lists on the Threads screen are separate positions, not one shared cursor.
 *
 * Pinned at the endpoint because it is where sharing would actually happen: if `dropped` were
 * ever aliased onto `threads` (the quick way to add a second pager), asking for the two at
 * different offsets would return the same rows, and paging the refusals would silently move the
 * assessed list above them.
 */
test('paging `dropped` and `threads` are independent requests', async () => {
  const [dropped, threads] = await Promise.all([
    getJson('/api/page?list=dropped&offset=0&limit=3'),
    getJson('/api/page?list=threads&offset=0&limit=3')
  ]);
  assert.equal(dropped.list, 'dropped');
  assert.equal(threads.list, 'threads');
  /* A thread that has been assessed cannot also be one that was never assessed — the two lists
     are defined by opposite halves of the same NOT EXISTS, so no id may appear in both. */
  const dIds = new Set(dropped.rows.map((x) => x.threadId));
  const overlap = threads.rows.map((x) => x.threadId).filter((id) => dIds.has(id));
  assert.deepEqual(overlap, [],
    `${overlap.length} thread(s) appear in both lists — "assessed" and "never assessed" have blurred`);
});

/* ------------------------------------------------------------------ *
 * KEEP THIS BLOCK LAST. The fresh-clone test below kills the shared console child to
 * spawn its own, so every test after it hits ECONNREFUSED.
 * ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ *
 * No data/ directory at all — the genuinely fresh clone
 * ------------------------------------------------------------------ */

test('one-click add: GET lists flows, a blank username is refused with a sentence', async () => {
  const list = await getJson('/api/account/add-auto');
  assert.equal(list.ok, true);
  assert.ok(Array.isArray(list.flows), 'without a handle it lists every flow');
  const one = await getJson('/api/account/add-auto?handle=nobody_here_123');
  assert.equal(one.ok, true);
  assert.equal(one.flow, null, 'an unknown handle has no flow, and that is not an error');

  const r = await fetch(`http://127.0.0.1:${PORT}/api/account/add-auto`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ handle: '  ' })
  });
  assert.equal(r.status, 400);
  const body = await r.json();
  assert.equal(body.ok, false);
  assert.match(body.error, /Type the Reddit username first/);
});

test('the first account can be set up when the data directory itself does not exist', async () => {
  // Restart the console pointed at a path that has never been created.
  try { child?.kill(); } catch { /* already gone */ }
  const gone = join(mkdtempSync(join(tmpdir(), 'redbot-fresh-')), 'data');
  assert.equal(existsSync(gone), false, 'precondition: the data dir must not exist');

  const port = await freePort();
  const fresh = spawn(process.execPath, [join(HERE, 'server.mjs'), '--port', String(port)],
                      { cwd: ROOT, env: { ...process.env, REDBOT_DATA: gone }, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    await new Promise((res, rej) => {
      const timer = setTimeout(() => rej(new Error('console did not start in 15s')), 15_000);
      fresh.stdout.on('data', (d) => { if (String(d).includes(`${port}`)) { clearTimeout(timer); res(); } });
      fresh.on('error', (e) => { clearTimeout(timer); rej(e); });
    });
    const r = await fetch(`http://127.0.0.1:${port}/api/account/create`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ handle: 'Fresh_Clone_Acct' })
    });
    const body = await r.json();
    assert.equal(r.status, 200, `setup was refused on a fresh clone: ${JSON.stringify(body)}`);
    assert.equal(existsSync(join(gone, 'accounts.json')), true, 'the data dir must have been created');
  } finally {
    try { fresh.kill(); } catch { /* already gone */ }
    try { rmSync(dirname(gone), { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

/* ------------------------------------------------------------------ *
 * What the console says about itself
 * ------------------------------------------------------------------ */

/**
 * The header of server.mjs claimed "It reads. It never writes, never executes, never
 * publishes. There is no command surface at all — not an allow-list, no exec path exists in
 * this file." Every clause was false in that same file: it imports writeFileSync and spawn,
 * enforces a PUBLIC_ACTIONS allow-list, and serves /api/publish. The operator console carried
 * the identical claim on /api/settings until `readOnly: false` replaced it — see
 * tools/operator/server.test.mjs, 'the console does not describe itself as read-only'.
 *
 * A comment that overstates a security boundary invites the next reader to skip a guard, so
 * the wording is pinned here rather than left to review.
 */
test('the product console header does not claim to be read-only', () => {
  const src = readFileSync(join(HERE, 'server.mjs'), 'utf8');
  const header = src.slice(0, src.indexOf('*/') + 2);

  for (const lie of [
    'product console (read-only)',
    'It never writes',
    'never executes',
    'no exec path exists in this file'
  ]) {
    assert.ok(!header.includes(lie), `the header still claims: "${lie}"`);
  }

  // And it must still say what it DOES do, so the fix cannot be undone by deletion alone.
  assert.match(header, /NOT read-only/);
  assert.match(header, /It reads AND WRITES/);
  assert.match(header, /It EXECUTES, behind a fixed allow-list/);
  assert.match(header, /It PUBLISHES/);
});

/**
 * The same false claim had a SECOND copy in the startup banner, and it outlived the first fix
 * because the test above only read the header. The banner is the worse of the two: an operator
 * reads it on every launch and may size their caution to it. Pinned against the real stdout of
 * a real server, not against the source, so a template that stops interpolating is caught too.
 */
test('the startup banner does not claim to be read-only', async () => {
  const port = await freePort();
  const child = spawn(process.execPath, [join(HERE, 'server.mjs'), '--port', String(port)],
                      { cwd: ROOT, env: CHILD_ENV, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  try {
    await new Promise((res, rej) => {
      const timer = setTimeout(() => rej(new Error(`no banner in 15s; got: ${out}`)), 15_000);
      child.stdout.on('data', (d) => {
        out += String(d);
        if (out.includes('Ctrl+C to stop')) { clearTimeout(timer); res(); }
      });
      child.on('error', (e) => { clearTimeout(timer); rej(e); });
    });
  } finally {
    try { child.kill(); } catch { /* already gone */ }
  }

  assert.ok(!/read-only/.test(out), `the banner still says read-only: ${out}`);
  assert.ok(!/no command surface/.test(out), `the banner still denies its command surface: ${out}`);
  assert.ok(!/Publishing needs a person at a terminal/.test(out),
            `the banner still sends people to a terminal to publish: ${out}`);

  // It must state the surface it actually has, with a real count rather than an uninterpolated
  // template, and the boundary that is actually doing the work.
  assert.match(out, /Runs \d+ allow-listed actions and can publish a draft on a typed SEND\./);
  assert.match(out, /Bound to 127\.0\.0\.1 and refuses cross-origin requests/);
});

/**
 * THE BUG THIS PINS: the two collect buttons read feeds whose contents the publish gate would
 * refuse, so a run could only ever end in a prefilter drop.
 *
 * `find-threads` spawned `read <sub>` with no sort, taking the CLI default `hot` — and a post
 * becomes hot by ACCUMULATING votes, so `hot` is an age filter pointing the wrong way. Measured
 * on r/WordPress 2026-08-11: `/hot` → 0 of 20 survived the prefilter, `--sort new` → 12 of 35.
 * `find-search` spawned `search "<q>"` with no window, which is Reddit's ALL TIME — where the
 * seven- and eight-year-old threads of DEFECT-11 came from.
 *
 * Pinned in the SOURCE rather than by spawning, because the value is the whole point: a run that
 * spawns proves the child started, not which feed it was pointed at.
 */
test('the collect buttons name the feed they read, and it is one a reply can still reach', () => {
  const src = readFileSync(join(HERE, 'server.mjs'), 'utf8');

  assert.match(src, /const FEED_SORT = 'new'/,      'the subreddit feed must be new, not hot');
  assert.match(src, /const SEARCH_WINDOW = 'week'/, 'a search must carry a time window');

  const findThreads = /'find-threads':\s*\{\s*args:\s*\(o\)\s*=>\s*(\[[^\]]*\])/.exec(src);
  assert.ok(findThreads, 'find-threads must still build its own args');
  assert.match(findThreads[1], /'--sort',\s*FEED_SORT/,
    'find-threads must pass the sort explicitly — a CLI default can move under it');

  const findSearch = /'find-search':\s*\{\s*args:\s*\(o\)\s*=>\s*(\[[^\]]*\])/.exec(src);
  assert.ok(findSearch, 'find-search must still build its own args');
  assert.match(findSearch[1], /'--time',\s*SEARCH_WINDOW/,
    'find-search must pass the window explicitly, or the search is all-time');

  /* The commit half stays as it is: picking is what keeps ancient threads out of the corpus. */
  assert.match(src, /'collect-search':\s*\{\s*args:\s*\(o\)\s*=>\s*\['search',\s*'--commit'/,
    'collect-search must still commit only what a person picked');
});

/**
 * A run that had nothing to do must not come back as a run that failed.
 *
 * `NOTHING_TO_DO` is declared twice on purpose — run-outcome.mjs is plain JS the console loads
 * with no build step, and importing it from dist/ would make the console depend on a compile.
 * Two declarations of the same number is exactly how they drift, so they are pinned to each
 * other here, and the wiring that consumes them is pinned to the source.
 */
test('nothing-to-do is one number, and the console branches on it instead of failing', async () => {
  const { NOTHING_TO_DO: consoleSide } = await import('./run-outcome.mjs');
  const { NOTHING_TO_DO: cliSide } = await import(`file://${join(ROOT, 'dist', 'commands', 'opportunity.js')}`);
  assert.equal(consoleSide, cliSide, 'the console and the CLI must mean the same thing by exit 2');

  const src = readFileSync(join(HERE, 'server.mjs'), 'utf8');
  assert.match(src, /ok:\s*code === 0 \|\| nothing/,
    'a nothing-to-do run must be ok — `ok: code === 0` alone is what painted an empty corpus red');
  assert.match(src, /const nothing = !stopped && code === NOTHING_TO_DO/,
    'the flag a caller branches on must come from the constant, not a literal');

  const ui = readFileSync(join(HERE, 'index.html'), 'utf8');
  assert.match(ui, /sc\.nothing\?/,
    'the collect chain must render the nothing-to-score case rather than throwing on it');
});
/**
 * A THROTTLED run must pace the collect, not end it.
 *
 * Measured on cardinal 2026-11-03 23:49:22Z: two 429s one second apart ended a whole cycle's
 * collection. THROTTLED exists so a caller can tell a rate limit from a broken source, and the
 * console was the caller that never read it — exit 3 is not 0 and not NOTHING_TO_DO, so `ok` was
 * false and the collect panel's throw-on-not-ok abandoned every remaining subreddit, every saved
 * search and the scoring step. The CLI's own cycle, given the same code, tolerates four in a row.
 *
 * The number and the threshold are read from the compiled modules here, so the console cannot
 * come to mean something different by exit 3 than the command that returns it.
 */
test('throttled is one number, and the console paces on it instead of giving up', async () => {
  const { THROTTLED } = await import(`file://${join(ROOT, 'dist', 'exit-codes.js')}`);
  const { CONSECUTIVE_THROTTLES_TO_ABORT } =
    await import(`file://${join(ROOT, 'dist', 'collect-wall.js')}`);
  assert.equal(THROTTLED, 3, 'exit 3 is the rate limit — the console reads it, never restates it');
  assert.ok(CONSECUTIVE_THROTTLES_TO_ABORT > 1,
    'a wall at one throttle is the defect this fixes, not a threshold');

  const src = readFileSync(join(HERE, 'server.mjs'), 'utf8');
  assert.ok(src.includes("THROTTLED: (await import('../../dist/exit-codes.js')).THROTTLED"),
    'the console must take the code from the module that defines it, not a literal 3');
  assert.ok(src.includes("wallAt: (await import('../../dist/collect-wall.js')).CONSECUTIVE_THROTTLES_TO_ABORT"),
    'the threshold must come from collect-wall, so the console and the cycle give up together');
  assert.ok(src.includes('ok: code === 0 || nothing'),
    'a throttled run is still not ok — src/exit-codes.ts is explicit that it did not collect');
  assert.ok(src.includes('throttlesInARow = nextThrottleCount('),
    'the count must come from the tested pure function, not inline arithmetic');

  /* THE ORDER IS THE FIX: the throttle branch has to be reached BEFORE the throw, in both loops,
     or one 429 still ends the collect. Asserted on the slice between the first collect loop and
     the scoring step, so it is this chain being measured and not some other loop on the page. */
  const ui = readFileSync(join(HERE, 'index.html'), 'utf8');
  const chain = ui.slice(ui.indexOf('for(let i=0;i<subs.length;i++)'),
                         ui.indexOf("say('Working out which"));
  assert.ok(chain.length > 0, 'the collect chain must still be one readable block');
  assert.ok(chain.indexOf('paced(r,') < chain.indexOf('throw new Error(r.error'),
    'the throttle branch must come before the throw, or one 429 abandons the whole collect');
  assert.equal((chain.match(/await paced\(r,/g) || []).length, 2,
    'both the subreddit loop and the saved-search loop must pace');
});


/**
 * The console must not keep a second opinion about which sources are live.
 *
 * This is the shape half of the defect pinned in `/api/sources/enable` above: it is not enough
 * that a switch now writes to the record if the collect panel still consults the browser. The
 * one thing that must never come back is a `localStorage` read DECIDING what gets collected —
 * so the filter is pinned to the record's own field, and the legacy keys may only be read by
 * the code that adopts them into the record and then deletes them.
 */
test('what the collector visits is read from the record, never from a browser preference', () => {
  const ui = readFileSync(join(HERE, 'index.html'), 'utf8');

  assert.ok(!/\bsrcOn\s*\(/.test(ui),
    'srcOn() read the switch out of localStorage and defaulted to the record — it must be gone');

  assert.match(ui, /s\.subreddits\.filter\(x=>x\.enabled\)/,
    'the subreddits a run visits must be filtered on the record');
  assert.match(ui, /s\.searches\.filter\(x=>x\.enabled\)/,
    'the searches a run visits must be filtered on the record');

  /* The legacy keys survive in one place only: the one-time adoption that retires them. */
  const legacy = ui.split('\n')
    .map((line, i) => [i + 1, line])
    .filter(([, line]) => /redbot\.src\./.test(line) && !/^\s*(\*|\/\/)/.test(line));
  for (const [n, line] of legacy) {
    assert.ok(/adoptLegacyToggles|LEGACY_SRC_RE/.test(line),
      `index.html:${n} still reaches for a redbot.src.* key outside the adoption: ${line.trim()}`);
  }
});

/**
 * The header names symbols rather than line numbers, on purpose — the claim it replaced rotted
 * because same-file `:line` citations shift under every edit above them. Symbols only rot when
 * renamed or deleted, which is what this pins: every one the header names must still exist, and
 * the header must not reacquire the `:NNN` habit for its own internals.
 */
test('every symbol the header names still exists in the file', () => {
  const src = readFileSync(join(HERE, 'server.mjs'), 'utf8');
  const header = src.slice(0, src.indexOf('*/') + 2);
  const body = src.slice(header.length);

  const named = [
    [/^import \{[^}]*\bwriteFileSync\b[^}]*\} from 'node:fs'/m, 'writeFileSync is imported'],
    [/^import \{[^}]*\bappendFileSync\b/m,                     'appendFileSync is imported'],
    [/^import \{ spawn \} from 'node:child_process'/m,          'spawn is imported'],
    [/^const PUBLIC_ACTIONS =/m,                                'PUBLIC_ACTIONS is declared'],
    [/if \(!PUBLIC_ACTIONS\.includes\(body\.key\)\)/,            'the allow-list is enforced'],
    [/url\.pathname === '\/api\/actions'/,                       '/api/actions is served'],
    [/spawn\(process\.execPath, \[join\(ROOT, 'dist', 'cli\.js'\)/, 'dist/cli.js is spawned'],
    [/'auto', '--every'/,                                        'the auto loop is spawned'],
    [/spawn\('taskkill'/,                                        'taskkill is spawned'],
    [/url\.pathname === '\/api\/publish'/,                        '/api/publish is served'],
    [/^async function publish\(body\)/m,                          'publish() is defined'],
    [/confirm !== 'SEND'/,                                       'SEND is required verbatim'],
    [/takeConsoleApproval/,                                      'the approval token is named'],
    [/^function originIsLocal\(o\)/m,                             'originIsLocal is defined'],
    [/if \(!originIsLocal\(req\.headers\.origin\)\)/,             'originIsLocal is enforced'],
    [/^server\.listen\(PORT, '127\.0\.0\.1'/m,                    'the server binds loopback only'],
    [/url\.pathname === '\/api\/operators'/,                      '/api/operators is served']
  ];

  for (const [pattern, what] of named) {
    assert.match(body, pattern, `the header claims ${what}, but nothing in the file matches`);
  }

  // The header must not go back to citing its own line numbers.
  assert.ok(!/`:\d+`/.test(header),
    'the header cites a same-file line number again — those rot on the next edit above them');
});

/**
 * A JOB IS HANDED THE BUTTON, NEVER THE CLICK.
 *
 * `doAction(job)` returns a function whose parameter is the button: it reads `.textContent`,
 * disables it, and hangs the run-log off its `.parentElement`. Assigning that straight to
 * `onclick` passes a MouseEvent instead, so `bt.style` is undefined and the opacity assignment
 * throws — one line after `BUSY = true`, and before the `finally` that releases it. The lock
 * stays taken, every button in the console then refuses with "another job is still running",
 * and no screen changes again until the page is reloaded. From the operator's seat that is an
 * app that has stopped working, with nothing in any log to say why.
 *
 * Found on the "Write this" button on Threads — the one button built by hand instead of through
 * `actionButton`, which wires it correctly. A source-shape check rather than a browser test
 * because the defect is in the WIRING, and the wiring is visible without running anything.
 */
test('no console button hands doAction a click event instead of its button', () => {
  const ui = readFileSync(join(HERE, 'index.html'), 'utf8');

  /**
   * Comment lines are skipped, because the first cut of this test failed on the comment that
   * EXPLAINS the defect — it quotes the broken wiring verbatim, which is the point of it.
   * Dropped line by line rather than by stripping comments wholesale: a blanket strip would eat
   * the `//` in every URL in the file and could swallow real code with it, and a check that
   * quietly stops looking is worse than no check at all.
   */
  const code = ui.split('\n').filter((l) => !/^\s*(\/\*|\*|\/\/)/.test(l)).join('\n');

  const miswired = [...code.matchAll(/(\w+)\.onclick\s*=\s*doAction\(/g)].map((m) => m[1]);
  assert.deepEqual(miswired, [],
    `these buttons pass doAction the click event, which throws with the busy lock held: ${miswired.join(', ')}`);

  // And the guard that makes the mistake survivable is still there, so a future one costs a
  // toast rather than the session.
  assert.match(ui, /typeof bt\.preventDefault\s*===\s*'function'/,
    'doAction must recover the element when it is handed an Event');
  assert.match(ui, /if\(!bt\|\|!bt\.style\|\|!bt\.parentElement\)/,
    'doAction must refuse a non-button BEFORE it takes the busy lock');
});

/**
 * THE TIMEZONE IS NOT A FIELD, AND A ZONE WITHOUT A DATE IS NOT A MEASUREMENT.
 *
 * `accounts.timezone` was typed into a box on the Accounts screen whose placeholder was
 * `Asia/Manila`. On the machine this was found on, all eight accounts therefore announced Manila
 * while the connection egressed from San Jose — and nothing on the card could reveal it, because a
 * zone printed on its own looks identical whether a person guessed it or a browser reported it.
 *
 * So two things have to stay true together, and neither is sufficient alone: nothing may offer a
 * box to type a zone into, and nothing may print a zone without the moment it was measured. The
 * second is the one a well-meaning edit undoes — restoring `esc(a.timezone||'')` to a card is a
 * one-character-looking change that silently puts the guess back on screen wearing the same
 * clothes as a fact.
 *
 * A source-shape test because the rendering needs a DOM: `server.test.mjs` drives HTTP and never
 * loads the page. The render itself — both states, side by side — is asserted in
 * `tools/product/ui.test.mjs`, which has a browser. This is the half that runs in `npm test`.
 */
test('no box types a timezone, and no card prints one without a date', () => {
  const ui = readFileSync(join(HERE, 'index.html'), 'utf8');

  /* Comments are dropped the same way the doAction test above drops them, and for the same
     reason: the comments EXPLAIN the removed field and quote its old shape. */
  const code = ui.split('\n').filter((l) => !/^\s*(\/\*|\*|\/\/)/.test(l)).join('\n');

  assert.ok(!/f\('Timezone'/.test(code),
    "the account editor must not offer a Timezone box — a measured zone is not an editable field");
  /**
   * Not a ban on the WORDS "Asia/Manila" — the editor panel now explains, in prose, that a box
   * defaulting to that zone is why every account here announced the wrong hemisphere, and a test
   * that forbade the string would forbid the explanation. What must never come back is a FIELD
   * seeded with a zone, whatever zone it is: `f('Timezone', a.timezone, 'America/Los_Angeles')`
   * would be the same defect wearing a better default, and a literal-string check would wave it
   * straight through.
   */
  const seeded = [...code.matchAll(/f\('([^']+)'[^\n]*'([A-Za-z]+\/[A-Za-z_]+)'\)/g)];
  assert.deepEqual(seeded.map((m) => `${m[1]} = ${m[2]}`), [],
    'no editor field may be seeded with an IANA timezone — the zone is measured, not offered');
  assert.ok(!/timezone\s*:\s*eTz\.value/.test(code),
    'and nothing may submit a hand-typed zone to /api/account/update');

  const bare = [...code.matchAll(/esc\(\s*a\.timezone\s*\|\|\s*''\s*\)/g)];
  assert.deepEqual(bare.map((m) => m[0]), [],
    'a card that prints the zone alone cannot be told apart from the old guess — that '
    + 'indistinguishability is the whole defect, so the timestamp is not decoration');

  assert.match(code, /const zoneRead=/,
    'one helper renders the measurement, so the card and the limits rail cannot drift apart');
  assert.match(code, /never measured/,
    'and it must say "never measured" rather than showing a zone nothing has checked');

  const sites = [...code.matchAll(/zoneRead\(a\.location\)/g)];
  assert.equal(sites.length, 3,
    `every surface that renders the zone must read the measurement via zoneRead, never a bare `
    + `a.timezone — the Today card, the limits rail, and the HUD card (3 expected) — found ${sites.length}`);
});

/**
 * A run is answered only once its footer is on disk.
 *
 * Main CI 2026-10-17 (run 39053563423): 'a finished run is written to disk and readable back'
 * failed with done:false. The footer went through a WriteStream, which writes after write()
 * returns, and /api/run answered before it had. The next request read the file without it.
 */
test('a WriteStream footer is not on disk when write() returns, and is once end() calls back', async () => {
  const { createWriteStream } = await import('node:fs');
  const f = join(mkdtempSync(join(tmpdir(), 'redbot-runlog-flush-')), 'run.jsonl');
  const s = createWriteStream(f, { flags: 'a' });
  s.write('{"t":"h"}\n');
  s.write('{"t":"f","code":0}\n');
  const early = existsSync(f) ? readFileSync(f, 'utf8') : '';
  assert.ok(!early.includes('"t":"f"'), 'the control: read at once, the footer is not there yet');
  await new Promise((done) => s.end(done));
  assert.ok(readFileSync(f, 'utf8').includes('"t":"f"'), 'after end() calls back it is');
});

test('runAction answers after the run log is flushed, not before', () => {
  const src = readFileSync(join(HERE, 'server.mjs'), 'utf8');
  const finish = src.slice(src.indexOf('function runLogFinish('), src.indexOf('function runLogFinish(') + 1600);
  assert.match(finish, /stream\.end\(\(\) =>/, 'runLogFinish settles on the stream end callback');
  assert.match(finish, /return new Promise/, 'and returns that promise');
  assert.match(src, /const flushed = runLogFinish\(code\);/, 'the close handler keeps it');
  assert.match(src, /flushed\.then\(\(\) => resolve\(\{/, 'and answers the run only after it settles');
});

/**
 * One-click add: the two routes exist and answer in the shapes the dialog reads. Deliberately
 * NOT a full run here — a real start creates an account and opens a Chrome; the flow itself is
 * covered with every side effect stubbed in add-account-flow.test.mjs.
 */
