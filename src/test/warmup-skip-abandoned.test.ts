/**
 * A thread whose warmup was declined or refused is not offered again for a day.
 *
 * Measured on cardinal 2 Dec 2026, 02:40-03:56 UTC: six rotation turns in a row, six accounts,
 * all on thread 4f3ffbb21a31 ("What site is this?", r/website), each ending in `draft.declined`
 * or `gate.block` (too-short, generic). `warmupDraft` excluded only threads that had a draft, and
 * a declined or refused warmup leaves none, so `candidates[0]` was the same thread every turn and
 * the fleet published nothing.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { abandonedWarmupThreads } from '../commands/warmup.js';
import type { HistoryEntry } from '../types.js';

const NOW = Date.parse('2026-12-02T04:00:00Z');
const h = (kind: string, ts: string, data: Record<string, unknown>): HistoryEntry =>
  ({ ts, kind, account: 'a', summary: '', data } as unknown as HistoryEntry);

test('a declined warmup thread is skipped', () => {
  const s = abandonedWarmupThreads([h('draft.declined', '2026-12-02T02:40:22Z', { threadId: 't1', warming: true })], NOW);
  assert.ok(s.has('t1'));
});

test('a warmup refused by the gate is skipped', () => {
  const s = abandonedWarmupThreads([h('gate.block', '2026-12-02T02:51:53Z', { threadId: 't2', rules: ['generic'], warming: true })], NOW);
  assert.ok(s.has('t2'));
});

test('a non-warmup decline or gate block does not count', () => {
  const s = abandonedWarmupThreads([
    h('draft.declined', '2026-12-02T03:00:00Z', { threadId: 't3' }),
    h('gate.block', '2026-12-02T03:00:00Z', { threadId: 't4', warming: false })
  ], NOW);
  assert.equal(s.size, 0);
});

test('the skip lasts the window, then the thread may be tried again', () => {
  const old = [h('draft.declined', '2026-12-01T03:59:00Z', { threadId: 't5', warming: true })];
  assert.equal(abandonedWarmupThreads(old, NOW).has('t5'), false, '24h01m ago: offered again');
  assert.equal(abandonedWarmupThreads(old, NOW, 48).has('t5'), true, 'a wider window keeps it out');
});

test('other kinds and rows without a thread id are ignored', () => {
  const s = abandonedWarmupThreads([
    h('publish.ok', '2026-12-02T03:00:00Z', { threadId: 't6', warming: true }),
    h('draft.declined', '2026-12-02T03:00:00Z', { warming: true })
  ], NOW);
  assert.equal(s.size, 0);
});
