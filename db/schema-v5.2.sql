-- ============================================================
-- DP7 v5.2 — every deposit row counts
--
-- Problem: deposits_manual_day_uniq allowed ONE Add Data row per username per
-- day. Daily files now carry one row per deposit, so a customer with 5
-- deposits on a day kept only the first: a 13 lakh file showed ~4 lakh.
--
-- Fix: drop the index (it is no longer created by schema-v3 / v3.5).
-- Re-uploading the same file is still blocked, by the file hash in
-- deposits.batch (same protection Daily Upload already uses).
-- Safe to run repeatedly.
-- ============================================================

DROP INDEX IF EXISTS deposits_manual_day_uniq;

CREATE INDEX IF NOT EXISTS deposits_batch_idx ON deposits (batch) WHERE batch IS NOT NULL;
