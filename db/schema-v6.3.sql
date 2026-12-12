-- Blacklist (the "Fake" remark no longer deletes a customer) and Wrong Number fixes.
--
--   blacklisted_at / by / note   set when a caller gives the "Fake" remark
--   blacklist_prev_caller        who had the customer (kept for the record)
--   mobile_fixed_at              the admin corrected the mobile number; the
--                                "Wrong Number" mark is cleared from then on
--
-- A blacklisted customer is left out of customer_board, which every calling
-- list, split and report is built on. The Blacklist page reads the customers
-- table directly. Everything here is additive and safe to run again.

ALTER TABLE customers ADD COLUMN IF NOT EXISTS blacklisted_at TIMESTAMPTZ;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS blacklisted_by INTEGER REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS blacklist_note TEXT NOT NULL DEFAULT '';
ALTER TABLE customers ADD COLUMN IF NOT EXISTS blacklist_prev_caller INTEGER REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS mobile_fixed_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS customers_blacklisted_idx ON customers (blacklisted_at) WHERE blacklisted_at IS NOT NULL;

DROP VIEW IF EXISTS customer_board;

CREATE VIEW customer_board AS
SELECT
  c.id, c.username, c.mobile, c.reg_date, c.first_deposit, c.last_deposit,
  c.deposit_count, c.deposit_amount, c.status, c.vip_category,
  c.assigned_to, c.do_not_contact, c.reactivated_at, c.created_at,
  c.acquired_by, c.acquired_on,
  c.cadence_tier, c.next_touch_on, c.last_touched_at,
  c.created_by, c.reg_source,
  c.deposit_claimed_at, c.deposit_claimed_by,
  u.name AS caller_name,
  u.team AS caller_team,
  cr.name AS creator_name,
  COALESCE(CURRENT_DATE - c.last_deposit, 9999) AS days_inactive,
  COALESCE(CURRENT_DATE - c.last_touched_at, 9999) AS days_since_touch,
  COALESCE(CURRENT_DATE - COALESCE(c.reg_date, c.created_at::date), 9999) AS days_since_reg,
  (c.next_touch_on IS NULL OR c.next_touch_on <= CURRENT_DATE) AS touch_due,
  (c.status = 'no_deposit' AND c.deposit_claimed_at IS NULL) AS is_nodep,
  CASE
    WHEN c.do_not_contact THEN 'P0'
    WHEN c.status = 'no_deposit' AND c.deposit_claimed_at IS NULL THEN 'PD'
    WHEN c.status <> 'inactive' AND c.status <> 'new' THEN 'P4'
    WHEN c.status = 'inactive' AND c.vip_category <> 'normal' THEN 'P1'
    WHEN c.status = 'inactive' AND (CURRENT_DATE - c.last_deposit) <= 14 THEN 'P1'
    WHEN c.status = 'new' THEN 'P2'
    WHEN c.status = 'inactive' THEN 'P2'
    ELSE 'P3'
  END AS priority
FROM customers c
LEFT JOIN users u ON u.id = c.assigned_to
LEFT JOIN users cr ON cr.id = c.created_by
WHERE c.blacklisted_at IS NULL;
