/**
 * reclassifyStagedCeilings — the recurring, idempotent re-run of migration 0026's
 * staged-pin classification.
 *
 * WHY THIS EXISTS. PR #121 shipped migration 0026 ONCE: it pinned every account whose latest
 * measured karma is below policy.cautionKarmaBelow to daily_ceiling 3, and cleared the pin
 * (NULL) for the proven accounts so they ride the raised global cap. Nothing re-runs that
 * classification, so an account that crosses the maturity line AFTER the deploy stays pinned
 * at 3 forever and the raised cap never reaches it. This function re-applies the SAME "mature"
 * selection every cycle, but touches ONLY the staged-pin state (3 <-> NULL): an operator's
 * explicit console ceiling (1, 5, ...) is never clobbered.
 *
 * Harness mirrors src/test/karma-measured-on.test.ts: a throwaway migrated DB + getPool. Each
 * test uses its own handles so no row teardown is needed; the classification only ever concerns
 * the accounts a test inserts, and a graduated mature account stays graduated on a re-run.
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

const dir = mkdtempSync(join(tmpdir(), 'redbot-graduate-'));
process.env.REDBOT_DB = join(dir, 'redbot.db');
const migrated = spawnSync(process.execPath, [RUNNER, 'up'], { encoding: 'utf8' });
if (migrated.status !== 0) throw new Error(`migrate up failed:\n${migrated.stdout}\n${migrated.stderr}`);

const { getPool, closePool } = await import('../db.js');
const { insertObservation } = await import('../db/logs.js');
const { reclassifyStagedCeilings } = await import('../db/ceilings.js');

after(async () => { await closePool(); rmSync(dir, { recursive: true, force: true }); });

async function addAccount(handle: string, dailyCeiling: number | null): Promise<void> {
  await getPool().query(
    'INSERT INTO accounts (handle, knows, subreddits, daily_ceiling) VALUES ($1,$2,$3,$4)',
    [handle, JSON.stringify([]), JSON.stringify([]), dailyCeiling]
  );
}

/** A karma reading. Insertion order IS id order (AUTOINCREMENT), which is what "latest by id" reads. */
async function karma(handle: string, value: number, ts: string): Promise<void> {
  await insertObservation(getPool(), { ts, account: handle, kind: 'karma', vector: 'signed-in', value });
}

async function ceilingOf(handle: string): Promise<number | null> {
  const r = await getPool().query<{ daily_ceiling: number | null }>(
    'SELECT daily_ceiling FROM accounts WHERE handle = $1', [handle]);
  return r.rows[0]!.daily_ceiling;
}

test('a. GRADUATE: pinned at 3 with latest karma 15 -> NULL (rides the cap)', async () => {
  await addAccount('a_grad', 3);
  await karma('a_grad', 15, '2026-12-01T00:00:00.000Z');
  await reclassifyStagedCeilings(getPool());
  assert.equal(await ceilingOf('a_grad'), null);
});

test('b. RE-PIN: NULL with latest karma 1 -> 3', async () => {
  await addAccount('b_young', null);
  await karma('b_young', 1, '2026-12-01T00:00:00.000Z');
  await reclassifyStagedCeilings(getPool());
  assert.equal(await ceilingOf('b_young'), 3);
});

test('c. OPERATOR CEILING PRESERVED: explicit 5 and explicit 1 with karma 1 are untouched', async () => {
  await addAccount('c_opfive', 5);
  await addAccount('c_opone', 1);
  await karma('c_opfive', 1, '2026-12-01T00:00:00.000Z');
  await karma('c_opone', 1, '2026-12-01T00:00:00.000Z');
  await reclassifyStagedCeilings(getPool());
  assert.equal(await ceilingOf('c_opfive'), 5);
  assert.equal(await ceilingOf('c_opone'), 1);
});

test('c2. a MATURE account at an explicit 5 is still not touched (only a 3 graduates)', async () => {
  await addAccount('c2_opfive', 5);
  await karma('c2_opfive', 50, '2026-12-01T00:00:00.000Z');
  await reclassifyStagedCeilings(getPool());
  assert.equal(await ceilingOf('c2_opfive'), 5);
});

test('d. IDEMPOTENT: running twice yields the same state as once', async () => {
  await addAccount('d_grad', 3);    await karma('d_grad', 15, '2026-12-01T00:00:00.000Z');
  await addAccount('d_young', null); await karma('d_young', 1, '2026-12-01T00:00:00.000Z');
  await addAccount('d_opfive', 5);   await karma('d_opfive', 1, '2026-12-01T00:00:00.000Z');
  await reclassifyStagedCeilings(getPool());
  const once = [await ceilingOf('d_grad'), await ceilingOf('d_young'), await ceilingOf('d_opfive')];
  await reclassifyStagedCeilings(getPool());
  const twice = [await ceilingOf('d_grad'), await ceilingOf('d_young'), await ceilingOf('d_opfive')];
  assert.deepEqual(twice, once);
  assert.deepEqual(once, [null, 3, 5]);
});

test('e. FAILS-CLOSED: an unmeasured NULL account becomes 3, an operator ceiling untouched', async () => {
  await addAccount('e_nullone', null);
  await addAccount('e_opfive', 5);
  await reclassifyStagedCeilings(getPool());
  assert.equal(await ceilingOf('e_nullone'), 3, 'unmeasured is not mature -> pinned to 3');
  assert.equal(await ceilingOf('e_opfive'), 5, 'an operator ceiling survives the fail-closed pin');
});

test('f. LATEST-BY-ID: older karma-5 (higher ts, lower id) + newer karma-15 (lower ts, higher id) graduates', async () => {
  await addAccount('f_ordered', 3);
  // Inserted FIRST -> lower id, but carries the LATER timestamp.
  await karma('f_ordered', 5, '2026-12-02T00:00:00.000Z');
  // Inserted SECOND -> higher id, but an EARLIER timestamp. Latest-by-id must pick THIS one.
  await karma('f_ordered', 15, '2026-12-01T00:00:00.000Z');
  await reclassifyStagedCeilings(getPool());
  assert.equal(await ceilingOf('f_ordered'), null, 'ORDER BY id DESC, not ts: the karma-15 is latest');
});
