// The quick-log pad: a message of one-tap buttons for jobs that are not
// scheduled chores ("🧹 Vacuum", "🧺 Laundry"). A tap logs a done
// firing with no chore behind it (reminder_id QUICK_TAP_ID), credited to
// whoever tapped, worth one ✅ on the leaderboard and never a bonus
// (bonus.js). It is kept as the last message in the chat, where a thumb can
// reach it (30 Nov 2026; it was a pin, which stayed above every newer chore).
// /quick brings it down now, /quick add and /quick remove change it.

import { sendMessage, editMessage, deleteMessage, unpinMessage, removePinned, answerCallback,
         sendPrivate, editRef, messageIsGone, esc, okButton, RECEIPT_TTL_MS } from './tg.js';
import { senderName, QUICK_TAP_ID, getTz } from './household.js';
import { choreEmoji } from './dashboard.js';
import { fmtClock, fmtLocal } from './time.js';
import { UNDO_WINDOW_MS } from './chores.js';

export const QUICK_MAX = 8;
const QUICK_TEXT_MAX = 32;
// The same job by the same person counts once an hour: a double tap is one
// job, and the pad's eight buttons could otherwise be tapped round every
// minute for eight points each time (pen test, 16 Nov 2026).
export const REPEAT_MS = 3600000;

// "🧹 Vacuum": the board's keyword emoji, or the one the text leads with.
export function quickLabel(text) {
  const emoji = choreEmoji(text);
  const shown = text.charAt(0).toUpperCase() + text.slice(1);
  return emoji && emoji !== '📌' ? `${emoji} ${shown}` : shown;
}

// What a typed job is stored and matched as: spaces collapsed, and the emoji
// the pad would add anyway dropped, so "/quick remove 🧹 Vacuum" copied off a
// button finds "vacuum", and "/quick add 🧹 vacuum" is not a second Vacuum.
// An emoji of the person's own choosing ("🪴 water plants") stays.
export function quickText(typed) {
  // Invisible format characters (zero-width spaces, joiners) at either end go
  // too; inside the text they stay, since emoji sequences are built on them.
  const text = String(typed || '').replace(/\s+/g, ' ').replace(/^[\p{Cf}\s]+|[\p{Cf}\s]+$/gu, '');
  const m = text.match(/^(\p{Extended_Pictographic}️?)\s+(.+)$/u);
  return m && choreEmoji(m[2]).replace(/️/g, '') === m[1].replace(/️/g, '') ? m[2] : text;
}

// Something a person can see on a button.
const visible = (text) => /[\p{L}\p{N}\p{Extended_Pictographic}]/u.test(text);

// The same job in any case, in any script: SQLite's NOCASE folds ASCII only,
// so "Äpfel" and "äpfel" were two buttons.
const sameJob = (a, b) => a.normalize('NFKC').toLocaleLowerCase() === b.normalize('NFKC').toLocaleLowerCase();

const PAD_HTML = '⚡ <b>Quick log</b>\nDone one of these? Tap it: 1 ✅ for whoever taps.';
const EMPTY_PAD_HTML = '⚡ <b>Quick log</b>\nNo buttons yet. Add one with /quick add vacuum.';

// The pad lists every tap of the last week under its buttons, newest first:
// the receipts are swept after two hours, and this is where the household
// looks back at who did what and when. Capped so the pad stays readable.
export const LOG_DAYS = 7;
export const LOG_LINES = 20;

function padHtml(logs, total, tz) {
  const lines = logs.slice(0, LOG_LINES).map((l) =>
    `${esc(quickLabel(l.reminder_text || 'job'))} — ${esc(l.done_by || 'someone')}, ${fmtLocal(l.done_at, tz)}`);
  if (!lines.length) lines.push(`<i>Nothing logged in the last ${LOG_DAYS} days.</i>`);
  else if (total > lines.length) lines.push(`<i>…and ${total - lines.length} more</i>`);
  return `${PAD_HTML}\n\n<b>Last ${LOG_DAYS} days</b>\n${lines.join('\n')}`;
}

function padButtons(rows) {
  const keyboard = [];
  for (let i = 0; i < rows.length; i += 2) {
    keyboard.push(rows.slice(i, i + 2).map((r) => ({ text: quickLabel(r.text), callback_data: `q:${r.id}` })));
  }
  return { inline_keyboard: keyboard };
}

const MOVED_HTML = '⚡ <b>Quick log</b>\nMoved to the bottom of the chat.';

// Draw the pad in place, or send a new one when it is missing. `move` sends it
// again as the newest message and retires the old one, so the buttons sit at
// the bottom of the chat (floatPads, /quick, a tap). An empty pad is removed.
// Mirrors drawDashboard: only a pad Telegram says is gone is replaced, so a
// blip never leaves a second one. Kept off the sweep (keep: true).
// Returns { ok, empty }.
export async function drawPad(env, chatId, { move = false } = {}) {
  const since = Date.now() - LOG_DAYS * 86400000;
  const logWhere = `FROM firings WHERE chat_id = ? AND reminder_id = ? AND state = 'done' AND done_at > ?`;
  const [taps, settings, logs, count] = await env.DB.batch([
    env.DB.prepare('SELECT id, text FROM quick_taps WHERE chat_id = ? ORDER BY id').bind(chatId),
    env.DB.prepare('SELECT quick_msg_id, tz FROM settings WHERE chat_id = ?').bind(chatId),
    env.DB.prepare(`SELECT reminder_text, done_by, done_at ${logWhere} ORDER BY done_at DESC, id DESC LIMIT ?`)
      .bind(chatId, QUICK_TAP_ID, since, LOG_LINES),
    env.DB.prepare(`SELECT COUNT(*) AS n ${logWhere}`).bind(chatId, QUICK_TAP_ID, since),
  ]);
  const rows = taps.results || [];
  const row = settings.results[0] || {};
  const html = padHtml(logs.results || [], (count.results[0] || {}).n || 0, row.tz || 'Asia/Singapore');
  const msgId = row.quick_msg_id || null;
  if (!rows.length) {
    if (msgId) {
      // Claimed before the delete, and only if it is still the pad and still
      // empty: a button added since this draw's read keeps it.
      const claim = await env.DB.prepare(
        `UPDATE settings SET quick_msg_id = NULL WHERE chat_id = ? AND quick_msg_id = ?
           AND NOT EXISTS (SELECT 1 FROM quick_taps WHERE chat_id = ?)`
      ).bind(chatId, msgId, chatId).run();
      if (claim.meta.changes && !await removePinned(env, chatId, msgId, EMPTY_PAD_HTML)) {
        // Blanked and kept, to be drawn over when a button comes back.
        const back = await env.DB.prepare('UPDATE settings SET quick_msg_id = ? WHERE chat_id = ? AND quick_msg_id IS NULL')
          .bind(msgId, chatId).run();
        // A new pad took the slot meanwhile, so nothing tracks this one now.
        if (!back.meta.changes) await unpinMessage(env, chatId, msgId);
      }
    }
    return { ok: true, empty: true };
  }
  if (msgId && !move) {
    const res = await editMessage(env, chatId, msgId, html, padButtons(rows));
    if (res.ok || String(res.description || '').includes('not modified')) return { ok: true };
    if (!messageIsGone(res.description)) {
      console.log(`quick pad edit failed for chat ${chatId}: ${res.description || 'unknown'} — keeping it`);
      return { ok: false };
    }
  }
  const sent = await sendMessage(env, chatId, html, padButtons(rows), { silent: true, keep: true });
  if (!sent.ok) {
    console.log(`quick pad send failed for chat ${chatId}: ${sent.description || 'unknown'}`);
    return { ok: false };
  }
  const newId = sent.result.message_id;
  // Claimed only over the pad this draw read: two draws that both moved or
  // replaced it (a tap and the cron at once) would otherwise leave two pads.
  const claim = await env.DB.prepare(
    `INSERT INTO settings (chat_id, quick_msg_id) VALUES (?, ?)
     ON CONFLICT(chat_id) DO UPDATE SET quick_msg_id = excluded.quick_msg_id WHERE settings.quick_msg_id IS ?`
  ).bind(chatId, newId, msgId).run();
  if (!claim.meta.changes) {
    await deleteMessage(env, chatId, newId);
    return { ok: true };
  }
  if (msgId) await retirePad(env, chatId, msgId, MOVED_HTML);
  return { ok: true };
}

// An old pad goes. One Telegram will not delete is blanked instead, and taken
// off the pin bar, where pads used to live.
async function retirePad(env, chatId, msgId, blankHtml) {
  if (!await removePinned(env, chatId, msgId, blankHtml)) await unpinMessage(env, chatId, msgId);
}

// Chats whose pad is no longer the last message: a bot message still in the
// chat (sent_messages holds only those not yet swept) or a person's message
// from the webhook inbox is newer. Ephemeral ids are not chat message ids.
// One statement, for the cron's batch.
export function padsToMoveStatement(env, now) {
  return env.DB.prepare(
    `SELECT s.chat_id FROM settings s WHERE s.quick_msg_id IS NOT NULL AND (
       EXISTS (SELECT 1 FROM sent_messages m WHERE m.chat_id = s.chat_id AND m.is_ephemeral = 0
         AND m.message_id > s.quick_msg_id)
       OR EXISTS (SELECT 1 FROM webhook_updates w WHERE w.state IN ('pending', 'processing', 'done')
         AND w.received_at > ? AND json_extract(w.payload, '$.message.chat.id') = s.chat_id
         AND json_extract(w.payload, '$.message.message_id') > s.quick_msg_id))`
  ).bind(now - PAD_LOOKBACK_MS);
}

// Long enough that a tick or two lost to an outage still sees the message.
const PAD_LOOKBACK_MS = 15 * 60000;

// Brings each pad that something has got below back to the bottom.
export async function floatPads(env, now, chats = null) {
  chats ??= ((await padsToMoveStatement(env, now).all()).results || []).map((r) => r.chat_id);
  for (const chatId of chats) {
    try {
      await drawPad(env, chatId, { move: true });
    } catch (e) {
      console.log(`quick pad move failed for chat ${chatId}: ${e.stack || e}`);
    }
  }
}

const USAGE = '⚡ <b>Quick log</b>\n' +
  '<code>/quick</code> — bring the pad to the bottom\n' +
  '<code>/quick add vacuum</code> — add a button\n' +
  '<code>/quick remove vacuum</code> — take one off\n' +
  'A tap logs 1 ✅ for whoever taps.';

// What a draw left to say after a change, if anything went wrong.
const drawNote = (res) => (!res.ok ? '\nThe pad did not update just now; send /quick to fix it.' : '');

// /quick, /quick add <job>, /quick remove <job>.
export async function cmdQuick(env, ctx, args) {
  const chatId = ctx.chatId;
  const typed = String(args || '').trim();
  if (!typed) {
    const res = await drawPad(env, chatId, { move: true });
    if (res.empty) return sendPrivate(env, ctx, `The pad has no buttons yet.\n\n${USAGE}`);
    if (!res.ok) return sendPrivate(env, ctx, 'Could not draw the pad just now. Try again in a minute.');
    return sendPrivate(env, ctx, '⚡ Quick log pad is at the bottom of the chat.');
  }
  const m = typed.match(/^(add|remove|rm|del|delete)\s+(.+)$/i);
  if (!m) return sendPrivate(env, ctx, USAGE);
  const text = quickText(m[2]);
  const { results: rows } = await env.DB.prepare('SELECT id, text FROM quick_taps WHERE chat_id = ?').bind(chatId).all();
  const match = (rows || []).find((r) => sameJob(r.text, text));
  if (/^add$/i.test(m[1])) {
    if (!visible(text)) return sendPrivate(env, ctx, 'That job has nothing to show on a button.');
    if (text.length > QUICK_TEXT_MAX) {
      return sendPrivate(env, ctx, `Keep it to ${QUICK_TEXT_MAX} characters or fewer, so it fits a button.`);
    }
    if (match) return sendPrivate(env, ctx, `${esc(quickLabel(match.text))} is already on the pad.`);
    // Under the cap and not already there, in one conditional write.
    const added = await env.DB.prepare(
      `INSERT INTO quick_taps (chat_id, text, created_at)
       SELECT ?, ?, ? WHERE (SELECT COUNT(*) FROM quick_taps WHERE chat_id = ?) < ?
       ON CONFLICT DO NOTHING`
    ).bind(chatId, text, Date.now(), chatId, QUICK_MAX).run();
    if (!added.meta.changes) {
      const there = await env.DB.prepare('SELECT 1 FROM quick_taps WHERE chat_id = ? AND text = ? COLLATE NOCASE')
        .bind(chatId, text).first();
      return sendPrivate(env, ctx, there ? `${esc(quickLabel(text))} is already on the pad.`
        : `The pad holds ${QUICK_MAX} buttons. <code>/quick remove</code> one first.`);
    }
    const res = await drawPad(env, chatId);
    return sendPrivate(env, ctx, `Added ${esc(quickLabel(text))} to the quick log pad.${drawNote(res)}`);
  }
  const removed = match && await env.DB.prepare('DELETE FROM quick_taps WHERE id = ? AND chat_id = ?')
    .bind(match.id, chatId).run();
  if (!removed || !removed.meta.changes) return sendPrivate(env, ctx, `No ${esc(text)} button on the pad.`);
  const res = await drawPad(env, chatId);
  return sendPrivate(env, ctx,
    `Took ${esc(quickLabel(match.text))} off the quick log pad. What it logged stays logged.${res.empty ? '' : drawNote(res)}`);
}

function receiptButtons(firingId) {
  return { inline_keyboard: [[{ text: '↩️ Not done', callback_data: `qu:${firingId}` }, okButton()]] };
}

// q:<button id> logs the job; qu:<firing id> takes a log back.
export async function handleQuickCallback(env, cb, ctx, ref) {
  const chatId = cb.message.chat.id;
  const data = cb.data || '';
  const by = senderName(cb.from);
  const tap = data.match(/^q:(\d+)$/);
  if (tap) {
    const now = Date.now();
    // The button, the double-tap check and the log are one conditional write,
    // and the timezone rides beside it: the toast waits on one round trip.
    const [logged, tz] = await Promise.all([
      env.DB.prepare(
        `INSERT INTO firings (reminder_id, chat_id, reminder_text, fired_at, state, done_by, done_at, scored)
         SELECT ?, qt.chat_id, qt.text, ?, 'done', ?, ?, 1 FROM quick_taps qt
         WHERE qt.id = ? AND qt.chat_id = ?
           AND NOT EXISTS (SELECT 1 FROM firings f WHERE f.chat_id = qt.chat_id AND f.reminder_id = ?
             AND f.state = 'done' AND f.reminder_text = qt.text AND f.done_by = ? AND f.done_at > ?)
         RETURNING id, reminder_text`
      ).bind(QUICK_TAP_ID, now, by, now, +tap[1], chatId, QUICK_TAP_ID, by, now - REPEAT_MS).run(),
      getTz(env, chatId),
    ]);
    const log = logged.results && logged.results[0];
    if (!log) {
      const button = await env.DB.prepare('SELECT 1 FROM quick_taps WHERE id = ? AND chat_id = ?')
        .bind(+tap[1], chatId).first();
      if (button) return answerCallback(env, cb.id, 'You logged that in the last hour already.');
      await answerCallback(env, cb.id, 'That button is gone.');
      return drawPad(env, chatId);
    }
    const label = quickLabel(log.reminder_text);
    await answerCallback(env, cb.id, `${label}: logged, 1 ✅`);
    // The receipt, then the pad under it with this tap at the top of its week.
    await sendMessage(env, chatId, `😻 <s>${esc(label)}</s> — done by ${esc(by)} at ${fmtClock(now, tz)}.`,
      receiptButtons(log.id), { silent: true, ttl: RECEIPT_TTL_MS });
    await drawPad(env, chatId, { move: true });
    return;
  }
  const undo = data.match(/^qu:(\d+)$/);
  if (undo) {
    const gone = await env.DB.prepare(
      `DELETE FROM firings WHERE id = ? AND chat_id = ? AND reminder_id = ? AND state = 'done' AND done_at > ?
       RETURNING reminder_text`
    ).bind(+undo[1], chatId, QUICK_TAP_ID, Date.now() - UNDO_WINDOW_MS).run();
    const row = gone.results && gone.results[0];
    if (!row) {
      const still = await env.DB.prepare('SELECT reminder_id FROM firings WHERE id = ? AND chat_id = ?')
        .bind(+undo[1], chatId).first();
      return answerCallback(env, cb.id, !still ? 'Already taken back.'
        : still.reminder_id === QUICK_TAP_ID ? 'Too late to take that back.' : 'Nothing to take back.');
    }
    await answerCallback(env, cb.id, 'Taken back ↩️');
    await editRef(env, ctx, chatId, ref,
      `↩️ <b>${esc(quickLabel(row.reminder_text || 'job'))}</b> — not done after all, says ${esc(by)}.`,
      { inline_keyboard: [[okButton()]] });
    await drawPad(env, chatId);
    return;
  }
  return answerCallback(env, cb.id, '');
}
