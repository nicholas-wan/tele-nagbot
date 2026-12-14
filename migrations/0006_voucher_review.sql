-- Voucher links, after the review of 14 Dec 2026.
--
-- balance_at: when RedeemSG last answered for the link, which is how old its
-- balances are. checked_at is stamped on a failed ask too (so an outage is not
-- asked about on every look), and alone it made a days-old balance read as
-- "checked just now". Existing rows take their last check as the answer.
--
-- label: whose link it is ("Mum"), shown in place of the name of whoever
-- pasted it. Set with /vouchers name or in the Mini App.
--
-- Apply before deploying the Worker that reads them: every refresh writes
-- balance_at.
ALTER TABLE voucher_links ADD COLUMN balance_at INTEGER;
ALTER TABLE voucher_links ADD COLUMN label TEXT;
UPDATE voucher_links SET balance_at = checked_at WHERE balance_at IS NULL;
