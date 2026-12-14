-- Voucher links (14 Dec 2026): the household's RedeemSG links and their last
-- known balances. The link's id is a bearer secret, so only its AES-GCM
-- ciphertext (id_enc) and an HMAC for spotting duplicates (id_hash) are kept,
-- both under the VOUCHER_KEY secret. Amounts are in cents. A removed link
-- stays a day for Undo, then the nightly prune deletes the row.
CREATE TABLE IF NOT EXISTS voucher_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id INTEGER NOT NULL,
  id_hash TEXT NOT NULL,
  id_enc TEXT NOT NULL,
  added_by INTEGER,
  owner_name TEXT,
  added_at INTEGER NOT NULL,
  removed_at INTEGER,
  campaign_name TEXT,
  campaign_prefix TEXT,
  valid_start INTEGER,
  valid_end INTEGER,
  heartland_left INTEGER NOT NULL DEFAULT 0,
  heartland_total INTEGER NOT NULL DEFAULT 0,
  supermarket_left INTEGER NOT NULL DEFAULT 0,
  supermarket_total INTEGER NOT NULL DEFAULT 0,
  denoms TEXT,
  last_used_at INTEGER,
  checked_at INTEGER,
  check_error TEXT,
  -- The smallest expiry-reminder threshold (90, 60, 30, 14, 7, 1 or 0 days)
  -- already posted.
  nudged_days INTEGER,
  UNIQUE (chat_id, id_hash)
);
-- The pinned voucher balances message, beside dashboard_msg_id and
-- quick_msg_id. Public, so it never carries a link.
ALTER TABLE settings ADD COLUMN voucher_msg_id INTEGER;
