// The chat side of voucher links (vouchers.js): /addcdc, /vouchers, a link
// pasted on its own, and their buttons. Works in two places:
//  - a DM with the bot, from someone on a household's roster: the safest
//    place for a link, since it never touches the group;
//  - the group, where the message carrying a link is deleted at once and
//    everything is answered ephemerally, never in public (privateOnly).

import { sendPrivate, sendMessage, deleteMessage, editRef, answerCallback, callbackRef,
         isPublicMessage, okButton, esc } from './tg.js';
import { getTz, chatMemberRole } from './household.js';
import { drawVoucherPin } from './voucher-pin.js';
import {
  voucherIds, wasRedacted, addLink, listLinks, refreshLinks, voucherBoard, vouchersHtml, vouchersMarkup,
  voucherPreview, removeLink, restoreLink, matchLinks, dollars, vouchersReady, LINK_MESSAGE_TTL_MS,
  labelLink, cleanLabel, MAX_PER_MESSAGE,
} from './vouchers.js';

export const VOUCHER_COMMANDS = new Set(['addcdc', 'vouchers', 'voucher', 'cdc']);

const NOT_PRIVATE = '🙈 I couldn’t answer you privately here, so I kept it to myself. DM me /vouchers instead.';
const NOT_READY = '🎫 Voucher tracking isn’t switched on yet.';
const USAGE = '🎫 Send <code>/addcdc</code> and your voucher link from RedeemSG, like\n'
  + '<code>/addcdc https://voucher.redeem.gov.sg/…</code>\n'
  + 'Best in a DM with me, so the link never shows in the group.';
const NOT_DELETED = '⚠️ <b>I couldn’t delete your message with the link.</b> Please delete it yourself: anyone with the link can spend the vouchers.';
const NOT_DELETED_DM = '<i>I couldn’t delete your message with the link. Delete it yourself if you’d rather it didn’t stay in this chat.</i>';
const RESEND = '🎫 That message had a voucher link I didn’t keep. Send it again, ideally in a DM with me.';

// Where an answer goes. `chatId` is always the household's group.
export function groupPlace(env, ctx) {
  return {
    chatId: ctx.chatId, dm: false, ctx,
    send: (html, markup, opts = {}) => sendPrivate(env, ctx, html, markup,
      { privateOnly: true, fallback: NOT_PRIVATE, ...opts }),
  };
}

export function dmPlace(env, dmChatId, householdId, ctx) {
  return {
    chatId: householdId, dm: true, dmChatId, ctx,
    send: (html, markup, opts = {}) => sendMessage(env, dmChatId, html, markup, opts),
  };
}

// The household a DM belongs to: the allowed group the sender is on the
// roster of, and that Telegram itself (asked afresh) says they are still in.
// A roster row alone is not enough here, as it is not for the Mini App's
// voucher routes: a missed leave would otherwise hand someone every link.
// Answers { household } or { refusal } (null: say nothing).
export async function dmHousehold(env, userId, allowed) {
  const { results } = await env.DB.prepare('SELECT chat_id FROM members WHERE user_id = ? ORDER BY last_seen DESC')
    .bind(userId).all();
  const row = (results || []).find((r) => allowed(r.chat_id));
  if (!row) return { refusal: null };
  const role = await chatMemberRole(env, row.chat_id, userId, { fresh: true });
  if (role === 'member') return { household: row.chat_id };
  if (role === 'none') return { refusal: null };
  return { refusal: '🎫 Telegram didn’t confirm you’re in the family group just now. Try again in a minute.' };
}

async function balanceView(env, place, { force = false, links = 'live', note = null } = {}) {
  const tz = await getTz(env, place.chatId);
  const rows = await refreshLinks(env, place.chatId, { force });
  const board = voucherBoard(rows, Date.now(), tz);
  let html = vouchersHtml(board, Date.now(), tz);
  if (links === 'all' && (board.live.length || board.done.length)) {
    html = '🎫 <b>Your voucher links</b>\nTap one to open RedeemSG and show the QR code at the till.';
  } else if (board.live.length) {
    html += '\n\n<i>🎫 and 🛒 open that kind’s vouchers on RedeemSG. /vouchers link has each link’s front page.</i>';
  }
  if (note) html = `${note}\n\n${html}`;
  const empty = !board.live.length && !board.done.length;
  const markup = empty ? { inline_keyboard: [[okButton()]] }
    : await vouchersMarkup(env, place.chatId, board, rows, { links, dm: place.dm });
  return { html, markup, preview: empty ? null : voucherPreview(board), rows };
}

// The private answer, and the group's pin drawn from the same balances.
async function show(env, place, options = {}) {
  const view = await balanceView(env, place, options);
  const sent = await place.send(view.html, view.markup, {
    ttl: LINK_MESSAGE_TTL_MS, preview: view.preview || { is_disabled: true },
  });
  await drawVoucherPin(env, place.chatId, { rows: view.rows });
  return sent;
}

// Deletes the message that carried a link, before anything else. Answers
// false when Telegram refused, so the reply can say so. In the group every
// voucher message goes (a command is tidied like any other); in a DM only one
// that held a link, which a bot may delete too: the link then stays nowhere
// but the bot's own buttons, and those are swept in 15 minutes.
async function dropLinkMessage(env, place, msg) {
  if (!isPublicMessage(msg)) return true;
  if (place.dm && !voucherIds(msg).length && !wasRedacted(msg)) return true;
  const res = await deleteMessage(env, msg.chat.id, msg.message_id);
  return Boolean(res && res.ok);
}

async function addFrom(env, place, msg) {
  // The link leaves the group before anything else, even when the feature
  // is off.
  const deleted = await dropLinkMessage(env, place, msg);
  if (!vouchersReady(env)) return place.send(deleted ? NOT_READY : `${NOT_READY}\n${NOT_DELETED}`);
  const found = voucherIds(msg);
  const ids = found.slice(0, MAX_PER_MESSAGE);
  if (!ids.length) return place.send(wasRedacted(msg) ? RESEND : USAGE);
  const lines = [];
  for (const id of ids) {
    const res = await addLink(env, place.chatId, msg.from, id);
    if (!res.ok) lines.push(`😿 ${esc(res.message)}`);
    else if (res.status === 'already') lines.push(`👌 Already tracking <b>${esc(res.row.campaign_name)}</b>.`);
    else {
      const left = (res.row.heartland_left || 0) + (res.row.supermarket_left || 0);
      lines.push(`✅ ${res.status === 'restored' ? 'Back on the list' : 'Added'}: <b>${esc(res.row.campaign_name)}</b> · ${dollars(left)} left.`);
    }
  }
  // The message is gone with every link it held, so the ones not taken are
  // said out loud rather than lost.
  const over = found.length - ids.length;
  if (over > 0) {
    lines.push(`✋ I take ${MAX_PER_MESSAGE} links at a time: ${over === 1 ? 'the last one wasn’t added' : `the last ${over} weren’t added`}. Send ${over === 1 ? 'it' : 'them'} again.`);
  }
  if (place.dm) {
    lines.push(deleted ? '<i>I deleted your message, so the link isn’t left in this chat.</i>' : NOT_DELETED_DM);
  } else {
    lines.push(deleted
      ? '<i>I deleted your message so the link isn’t left in the group. Next time, DM it to me.</i>'
      : NOT_DELETED);
  }
  return show(env, place, { note: lines.join('\n') });
}

// /addcdc <link>
export function cmdAddCdc(env, place, msg) {
  return addFrom(env, place, msg);
}

// A message that is only (or mostly) a voucher link, typed without a command,
// or a link inside any other command: treated as /addcdc, so the link is
// never kept anywhere else (a chore's name on the pinned board, say).
export function pastedLink(env, place, msg) {
  return addFrom(env, place, msg);
}

// /vouchers, /vouchers link, /vouchers refresh, /vouchers remove <name>,
// /vouchers name <number> <name>, /vouchers add <link>
export async function cmdVouchers(env, place, args, msg) {
  const [word, ...rest] = String(args || '').trim().split(/\s+/);
  const sub = (word || '').toLowerCase();
  if (sub === 'add' || voucherIds(msg).length || wasRedacted(msg)) return addFrom(env, place, msg);
  // The command itself carries nothing secret; it goes as any command does.
  await dropLinkMessage(env, place, msg);
  if (!vouchersReady(env)) return place.send(NOT_READY);
  if (sub === 'link' || sub === 'links') return show(env, place, { links: 'all' });
  if (sub === 'refresh') return show(env, place, { force: true });
  if (sub === 'remove' || sub === 'delete') return removeByName(env, place, rest.join(' '));
  if (sub === 'name' || sub === 'rename' || sub === 'label') return nameLink(env, place, rest);
  return show(env, place);
}

// One line per link for a "which one?" answer: the command to tap, by the
// link's number, which is the one thing two links of the same campaign and
// name do not share.
const whichList = (all, command, example = '') => all.map((i) =>
  `• <code>/vouchers ${command} ${i.id}${example}</code> · ${esc(i.short)}${i.showOwner ? ` (${esc(i.owner)})` : ''}`).join('\n');

// /vouchers name <number> <name>: whose link it is, in place of whoever
// pasted it. No name puts the adder's back.
async function nameLink(env, place, words) {
  const tz = await getTz(env, place.chatId);
  const board = voucherBoard(await listLinks(env, place.chatId), Date.now(), tz);
  const all = [...board.live, ...board.done];
  if (!all.length) return place.send('🎫 There are no voucher links to name.');
  const [which, ...name] = words;
  const found = /^#?\d+$/.test(which || '') ? matchLinks(board, which) : [];
  if (found.length !== 1) {
    return place.send('🎫 Which one? Send its number and the name, like\n'
      + `${whichList(all, 'name', ' Mum')}\nNo name puts back who added it.`);
  }
  const label = cleanLabel(name.join(' '));
  const item = found[0];
  if (!await labelLink(env, place.chatId, item.id, label)) return place.send('🎫 That link is already gone.');
  await drawVoucherPin(env, place.chatId);
  return place.send(label
    ? `🏷️ <b>${esc(item.name)}</b> now shows as <b>${esc(label)}</b>.`
    : `🏷️ <b>${esc(item.name)}</b> has no name of its own any more.`);
}

async function removeByName(env, place, query) {
  const tz = await getTz(env, place.chatId);
  const board = voucherBoard(await listLinks(env, place.chatId), Date.now(), tz);
  const all = [...board.live, ...board.done];
  if (!all.length) return place.send('🎫 There are no voucher links to remove.');
  const found = query ? matchLinks(board, query) : [];
  if (found.length !== 1) {
    const lead = !query ? 'Which one?' : found.length ? 'More than one matches. Which one?' : `No link matches “${esc(query)}”.`;
    return place.send(`🎫 ${lead}\n${whichList(all, 'remove')}`);
  }
  const item = found[0];
  if (!await removeLink(env, place.chatId, item.id)) return place.send('🎫 That link is already gone.');
  await drawVoucherPin(env, place.chatId);
  return place.send(`🗑️ Removed <b>${esc(item.name)}</b>${item.showOwner ? ` · ${esc(item.owner)}` : ''}. `
    + 'Its link is deleted for good after a day.', {
    inline_keyboard: [[{ text: '↩️ Undo', callback_data: `vu:${item.id}` }, okButton()]],
  });
}

// 🔄 Refresh (vr, vr:all) and ↩️ Undo (vu:<id>).
export async function handleVoucherCallback(env, cb, place) {
  const data = cb.data || '';
  const ref = callbackRef(cb);
  const undo = data.match(/^vu:(\d+)$/);
  if (undo) {
    if (!vouchersReady(env)) return answerCallback(env, cb.id, 'Voucher tracking is off.');
    const back = await restoreLink(env, place.chatId, undo[1]);
    await answerCallback(env, cb.id, back ? 'Restored' : 'Undo expired or the voucher list is full.');
    if (back) await drawVoucherPin(env, place.chatId);
    if (back) await editRef(env, place.ctx, cb.message.chat.id, ref, '↩️ Restored. /vouchers shows it again.', { inline_keyboard: [[okButton()]] });
    return;
  }
  if (data !== 'vr' && data !== 'vr:all') return answerCallback(env, cb.id, '');
  if (!vouchersReady(env)) return answerCallback(env, cb.id, 'Voucher tracking is off.');
  await answerCallback(env, cb.id, 'Checking RedeemSG…');
  // Links only ever go into a private message: an ephemeral one in the group,
  // or the DM. A tap on anything else gets a fresh private answer instead.
  if (!place.dm && !(ref && ref.ephemeral)) return show(env, place, { force: true });
  const view = await balanceView(env, place, { force: true, links: data === 'vr:all' ? 'all' : 'live' });
  await drawVoucherPin(env, place.chatId, { rows: view.rows });
  const res = await editRef(env, place.ctx, cb.message.chat.id, ref, view.html, view.markup,
    { preview: view.preview || { is_disabled: true } });
  if (!res.ok && !String(res.description || '').includes('not modified')) {
    return show(env, place, { force: false, links: data === 'vr:all' ? 'all' : 'live' });
  }
}

// 🔄 Refresh on the group's pin: anyone in the group may ask; the pin has no
// links, so the answer is only fresher balances.
export async function handlePinRefresh(env, cb) {
  if (!vouchersReady(env)) return answerCallback(env, cb.id, '');
  const chatId = cb.message.chat.id;
  await answerCallback(env, cb.id, 'Checking RedeemSG…');
  const rows = await refreshLinks(env, chatId, { force: true });
  await drawVoucherPin(env, chatId, { rows });
}

// The one-line pointer a household member gets in a DM, now that vouchers
// live there too.
export const DM_POINTER = '😺 Mrow! Chores happen in the family group.\n'
  + '🎫 Voucher links are best sent here: <code>/addcdc</code> and the link, then /vouchers for balances.';
