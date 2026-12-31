-- Whether each address with a row in `names` is a Safe, an account its owners
-- share (docs/PLAN.md §4 Sync step 6).

-- How many owners the Safe has: 0 when the address is not a Safe, NULL before
-- the first check.
ALTER TABLE names ADD COLUMN safe_owners INTEGER;
-- How many of them must sign. NULL when the address is not a Safe.
ALTER TABLE names ADD COLUMN safe_threshold INTEGER;
