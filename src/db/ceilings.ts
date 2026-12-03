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
 * touches ONLY the staged-pin state (3 <-> NULL). An operator's explicit console ceiling (1, 5,
 * ... set via src/console-accounts.ts) is NEVER clobbered — only a 3 graduates to NULL, and only
 * a NULL is re-pinned to 3.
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

  // Graduate: a staged pin (3) on a now-mature account is cleared so it rides the cap.
  const grad = await db.query(
    `${MATURE_CTE}
     UPDATE accounts SET daily_ceiling = NULL
      WHERE daily_ceiling = 3 AND handle IN (SELECT account FROM mature)`,
    [threshold]
  );

  // Re-pin: an unpinned (NULL) account that is NOT mature is pinned back to the old cap.
  const repin = await db.query(
    `${MATURE_CTE}
     UPDATE accounts SET daily_ceiling = 3
      WHERE daily_ceiling IS NULL AND handle NOT IN (SELECT account FROM mature)`,
    [threshold]
  );

  return { graduated: grad.rowCount ?? 0, repinned: repin.rowCount ?? 0 };
}
