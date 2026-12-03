-- Reverses 0027_ceiling_pinned_by_stage.
--
-- The marker column is dropped. The daily_ceiling values it described are untouched: 0027 only
-- ADDED a column and set it, it never changed a ceiling, so removing the column restores the
-- pre-0027 schema exactly. SQLite 3.35+ (this engine is 3.53) supports ALTER TABLE DROP COLUMN,
-- and the column is referenced by nothing — no index, no trigger, no other CHECK — so the drop is
-- clean. After this, reclassifyStagedCeilings must not be the version that reads the column; the
-- behavioural revert is the code revert, the same contract 0026's down states.

ALTER TABLE accounts DROP COLUMN ceiling_pinned_by_stage;
