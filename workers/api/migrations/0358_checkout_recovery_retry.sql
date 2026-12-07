-- Post-release fix for #1755: a recovery that was REFUSED because the machine was offline or its CLI too old (the inspect-only call, which cannot
-- mutate anything) must not use up the blocker's single automatic attempt. Such a record is now `unavailable`: it is kept as the receipt, re-checked
-- when the machine is back (offline) or after a growing delay (unsupported / unreachable), and then runs the one attempt it was always owed.
-- Every other state (preserved, refused-as-unsafe, changed, uncertain, failed, claimed) is final for that blocker and is never retried.
ALTER TABLE checkout_recoveries ADD COLUMN attempts INTEGER NOT NULL DEFAULT 1;
ALTER TABLE checkout_recoveries ADD COLUMN unavailable_kind TEXT;  -- offline | unsupported | unreachable, only while state = 'unavailable'
ALTER TABLE checkout_recoveries ADD COLUMN next_check_at INTEGER;  -- throttle for unsupported / unreachable; NULL for offline (checked for free on each drain)
ALTER TABLE checkout_recoveries ADD COLUMN earlier_reason TEXT;    -- the earlier unavailable receipt(s), kept after a later outcome replaces `reason`

-- Heal what the released code already wrote: its two provable pre-mutation refusals, by their exact released wording. Nothing else is touched.
UPDATE checkout_recoveries SET state = 'unavailable', unavailable_kind = 'unsupported', next_check_at = 0, earlier_reason = reason
 WHERE state = 'refused' AND backup_ref IS NULL AND reason LIKE 'the machine''s CLI is older than %';
UPDATE checkout_recoveries SET state = 'unavailable', unavailable_kind = 'offline', next_check_at = NULL, earlier_reason = reason
 WHERE state = 'refused' AND backup_ref IS NULL AND reason LIKE 'the machine that holds this checkout has no live runner connection%';
