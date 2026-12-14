// The pinned voucher message (14 Dec 2026): one message in the group, edited
// in place, with what is left in each link and when it ends. It is public, so
// it never carries a link: 🐾 Vouchers opens the Mini App (which checks who is
// asking) and /vouchers answers privately with the link buttons.
//
// It sits under the chore board: the board stays the top pin, so the chat's
// pin bar keeps saying what is due. Pinning this one puts the board back on
// top straight after, and checkBoardOnTop (dashboard.js) and POST
// /admin?board know it is the bot's own and spare it.

import { sendMessage, editMessage, deleteMessage, pinMessage, messageIsGone, removePinned, esc } from './tg.js';
import { keepBoardNewest } from './dashboard.js';
import { getTz } from './household.js';
import { listLinks, voucherBoard, dollars, fmtDay, vouchersReady } from './vouchers.js';
import { miniAppLink } from './miniapp-link.js';

const EMPTY_HTML = '🎫 <b>Vouchers</b>\n\nNo voucher links. DM me <code>/addcdc</code> and a link to track one.';

const amount = (glyph, p) => (p.left > 0 ? `${glyph} ${dollars(p.left)}` : `${glyph} <s>$0</s>`);
const inDays = (days) => (days === 0 ? 'today' : days === 1 ? 'tomorrow' : `in ${days} days`);

export function voucherPinHtml(board, now, tz) {
  const ending = board.ending
    ? ` · ${board.ending === 1 ? '1 ends' : `${board.ending} end`} ${inDays(board.endingDays)}` : '';
  const lines = [`🎫 <b>Vouchers: ${dollars(board.total)} left</b>${ending}`, ''];
  for (const i of board.live) {
    const who = i.showOwner ? ` · ${esc(i.owner)}` : '';
    const ends = i.validEnd != null ? ` · ends ${fmtDay(i.validEnd, tz)}` : '';
    lines.push(`${i.state === 'ending' ? '⏳' : '▪️'} <b>${esc(i.short)}</b>${who}: <b>${dollars(i.left)}</b>${ends}`);
    lines.push(`      ${amount('🎫 Heartland', i.heartland)} · ${amount('🛒', i.supermarket)}`);
    if (i.error === 'gone') lines.push('      ⚠️ Link unavailable. Showing the last known balance.');
    else if (i.error) lines.push('      ⚠️ Balance could not be confirmed.');
  }
  for (const i of board.done) {
    const why = i.state === 'expired' ? 'expired' : 'spent';
    lines.push(`<s>${esc(i.short)}${i.showOwner ? ` · ${esc(i.owner)}` : ''}</s> · ${why}`);
  }
  // With its date: the pin is read for days, and "9:00 am" alone said the
  // same thing the morning after. The time is of RedeemSG's last answer.
  const checked = board.oldestCheck == null ? '' : 'Checked ' + new Intl.DateTimeFormat('en-SG', {
    timeZone: tz, day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit',
  }).format(new Date(board.oldestCheck)) + '. ';
  lines.push('', `<i>${checked}Use /vouchers for private links.</i>`);
  return lines.join('\n');
}

export function voucherPinButtons(env, chatId) {
  const app = miniAppLink(env, chatId, 'v');
  return { inline_keyboard: [[
    ...(app ? [{ text: '🐾 Vouchers', url: app }] : []),
    { text: '🔄 Refresh', callback_data: 'vp' },
  ]] };
}

// Draws the pin from the links as they now stand (`rows`, or read here).
// Mirrors the board and the quick pad: edited in place; only a pin Telegram
// says is gone is replaced, so a blip never leaves a second one; a household
// with no links has none.
export async function drawVoucherPin(env, chatId, { rows = null, now = Date.now() } = {}) {
  if (!vouchersReady(env)) return;
  try {
    const settings = await env.DB.prepare('SELECT voucher_msg_id, dashboard_msg_id, tz FROM settings WHERE chat_id = ?')
      .bind(chatId).first();
    const msgId = (settings && settings.voucher_msg_id) || null;
    rows = rows || await listLinks(env, chatId);
    if (!rows.length) {
      if (!msgId) return;
      const claim = await env.DB.prepare(
        `UPDATE settings SET voucher_msg_id = NULL WHERE chat_id = ? AND voucher_msg_id = ?
           AND NOT EXISTS (SELECT 1 FROM voucher_links WHERE chat_id = ? AND removed_at IS NULL)`
      ).bind(chatId, msgId, chatId).run();
      if (claim.meta.changes && !await removePinned(env, chatId, msgId, EMPTY_HTML)) {
        await env.DB.prepare('UPDATE settings SET voucher_msg_id = ? WHERE chat_id = ? AND voucher_msg_id IS NULL')
          .bind(msgId, chatId).run();
      }
      return;
    }
    const tz = (settings && settings.tz) || await getTz(env, chatId);
    const html = voucherPinHtml(voucherBoard(rows, now, tz), now, tz);
    const markup = voucherPinButtons(env, chatId);
    if (msgId) {
      const res = await editMessage(env, chatId, msgId, html, markup, { preview: { is_disabled: true } });
      if (res.ok || String(res.description || '').includes('not modified')) {
        await keepBoardNewest(env, chatId);
        return;
      }
      if (!messageIsGone(res.description)) {
        console.log(`voucher pin edit failed for chat ${chatId}: ${res.description || 'unknown'} — keeping it`);
        return;
      }
    }
    const sent = await sendMessage(env, chatId, html, markup, { silent: true, keep: true, preview: { is_disabled: true } });
    if (!sent.ok) {
      console.log(`voucher pin send failed for chat ${chatId}: ${sent.description || 'unknown'}`);
      return;
    }
    const newId = sent.result.message_id;
    // Claimed only over the pin this draw read: two draws at once would
    // otherwise leave two pins.
    const claim = await env.DB.prepare(
      `INSERT INTO settings (chat_id, voucher_msg_id) VALUES (?, ?)
       ON CONFLICT(chat_id) DO UPDATE SET voucher_msg_id = excluded.voucher_msg_id WHERE settings.voucher_msg_id IS ?`
    ).bind(chatId, newId, msgId).run();
    if (!claim.meta.changes) {
      await deleteMessage(env, chatId, newId);
      return;
    }
    const pinned = await pinMessage(env, chatId, newId);
    if (!pinned.ok) console.log(`voucher pin FAILED for chat ${chatId}: ${pinned.description || 'unknown'}`);
    // The chore board goes back on top, where the pin bar shows it: Telegram
    // shows the newest pinned message there, so the board is sent again.
    await keepBoardNewest(env, chatId);
  } catch (e) {
    console.log(`drawVoucherPin failed: ${e}`);
  }
}
