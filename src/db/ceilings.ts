/**
 * ceilings — re-run migration 0026's staged-pin classification, every cycle, idempotently.
 *
 * THE GAP THIS CLOSES. PR #121 raised the global cap (policy.maxRepliesPerDay 3 -> 10) and
 * shipped migration 0026, which runs ONCE: it pins every account whose latest measured karma
 * is below policy.cautionKarmaBelow to accounts.daily_ceiling = 3, and clears the pin (NULL)
 * for the proven accounts so Math.min(cap, cap) lets them ride the raise (src/window.ts
 * dailyCeilingFor). Nothing re-runs that step, so an account that crosses the maturity line
 * AFTER the deploy stays pinned at 3 forever and the raised cap never reaches it. In production
 * 13 of 15 accounts are pinned at 3; for fleet karma to compound, a maturing account must
 * graduate to the cap.
 *
 * SAME SELECTION AS 0026, NARROWER WRITE. The "mature" set is computed exactly as 0026 computes
 * it — latest karma per account by HIGHEST id (not ts: a checkpoint reading can be back-dated),
 * mature when karma >= THRESHOLD. THRESHOLD is policy.cautionKarmaBelow.value, imported rather
 * than hardcoded so this tracks the policy. The refinement over re-running 0026 verbatim: this
 * touches ONLY the staged-pin state (3 <-> NULL).
 *
 * WHICH 3 IS A STAGE PIN — the marker, not the value (migration 0027). #122 shipped this with a
 * known limitation its verifier named: a literal 3 cannot tell a cadence stage pin apart from an
 * operator who DELIBERATELY set a ceiling of exactly 3, so a matured operator-held 3 would
 * graduate to NULL against the operator's intent. (An explicit 1, 5 or 0 was already safe — only
 * 3 was ambiguous.) Migration 0027 adds accounts.ceiling_pinned_by_stage (0/1): 1 means the
 * cadence stage set this 3, 0 means anyone else did. This function now reads that marker:
 *
 *   GRADUATE  only a stage pin (daily_ceiling = 3 AND ceiling_pinned_by_stage = 1) on a mature
 *             account is cleared, and the flag is cleared with it — so a later re-pinned NULL is
 *             never mistaken for this same pin. An operator's explicit 3 (flag 0) is NEVER touched.
 *   RE-PIN    an unpinned (NULL) account that is NOT mature is pinned back to 3 AND the flag is
 *             set to 1, claiming the pin so a future cycle may graduate it once it proves out.
 *
 * FAILS CLOSED, like 0026: with no karma observations the mature set is empty, so every NULL
 * account is pinned to 3 and none rides the raise. Under-sending, never over-sending.
 */
import type { Db } from '../db.js';
import { policy } from '../policy.js';

export interface ReclassifyResult {
  /** accounts moved 3 -> NULL this run (now ride the raised cap). */
  graduated: number;
  /** accounts moved NULL -> 3 this run (pinned back to the old cap). */
  repinned: number;
}

/**
 * The proven set, by the same rule 0026 uses: latest karma per account (highest id),
 * mature when it is at or above the maturity line. Shared by both writes so they cannot
 * disagree within a run.
 */
const MATURE_CTE = `
  WITH latest AS (
    SELECT account,
           CAST(value AS INTEGER) AS karma,
           row_number() OVER (PARTITION BY account ORDER BY id DESC) AS rn
      FROM observations
     WHERE account IS NOT NULL AND kind = 'karma' AND value IS NOT NULL
  ),
  mature AS (SELECT account FROM latest WHERE rn = 1 AND karma >= $1)`;

export async function reclassifyStagedCeilings(db: Db): Promise<ReclassifyResult> {
  const threshold = policy.cautionKarmaBelow.value;

  // Graduate: a STAGE pin (3, flag 1) on a now-mature account is cleared so it rides the cap,
  // and the flag is cleared with it. An operator's explicit 3 (flag 0) is left alone.
  const grad = await db.query(
    `${MATURE_CTE}
     UPDATE accounts SET daily_ceiling = NULL, ceiling_pinned_by_stage = 0
      WHERE daily_ceiling = 3 AND ceiling_pinned_by_stage = 1
        AND handle IN (SELECT account FROM mature)`,
    [threshold]
  );

  // Re-pin: an unpinned (NULL) account that is NOT mature is pinned back to the old cap, and the
  // pin is CLAIMED by the stage (flag 1) so a later cycle may graduate it once it proves out.
  const repin = await db.query(
    `${MATURE_CTE}
     UPDATE accounts SET daily_ceiling = 3, ceiling_pinned_by_stage = 1
      WHERE daily_ceiling IS NULL AND handle NOT IN (SELECT account FROM mature)`,
    [threshold]
  );

  return { graduated: grad.rowCount ?? 0, repinned: repin.rowCount ?? 0 };
}
