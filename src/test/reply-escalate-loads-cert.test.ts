/**
 * Issue #134 — reply.ts must load `latestCert` for the ESCALATE warmup-REJECT path, not only REDDIT.
 *
 * ROOT CAUSE. src/commands/reply.ts loaded the certification row only when `publishBar()==='REDDIT'`
 * (the `latestCert = publishBar() === 'REDDIT' ? … : null` at the top of reply()). But
 * `certificationOnlyRefusal` (src/autopublish.ts) also runs the shared rule-filter `certRuleBar`
 * under the ESCALATE bar for a warmup REJECT (`escalateWarmupReject`), and `certRuleBar`'s first act
 * is `if (!row) return { refuse: 'no certification row could be read …' }`. So under the PRODUCTION
 * ESCALATE bar an eligible warmup REJECT — one that HAS a cert row and clears on soft/warmup-waivable
 * rules — was falsely refused "no certification row could be read" before the page even opened,
 * because reply.ts fed it null.
 *
 * This test drives the REAL reply() wiring (not certificationOnlyRefusal directly, whose own unit
 * tests in auto-warmup.test.ts already pass a cert row by hand and so never exercise the load bug).
 *
 * WATCHED FAIL — the exact revert that reproduces the defect: narrow the load at reply.ts back to
 * `publishBar() === 'REDDIT'`. The first test then refuses the ESCALATE warmup REJECT with
 * "ESCALATE bar: no certification row could be read …" before the page (run()===1, publish===0),
 * so its `assert.equal(code, 0)` / `publish===1` fail. Widening the load to REDDIT *or* ESCALATE
 * makes it pass. The "genuinely-missing cert row still refuses" control stays green either way.
 *
 * Page, gates, health, thread-state, read and submit are module mocks; the database, drafts,
 * history and the real autopublish decision run.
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
const dir = mkdtempSync(join(tmpdir(), 'redbot-escalate-cert-'));
process.env.REDBOT_DB = join(dir, 'redbot.db');
process.env.REDBOT_DATA = dir;
process.env.REDBOT_CDP = 'http://127.0.0.1:1';
process.env.REDBOT_AUTO_PUBLISH = '1';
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
await upsertAccounts(getPool(), [{ handle: 'stub_account', role: 'support', subreddits: ['webdev', 'wordpress'], dailyCeiling: 2 }], 'test-machine');

after(async () => {
  await closePool();
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
});

const TS = '2026-10-19T01:00:00.000Z';
/* A body that passes the warming rules AND the linter — the same text auto-warmup.test.ts uses. */
const GOOD = 'I had the same thing happen after a host migration. Clearing the object cache and re-saving permalinks fixed it for me, worth trying first.';
const HOST = ['https://www', 'reddit', 'com'].join('.');

/* Seed a warmup draft (`w_…`, so reply() treats its body as the warmupBody) with a REJECT draft
   verdict. When `rules` is non-null a matching REJECT certification row is inserted; when null,
   NO row is inserted — the genuinely-missing-row control. */
async function seed(id: string, threadId: string, rules: string[] | null): Promise<void> {
  const permalink = `${HOST}/r/webdev/comments/${threadId}/t/`;
  const t: Thread = {
    id: threadId, permalink, title: 'a thread', subreddit: 'webdev', author: 'op', upvotes: 1, commentCount: 0,
    ageText: '1 hr. ago', ageMinutes: 60, body: 'A question.', comments: [], collectedAt: TS, source: 'read'
  };
  await saveThreads([t]);
  const d: Draft = {
    id, threadId, permalink, title: t.title,
    body: GOOD, hasDisclosure: false, lintIssues: [], createdAt: TS, model: 'stub-model',
    account: 'stub_account', status: 'pending',
    certification: { verdict: 'REJECT', at: TS, claims: 0, fatalContradictions: 0 }
  };
  await saveDraft(d);
  if (rules !== null) {
    await insertCertification({
      draftId: id, threadId, verdict: 'REJECT', certifiedAt: TS, model: 'stub',
      reasons: rules.map((rule) => ({ rule, detail: rule })), claims: [], contradictions: [], epistemic: [], invalidated: [],
      resolution: { resolved: false, detail: 'open', signals: [] }
    });
  }
}

async function run(id: string, bar: string): Promise<number> {
  process.env.REDBOT_PUBLISH_MIN_VERDICT = bar;
  const saved = { log: console.log, warn: console.warn, error: console.error };
  console.log = console.warn = console.error = () => undefined;
  try { return await reply(id, { unattended: true }); } finally { Object.assign(console, saved); }
}

const refused = async (id: string) =>
  (await loadHistory()).filter((h) => h.kind === 'publish.refused' && h.data?.draftId === id);

test('#134 ESCALATE: a warmup REJECT that HAS a soft-only cert row is NOT falsely refused "no certification row"', async () => {
  await seed('w_e5a1_aa', 'e50000000001', ['no-claims', 'overconfident-language']);
  const code = await run('w_e5a1_aa', 'ESCALATE');
  const rows = await refused('w_e5a1_aa');
  const noRow = rows.filter((r) => /no certification row could be read/.test(String(r.data?.why)));
  assert.equal(noRow.length, 0, `the ESCALATE warmup REJECT must not be refused for a missing cert row it actually has:\n${JSON.stringify(rows.map((r) => r.data?.why))}`);
  assert.equal(code, 0, 'an eligible ESCALATE warmup REJECT with a cert row publishes');
  assert.equal(calls.publish, 1, 'the draft is actually submitted');
  assert.equal((await loadDrafts()).find((d) => d.id === 'w_e5a1_aa')?.status, 'published');
});

test('#134 control — ESCALATE: a warmup REJECT with NO cert row still refuses "no certification row"', async () => {
  await seed('w_e5a2_bb', 'e50000000002', null);
  const code = await run('w_e5a2_bb', 'ESCALATE');
  assert.equal(code, 1, 'a genuinely missing cert row still refuses');
  assert.equal(calls.publish, 0);
  const rows = await refused('w_e5a2_bb');
  assert.equal(rows.length, 1, 'exactly one publish.refused row');
  assert.match(String(rows[0]!.data?.why), /ESCALATE bar: no certification row could be read/);
  assert.equal(rows[0]!.data?.before, 'page', 'refused before the page');
});

test('#134 REDDIT path unchanged: the same warmup REJECT with a soft-only cert row still publishes under REDDIT', async () => {
  await seed('w_e5a3_cc', 'e50000000003', ['no-claims', 'overconfident-language']);
  const code = await run('w_e5a3_cc', 'REDDIT');
  assert.equal((await refused('w_e5a3_cc')).length, 0, 'REDDIT must not refuse an eligible warmup REJECT');
  assert.equal(code, 0);
  assert.equal(calls.publish, 1);
  assert.equal((await loadDrafts()).find((d) => d.id === 'w_e5a3_cc')?.status, 'published');
});
