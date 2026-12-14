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
// Messages carrying link buttons are tidied away quickly.
export const LINK_MESSAGE_TTL_MS = 15 * 60 * 1000;
// Expiry reminders: days before the last day, while money is left. Monthly
// from three months out (asked for 14 Dec 2026), then closer together.
export const NUDGE_DAYS = [90, 60, 30, 14, 7, 1];
export const REDACTED = '[link removed]';

// ---------------------------------------------------------------------------
// Finding links in text

// The id after the host, however the link was pasted (with or without
// https://, any query string).
const LINK_IN_TEXT = /(?:https?:\/\/)?voucher\.redeem\.gov\.sg\/([A-Za-z0-9]{20,40})(?![A-Za-z0-9])\S*/gi;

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
const LOOSE = /voucher\.redeem\.gov\.sg\/[A-Za-z0-9]+/gi;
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
  return Boolean(msg) && [msg.text, msg.caption].some((t) => String(t || '').includes(`${VOUCHER_HOST}/${REDACTED}`));
}

export const voucherUrl = (id) => `https://${VOUCHER_HOST}/${id}`;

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
  if (!campaign || !Array.isArray(vouchers)) return null;
  const pot = () => ({ left: 0, total: 0, denoms: {} });
  const pots = { heartland: pot(), supermarket: pot() };
  let lastUsedAt = null;
  for (const v of vouchers) {
    const cents = Math.round(Number(v && v.voucher_value) * 100);
    if (!Number.isFinite(cents) || cents <= 0) continue;
    const p = v.type === 'supermarket' ? pots.supermarket : pots.heartland;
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
  denoms = ?, last_used_at = ?, checked_at = ?, check_error = NULL`;
const snapshotValues = (s, now) => [s.campaignName, s.prefix, s.validStart, s.validEnd,
  s.heartlandLeft, s.heartlandTotal, s.supermarketLeft, s.supermarketTotal,
  JSON.stringify(s.denoms), s.lastUsedAt, now];

export async function listLinks(env, chatId) {
  const { results } = await env.DB.prepare(
    'SELECT * FROM voucher_links WHERE chat_id = ? AND removed_at IS NULL ORDER BY id'
  ).bind(chatId).all();
  return results || [];
}

export async function linkById(env, chatId, id) {
  return env.DB.prepare('SELECT * FROM voucher_links WHERE id = ? AND chat_id = ? AND removed_at IS NULL')
    .bind(Number(id), chatId).first();
}

const ownerOf = (from) => String((from && (from.first_name || from.username)) || 'someone').slice(0, 40);

// Adds a link for the household. Answers { ok, row, status } where status is
// 'added' | 'restored' | 'already', or { ok: false, message }.
export async function addLink(env, chatId, from, id, now = Date.now()) {
  if (!vouchersReady(env)) return { ok: false, message: 'Voucher tracking isn’t switched on yet (VOUCHER_KEY is missing).' };
  if (!ID_RE.test(String(id))) return { ok: false, message: 'That doesn’t look like a voucher link.' };
  const hash = await hashId(env, id);
  const existing = await env.DB.prepare('SELECT * FROM voucher_links WHERE chat_id = ? AND id_hash = ?')
    .bind(chatId, hash).first();
  if (existing && existing.removed_at == null) return { ok: true, status: 'already', row: existing };
  if (!existing) {
    const { count } = await env.DB.prepare(
      'SELECT COUNT(*) AS count FROM voucher_links WHERE chat_id = ? AND removed_at IS NULL'
    ).bind(chatId).first();
    if (count >= MAX_LINKS) {
      return { ok: false, message: `That’s ${MAX_LINKS} links already. Remove a spent one first (/vouchers remove).` };
    }
  }
  const got = await fetchGroup(id);
  if (got.error === 'gone') return { ok: false, message: 'RedeemSG doesn’t know that link. Check it and send it again.' };
  if (got.error) return { ok: false, message: 'Couldn’t reach RedeemSG just now. Send the link again in a minute.' };
  const s = got.summary;
  if (existing) {
    await env.DB.prepare(
      `UPDATE voucher_links SET removed_at = NULL, added_by = ?, owner_name = ?, added_at = ?, nudged_days = NULL,
       ${SNAPSHOT_COLUMNS} WHERE id = ?`
    ).bind(from && from.id || null, ownerOf(from), now, ...snapshotValues(s, now), existing.id).run();
    return { ok: true, status: 'restored', row: await linkById(env, chatId, existing.id) };
  }
  const sealed = await encryptId(env, id, chatId);
  const res = await env.DB.prepare(
    `INSERT INTO voucher_links (chat_id, id_hash, id_enc, added_by, owner_name, added_at,
       campaign_name, campaign_prefix, valid_start, valid_end, heartland_left, heartland_total,
       supermarket_left, supermarket_total, denoms, last_used_at, checked_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (chat_id, id_hash) DO NOTHING`
  ).bind(chatId, hash, sealed, from && from.id || null, ownerOf(from), now, ...snapshotValues(s, now).slice(0, 11)).run();
  if (!res.meta.changes) {
    const row = await env.DB.prepare('SELECT * FROM voucher_links WHERE chat_id = ? AND id_hash = ?').bind(chatId, hash).first();
    return { ok: true, status: 'already', row };
  }
  return { ok: true, status: 'added', row: await linkById(env, chatId, res.meta.last_row_id) };
}

// A link that can no longer change: everything spent, or past its last day.
export const isSettled = (row, now = Date.now()) =>
  (row.heartland_left || 0) + (row.supermarket_left || 0) === 0
  || (row.valid_end != null && now > row.valid_end);

// Fetches again whatever is older than maxAgeMs (all live links with
// force), in parallel. Settled links are never fetched again. Answers the
// rows as they now stand.
export async function refreshLinks(env, chatId, { maxAgeMs = FRESH_MS, force = false, now = Date.now(), rows = null } = {}) {
  rows = rows || await listLinks(env, chatId);
  if (!vouchersReady(env)) return rows;
  const stale = rows.filter((r) => !isSettled(r, now) && (force || r.checked_at == null || now - r.checked_at > maxAgeMs));
  if (!stale.length) return rows;
  await Promise.all(stale.map(async (row) => {
    let id;
    try {
      id = await decryptId(env, row.id_enc, row.chat_id);
    } catch {
      console.log(`voucher link ${row.id} could not be decrypted (VOUCHER_KEY changed?)`);
      row.check_error = 'key';
      return;
    }
    const got = await fetchGroup(id);
    if (got.error) {
      // Stamped as checked too, so a RedeemSG outage is not asked about on
      // every look; the error is shown beside the last good balance.
      row.check_error = got.error;
      row.checked_at = now;
      await env.DB.prepare('UPDATE voucher_links SET check_error = ?, checked_at = ? WHERE id = ?')
        .bind(got.error, now, row.id).run();
      return;
    }
    const values = snapshotValues(got.summary, now);
    await env.DB.prepare(`UPDATE voucher_links SET ${SNAPSHOT_COLUMNS} WHERE id = ?`).bind(...values, row.id).run();
    Object.assign(row, {
      campaign_name: got.summary.campaignName, campaign_prefix: got.summary.prefix,
      valid_start: got.summary.validStart, valid_end: got.summary.validEnd,
      heartland_left: got.summary.heartlandLeft, heartland_total: got.summary.heartlandTotal,
      supermarket_left: got.summary.supermarketLeft, supermarket_total: got.summary.supermarketTotal,
      denoms: JSON.stringify(got.summary.denoms), last_used_at: got.summary.lastUsedAt,
      checked_at: now, check_error: null,
    });
  }));
  return rows;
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
    'UPDATE voucher_links SET removed_at = NULL WHERE id = ? AND chat_id = ? AND removed_at > ?'
  ).bind(Number(id), chatId, now - DAY).run();
  return res.meta.changes > 0;
}

export function purgeStatement(env, now = Date.now()) {
  return env.DB.prepare('DELETE FROM voucher_links WHERE removed_at IS NOT NULL AND removed_at < ?').bind(now - DAY);
}

// The decrypted link of a row, or null.
export async function linkUrl(env, row) {
  try {
    return voucherUrl(await decryptId(env, row.id_enc, row.chat_id));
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
      id: r.id, name: r.campaign_name || 'Vouchers', short: shortName(r.campaign_name), owner: r.owner_name || null,
      art: String(r.campaign_prefix || '').toUpperCase() === 'SG60' ? 'sg60' : 'cdc',
      perPerson: String(r.campaign_prefix || '').toUpperCase() === 'SG60',
      heartland, supermarket, left, total, validEnd: r.valid_end, daysLeft: days, state,
      checkedAt: r.checked_at, error: r.check_error || null, lastUsedAt: r.last_used_at || null,
    };
  });
  // The owner is worth naming when the same campaign is on the list twice, or
  // the campaign is per person (SG60 is one per adult).
  const seen = new Map();
  for (const i of items) seen.set(i.name, (seen.get(i.name) || 0) + 1);
  for (const i of items) i.showOwner = Boolean(i.owner) && (i.perPerson || seen.get(i.name) > 1);
  const live = items.filter((i) => i.state === 'live' || i.state === 'ending')
    .sort((a, b) => (a.validEnd ?? Infinity) - (b.validEnd ?? Infinity) || b.left - a.left);
  const done = items.filter((i) => i.state === 'spent' || i.state === 'expired')
    .sort((a, b) => (b.lastUsedAt || b.validEnd || 0) - (a.lastUsedAt || a.validEnd || 0));
  const total = live.reduce((sum, i) => sum + i.left, 0);
  const soonest = live.find((i) => i.state === 'ending');
  const ending = soonest ? live.filter((i) => i.state === 'ending' && i.daysLeft === soonest.daysLeft) : [];
  // Settled links are never checked again, so only live ones say how fresh
  // the balances are.
  const checked = live.map((i) => i.checkedAt).filter(Boolean);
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
    lines.push(`${pot('🎫', 'CDC', i.heartland)} · ${pot('🛒', 'Supermarket', i.supermarket)}`);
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

// One button per link that still has money on it: the link opens RedeemSG's
// own page, which shows the QR code at the till.
export async function vouchersMarkup(env, chatId, board, rows, { links = 'live', dm = false } = {}) {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const listed = links === 'all' ? [...board.live, ...board.done] : board.live;
  const buttons = [];
  for (const i of listed) {
    const url = await linkUrl(env, byId.get(i.id));
    if (!url) continue;
    const tag = i.state === 'spent' ? ' · spent' : i.state === 'expired' ? ' · expired' : ` · ${dollars(i.left)}`;
    const owner = i.showOwner ? ` (${i.owner})` : '';
    buttons.push({ text: `${i.state === 'spent' || i.state === 'expired' ? '▫️' : '🎫'} ${i.short}${owner}${tag}`, url });
  }
  const rowsOut = [];
  for (let k = 0; k < buttons.length; k += 2) rowsOut.push(buttons.slice(k, k + 2));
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

export function nudgeHtml(item, tz) {
  const when = item.daysLeft === 0 ? 'today is the last day' : item.daysLeft === 1 ? 'ends tomorrow'
    : `ends ${untilText(item.daysLeft)} (${fmtDay(item.validEnd, tz)})`;
  const parts = [item.heartland.left ? `CDC ${dollars(item.heartland.left)}` : null,
    item.supermarket.left ? `Supermarket ${dollars(item.supermarket.left)}` : null].filter(Boolean).join(' · ');
  return `⏳ <b>${esc(item.name)}</b>${item.showOwner ? ` · ${esc(item.owner)}` : ''}: `
    + `<b>${dollars(item.left)}</b> left (${parts}), ${when}.\n/vouchers has the link.`;
}

// Which reminder is due for a link: the smallest threshold it has reached and
// not yet been told about.
export function nudgeDue(item, nudgedDays) {
  if (!(item.state === 'live' || item.state === 'ending') || item.left <= 0 || item.daysLeft == null
    || item.error === 'gone') return null;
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
  return all.filter((i) => [i.name, i.short, i.owner, `${i.short} ${i.owner}`]
    .some((s) => String(s || '').toLowerCase().includes(q)));
}
