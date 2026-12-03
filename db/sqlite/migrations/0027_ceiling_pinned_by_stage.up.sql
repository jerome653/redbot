-- 0027_ceiling_pinned_by_stage — tell a STAGE-APPLIED pin of 3 apart from an OPERATOR ceiling of 3.
--
-- THE GAP #122 LEFT OPEN. Migration 0026 pins every unproven account to daily_ceiling 3, and
-- reclassifyStagedCeilings (src/db/ceilings.ts, PR #122) graduates a matured account 3 -> NULL so
-- it rides the raised cap. Both use the literal 3 as the "staged pin" sentinel. #122's verifier
-- flagged the one value that sentinel cannot distinguish: an operator who DELIBERATELY sets a
-- ceiling of exactly 3 is indistinguishable from a stage pin, so a matured account the operator
-- intended to hold at 3 would graduate to NULL (ride the cap) against that intent. An explicit 1,
-- 5 or 0 is already safe — only 3 is ambiguous.
--
-- THE MARKER. A new 0/1 column records WHO set the 3: the cadence stage (1) or anyone else (0).
-- reclassify then only ever touches ITS OWN pins — it graduates a 3 only when the flag is 1, and
-- sets the flag when it pins. An operator's explicit 3 carries flag 0 and is never graduated.
--
-- BACKFILL — exactly 0026's pinned set, no more. 0026 set daily_ceiling 3 for every account NOT in
-- its mature set (latest karma, by highest id, >= 10 — unmeasured accounts count as not mature and
-- WERE pinned). We reuse that identical CTE so the flag marks precisely the rows 0026 stage-pinned.
-- A row sitting at 3 that 0026 would NOT have pinned (a mature account an operator holds at 3) is
-- left flag 0 and so is never graduated. The threshold 10 is written as 0026 wrote it, so the two
-- files pin and flag the same rows for the same database.
--
-- FAILS CLOSED like 0026: with no karma observations the mature set is empty, so every account at
-- 3 is treated as a stage pin (flag 1) — reclassify may later graduate it once it proves out, which
-- is the safe direction (a stuck-at-3 account under-sends; it never over-sends).

ALTER TABLE accounts
  ADD COLUMN ceiling_pinned_by_stage INTEGER NOT NULL DEFAULT 0
  CHECK (ceiling_pinned_by_stage IN (0, 1));

-- The proven set, computed exactly as 0026 computes it (highest id, not ts; karma >= 10).
CREATE TEMP TABLE _s4_mature AS
  SELECT account FROM (
    SELECT account,
           CAST(value AS INTEGER) AS karma,
           row_number() OVER (PARTITION BY account ORDER BY id DESC) AS rn
      FROM observations
     WHERE account IS NOT NULL AND kind = 'karma' AND value IS NOT NULL
  )
  WHERE rn = 1 AND karma >= 10;

-- Flag precisely the rows 0026 stage-pinned: currently at 3 AND not in the mature set.
UPDATE accounts
   SET ceiling_pinned_by_stage = 1
 WHERE daily_ceiling = 3 AND handle NOT IN (SELECT account FROM _s4_mature);

DROP TABLE _s4_mature;
