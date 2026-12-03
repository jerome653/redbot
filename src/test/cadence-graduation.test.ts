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
 * PR #122's verifier flagged the one value the literal-3 sentinel could NOT distinguish: an
 * operator who deliberately sets a ceiling of exactly 3. Migration 0027 adds a 0/1 marker,
 * ceiling_pinned_by_stage, so reclassify only ever touches ITS OWN pins — it graduates a 3
 * only when the flag is 1, and sets the flag when it re-pins. An operator's explicit 3 carries
 * flag 0 and is never graduated. The tests below lock that in.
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

/**
 * Insert an account. `pinnedByStage` is the 0027 marker: 1 when the cadence stage set the 3,
 * 0 for an operator ceiling (or any non-3). A stage pin graduates; an operator 3 does not.
 */
async function addAccount(handle: string, dailyCeiling: number | null, pinnedByStage = 0): Promise<void> {
  await getPool().query(
    'INSERT INTO accounts (handle, knows, subreddits, daily_ceiling, ceiling_pinned_by_stage) VALUES ($1,$2,$3,$4,$5)',
    [handle, JSON.stringify([]), JSON.stringify([]), dailyCeiling, pinnedByStage]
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

// The column carries a `CHECK (... IN (0,1))` domain, so db.ts rehydrates it to a JS boolean
// (same idiom as drafts.has_disclosure). Coerce to 0/1 so the pin state reads plainly here.
async function flagOf(handle: string): Promise<number> {
  const r = await getPool().query<{ ceiling_pinned_by_stage: number | boolean }>(
    'SELECT ceiling_pinned_by_stage FROM accounts WHERE handle = $1', [handle]);
  return Number(r.rows[0]!.ceiling_pinned_by_stage);
}

test('a. GRADUATE: stage-pinned at 3 (flag 1) with latest karma 15 -> NULL (rides the cap)', async () => {
  await addAccount('a_grad', 3, 1);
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
  await addAccount('d_grad', 3, 1);  await karma('d_grad', 15, '2026-12-01T00:00:00.000Z');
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
  await addAccount('f_ordered', 3, 1);
  // Inserted FIRST -> lower id, but carries the LATER timestamp.
  await karma('f_ordered', 5, '2026-12-02T00:00:00.000Z');
  // Inserted SECOND -> higher id, but an EARLIER timestamp. Latest-by-id must pick THIS one.
  await karma('f_ordered', 15, '2026-12-01T00:00:00.000Z');
  await reclassifyStagedCeilings(getPool());
  assert.equal(await ceilingOf('f_ordered'), null, 'ORDER BY id DESC, not ts: the karma-15 is latest');
});

// ---------------------------------------------------------------------------
// 0027: the stage flag is what decides whether a 3 may graduate.
// ---------------------------------------------------------------------------

test('g. STAGE FLAG GATES GRADUATION: an OPERATOR 3 (flag 0) stays 3 even when mature; a STAGE 3 (flag 1) graduates', async () => {
  // Operator deliberately held this mature account at 3 — must NOT ride the cap.
  await addAccount('g_op3', 3, 0);
  await karma('g_op3', 50, '2026-12-01T00:00:00.000Z');
  // Stage-pinned, now mature — must graduate.
  await addAccount('g_stage3', 3, 1);
  await karma('g_stage3', 50, '2026-12-01T00:00:00.000Z');
  await reclassifyStagedCeilings(getPool());
  assert.equal(await ceilingOf('g_op3'), 3, 'an operator ceiling of exactly 3 is never graduated');
  assert.equal(await ceilingOf('g_stage3'), null, 'a stage pin of 3 on a matured account graduates');
});

test('h. RE-PIN SETS THE FLAG: a NULL account pinned back to 3 is marked stage-owned (flag 1)', async () => {
  await addAccount('h_null', null);
  await karma('h_null', 1, '2026-12-01T00:00:00.000Z');
  assert.equal(await flagOf('h_null'), 0, 'starts unflagged');
  await reclassifyStagedCeilings(getPool());
  assert.equal(await ceilingOf('h_null'), 3);
  assert.equal(await flagOf('h_null'), 1, 're-pin claims the pin so a later graduate may release it');
});

test('i. GRADUATE CLEARS THE FLAG: a graduated account is no longer stage-owned (flag 0)', async () => {
  await addAccount('i_stage3', 3, 1);
  await karma('i_stage3', 15, '2026-12-01T00:00:00.000Z');
  await reclassifyStagedCeilings(getPool());
  assert.equal(await ceilingOf('i_stage3'), null);
  assert.equal(await flagOf('i_stage3'), 0, 'clearing the flag stops a re-pinned NULL being mistaken for this pin');
});

test('j. OPERATOR 3 THAT MATURES STAYS PINNED ACROSS RE-RUNS (regression for #122 known-limitation)', async () => {
  await addAccount('j_op3', 3, 0);
  await karma('j_op3', 99, '2026-12-01T00:00:00.000Z');
  await reclassifyStagedCeilings(getPool());
  await reclassifyStagedCeilings(getPool());
  assert.equal(await ceilingOf('j_op3'), 3, 'the deliberate ceiling survives every cycle');
  assert.equal(await flagOf('j_op3'), 0, 'and is never claimed by the stage');
});
