/**
 * Migration 0027 backfill — ceiling_pinned_by_stage marks EXACTLY the rows 0026 stage-pinned.
 *
 * 0027's up step runs on an empty fresh DB during the normal migrate (no accounts yet, so the
 * backfill is a no-op there — src/test/cadence-graduation.test.ts covers the live function). This
 * test exercises the backfill SQL against real rows the only honest way the runner allows: migrate
 * fully, roll 0027 back (which DROPs the column, returning the schema to 0026), insert a known
 * pinned set, then migrate up again so 0027's backfill runs over those rows. That doubles as the
 * down/up reversibility evidence for 0027.
 *
 * THE RULE UNDER TEST. The flag is 1 for every account currently at daily_ceiling = 3 that is NOT
 * in 0026's mature set (latest karma by highest id >= 10; unmeasured counts as not-mature). Every
 * other row — a mature account an operator holds at 3, or any ceiling that is not 3 — stays flag 0.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const RUNNER = join(ROOT, 'db', 'sqlite', 'migrate.mjs');

const dir = mkdtempSync(join(tmpdir(), 'redbot-backfill-'));
process.env.REDBOT_DB = join(dir, 'redbot.db');

function migrate(...args: string[]): void {
  const r = spawnSync(process.execPath, [RUNNER, ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`migrate ${args.join(' ')} failed:\n${r.stdout}\n${r.stderr}`);
}

migrate('up');

const { getPool, closePool } = await import('../db.js');
const { insertObservation } = await import('../db/logs.js');

after(async () => { await closePool(); rmSync(dir, { recursive: true, force: true }); });

// `CHECK (... IN (0,1))` makes db.ts rehydrate this column to a JS boolean; coerce to 0/1.
async function flagOf(handle: string): Promise<number> {
  const r = await getPool().query<{ ceiling_pinned_by_stage: number | boolean }>(
    'SELECT ceiling_pinned_by_stage FROM accounts WHERE handle = $1', [handle]);
  return Number(r.rows[0]!.ceiling_pinned_by_stage);
}

test('0027 backfill flags exactly 0026\'s stage-pinned set; down then up is clean', async () => {
  // Roll 0027 back: the column is gone and the schema is 0026 again.
  migrate('down', '1');
  const cols = await getPool().query<{ name: string }>(
    "SELECT name FROM pragma_table_info('accounts') WHERE name = 'ceiling_pinned_by_stage'");
  assert.equal(cols.rows.length, 0, 'down drops the column');

  // The pinned set 0026 would have produced, plus rows it would NOT have pinned.
  const insert = async (handle: string, ceiling: number | null) => {
    await getPool().query(
      'INSERT INTO accounts (handle, knows, subreddits, daily_ceiling) VALUES ($1,$2,$3,$4)',
      [handle, JSON.stringify([]), JSON.stringify([]), ceiling]);
  };
  const km = (handle: string, value: number) =>
    insertObservation(getPool(), { ts: '2026-12-01T00:00:00.000Z', account: handle, kind: 'karma', vector: 'signed-in', value });

  await insert('bf_young3', 3);    await km('bf_young3', 5);    // at 3, karma 5  -> stage-pinned -> flag 1
  await insert('bf_unmeas3', 3);                               // at 3, unmeasured -> stage-pinned -> flag 1
  await insert('bf_op3mature', 3); await km('bf_op3mature', 50); // at 3 but MATURE -> operator held -> flag 0
  await insert('bf_op5', 5);       await km('bf_op5', 2);      // not at 3 -> flag 0
  await insert('bf_free', null);   await km('bf_free', 50);    // not at 3 -> flag 0

  // Re-apply 0027: the backfill runs over these rows.
  migrate('up');

  assert.equal(await flagOf('bf_young3'), 1, 'measured karma < 10, pinned at 3');
  assert.equal(await flagOf('bf_unmeas3'), 1, 'unmeasured is not mature, pinned at 3');
  assert.equal(await flagOf('bf_op3mature'), 0, 'mature at 3 is an operator hold, not a stage pin');
  assert.equal(await flagOf('bf_op5'), 0, 'a ceiling that is not 3 is never flagged');
  assert.equal(await flagOf('bf_free'), 0, 'a NULL ceiling is never flagged');
});
