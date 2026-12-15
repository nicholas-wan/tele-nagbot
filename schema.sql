CREATE TABLE IF NOT EXISTS reminders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id INTEGER NOT NULL,
  text TEXT NOT NULL,
  assignee_name TEXT,
  assignee_user_id INTEGER,
  display_num INTEGER,                  -- per-chat number shown to users (#1, #2, …)
  schedule_kind TEXT NOT NULL,          -- once | daily | weekly | monthly | interval
  schedule_detail TEXT NOT NULL,        -- JSON: {h, mi, days?, dom?}
  next_fire_at INTEGER,                 -- UTC ms; NULL once a one-off has fired
  nag_intervals TEXT NOT NULL,          -- JSON array of minutes, e.g. [15,30,60]
  paused INTEGER NOT NULL DEFAULT 0,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  scored INTEGER NOT NULL DEFAULT 1,     -- /chore = 1 (leaderboard points), /remind = 0
  parent_id INTEGER                     -- the chore this one sits under; doing that one resets this (nesting.js)
);

CREATE TABLE IF NOT EXISTS firings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  reminder_id INTEGER NOT NULL,
  chat_id INTEGER NOT NULL,
  reminder_text TEXT,                   -- snapshot; survives the reminder's deletion
  fired_at INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'nagging',  -- nagging | done | expired
  nag_count INTEGER NOT NULL DEFAULT 0,
  next_nag_at INTEGER,
  snoozes_used INTEGER NOT NULL DEFAULT 0,
  last_message_id INTEGER,
  last_sticker_id INTEGER,              -- the firing's sticker on screen: the first nag's, then once done its celebration (↩️ Not done deletes it)
  cat TEXT,                             -- which cat was on that sticker; re-nag lines match
  done_by TEXT,
  done_at INTEGER,
  nag_chat_id INTEGER,                  -- legacy DM routing; always NULL since nags moved in-group
  scored INTEGER NOT NULL DEFAULT 1,    -- snapshot of the reminder's scored flag at fire time
  -- An assigned chore nags ephemerally: the message sits in the group but only
  -- this user can see it. Both are needed for every later edit/delete, because
  -- editEphemeralMessageText requires the receiver alongside the message id.
  nag_user_id INTEGER,                  -- ephemeral recipient; NULL = a public nag
  last_message_ephemeral INTEGER NOT NULL DEFAULT 0,
  -- The time the household itself chose with a snooze or 📅 Tomorrow. The
  -- choice is in force only while next_nag_at still equals it: once the cron
  -- has moved next_nag_at on (a re-nag, a quiet-hours push) the choice has
  -- been honoured and spent. snoozes_used alone cannot say this — it is a cap
  -- that stays set long after the snooze it counted has elapsed.
  snoozed_until INTEGER,
  snoozed_by TEXT                       -- who chose it, so a redrawn 😴 card can say so
);

-- Pending /remind commands that lacked a time; resolved via inline buttons.
CREATE TABLE IF NOT EXISTS drafts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id INTEGER NOT NULL,
  text TEXT NOT NULL,
  assignee_name TEXT,
  assignee_user_id INTEGER,
  schedule_kind TEXT NOT NULL,
  schedule_detail TEXT NOT NULL,
  nag_intervals TEXT NOT NULL,
  wizard_msg_id INTEGER,                -- the time-picker popup message
  prompt_msg_id INTEGER,                -- the "reply with a time" force-reply prompt
  -- Ephemeral message ids live in their own sequence and need their own
  -- edit/delete methods, so each stored id records which kind it is.
  wizard_msg_ephemeral INTEGER NOT NULL DEFAULT 0,
  prompt_msg_ephemeral INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  ai_json TEXT,                         -- validated Workers-AI schedule suggestion, applied only on tap
  scored INTEGER NOT NULL DEFAULT 1,    -- carries the /chore vs /remind choice through the wizard
  source_msg_id INTEGER,                -- the public command the chore was typed in, kept until the confirmation's OK
  user_id INTEGER                       -- who opened the wizard; a bare typed time resolves only their own draft
);

CREATE TABLE IF NOT EXISTS settings (
  chat_id INTEGER PRIMARY KEY,
  tz TEXT NOT NULL DEFAULT 'Asia/Singapore',
  sticker_set TEXT,                     -- NULL = the bot's own Latte & Mocha pack
  last_digest TEXT,                     -- local Y-M-D of the last morning digest sent
  last_weekly TEXT,                     -- local Y-M-D of the last Sunday recap sent
  dashboard_msg_id INTEGER,             -- pinned "outstanding chores" message
  paused_until INTEGER,                 -- vacation mode: everything muted until this UTC ms
  quick_msg_id INTEGER,                 -- the quick log pad, under the board; not pinned since 30 Nov 2026 (0004_quick_taps.sql)
  voucher_msg_id INTEGER                -- pinned voucher balances (0005_voucher_links.sql)
);

-- The quick-log pad's buttons: jobs that are not scheduled chores. A tap logs
-- a done firing with reminder_id 0 (QUICK_TAP_ID), credited to the tapper.
CREATE TABLE IF NOT EXISTS quick_taps (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id INTEGER NOT NULL,
  text TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_quick_taps_chat_text ON quick_taps (chat_id, text COLLATE NOCASE);

-- Group members seen by the bot: the household roster, and who an assigned
-- (ephemeral) nag is addressed to. dm_ok is vestigial: nags no longer go to
-- DMs, and nothing writes or reads it.
CREATE TABLE IF NOT EXISTS members (
  chat_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  username TEXT,
  first_name TEXT,
  dm_ok INTEGER NOT NULL DEFAULT 0,
  last_seen INTEGER NOT NULL,
  PRIMARY KEY (chat_id, user_id)
);

-- Recently /delete-d reminders, kept for a day so Undo can restore them.
CREATE TABLE IF NOT EXISTS trash (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id INTEGER NOT NULL,
  payload TEXT NOT NULL,                -- JSON snapshot of the reminders row
  created_at INTEGER NOT NULL
);

-- Everything the bot sends is tidied away after a day (the pinned dashboard and
-- the quick log pad are the exceptions). Telegram cannot list a bot's own messages, so each one
-- is recorded at send time; the cron sweep deletes what is due and drops the
-- row whether Telegram still had the message or not.
CREATE TABLE IF NOT EXISTS sent_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id INTEGER NOT NULL,
  receiver_user_id INTEGER,             -- ephemeral deletes need the receiver too
  message_id INTEGER NOT NULL,          -- ephemeral_message_id when is_ephemeral
  is_ephemeral INTEGER NOT NULL DEFAULT 0,
  delete_after INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sent_messages_due ON sent_messages (delete_after);
CREATE INDEX IF NOT EXISTS idx_sent_messages_message ON sent_messages (chat_id, message_id);

-- Which cat appears in a given sticker (keyed by Telegram's stable file id).
CREATE TABLE IF NOT EXISTS sticker_tags (
  file_uid TEXT PRIMARY KEY,
  cat TEXT NOT NULL                     -- latte | mocha | both
);

CREATE INDEX IF NOT EXISTS idx_reminders_due ON reminders (next_fire_at) WHERE paused = 0;
CREATE INDEX IF NOT EXISTS idx_firings_nag ON firings (next_nag_at) WHERE state = 'nagging';
-- Stats, dashboard, digest, and recap all filter firings by chat + state.
CREATE INDEX IF NOT EXISTS idx_firings_chat ON firings (chat_id, state);
-- A chore's live firing, and the cron's expiry clause (0003_hot_path_indexes.sql).
CREATE INDEX IF NOT EXISTS idx_firings_reminder_state ON firings (reminder_id, state);
CREATE INDEX IF NOT EXISTS idx_firings_nagging_fired ON firings (fired_at) WHERE state = 'nagging';
CREATE UNIQUE INDEX IF NOT EXISTS idx_reminders_chat_number ON reminders (chat_id, display_num);

-- Durable delivery deduplication. Pending deliveries can be recovered by cron;
-- processing deliveries are never blindly replayed after partial mutations.
CREATE TABLE IF NOT EXISTS webhook_updates (
  update_id INTEGER PRIMARY KEY,
  payload TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending',
  received_at INTEGER NOT NULL,
  started_at INTEGER,
  finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_webhook_updates_state ON webhook_updates (state, received_at);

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
  checked_at INTEGER,                   -- when RedeemSG was last asked (a failed ask too)
  check_error TEXT,
  -- The smallest expiry-reminder threshold (90, 60, 30, 14, 7, 1 or 0 days)
  -- already posted.
  nudged_days INTEGER,
  balance_at INTEGER,                   -- when RedeemSG last answered: the balances' age (0006_voucher_review.sql)
  label TEXT,                           -- whose link it is, in place of the adder's name (0006_voucher_review.sql)
  UNIQUE (chat_id, id_hash)
);
