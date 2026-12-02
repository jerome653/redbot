/**
 * collectedRedditFreshness(): the corpus seen as "reddit post id -> newest collected_at (ms)",
 * which `read` uses to skip re-opening a thread it already has and that is still fresh. The
 * database, the migration and saveThreads are the real ones; nothing reaches Reddit.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Thread } from '../types.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const dir = mkdtempSync(join(tmpdir(), 'redbot-freshness-'));
process.env.REDBOT_DB = join(dir, 'redbot.db');
process.env.REDBOT_DATA = dir;
delete process.env.REDBOT_ACCOUNT;
const migrated = spawnSync(process.execPath, [join(ROOT, 'db', 'sqlite', 'migrate.mjs'), 'up'], { encoding: 'utf8' });
if (migrated.status !== 0) throw new Error(`migrate up failed:\n${migrated.stdout}\n${migrated.stderr}`);

const { saveThreads, collectedRedditFreshness, threadId } = await import('../store.js');
const { getPool, closePool } = await import('../db.js');

after(async () => { await closePool(); try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } });

const T = (permalink: string, collectedAt: string): Thread => ({
  id: threadId(permalink), permalink, title: 't', subreddit: 'Wordpress', author: 'op',
  upvotes: 1, commentCount: 0, ageText: '1 hr. ago', ageMinutes: 60, body: 'b', comments: [],
  collectedAt, source: 'read'
});

test('maps each reddit post id to the newest collected_at, in ms', async () => {
  await saveThreads([
    T('https://reddit.example/r/Wordpress/comments/aaa111/x/', '2026-12-01T00:00:00.000Z'),
    T('https://reddit.example/r/Wordpress/comments/bbb222/y/', '2026-12-02T00:00:00.000Z')
  ]);
  const fresh = await collectedRedditFreshness();
  assert.equal(fresh.get('aaa111'), Date.parse('2026-12-01T00:00:00.000Z'));
  assert.equal(fresh.get('bbb222'), Date.parse('2026-12-02T00:00:00.000Z'));
});

test('a different permalink for the SAME post id keeps the newest collected_at', async () => {
  // Same /comments/ id, different slug -> different local threadId, so both rows persist; the
  // freshness map must collapse them to the one id at its most recent collection.
  await saveThreads([T('https://reddit.example/r/Wordpress/comments/ccc333/old_slug/', '2026-11-01T00:00:00.000Z')]);
  await saveThreads([T('https://reddit.example/r/Wordpress/comments/ccc333/new_slug/', '2026-12-02T12:00:00.000Z')]);
  const fresh = await collectedRedditFreshness();
  assert.equal(fresh.get('ccc333'), Date.parse('2026-12-02T12:00:00.000Z'), 'newest wins');
});

test('a thread whose permalink is not a /comments/ url is absent from the map', async () => {
  await saveThreads([T('https://reddit.example/r/Wordpress/', '2026-12-02T00:00:00.000Z')]);
  const fresh = await collectedRedditFreshness();
  // keyed on a reddit post id; a non-comments permalink has none, so it contributes no entry
  for (const k of fresh.keys()) assert.notEqual(k, '', 'no empty key');
  assert.equal(fresh.has(''), false);
});
