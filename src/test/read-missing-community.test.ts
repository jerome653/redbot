/**
 * A subreddit whose slug does not resolve to a community is told apart from a quiet one (#33).
 *
 * r/Wordpress_Development collected 0 posts every cycle. Measured on cardinal: every empty read
 * recorded the page title "Reddit - The heart of the internet" — reddit's generic landing page,
 * served when the slug resolves to no community feed (not found / private / banned). It carries
 * no `/comments/` links, so `collectPermalinks` returns 0 and the read looked identical to a
 * quiet community. It was not a 429 (those record as `ratelimit`): the account collected from
 * other subreddits in the same cycles. The source bled 15 page loads a cycle for 57 days before
 * a human retired it.
 *
 * The fix: recognise that generic-landing signature and flag the `selector.miss` row
 * `unavailable: true`, so a dead slug is actionable on the first cycle. No new history kind (the
 * `kind` CHECK constraint stays untouched) and no change to read()'s exit code (so the
 * collection-wall abort in src/collect-wall.ts is unaffected).
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { getPool, closePool } from '../db.js';
import { noteEmptyRead, looksLikeMissingCommunity } from '../commands/read.js';

const SUB = 'wpdev_missing_test_sub';
const clear = () => getPool().query(`DELETE FROM history WHERE subreddit = $1`, [SUB]);
before(clear);
after(async () => { await clear(); await closePool(); });

const rows = async () => (await getPool().query<{ kind: string; summary: string; data: unknown }>(
  `SELECT kind, summary, data FROM history WHERE subreddit = $1 ORDER BY id`, [SUB]
)).rows.map((r) => ({ ...r, data: typeof r.data === 'string' ? JSON.parse(r.data) : r.data }));

const capturingWarn = async (fn: () => Promise<void>): Promise<string[]> => {
  const warned: string[] = [];
  const orig = console.warn;
  console.warn = (m: string) => { warned.push(String(m)); };
  try { await fn(); } finally { console.warn = orig; }
  return warned;
};

test('the generic reddit landing title is recognised as a non-resolving community', () => {
  assert.equal(looksLikeMissingCommunity('Reddit - The heart of the internet'), true);
  assert.equal(looksLikeMissingCommunity('  reddit - the heart of the internet  '), true);
});

test('a real subreddit feed title is NOT a missing community', () => {
  assert.equal(looksLikeMissingCommunity('r/webdev'), false);
  assert.equal(looksLikeMissingCommunity('WordPress - Reddit'), false);
  assert.equal(looksLikeMissingCommunity(''), false);
  assert.equal(looksLikeMissingCommunity(null), false);
});

test('an empty read on the generic landing page is flagged unavailable, with a pointed warning', async () => {
  await clear();
  const warned = await capturingWarn(() =>
    noteEmptyRead({ title: async () => 'Reddit - The heart of the internet' }, SUB));
  const r = await rows();
  assert.equal(r.length, 1, 'exactly one row');
  assert.equal(r[0]!.kind, 'selector.miss');
  const data = r[0]!.data as Record<string, unknown>;
  assert.equal(data.unavailable, true, 'the dead-slug signature is flagged');
  assert.equal(data.title, 'Reddit - The heart of the internet');
  assert.ok(
    warned.some((m) => /does not resolve|not a real community|unavailable/i.test(m)),
    `the warning names the non-resolving community: ${warned}`
  );
});

test('an empty read on a real but quiet feed is NOT flagged unavailable', async () => {
  await clear();
  await capturingWarn(() => noteEmptyRead({ title: async () => 'r/webdev' }, SUB));
  const r = await rows();
  assert.equal(r.length, 1);
  assert.equal(r[0]!.kind, 'selector.miss');
  assert.ok(!(r[0]!.data as Record<string, unknown>).unavailable, 'a quiet community is not flagged unavailable');
});
