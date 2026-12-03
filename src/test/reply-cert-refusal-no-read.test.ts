/**
 * #33 item 2 - the read never runs for a refusal the certification decides on its own.
 *
 * The behavioural fix shipped already: the certification-only refusal runs before the browser is
 * opened (src/commands/reply.ts, `certificationOnlyRefusal` at the top of `reply()`), and the full
 * `unattendedPublishDecision` runs at step 2, before `viewThread` at step 3. This test LOCKS that
 * ordering against a regression, with a working (mocked) browser present - the one thing
 * src/test/reply-refuse-before-page.test.ts cannot prove, because it points REDBOT_CDP at a closed
 * port and so cannot tell "refused before the read" from "refused because there was no browser".
 *
 * WATCHED FAIL (the exact revert that reproduces the original defect): move the
 * step-3 read block (the `viewThread(...)` dwell, marked `---------- 3. read the thread ----------`)
 * to run immediately after `attach()` - above the identity, gate and decision steps - as it stood
 * before commit f04b56a. The cert-alone REJECT then dwells 60-360 s before refusing, so `calls.view`
 * becomes 1 and the first assertion below fails. Restoring the order (read at step 3) makes it pass.
 *
 * The page, the gates, the account health, the read and the submit are module mocks
 * (`--experimental-test-module-mocks`); the database, drafts, history and the real decision run.
 */
import { test, after, mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Draft, Thread } from '../types.js';

if (typeof mock.module !== 'function') {
  throw new Error('module mocks are off: run node with --experimental-test-module-mocks, as package.json "test" does');
}

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const dir = mkdtempSync(join(tmpdir(), 'redbot-cert-no-read-'));
process.env.REDBOT_DB = join(dir, 'redbot.db');
process.env.REDBOT_DATA = dir;
process.env.REDBOT_CDP = 'http://127.0.0.1:1';
process.env.REDBOT_AUTO_PUBLISH = '1';
process.env.REDBOT_PUBLISH_MIN_VERDICT = 'REDDIT';
delete process.env.REDBOT_ACCOUNT;
const migrated = spawnSync(process.execPath, [join(ROOT, 'db', 'sqlite', 'migrate.mjs'), 'up'], { encoding: 'utf8' });
if (migrated.status !== 0) throw new Error(`migrate up failed:\n${migrated.stdout}\n${migrated.stderr}`);

const calls = { attach: 0, view: 0, publish: 0 };
const submitted: string[] = [];
beforeEach(() => { Object.assign(calls, { attach: 0, view: 0, publish: 0 }); submitted.length = 0; });

const mod = (p: string) => new URL(p, import.meta.url).href;
const page = { goto: async () => null };
mock.module(mod('../browser.js'), {
  namedExports: {
    ...(await import('../browser.js')),
    isBrowserUp: async () => true,
    attach: async () => { calls.attach++; return { page, close: async () => undefined }; },
    isRateLimited: async () => false,
    isBlocked: async () => false,
    whoAmI: async () => ({ loggedIn: true, username: 'stub_account', via: 'mock' })
  }
});
/* The gates always allow here: this test is about the certification's own refusal, not a gate. */
mock.module(mod('../gates.js'), {
  namedExports: {
    ...(await import('../gates.js')),
    evaluateGates: () => ({
      allow: true, blocks: [], advisories: [], warnings: [],
      quality: {
        ok: true, issues: [], humanChecklist: [],
        metrics: { words: 40, sentences: 3, specificityHits: 1, technicalHits: 1, hedges: 0 }
      }
    })
  }
});
mock.module(mod('../health.js'), {
  namedExports: {
    ...(await import('../health.js')),
    health: async () => ({
      state: 'Healthy', mayPublish: true, reasons: [], resumeAt: null,
      counters: { karma: 50 }
    })
  }
});
mock.module(mod('../reddit/thread-state.js'), {
  namedExports: {
    ...(await import('../reddit/thread-state.js')),
    probeThreadState: async () => ({
      locked: false, archived: false, ownCommentPresent: false, composerPresent: true,
      unknown: [], anomalies: [], postScore: 1, commentCount: 0
    })
  }
});
mock.module(mod('../behavior.js'), {
  namedExports: {
    ...(await import('../behavior.js')),
    viewThread: async () => { calls.view++; return { dwellMs: 137000, steps: 35, truncated: false }; }
  }
});
mock.module(mod('../reddit/post.js'), {
  namedExports: {
    ...(await import('../reddit/post.js')),
    publishComment: async (_page: unknown, _permalink: string, body: string) => {
      calls.publish++;
      submitted.push(body);
      return { ok: true, url: 'https://example.invalid/c/1', commentPermalink: 'https://example.invalid/c/1', commentId: 't1_stub' };
    }
  }
});
mock.module(mod('../backup.js'), {
  namedExports: { ...(await import('../backup.js')), autoBackup: () => ({ ok: true, detail: 'mocked' }) }
});

const { reply } = await import('../commands/reply.js');
const { saveDraft, saveThreads, loadDrafts, loadHistory } = await import('../store.js');
const { insertCertification } = await import('../db/certifications.js');
const { upsertAccounts } = await import('../db/accounts.js');
const { getPool, closePool } = await import('../db.js');
await upsertAccounts(getPool(), [{ handle: 'stub_account', role: 'support', subreddits: ['wordpress'], dailyCeiling: 2 }], 'test-machine');

after(async () => {
  await closePool();
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
});

const TS = '2026-10-18T01:00:00.000Z';
/* Written out, not computed from src/autopublish.ts, so a reworded copy cannot agree with itself. */
const FATAL_WHY = 'REDDIT bar: certification REJECT carries blocking rule(s): fatal-contradiction';
const HOST = ['https://www', 'reddit', 'com'].join('.');

async function seed(id: string, threadId: string, verdict: 'REJECT' | 'CERTIFIED', rules: string[]): Promise<void> {
  const permalink = `${HOST}/r/Wordpress/comments/${threadId}/t/`;
  const t: Thread = {
    id: threadId, permalink, title: 'a thread', subreddit: 'Wordpress', author: 'op', upvotes: 1, commentCount: 0,
    ageText: '1 hr. ago', ageMinutes: 60, body: 'A question.', comments: [], collectedAt: TS, source: 'read'
  };
  await saveThreads([t]);
  const d: Draft = {
    id, threadId, permalink, title: t.title,
    body: 'A reply.', hasDisclosure: false, lintIssues: [], createdAt: TS, model: 'stub-model',
    account: 'stub_account', status: 'pending',
    certification: { verdict, at: TS, claims: 0, fatalContradictions: rules.filter((r) => r === 'fatal-contradiction').length }
  };
  await saveDraft(d);
  await insertCertification({
    draftId: id, threadId, verdict, certifiedAt: TS, model: 'stub',
    reasons: rules.map((rule) => ({ rule, detail: rule })), claims: [], contradictions: [], epistemic: [], invalidated: [],
    resolution: { resolved: false, detail: 'open', signals: [] }
  });
}

async function run(id: string): Promise<number> {
  const saved = { log: console.log, warn: console.warn, error: console.error };
  console.log = console.warn = console.error = () => undefined;
  try { return await reply(id, { unattended: true }); } finally { Object.assign(console, saved); }
}

const refused = async (id: string) =>
  (await loadHistory()).filter((h) => h.kind === 'publish.refused' && h.data?.draftId === id);

test('a REJECT the certification refuses on its own is never read: the dwell does not run', async () => {
  await seed('d_cnr_fatal', 'f40000000001', 'REJECT', ['fatal-contradiction', 'fatal-contradiction']);
  assert.equal(await run('d_cnr_fatal'), 1);
  /* The point of #33: the refusal is reached without ever dwelling on the thread. */
  assert.equal(calls.view, 0, 'the thread read must not run for a cert-alone refusal');
  assert.equal(calls.attach, 0, 'the browser must not even be attached for a cert-alone refusal');
  assert.equal(calls.publish, 0);
  const rows = await refused('d_cnr_fatal');
  assert.equal(rows.length, 1, 'exactly one publish.refused row');
  assert.equal(rows[0]!.data?.why, FATAL_WHY);
  assert.equal(rows[0]!.data?.before, 'page', 'refused before the page, so no session.view was spent');
  /* The wasted work #33 names: no session.view row for a draft that was never going to be answered. */
  const views = (await loadHistory()).filter((h) => h.kind === 'session.view' && h.data?.threadId === 'f40000000001');
  assert.equal(views.length, 0, 'no session.view history row for a cert-alone refusal');
});

test('a publishable draft still reads the thread before replying (the read is preserved)', async () => {
  await seed('d_cnr_ok', 'f40000000002', 'CERTIFIED', []);
  assert.equal(await run('d_cnr_ok'), 0);
  assert.equal(calls.view, 1, 'a draft that will be published must still read the thread first');
  assert.equal(calls.publish, 1);
  assert.equal((await refused('d_cnr_ok')).length, 0);
  assert.equal((await loadDrafts()).find((d) => d.id === 'd_cnr_ok')?.status, 'published');
});
