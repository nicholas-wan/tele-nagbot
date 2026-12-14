// Voucher links (14 Dec 2026): the household's RedeemSG links (CDC Vouchers,
// SG60 Vouchers, whatever tranche comes next), their balances, and the links
// themselves when someone is at the till.
//
// A link is a bearer secret: anyone holding it can show the QR code and spend
// the vouchers. So the id is stored encrypted (VOUCHER_KEY), the raw update
// that carried it is redacted before the inbox stores it (updates.js), it is
// never logged, never put in message text (only in URL buttons and the Mini
// App's Open), and never sent anywhere but privately. The address RedeemSG
// returns with every link is dropped on arrival.
//
// RedeemSG's voucher page reads one public JSON endpoint per link; this is
// the same call. Balances are each category's unused vouchers: "heartland"
// (CDC vouchers, any participating shop or hawker) and "supermarket".

import { esc, okButton } from './tg.js';
import { localParts } from './time.js';
import { miniAppLink } from './miniapp-link.js';

export const VOUCHER_HOST = 'voucher.redeem.gov.sg';
const API = 'https://api-cdc.redeem.gov.sg/v1/public/vouchers/groups/';
const ID_RE = /^[A-Za-z0-9]{20,40}$/;
const DAY = 86400000;

// A household keeps at most this many links on the list (spent ones count
// until removed).
export const MAX_LINKS = 12;
// Balances older than this are fetched again when someone looks.
export const FRESH_MS = 10 * 60 * 1000;
// Even a forced refresh (🔄, /vouchers refresh, the Mini App) leaves a link
// alone this long after it was last asked about: RedeemSG's endpoint is
// undocumented, and five taps on the pin once made ten calls. Shorter after a
// failure, so Retry means something.
export const FORCE_FLOOR_MS = 60 * 1000;
export const FAILED_FLOOR_MS = 15 * 1000;
// Links taken from one message; the rest are named in the reply.
export const MAX_PER_MESSAGE = 3;
// A link with nothing left to do (all spent, or expired) leaves the list by
// itself this long after: it stayed struck through on the pin for good.
export const SETTLED_KEEP_MS = 30 * 86400000;
// Messages carrying link buttons are tidied away quickly.
export const LINK_MESSAGE_TTL_MS = 15 * 60 * 1000;
// Expiry reminders: days before the last day, while money is left. Monthly
// from three months out (asked for 14 Dec 2026), then closer together, and
// once more on the last day itself.
export const NUDGE_DAYS = [90, 60, 30, 14, 7, 1, 0];
export const REDACTED = '[link removed]';

// ---------------------------------------------------------------------------
// Finding links in text

// The id after the host, however the link was pasted (with or without
// https://, any query string), or carried inside another URL with its slash
// percent-encoded (a redirect link: "…?q=https%3A%2F%2Fvoucher…%2F<id>").
const SLASH = '(?:\\/|%(?:25)*2F)';
const LINK_IN_TEXT = new RegExp(
  `(?:https?:\\/\\/)?voucher\\.redeem\\.gov\\.sg${SLASH}([A-Za-z0-9]{20,40})(?![A-Za-z0-9])`, 'gi');

// Every voucher id in a message: in its text or caption, and in a text_link
// entity, whose URL is not part of the text at all.
export function voucherIds(msg) {
  if (!msg) return [];
  const ids = new Set();
  for (const text of [msg.text, msg.caption]) {
    for (const m of String(text || '').matchAll(LINK_IN_TEXT)) ids.add(m[1]);
  }
  for (const e of [...(msg.entities || []), ...(msg.caption_entities || [])]) {
    if (e && e.type === 'text_link' && e.url) {
      for (const m of String(e.url).matchAll(LINK_IN_TEXT)) ids.add(m[1]);
    }
  }
  return [...ids];
}

export const hasVoucherLink = (msg) => voucherIds(msg).length > 0;

// Any voucher link anywhere in a value, replaced: what the inbox stores of an
// update. Strings are matched loosely (any id length), so a truncated or
// odd-looking link is removed too.
const LOOSE = new RegExp(`voucher\\.redeem\\.gov\\.sg${SLASH}[A-Za-z0-9]+`, 'gi');
export function redactVoucherLinks(value) {
  // replace(), not test(): a /g regex's test() carries lastIndex between calls.
  if (typeof value === 'string') return value.replace(LOOSE, `${VOUCHER_HOST}/${REDACTED}`);
  if (Array.isArray(value)) return value.map(redactVoucherLinks);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = redactVoucherLinks(v);
    return out;
  }
  return value;
}

// Whether a stored update had a link taken out (a replay cannot add it).
export function wasRedacted(msg) {
  return Boolean(msg) && [msg.text, msg.caption,
    ...(msg.entities || []).map((e) => e?.url), ...(msg.caption_entities || []).map((e) => e?.url),
  ].some((t) => String(t || '').includes(`${VOUCHER_HOST}/${REDACTED}`));
}

// A link's page on RedeemSG. With a kind, the page opens straight on that
// kind's vouchers, ready to pick and show the QR code: RedeemSG routes
// /<id>/heartland and /<id>/supermarket (its "/:groupId/:voucherType", read
// from the page's own script, 14 Dec 2026). A kind the link does not have
// falls back to the link's front page there.
export const KINDS = ['heartland', 'supermarket'];
export const voucherUrl = (id, kind = null) => `https://${VOUCHER_HOST}/${id}${KINDS.includes(kind) ? `/${kind}` : ''}`;

// ---------------------------------------------------------------------------
// Encryption at rest. VOUCHER_KEY is any long random string (a Worker
// secret). AES-GCM keeps the id; an HMAC of it finds a duplicate without
// decrypting every row. Without the key the feature refuses to run.

const keyCache = new Map();
async function keysFor(env) {
  const secret = env && env.VOUCHER_KEY ? String(env.VOUCHER_KEY) : '';
  if (secret.length < 16) return null;
  if (keyCache.has(secret)) return keyCache.get(secret);
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), 'HKDF', false, ['deriveKey']);
  const derive = (info, algorithm, usages) => crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: new TextEncoder().encode(info) },
    base, algorithm, false, usages);
  const keys = {
    aes: await derive('nagbot-vouchers-aes', { name: 'AES-GCM', length: 256 }, ['encrypt', 'decrypt']),
    mac: await derive('nagbot-vouchers-hmac', { name: 'HMAC', hash: 'SHA-256', length: 256 }, ['sign']),
  };
  keyCache.set(secret, keys);
  return keys;
}

export const vouchersReady = (env) => Boolean(env && env.VOUCHER_KEY && String(env.VOUCHER_KEY).length >= 16);

const toB64 = (bytes) => btoa(String.fromCharCode(...bytes));
const fromB64 = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

// The household's chat id is the associated data: a ciphertext copied into
// another household's row does not decrypt there.
const boundTo = (chatId) => new TextEncoder().encode(`chat:${chatId}`);

export async function encryptId(env, id, chatId) {
  const keys = await keysFor(env);
  if (!keys) throw new Error('VOUCHER_KEY is not set');
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: boundTo(chatId) },
    keys.aes, new TextEncoder().encode(id)));
  const out = new Uint8Array(iv.length + sealed.length);
  out.set(iv);
  out.set(sealed, iv.length);
  return toB64(out);
}

export async function decryptId(env, sealed, chatId) {
  const keys = await keysFor(env);
  if (!keys) throw new Error('VOUCHER_KEY is not set');
  const bytes = fromB64(sealed);
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.slice(0, 12), additionalData: boundTo(chatId) },
    keys.aes, bytes.slice(12));
  return new TextDecoder().decode(plain);
}

export async function hashId(env, id) {
  const keys = await keysFor(env);
  if (!keys) throw new Error('VOUCHER_KEY is not set');
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', keys.mac, new TextEncoder().encode(id)));
  return [...mac].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// ---------------------------------------------------------------------------
// RedeemSG

// Only what the bot needs: names, dates and amounts. The household address
// and the vouchers' own ids are never kept.
export function summarise(data) {
  const campaign = data && data.campaign;
  const vouchers = data && data.data && data.data.vouchers;
  if (!campaign || !Array.isArray(vouchers) || !vouchers.length) return null;
  const pot = () => ({ left: 0, total: 0, denoms: {} });
  const pots = { heartland: pot(), supermarket: pot() };
  let lastUsedAt = null;
  for (const v of vouchers) {
    // A false zero would stop every subsequent refresh and expiry reminder.
    if (!KINDS.includes(v?.type) || !['unused', 'redeemed'].includes(v.state)) return null;
    if (!['number', 'string'].includes(typeof v.voucher_value)) return null;
    const raw = Number(v.voucher_value) * 100;
    const cents = Math.round(raw);
    if (!Number.isSafeInteger(cents) || cents <= 0 || Math.abs(raw - cents) > 1e-6) return null;
    const p = pots[v.type];
    p.total += cents;
    if (v.state === 'unused') {
      p.left += cents;
      p.denoms[cents] = (p.denoms[cents] || 0) + 1;
    }
    const used = Date.parse(v.last_redeemed_timestamp || '');
    if (Number.isFinite(used) && (lastUsedAt == null || used > lastUsedAt)) lastUsedAt = used;
  }
  const end = Date.parse(campaign.validity_end || '');
  const start = Date.parse(campaign.validity_start || '');
  if (campaign.validity_end != null && !Number.isFinite(end)) return null;
  const prefix = campaign.features && campaign.features.categoryPrefix;
  return {
    campaignName: String(campaign.name || 'Vouchers').slice(0, 80),
    prefix: prefix ? String(prefix).slice(0, 12) : null,
    validStart: Number.isFinite(start) ? start : null,
    validEnd: Number.isFinite(end) ? end : null,
    heartlandLeft: pots.heartland.left, heartlandTotal: pots.heartland.total,
    supermarketLeft: pots.supermarket.left, supermarketTotal: pots.supermarket.total,
    denoms: { heartland: pots.heartland.denoms, supermarket: pots.supermarket.denoms },
    lastUsedAt,
  };
}

// Redemptions, newest first: vouchers used together (same moment, shop and
// kind) are one line.
export function redemptions(data, limit = 40) {
  const vouchers = (data && data.data && data.data.vouchers) || [];
  const groups = new Map();
  for (const v of vouchers) {
    if (!v || v.state !== 'redeemed') continue;
    const at = Date.parse(v.last_redeemed_timestamp || '');
    if (!Number.isFinite(at)) continue;
    const kind = v.type === 'supermarket' ? 'supermarket' : 'heartland';
    const merchant = String(v.merchant_name || '').slice(0, 60) || null;
    const key = `${Math.floor(at / 60000)}|${merchant}|${kind}`;
    const g = groups.get(key) || { at, merchant, kind, cents: 0, count: 0 };
    g.cents += Math.round(Number(v.voucher_value) * 100) || 0;
    g.count += 1;
    groups.set(key, g);
  }
  return [...groups.values()].sort((a, b) => b.at - a.at).slice(0, limit);
}

// One link's vouchers from RedeemSG. Never throws, never logs the id: errors
// come back as { error: 'gone' | 'unreachable' | 'unreadable' }.
export async function fetchGroup(id, { timeoutMs = 5000 } = {}) {
  if (!ID_RE.test(String(id))) return { error: 'gone' };
  let res;
  try {
    res = await fetch(API + id, {
      headers: { Accept: 'application/json' },
      cache: 'no-store',
      // Workers supports manual redirects. Treat any 3xx as a failed check below.
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    console.log(`RedeemSG fetch failed: ${e && e.name}`);
    return { error: 'unreachable' };
  }
  if (res.status === 404) return { error: 'gone' };
  if (!res.ok) {
    console.log(`RedeemSG answered ${res.status}`);
    return { error: 'unreachable' };
  }
  let data;
  try {
    data = await res.json();
  } catch {
    console.log('RedeemSG sent something other than JSON');
    return { error: 'unreachable' };
  }
  const summary = summarise(data);
  if (!summary) return { error: 'unreadable' };
  return { summary, data };
}

// ---------------------------------------------------------------------------
// The table

const SNAPSHOT_COLUMNS = `campaign_name = ?, campaign_prefix = ?, valid_start = ?, valid_end = ?,
  heartland_left = ?, heartland_total = ?, supermarket_left = ?, supermarket_total = ?,
  denoms = ?, last_used_at = ?, checked_at = ?, balance_at = ?, check_error = NULL`;
// checked_at is when RedeemSG was last asked; balance_at when it last
// answered, which is how old the balances really are.
const snapshotValues = (s, now) => [s.campaignName, s.prefix, s.validStart, s.validEnd,
  s.heartlandLeft, s.heartlandTotal, s.supermarketLeft, s.supermarketTotal,
  JSON.stringify(s.denoms), s.lastUsedAt, now, now];

export const activeLinksStatement = (env, chatId) => env.DB.prepare(
  'SELECT * FROM voucher_links WHERE chat_id = ? AND removed_at IS NULL ORDER BY id'
).bind(chatId);

export async function listLinks(env, chatId) {
  const { results } = await activeLinksStatement(env, chatId).all();
  return results || [];
}

export async function linkById(env, chatId, id) {
  return env.DB.prepare('SELECT * FROM voucher_links WHERE id = ? AND chat_id = ? AND removed_at IS NULL')
    .bind(Number(id), chatId).first();
}

const ownerOf = (from) => String((from && (from.first_name || from.username)) || 'someone').slice(0, 40);

// Check capacity in the write itself, including restores and simultaneous adds.
const HAS_ROOM = '(SELECT COUNT(*) FROM voucher_links WHERE chat_id = ? AND removed_at IS NULL) < ?';
const fullList = () => ({ ok: false, message: `That’s ${MAX_LINKS} links already. Remove a spent one first (/vouchers remove).` });

// Adds a link for the household. Answers { ok, row, status } where status is
// 'added' | 'restored' | 'already', or { ok: false, message }.
export async function addLink(env, chatId, from, id, now = Date.now()) {
  if (!vouchersReady(env)) return { ok: false, message: 'Voucher tracking isn’t switched on yet (VOUCHER_KEY is missing).' };
  if (!ID_RE.test(String(id))) return { ok: false, message: 'That doesn’t look like a voucher link.' };
  const hash = await hashId(env, id);
  const existing = await env.DB.prepare('SELECT * FROM voucher_links WHERE chat_id = ? AND id_hash = ?')
    .bind(chatId, hash).first();
  if (existing && existing.removed_at == null) return { ok: true, status: 'already', row: existing };
  const room = await env.DB.prepare(`SELECT ${HAS_ROOM} AS available`).bind(chatId, MAX_LINKS).first();
  if (!room.available) return fullList();
  const got = await fetchGroup(id);
  if (got.error === 'gone') return { ok: false, message: 'RedeemSG doesn’t know that link. Check it and send it again.' };
  if (got.error) return { ok: false, message: 'Couldn’t reach RedeemSG just now. Send the link again in a minute.' };
  const s = got.summary;
  const sealed = await encryptId(env, id, chatId);
  const res = await env.DB.prepare(
    `INSERT INTO voucher_links (chat_id, id_hash, id_enc, added_by, owner_name, added_at,
       campaign_name, campaign_prefix, valid_start, valid_end, heartland_left, heartland_total,
       supermarket_left, supermarket_total, denoms, last_used_at, checked_at, balance_at)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${HAS_ROOM}
     ON CONFLICT (chat_id, id_hash) DO UPDATE SET
       removed_at = NULL, added_by = excluded.added_by, owner_name = excluded.owner_name,
       id_enc = excluded.id_enc, added_at = excluded.added_at, nudged_days = NULL,
       ${SNAPSHOT_COLUMNS} WHERE removed_at IS NOT NULL
     RETURNING *`
  ).bind(chatId, hash, sealed, from && from.id || null, ownerOf(from), now, ...snapshotValues(s, now),
    chatId, MAX_LINKS, ...snapshotValues(s, now)).first();
  if (res) return { ok: true, status: existing ? 'restored' : 'added', row: res };
  const row = await env.DB.prepare('SELECT * FROM voucher_links WHERE chat_id = ? AND id_hash = ? AND removed_at IS NULL')
    .bind(chatId, hash).first();
  return row ? { ok: true, status: 'already', row } : fullList();
}

// A link that can no longer change: everything spent, or past its last day.
export const isSettled = (row, now = Date.now()) =>
  (row.heartland_left || 0) + (row.supermarket_left || 0) === 0
  || (row.valid_end != null && now > row.valid_end);

// Fetches again whatever is older than maxAgeMs (all live links with
// force, bar the ones asked about a moment ago: FORCE_FLOOR_MS), in parallel.
// `retryErrors` also takes every link whose last check failed, whenever that
// was (the 9am reminder's window). Settled links are never fetched again.
// Answers the rows as they now stand.
export async function refreshLinks(env, chatId, { maxAgeMs = FRESH_MS, force = false, retryErrors = false, now = Date.now(), rows = null } = {}) {
  rows = rows || await listLinks(env, chatId);
  if (!vouchersReady(env)) return rows;
  const due = (r) => {
    if (isSettled(r, now)) return false;
    if (r.checked_at == null || (retryErrors && r.check_error)) return true;
    const age = now - r.checked_at;
    return force ? age >= (r.check_error ? FAILED_FLOOR_MS : FORCE_FLOOR_MS) : age > maxAgeMs;
  };
  const stale = rows.filter(due);
  if (!stale.length) return rows;
  const writes = await Promise.all(stale.map(async (row) => {
    const id = await decryptId(env, row.id_enc, row.chat_id).catch(() => null);
    if (!id) console.log(`voucher link ${row.id} could not be decrypted (VOUCHER_KEY changed?)`);
    const got = id ? await fetchGroup(id) : { error: 'key' };
    // A slow response must never undo a later check or revive a removed link.
    const guard = 'WHERE id = ? AND chat_id = ? AND removed_at IS NULL AND (checked_at IS NULL OR checked_at < ?)';
    return got.error
      ? env.DB.prepare(`UPDATE voucher_links SET check_error = ?, checked_at = ? ${guard}`)
        .bind(got.error, now, row.id, chatId, now)
      : env.DB.prepare(`UPDATE voucher_links SET ${SNAPSHOT_COLUMNS} ${guard}`)
        .bind(...snapshotValues(got.summary, now), row.id, chatId, now);
  }));
  // Commit and read the current list in one trip, including concurrent removals.
  const results = await env.DB.batch([...writes, activeLinksStatement(env, chatId)]);
  return results.at(-1).results || [];
}

// Removed links stay a day for Undo, then the encrypted id is gone for good.
export async function removeLink(env, chatId, id, now = Date.now()) {
  const res = await env.DB.prepare(
    'UPDATE voucher_links SET removed_at = ? WHERE id = ? AND chat_id = ? AND removed_at IS NULL'
  ).bind(now, Number(id), chatId).run();
  return res.meta.changes > 0;
}

export async function restoreLink(env, chatId, id, now = Date.now()) {
  const res = await env.DB.prepare(
    `UPDATE voucher_links SET removed_at = NULL WHERE id = ? AND chat_id = ? AND removed_at > ? AND ${HAS_ROOM}`
  ).bind(Number(id), chatId, now - DAY, chatId, MAX_LINKS).run();
  return res.meta.changes > 0;
}

// A name for a link, in place of whoever pasted it ("Yx", "Mum's"): the
// adder's first name says nothing when one person adds everyone's links.
// An empty name goes back to the adder's.
export const LABEL_MAX = 24;
// It is drawn on the public pin, so a link typed as a name is taken out.
export const cleanLabel = (text) => redactVoucherLinks(String(text || '')).replace(/\s+/g, ' ').trim().slice(0, LABEL_MAX);
export async function labelLink(env, chatId, id, label) {
  const res = await env.DB.prepare(
    'UPDATE voucher_links SET label = ? WHERE id = ? AND chat_id = ? AND removed_at IS NULL'
  ).bind(cleanLabel(label) || null, Number(id), chatId).run();
  return res.meta.changes > 0;
}

// Links with nothing left to do for SETTLED_KEEP_MS: expired that long ago,
// or all spent and last used that long ago. Removed like any other (a day
// for Undo by adding it again, then purged).
export async function retireSettled(env, chatId, now = Date.now()) {
  const cutoff = now - SETTLED_KEEP_MS;
  const res = await env.DB.prepare(
    `UPDATE voucher_links SET removed_at = ? WHERE chat_id = ? AND removed_at IS NULL AND (
       (valid_end IS NOT NULL AND valid_end < ?)
       OR (heartland_left + supermarket_left = 0 AND COALESCE(last_used_at, balance_at, checked_at, added_at) < ?))`
  ).bind(now, chatId, cutoff, cutoff).run();
  return res.meta.changes;
}

export function purgeStatement(env, now = Date.now()) {
  return env.DB.prepare('DELETE FROM voucher_links WHERE removed_at IS NOT NULL AND removed_at < ?').bind(now - DAY);
}

// The decrypted link of a row (of one kind's vouchers, with `kind`), or null.
export async function linkUrl(env, row, kind = null) {
  try {
    return voucherUrl(await decryptId(env, row.id_enc, row.chat_id), kind);
  } catch {
    return null;
  }
}

// A link's front page and each kind's own page, or null.
export async function linkUrls(env, row) {
  try {
    const id = await decryptId(env, row.id_enc, row.chat_id);
    return { home: voucherUrl(id), heartland: voucherUrl(id, 'heartland'), supermarket: voucherUrl(id, 'supermarket') };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// The board: what the chat and the Mini App both draw.

const MONTHS = {
  january: 'Jan', february: 'Feb', march: 'Mar', april: 'Apr', may: 'May', june: 'Jun',
  july: 'Jul', august: 'Aug', september: 'Sep', october: 'Oct', november: 'Nov', december: 'Dec',
};
// "CDC Vouchers 2026 (January)" → "CDC Jan 2026"; "SG60 Vouchers (Adults)" →
// "SG60 Adults".
export function shortName(name) {
  const text = String(name || 'Vouchers');
  const m = text.match(/^(.+?)\s+Vouchers?\b\s*(\d{4})?\s*(?:\(([^)]*)\))?/i);
  if (!m) return text.slice(0, 24);
  const [, brand, year, tag] = m;
  const label = tag ? MONTHS[tag.trim().toLowerCase()] || tag.trim() : '';
  return [brand.trim(), label, year].filter(Boolean).join(' ').slice(0, 28);
}

export const dollars = (cents) => {
  const c = Math.max(0, Math.round(Number(cents) || 0));
  return `$${(c / 100).toLocaleString('en-SG', c % 100 ? { minimumFractionDigits: 2, maximumFractionDigits: 2 } : {})}`;
};

// Calendar days from today to the last day, in the household's timezone.
export function daysLeft(validEnd, now, tz) {
  if (validEnd == null) return null;
  const day = (ms) => { const p = localParts(ms, tz); return Date.UTC(p.y, p.mo - 1, p.d) / DAY; };
  return day(validEnd) - day(now);
}

export function fmtDay(ms, tz, { year = false } = {}) {
  return new Intl.DateTimeFormat('en-SG', {
    timeZone: tz, day: 'numeric', month: 'short', ...(year ? { year: 'numeric' } : {}),
  }).format(new Date(ms));
}

const parseDenoms = (text) => { try { return JSON.parse(text || '{}') || {}; } catch { return {}; } };
// { "200": 6, "500": 8 } → [{ cents: 200, count: 6 }, …], smallest first.
const denomList = (map) => Object.entries(map || {}).map(([cents, count]) => ({ cents: Number(cents), count }))
  .filter((d) => d.cents > 0 && d.count > 0).sort((a, b) => a.cents - b.cents);

export const ENDING_DAYS = 30;

export function voucherBoard(rows, now, tz) {
  const items = rows.map((r) => {
    const denoms = parseDenoms(r.denoms);
    const heartland = { left: r.heartland_left || 0, total: r.heartland_total || 0, denoms: denomList(denoms.heartland) };
    const supermarket = { left: r.supermarket_left || 0, total: r.supermarket_total || 0, denoms: denomList(denoms.supermarket) };
    const left = heartland.left + supermarket.left;
    const total = heartland.total + supermarket.total;
    const expired = r.valid_end != null && now > r.valid_end;
    const days = expired ? null : daysLeft(r.valid_end, now, tz);
    const state = expired ? 'expired' : left === 0 ? 'spent' : days != null && days <= ENDING_DAYS ? 'ending' : 'live';
    return {
      id: r.id, name: r.campaign_name || 'Vouchers', short: shortName(r.campaign_name),
      // A given name wins over the adder's, and is always shown.
      owner: r.label || r.owner_name || null, label: r.label || null,
      art: String(r.campaign_prefix || '').toUpperCase() === 'SG60' ? 'sg60' : 'cdc',
      perPerson: String(r.campaign_prefix || '').toUpperCase() === 'SG60',
      heartland, supermarket, left, total, validEnd: r.valid_end, daysLeft: days, state,
      checkedAt: r.checked_at, error: r.check_error || null, lastUsedAt: r.last_used_at || null,
      // How old the balances are: the last answer, not the last (failed) ask.
      balanceAt: r.balance_at != null ? r.balance_at : (r.check_error ? null : r.checked_at),
    };
  });
  // The owner is worth naming when the same campaign is on the list twice, or
  // the campaign is per person (SG60 is one per adult).
  const seen = new Map();
  for (const i of items) seen.set(i.name, (seen.get(i.name) || 0) + 1);
  for (const i of items) i.showOwner = Boolean(i.owner) && (Boolean(i.label) || i.perPerson || seen.get(i.name) > 1);
  const live = items.filter((i) => i.state === 'live' || i.state === 'ending')
    .sort((a, b) => (a.validEnd ?? Infinity) - (b.validEnd ?? Infinity) || b.left - a.left);
  const done = items.filter((i) => i.state === 'spent' || i.state === 'expired')
    .sort((a, b) => (b.lastUsedAt || b.validEnd || 0) - (a.lastUsedAt || a.validEnd || 0));
  const total = live.reduce((sum, i) => sum + i.left, 0);
  const soonest = live.find((i) => i.state === 'ending');
  const ending = soonest ? live.filter((i) => i.state === 'ending' && i.daysLeft === soonest.daysLeft) : [];
  // Settled links are never checked again, so only live ones say how fresh
  // the balances are.
  const checked = live.map((i) => i.balanceAt).filter(Boolean);
  return {
    total, live, done, ending: ending.length, endingDays: soonest ? soonest.daysLeft : null,
    oldestCheck: checked.length ? Math.min(...checked) : null,
    errors: live.filter((i) => i.error && i.error !== 'gone').length,
    gone: live.filter((i) => i.error === 'gone').length,
  };
}

// ---------------------------------------------------------------------------
// Chat rendering

function ago(ms, now) {
  if (ms == null) return 'not yet';
  const min = Math.round((now - ms) / 60000);
  if (min < 2) return 'just now';
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  if (h < 36) return `${h}h ago`;
  return `${Math.round(h / 24)} days ago`;
}

const daysText = (days) => (days === 0 ? 'last day today' : days === 1 ? '1 day left' : `${days} days left`);
const pot = (glyph, label, p) => (p.left > 0 ? `${glyph} ${label} <b>${dollars(p.left)}</b>` : `${glyph} <s>${label} $0</s>`);
const nameLine = (i) => `<b>${esc(i.name)}</b>${i.showOwner ? ` · ${esc(i.owner)}` : ''}`;

export function vouchersHtml(board, now, tz, { error = null } = {}) {
  const lines = [];
  if (!board.live.length && !board.done.length) {
    return '🎫 <b>No voucher links yet</b>\n\n'
      + 'DM me <code>/addcdc</code> and your link from RedeemSG '
      + '(the one in your CDC or SG60 Vouchers SMS) and I’ll keep track of what’s left.';
  }
  lines.push(`🎫 <b>Vouchers · ${dollars(board.total)} left</b>`);
  const failing = board.errors ? ' · couldn’t reach RedeemSG' : '';
  lines.push(`<i>Checked ${ago(board.oldestCheck, now)}${failing}</i>`);
  if (error) lines.push(`<i>${esc(error)}</i>`);
  for (const i of board.live) {
    lines.push('');
    lines.push(`${nameLine(i)} · ${dollars(i.left)}`);
    lines.push(`${pot('🎫', 'Heartland', i.heartland)} · ${pot('🛒', 'Supermarket', i.supermarket)}`);
    if (i.error === 'gone') lines.push('⚠️ This link no longer works on RedeemSG.');
    if (i.validEnd != null) {
      const when = `ends ${fmtDay(i.validEnd, tz)} · ${daysText(i.daysLeft)}`;
      lines.push(i.state === 'ending' ? `⏳ <b>${when.charAt(0).toUpperCase()}${when.slice(1)}</b>` : `<i>${when.charAt(0).toUpperCase()}${when.slice(1)}</i>`);
    }
  }
  if (board.done.length) {
    lines.push('');
    lines.push('<i>Used up</i>');
    for (const i of board.done) {
      const why = i.state === 'expired'
        ? `expired ${fmtDay(i.validEnd, tz, { year: true })}${i.left ? `, ${dollars(i.left)} unused` : ''}`
        : `all ${dollars(i.total)} spent`;
      lines.push(`<s>${esc(i.name)}</s>${i.showOwner ? ` · ${esc(i.owner)}` : ''} · ${why}`);
    }
  }
  return lines.join('\n');
}

// The balances' buttons: for each link with money on it, one per kind that
// has some left (🎫 heartland, 🛒 supermarket), each opening RedeemSG straight
// on that kind's vouchers, so the till is one tap from the QR code (asked
// for 14 Dec 2026; there was one button per link, and the kind was picked on
// RedeemSG's page). `/vouchers link` (links: 'all') keeps one button per
// link, spent and expired ones too, to the link's front page.
const KIND_GLYPH = { heartland: '🎫', supermarket: '🛒' };
// Two buttons share a row only while both labels are short enough to read.
const PAIR_MAX = 24;
export async function vouchersMarkup(env, chatId, board, rows, { links = 'live', dm = false } = {}) {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const listed = links === 'all' ? [...board.live, ...board.done] : board.live;
  const rowsOut = [];
  const plain = [];
  for (const i of listed) {
    const urls = await linkUrls(env, byId.get(i.id));
    if (!urls) continue;
    const owner = i.showOwner ? ` (${i.owner})` : '';
    const settled = i.state === 'spent' || i.state === 'expired';
    if (links === 'all' || settled) {
      const tag = i.state === 'spent' ? ' · spent' : i.state === 'expired' ? ' · expired' : ` · ${dollars(i.left)}`;
      plain.push({ text: `${settled ? '▫️' : '🎫'} ${i.short}${owner}${tag}`, url: urls.home });
      continue;
    }
    const pair = KINDS.filter((kind) => i[kind].left > 0)
      .map((kind) => ({ text: `${KIND_GLYPH[kind]} ${i.short}${owner} · ${dollars(i[kind].left)}`, url: urls[kind] }));
    if (pair.length === 2 && pair.some((b) => b.text.length > PAIR_MAX)) rowsOut.push([pair[0]], [pair[1]]);
    else if (pair.length) rowsOut.push(pair);
  }
  for (let k = 0; k < plain.length; k += 2) rowsOut.push(plain.slice(k, k + 2));
  const app = miniAppLink(env, chatId, 'v');
  const tools = [{ text: '🔄 Refresh', callback_data: links === 'all' ? 'vr:all' : 'vr' }];
  if (app) tools.push({ text: '🐾 Vouchers', url: app });
  rowsOut.push(tools);
  rowsOut.push([okButton()]);
  return { inline_keyboard: rowsOut };
}

// Where Telegram can fetch the artwork from: the Worker's own address, as the
// webhook last saw it. A link preview then puts the CDC ribbon above the
// balances. Null until the first webhook (and in cron).
let publicOrigin = null;
export function notePublicOrigin(url) {
  try {
    const u = new URL(url);
    if (u.protocol === 'https:') publicOrigin = u.origin;
  } catch { /* not a URL */ }
}
export function voucherPreview(board) {
  if (!publicOrigin) return null;
  const first = board.live[0];
  const art = first && first.art === 'sg60' ? 'sg60-vouchers' : 'cdc-voucher';
  return { url: `${publicOrigin}/app/brands/${art}.png?v=1`, prefer_large_media: true, show_above_text: true };
}

// The expiry reminder's line, for the group. No link: the group sees it.
// "in about 3 months" while it is still months away, days after that.
function untilText(days) {
  if (days >= 45) return `in about ${Math.round(days / 30)} months`;
  if (days >= 25) return 'in about a month';
  return `in ${days} days`;
}

function nudgeLine(item, tz) {
  const when = item.daysLeft === 0 ? 'today is the last day' : item.daysLeft === 1 ? 'ends tomorrow'
    : `ends ${untilText(item.daysLeft)} (${fmtDay(item.validEnd, tz)})`;
  const parts = [item.heartland.left ? `Heartland ${dollars(item.heartland.left)}` : null,
    item.supermarket.left ? `Supermarket ${dollars(item.supermarket.left)}` : null].filter(Boolean).join(' · ');
  // A balance RedeemSG would not confirm this morning is said to be old.
  const asOf = item.balanceAt ? fmtDay(item.balanceAt, tz) : 'my last check';
  const caveat = item.error === 'gone'
    ? `\n   ⚠️ RedeemSG no longer knows this link (balance as of ${asOf}). Add it again with /addcdc, or remove it.`
    : item.error ? `\n   <i>Balance as of ${asOf}: I couldn’t reach RedeemSG this morning.</i>` : '';
  return `<b>${esc(item.name)}</b>${item.showOwner ? ` · ${esc(item.owner)}` : ''}: `
    + `<b>${dollars(item.left)}</b> left (${parts}), ${when}.${caveat}`;
}

// One message for everything that is due this morning: links that end on the
// same day used to get a message each.
export function nudgeHtml(items, tz) {
  const list = [].concat(items);
  if (list.length === 1) return `⏳ ${nudgeLine(list[0], tz)}\n/vouchers has the link.`;
  return `⏳ <b>Vouchers ending soon</b>\n${list.map((i) => `• ${nudgeLine(i, tz)}`).join('\n')}\n/vouchers has the links.`;
}

// Which reminder is due for a link: the smallest threshold it has reached and
// not yet been told about. A link RedeemSG no longer knows is still reminded
// about, with a warning: going quiet was the worse answer.
export function nudgeDue(item, nudgedDays) {
  if (!(item.state === 'live' || item.state === 'ending') || item.left <= 0 || item.daysLeft == null) return null;
  const reached = NUDGE_DAYS.filter((d) => item.daysLeft <= d);
  if (!reached.length) return null;
  const stage = Math.min(...reached);
  return nudgedDays == null || stage < nudgedDays ? stage : null;
}

// Matching a typed name to a link: "/vouchers remove sg60", "jan 2026".
export function matchLinks(board, query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return [];
  const all = [...board.live, ...board.done];
  // Its number, as the "which one?" list gives it: the only way to tell two
  // links of the same campaign and name apart.
  const num = q.match(/^#?(\d+)$/);
  if (num) return all.filter((i) => i.id === Number(num[1]));
  return all.filter((i) => [i.name, i.short, i.owner, `${i.short} ${i.owner}`]
    .some((s) => String(s || '').toLowerCase().includes(q)));
}
