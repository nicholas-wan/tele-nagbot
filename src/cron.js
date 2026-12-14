// Runs every minute: fire due reminders, re-send unacknowledged nags (hourly
// on the ⏰ card once they are a day old — nothing expires).

import { sendMessage, deleteMessage, editMessage, esc, mentionHtml, deleteEphemeral, okButton } from './tg.js';
import { getTz, isScored, primeTz } from './household.js';
import { nagButtons, nagHtml, overdueHtml, nagChat, replaceNag, deleteNag, isOverdue,
         OVERDUE_NAG_MIN } from './nag.js';
import { updateDashboard, deferBoards, flushBoards, checkBoardOnTop } from './dashboard.js';
import { drawPad } from './quick.js';
import { choreStats, winnerStreak, tallyText } from './stats.js';
import { bonusLine } from './bonus.js';
import { wakeChat, UNDO_WINDOW_MS } from './chores.js';
import { fireReminder } from './firing.js';
import { primePack, tagReads } from './stickers.js';
import { localParts, weekStart, deferQuietHours, zonedEpoch } from './time.js';
import { recoverUpdates, recoveryStatements, pruneOldUpdatesStatement } from './updates.js';
import { vouchersReady, listLinks, refreshLinks, voucherBoard, nudgeDue, nudgeHtml, purgeStatement,
         retireSettled } from './vouchers.js';
import { drawVoucherPin } from './voucher-pin.js';

// What this tick has to do, in one round trip. Nearly every minute the answer
// is "nothing", and each step used to find that out with a query of its own.
// Anything that comes due after this read — seconds later, or because an
// earlier step made it so — is simply picked up by the next tick. The webhook
// inbox's recovery reads ride here too, and the chats come from `settings`
// (with their timezones, which prime the cache) plus ALLOWED_CHATS, rather
// than a DISTINCT over every firing ever kept: an idle tick is one round trip.
async function dueThisTick(env, now) {
  const exists = (sql, ...args) => env.DB.prepare(`SELECT EXISTS(${sql}) AS due`).bind(...args);
  // The sticker tags too, when this isolate's copy is stale: a fire's sticker
  // and the cat its nag line names are then picked without a read.
  const tags = tagReads(env);
  const [wake, fire, renag, drafts, sweep, paused, chats, pending, interrupted, ...tagged] = await env.DB.batch([
    exists('SELECT 1 FROM settings WHERE paused_until IS NOT NULL AND paused_until <= ?', now),
    exists('SELECT 1 FROM reminders WHERE paused = 0 AND next_fire_at IS NOT NULL AND next_fire_at <= ?', now),
    exists(`SELECT 1 FROM firings WHERE state = 'nagging' AND (next_nag_at IS NULL OR next_nag_at <= ?)`, now),
    // A removed voucher link past its Undo day counts too: its purge rides in
    // the same step, and used to wait for a draft or a deleted chore to expire.
    exists(`SELECT 1 FROM drafts WHERE created_at < ? UNION ALL SELECT 1 FROM trash WHERE created_at < ?
      UNION ALL SELECT 1 FROM voucher_links WHERE removed_at IS NOT NULL AND removed_at < ?`,
      now - 86400000, now - 86400000, now - 86400000),
    exists(`SELECT 1 FROM sent_messages s WHERE s.delete_after <= ?
      AND NOT EXISTS (SELECT 1 FROM firings f WHERE f.state = 'nagging'
        AND f.chat_id = s.chat_id AND f.last_message_id = s.message_id
        AND f.last_message_ephemeral = s.is_ephemeral)`, now),
    env.DB.prepare('SELECT chat_id FROM settings WHERE paused_until > ?').bind(now),
    env.DB.prepare('SELECT chat_id, tz, sticker_set FROM settings'),
    ...recoveryStatements(env, now),
    ...tags.statements,
  ]);
  tags.prime(tagged);
  const yes = (r) => Boolean(r.results && r.results[0] && r.results[0].due);
  const known = new Set();
  for (const row of chats.results || []) {
    primeTz(env, row.chat_id, row.tz);
    primePack(env, row.chat_id, row.sticker_set);
    known.add(row.chat_id);
  }
  for (const id of String(env.ALLOWED_CHATS || '').split(',').map((x) => x.trim()).filter(Boolean)) {
    if (Number.isSafeInteger(Number(id))) known.add(Number(id));
  }
  return {
    wake: yes(wake), fire: yes(fire), renag: yes(renag), drafts: yes(drafts), sweep: yes(sweep),
    // Disjoint from the chats the wake step ends: those are paused_until <= now.
    paused: new Set((paused.results || []).map((r) => r.chat_id)),
    chats: [...known],
    inbox: [pending, interrupted],
  };
}

export async function runCron(env) {
  const now = Date.now();
  // The pinned board is redrawn once per chat (deferBoards), straight after
  // the nags: the household hears first, the board catches up, and the
  // housekeeping follows.
  const tick = deferBoards(env);
  let due;
  try {
    due = await dueThisTick(env, now);
  } catch (e) {
    // Without the answer, every step looks for itself, as it always could.
    console.log(`cron due check failed: ${e.stack || e}`);
    due = { wake: true, fire: true, renag: true, drafts: true, sweep: true, inbox: null };
  }
  // Each step isolated: one failing must not starve the ones after it. The
  // wake goes first because paused_until is all that keeps the fire step off
  // a holiday's backlog until wakeChat has rolled it.
  const steps = {
    wake: () => due.wake && wakeLapsedPauses(tick, now),
    // These two read the paused chats again themselves, and only when
    // something is due: a /pause all landing mid-tick must still stop the nags.
    fire: () => due.fire && fireDueReminders(tick, now),
    renag: () => due.renag && renagPending(tick, now),
    boards: () => flushBoards(tick),
    digests: () => sendDigests(tick, now, due.paused, due.chats),
    weekly: () => sendWeeklyRecap(tick, now, due.paused, due.chats),
    vouchers: () => sendVoucherReminders(tick, now, due.chats),
    updates: () => recoverUpdates(env, now, due.inbox),
    // Abandoned time-choice prompts and /delete undo stashes expire after a day.
    drafts: () => due.drafts && pruneDraftsAndTrash(env, now),
    // Everything the bot said a day ago is tidied away; the pin stays.
    sweep: () => due.sweep && sweepSentMessages(env, now),
    retention: () => pruneOldFirings(env, now),
  };
  const took = [`due ${Date.now() - now}ms`];
  for (const [name, step] of Object.entries(steps)) {
    const started = Date.now();
    try {
      await step();
    } catch (e) {
      console.log(`cron step ${name} failed: ${e.stack || e}`);
    }
    took.push(`${name} ${Date.now() - started}ms`);
  }
  // A digest's board refresh, and the sweep records of anything sent since
  // the boards step.
  const started = Date.now();
  await flushBoards(tick);
  took.push(`late boards ${Date.now() - started}ms`);
  // On the hour, after every board this tick drew: is the board still the top pin?
  if (now % 3600000 < 60000) {
    const pinsStarted = Date.now();
    try {
      await checkPins(env, due.chats);
    } catch (e) {
      console.log(`cron step pins failed: ${e.stack || e}`);
    }
    took.push(`pins ${Date.now() - pinsStarted}ms`);
  }
  // A slow tick says where its time went, for `wrangler tail` and Workers
  // Logs; a normal one stays quiet.
  if (Date.now() - now > SLOW_TICK_MS) console.log(`slow cron tick ${Date.now() - now}ms: ${took.join(', ')}`);
}

const SLOW_TICK_MS = 3000;

// The hourly top-pin check, one chat at a time so one failing spares the rest.
export async function checkPins(env, chats = null) {
  chats ??= await cronChats(env);
  for (const chatId of chats) {
    try {
      await checkBoardOnTop(env, chatId);
    } catch (e) {
      console.log(`top pin check failed for chat ${chatId}: ${e.stack || e}`);
    }
  }
}

// Deletes every recorded bot message whose day is up, each through the method
// its kind requires. A message someone already dismissed with OK just makes
// Telegram refuse the delete — same outcome, so the row goes either way.
//
// A nag card is recorded with the ordinary day, but two things keep its
// firing live past that: a pause (which stops the expiry clock) and a
// postponement. Sweeping the card then left the board saying "nagging now"
// with nothing to tap. So a card that is still some nagging firing's current message is skipped — and
// its row keeps coming due, so the moment the firing ends or re-nags, the
// card goes with the next pass. Both id spaces are matched, as everywhere.
// Six deletes at a time, and the rows dropped in one statement after.
const SWEEP_PARALLEL = 6;
// Telegram answering that the message is gone, or will never be deletable.
// Anything else (a timeout, a 429, a 5xx) keeps the row for the next tick,
// because forgetting it leaves the message in the chat for good. A day past due
// it is dropped anyway, so one wedged row cannot hold a place in every window.
const SWEEP_DONE = /message.*not found|MESSAGE_NOT_FOUND|MESSAGE_ID_INVALID|can.t be deleted|chat not found|forbidden|upgraded to a supergroup/i;
const SWEEP_GIVE_UP_MS = 86400000;

async function sweepSentMessages(env, now) {
  const { results } = await env.DB.prepare(
    `SELECT s.* FROM sent_messages s WHERE s.delete_after <= ?
       AND NOT EXISTS (SELECT 1 FROM firings f WHERE f.state = 'nagging'
         AND f.chat_id = s.chat_id AND f.last_message_id = s.message_id
         AND f.last_message_ephemeral = s.is_ephemeral)
     ORDER BY s.delete_after LIMIT 100`
  ).bind(now).all();
  const swept = [];
  for (let i = 0; i < results.length; i += SWEEP_PARALLEL) {
    await Promise.all(results.slice(i, i + SWEEP_PARALLEL).map(async (row) => {
      try {
        // deleteEphemeral only reads chatId/userId off the ctx.
        const res = row.is_ephemeral
          ? await deleteEphemeral(env, { chatId: row.chat_id, userId: row.receiver_user_id }, row.message_id)
          : await deleteMessage(env, row.chat_id, row.message_id);
        if (res.ok || SWEEP_DONE.test(String(res.description || ''))
          || row.delete_after <= now - SWEEP_GIVE_UP_MS) swept.push(row.id);
      } catch (e) {
        console.log(`sweep of sent message ${row.id} failed: ${e.stack || e}`);
      }
    }));
  }
  if (swept.length) {
    await env.DB.prepare(`DELETE FROM sent_messages WHERE id IN (${swept.map(() => '?').join(',')})`)
      .bind(...swept).run();
  }
}

async function pruneDraftsAndTrash(env, now) {
  const cutoff = now - 86400000;
  const { results } = await env.DB.prepare(
    'SELECT * FROM drafts WHERE created_at < ?'
  ).bind(cutoff).all();
  for (const draft of results) {
    // Ephemeral wizard/prompt ids live in their own sequence: the public
    // edit/delete here could hit an unrelated group message wearing the same
    // number. Those messages are recorded in sent_messages at send time, so
    // the sweep already removes them — only public ones need tidying here.
    if (draft.wizard_msg_id && !draft.wizard_msg_ephemeral) {
      await editMessage(env, draft.chat_id, draft.wizard_msg_id,
        `⌛ Time picker expired for <s>${esc(draft.text)}</s>. Send ${draft.scored === 0 ? '/remind' : '/chore'} to start again.`,
        { inline_keyboard: [] });
    }
    if (draft.prompt_msg_id && !draft.prompt_msg_ephemeral) {
      await deleteMessage(env, draft.chat_id, draft.prompt_msg_id);
    }
  }
  await env.DB.batch([
    env.DB.prepare('DELETE FROM drafts WHERE created_at < ?').bind(cutoff),
    env.DB.prepare('DELETE FROM trash WHERE created_at < ?').bind(cutoff),
    // A removed voucher link's Undo day is over: its encrypted id goes too.
    purgeStatement(env, now),
  ]);
}

// Vacation mode ("/pause all N"): end any chat pause whose deadline passed.
async function wakeLapsedPauses(env, now) {
  const { results } = await env.DB.prepare(
    'SELECT chat_id FROM settings WHERE paused_until IS NOT NULL AND paused_until <= ?'
  ).bind(now).all();
  for (const { chat_id } of results) {
    try {
      await wakeChat(env, chat_id, await getTz(env, chat_id));
    } catch (e) {
      console.log(`wake for chat ${chat_id} failed: ${e.stack || e}`);
    }
  }
}

// Every chat the bot keeps settings for, and every allowed one (dueThisTick
// reads the same list in its batch).
async function cronChats(env) {
  const { results } = await env.DB.prepare('SELECT chat_id FROM settings').all();
  const chats = new Set((results || []).map((r) => r.chat_id));
  for (const id of String(env.ALLOWED_CHATS || '').split(',').map((x) => x.trim()).filter(Boolean)) {
    if (Number.isSafeInteger(Number(id))) chats.add(Number(id));
  }
  return [...chats];
}

// Chats currently in vacation mode; everything below skips them.
async function pausedChats(env, now) {
  const { results } = await env.DB.prepare(
    'SELECT chat_id FROM settings WHERE paused_until > ?'
  ).bind(now).all();
  return new Set(results.map((r) => r.chat_id));
}

// Once a day (the 03:00 UTC hour): drop settled firings older than the
// 6-month /stats window so the table doesn't grow forever on the free tier.
// A five-minute window rather than the 03:00 minute exactly: a cron tick that
// runs late or is skipped altogether used to cost the whole day's retention,
// and repeating this DELETE is idempotent and cheap.
const RETENTION_WINDOW_MIN = 5;
// The webhook inbox's week-old rows go in the same window: they used to be
// deleted every minute, a write on every idle tick.
async function pruneOldFirings(env, now) {
  const d = new Date(now);
  if (d.getUTCHours() !== 3 || d.getUTCMinutes() >= RETENTION_WINDOW_MIN) return;
  await env.DB.batch([
    env.DB.prepare(
      "DELETE FROM firings WHERE state IN ('done', 'expired') AND fired_at < ?"
    ).bind(now - 183 * 86400000),
    pruneOldUpdatesStatement(env, now),
  ]);
}

// A plain date remains a consumed slot, including rows from older releases.
// Only a preparation error or an explicit Telegram rejection opens one retry.
// Claiming that retry consumes it atomically, even across overlapping ticks.
async function dailyPost(env, chatId, column, day, prepare) {
  const retry = day + '/retry';
  const final = day + '/final';
  const claim = await env.DB.prepare(
    `INSERT INTO settings (chat_id, ${column}) VALUES (?, ?)
     ON CONFLICT(chat_id) DO UPDATE SET ${column} =
       CASE WHEN settings.${column} = ? THEN ? ELSE excluded.${column} END
     WHERE settings.${column} IS NOT excluded.${column} AND settings.${column} IS NOT ?
     RETURNING ${column} AS slot`
  ).bind(chatId, day, retry, final, final).first();
  if (!claim) return;
  const report = (status) => console.log(`${column} chat ${chatId} ${claim.slot}: ${status}`);
  async function failed() {
    if (claim.slot === final) return report('failed, retry exhausted');
    await env.DB.prepare(
      `UPDATE settings SET ${column} = ? WHERE chat_id = ? AND ${column} = ?`
    ).bind(retry, chatId, day).run();
    report('failed, retry eligible this hour');
  }
  let post;
  try { post = await prepare(); }
  catch (error) { await failed(); throw error; }
  if (!post) return report('skipped');
  const result = await sendMessage(env, chatId, post.html, post.markup, { silent: true });
  if (result.ok) return report('sent');
  if (result.uncertain) return report('delivery unknown');
  await failed();
}

// 9am local, in the first five minutes: voucher links with money left are
// checked again, and every one that has just come within 90, 60, 30, 14, 7
// or 1 days of its last day, or reached it (NUDGE_DAYS), goes into one
// message for the group. No link in it (the group sees it): /vouchers answers
// privately with the buttons. Each threshold is claimed on the row, so a
// second cron isolate, or the next minute, says nothing.
// Vacation mode doesn't hold it back: the money expires either way.
//
// A link RedeemSG did not answer for is asked about again on every tick of
// the window, and its reminder waits for the answer; only the last tick says
// it anyway, with the date its balance is from. It used to go out at 9:00 on
// whatever the table last held, with no word that the number was old.
const VOUCHER_WINDOW_MIN = 5;
export async function sendVoucherReminders(env, now, chats = null) {
  if (!vouchersReady(env)) return;
  chats ??= await cronChats(env);
  for (const chatId of chats) {
    try {
      const tz = await getTz(env, chatId);
      const p = localParts(now, tz);
      if (p.h !== 9 || p.mi >= VOUCHER_WINDOW_MIN) continue;
      // Links spent or expired a month ago leave the list by themselves.
      const retired = await retireSettled(env, chatId, now);
      let rows = await listLinks(env, chatId);
      if (!rows.length) {
        // The last links just went: the pin goes with them.
        if (retired) await drawVoucherPin(env, chatId, { rows, now });
        continue;
      }
      rows = await refreshLinks(env, chatId, { rows, maxAgeMs: 6 * 3600000, retryErrors: true, now });
      // The pin's days-left change overnight: redrawn every morning.
      await drawVoucherPin(env, chatId, { rows, now });
      const board = voucherBoard(rows, now, tz);
      const lastTick = p.mi === VOUCHER_WINDOW_MIN - 1;
      const claimed = [];
      for (const item of board.live) {
        const row = rows.find((r) => r.id === item.id);
        const stage = nudgeDue(item, row && row.nudged_days);
        if (stage == null) continue;
        if (item.error && !lastTick) continue;
        const claim = await env.DB.prepare(
          'UPDATE voucher_links SET nudged_days = ? WHERE id = ? AND removed_at IS NULL AND (nudged_days IS NULL OR nudged_days > ?)'
        ).bind(stage, item.id, stage).run();
        if (claim.meta.changes) claimed.push({ item, stage, before: row ? row.nudged_days : null });
      }
      if (!claimed.length) continue;
      const sent = await sendMessage(env, chatId, nudgeHtml(claimed.map((c) => c.item), tz));
      // Refused outright: the thresholds go back, for the next minute's tick
      // in the window. An uncertain send may have arrived, so they stay.
      if (!sent.ok && !sent.uncertain) {
        await env.DB.batch(claimed.map((c) => env.DB.prepare(
          'UPDATE voucher_links SET nudged_days = ? WHERE id = ? AND nudged_days = ?'
        ).bind(c.before, c.item.id, c.stage)));
      }
    } catch (e) {
      console.log(`voucher reminders for chat ${chatId} failed: ${e.stack || e}`);
    }
  }
}

// Sunday 8pm local: the cats crown the week's winner before Monday's reset.
export async function sendWeeklyRecap(env, now, paused = null, chats = null) {
  paused ??= await pausedChats(env, now);
  chats ??= await cronChats(env);
  for (const chat_id of chats) {
    try {
      if (paused.has(chat_id)) continue;
      const tz = await getTz(env, chat_id);
      const p = localParts(now, tz);
      if (p.wd !== 0 || p.h !== 20) continue;
      const ymd = `${p.y}-${p.mo}-${p.d}`;
      await dailyPost(env, chat_id, 'last_weekly', ymd, async () => {
        const s = await choreStats(env, chat_id, weekStart(now, tz));
        if (!s.total && !s.expired) return null;

        const lines = ['🏁 <b>Weekly wrap from Latte &amp; Mocha</b>'];
        if (s.people.length) {
          const [winner, winnerItems] = s.people[0];
          // Level on points is a tie; the ✅ counts behind it may differ.
          const top = s.people.filter(([who]) => s.score.get(who) === s.score.get(winner));
          const tie = top.length > 1;
          const streak = tie ? 0 : await winnerStreak(env, chat_id, tz, winner);
          const bonus = bonusLine(weekStart(now, tz), now, tz, { now });
          if (bonus) lines.push(bonus);
          lines.push(tie
            ? `It's a tie between ${top.map(([who]) => esc(who)).join(' and ')} at ${s.boosted ? `${s.score.get(winner)} pts` : `${winnerItems.length} ✅`} each — the cats demand a tiebreaker chore.`
            : `🥇 ${esc(winner)} takes the week with ${tallyText(s, winner, winnerItems)}!` +
              (streak >= 1 ? ` 🔥 ${streak + 1} weeks running!` : ''));
          for (const [who, items] of s.people.slice(top.length)) lines.push(`• ${esc(who)}: ${tallyText(s, who, items)}`);
        }
        // Only rows from before 9 Nov 2026, or a chore deleted under its nag,
        // can be expired now, so this line has all but retired.
        if (s.expired) lines.push(`🪦 ${s.expired} expired unclaimed. The cats saw everything.`);
        lines.push('Scores reset Monday. /stats anytime.');
        return { html: lines.join('\n') };
      });
    } catch (e) {
      console.log(`weekly recap for chat ${chat_id} failed: ${e.stack || e}`);
    }
  }
}

// The digest's text and buttons for a given set of firings: one line and one
// ✅ button per chore still nagging, so the message that says "this is still
// hanging over you" is also the place to say it no longer is — and, for a
// chore finished from this digest within the undo window, a struck line with
// ↩️ Not done, because that ✅ sits right under the thumb and a slip used to
// be final. The 8am send and every redraw after a tap go through here, with
// the ids the digest's buttons still carry, so a chore that fires later in
// the day never joins a digest about yesterday. Firings finished by another
// route drop off; scoped to the chat like every firing lookup. Always ends
// with OK: a digest with only ✅ buttons could not be put away without
// finishing something.
const DIGEST_BUTTONS = 25;
export async function digestView(env, chatId, firingIds, now = Date.now()) {
  const ids = [...new Set(firingIds.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  const rows = ids.length ? (await env.DB.prepare(
    `SELECT f.id, f.state, f.done_at, f.done_by, COALESCE(r.text, f.reminder_text, '?') AS text,
            r.assignee_name, r.assignee_user_id
     FROM firings f LEFT JOIN reminders r ON r.id = f.reminder_id
     WHERE f.chat_id = ? AND f.state IN ('nagging', 'done') AND f.id IN (${ids.map(() => '?').join(',')})
     ORDER BY f.id`
  ).bind(chatId, ...ids).all()).results : [];
  const nagging = rows.filter((r) => r.state === 'nagging');
  const undone = rows.filter((r) => r.state === 'done' && r.done_at != null && now - r.done_at <= UNDO_WINDOW_MS);
  const label = (text) => (text.length > 28 ? `${text.slice(0, 27)}…` : text);
  const buttons = undone.map((r) => [{ text: `↩️ Not done · ${label(r.text)}`, callback_data: `nd:${r.id}` }]);
  buttons.push([okButton()]);
  if (!nagging.length) {
    const lines = ['☀️ All caught up. The cats approve 😻'];
    for (const r of undone) lines.push(`😻 <s>${esc(r.text)}</s> — done by ${esc(r.done_by || 'someone')}`);
    return { html: lines.join('\n'), markup: { inline_keyboard: buttons } };
  }
  const who = (r) => r.assignee_name ? ` (${mentionHtml(r.assignee_name, r.assignee_user_id)})` : '';
  const lines = ['☀️ Mrow. Still waiting on:'];
  for (const r of nagging) lines.push(`• <b>${esc(r.text)}</b>${who(r)}`);
  for (const r of undone) lines.push(`😻 <s>${esc(r.text)}</s> — done by ${esc(r.done_by || 'someone')}`);
  const rows2 = nagging.slice(0, DIGEST_BUTTONS).map((r) => [{ text: `✅ Done · ${label(r.text)}`, callback_data: `dg:${r.id}` }]);
  if (nagging.length > DIGEST_BUTTONS) lines.push('<i>The rest can be finished from the pinned board.</i>');
  return { html: lines.join('\n'), markup: { inline_keyboard: [...rows2, ...buttons] } };
}

// 8am local: one summary of the day's chores per chat. Skipped when there is
// nothing due today and nothing still nagging.
export async function sendDigests(env, now, paused = null, chats = null) {
  paused ??= await pausedChats(env, now);
  chats ??= await cronChats(env);
  for (const chat_id of chats) {
    try {
      if (paused.has(chat_id)) continue;
      const tz = await getTz(env, chat_id);
      const p = localParts(now, tz);
      if (p.h !== 8) continue;
      const ymd = `${p.y}-${p.mo}-${p.d}`;
      await dailyPost(env, chat_id, 'last_digest', ymd, async () => {
        // Once-a-day dashboard refresh keeps the pinned countdowns honest even
        // when no chore event has touched it.
        await updateDashboard(env, chat_id);
        // The quick log pad too, so taps older than its week drop off it.
        await drawPad(env, chat_id);

        // The pinned board is refreshed this same minute and already carries
        // today's agenda, so a routine bulletin would only repeat it. The digest
        // speaks only when something was left hanging overnight — an overdue
        // one included, whatever its kind: nothing expires, so Done here always
        // still counts. (Recurring firings past their 24h were left out while
        // the same tick tombstoned them.)
        //
        // A chore the household parked is not "hanging": one postponed with
        // 📅 Tomorrow (fired_at ahead of now) or snoozed to a time still to
        // come (isHouseholdDeferred, in SQL) is due when they said, not this
        // morning — listing it with a ✅ under the thumb is how a chore that
        // was not even due got marked done by mistake.
        // Re-nags run before this digest. A card delivered since 08:00 already
        // says it, so leave that chore out. Check the persisted send, not just
        // next_nag_at: a failed send must still get its chance in the digest,
        // and another cron isolate must see the same decision.
        const morning = zonedEpoch(p.y, p.mo, p.d, 8, 0, tz);
        const nagging = await env.DB.prepare(
          `SELECT f.id FROM firings f JOIN reminders r ON r.id = f.reminder_id
           WHERE f.chat_id = ? AND f.state = 'nagging' AND r.paused = 0
             AND f.fired_at < ?
             AND NOT (f.snoozed_until IS NOT NULL AND f.next_nag_at IS NOT NULL
                      AND f.next_nag_at = f.snoozed_until AND f.next_nag_at > ?)
             AND NOT (f.nag_count > 0 AND EXISTS (
               SELECT 1 FROM sent_messages s
               WHERE s.chat_id = COALESCE(f.nag_chat_id, f.chat_id)
                 AND s.message_id = f.last_message_id
                 AND s.is_ephemeral = f.last_message_ephemeral
                 AND (s.is_ephemeral = 0 OR s.receiver_user_id = f.nag_user_id)
                 AND s.created_at >= ?))`
        ).bind(chat_id, now, now, morning).all();
        if (!nagging.results.length) return null;
        const view = await digestView(env, chat_id, nagging.results.map((f) => f.id));
        return view;
      });
    } catch (e) {
      console.log(`digest for chat ${chat_id} failed: ${e.stack || e}`);
    }
  }
}

async function fireDueReminders(env, now, paused = null) {
  const [due, pausedRows] = await env.DB.batch([
    env.DB.prepare('SELECT * FROM reminders WHERE paused = 0 AND next_fire_at IS NOT NULL AND next_fire_at <= ?').bind(now),
    env.DB.prepare('SELECT chat_id FROM settings WHERE paused_until > ?').bind(now),
  ]);
  const results = due.results || [];
  if (!results.length) return;

  paused ??= new Set((pausedRows.results || []).map((r) => r.chat_id));
  for (const r of results) {
    try {
      if (paused.has(r.chat_id)) continue;
      const tz = await getTz(env, r.chat_id);
      await fireReminder(env, r, now, tz);
    } catch (e) {
      console.log(`firing reminder ${r.id} failed: ${e.stack || e}`);
    }
  }
}

// Exported so the claims below can be pinned directly, without driving eight
// unrelated cron steps to reach them.
//
// The due firings, their chores and the paused chats are one round trip; the
// chore used to be read again for every firing. Each re-nag is then its claim,
// the replacement send, its conditional write and retirement of the old card.
export async function renagPending(env, now, paused = null) {
  // Due re-nags. A NULL next_nag_at is due too: until 20 Oct 2026 an overdue
  // one-off was parked that way, and such a row simply picks the hourly nag
  // back up. (The clause used to take anything a day old as well, for the
  // expiry that no longer happens.)
  const due = "state = 'nagging' AND (next_nag_at IS NULL OR next_nag_at <= ?)";
  const [firings, chores, pausedRows] = await env.DB.batch([
    env.DB.prepare(`SELECT * FROM firings WHERE ${due}`).bind(now),
    env.DB.prepare(
      `SELECT r.* FROM reminders r WHERE r.id IN (SELECT f.reminder_id FROM firings f WHERE f.state = 'nagging'
         AND (f.next_nag_at IS NULL OR f.next_nag_at <= ?))`
    ).bind(now),
    env.DB.prepare('SELECT chat_id FROM settings WHERE paused_until > ?').bind(now),
  ]);
  const results = firings.results || [];
  if (!results.length) return;
  const byId = new Map((chores.results || []).map((r) => [r.id, r]));

  paused ??= new Set((pausedRows.results || []).map((r) => r.chat_id));
  for (const f of results) {
    try {
      if (paused.has(f.chat_id)) continue; // vacation freezes nags
      const r = byId.get(f.reminder_id) || null;
      if (!r) {
        // A firing whose chore has gone is not a task anyone can do: it is
        // closed as expired, the one place that state is still written. The
        // claim binds this tick's fired_at as well as the state — a snapshot
        // a resume may have moved since. The winner also takes the card down
        // — it kept live buttons for a chore that no longer existed until the
        // sweep reached it a day later.
        const claim = await env.DB.prepare(
          "UPDATE firings SET state = 'expired', next_nag_at = NULL WHERE id = ? AND state = 'nagging' AND fired_at = ?"
        ).bind(f.id, f.fired_at).run();
        if (claim.meta.changes) {
          await Promise.all([
            f.last_message_id ? deleteNag(env, f) : null,
            f.last_sticker_id ? deleteMessage(env, nagChat(f), f.last_sticker_id) : null,
          ]);
        }
        continue;
      }
      // /pause freezes in-flight nags too.
      if (r.paused) continue;
      const tz = await getTz(env, f.chat_id);
      // Quiet hours: nothing nags overnight — anything due now waits for 8am
      // instead.
      const wake = deferQuietHours(now, tz);
      if (wake > now) {
        if (f.next_nag_at != null && f.next_nag_at <= now) {
          await env.DB.prepare(
            "UPDATE firings SET next_nag_at = ? WHERE id = ? AND state = 'nagging' AND next_nag_at = ?"
          ).bind(wake, f.id, f.next_nag_at).run();
        }
        continue;
      }

      // Nothing expires (9 Nov 2026): past its 24h a firing of any kind keeps
      // nagging hourly on the ⏰ card until someone finishes or deletes the
      // chore, or its next occurrence supersedes it (fireReminder). A
      // recurring occurrence used to be tombstoned here instead, "expired
      // unclaimed" — a chore nobody had marked done just vanished.
      const overdue = isOverdue(f, now);
      // Not due yet (a NULL next_nag_at is due: see the clause above).
      if (f.next_nag_at != null && f.next_nag_at > now) continue;

      const intervals = JSON.parse(r.nag_intervals);
      const nagCount = f.nag_count + 1;
      // Never below a minute: a row poisoned with [null] or [0] (the editor
      // once stored any value it was handed) re-nagged every tick forever.
      const interval = overdue ? OVERDUE_NAG_MIN
        : Math.max(1, Number(intervals[Math.min(nagCount, intervals.length - 1)]) || 15);
      // Claim this re-nag before any sends: an overlapping cron tick loses the
      // compare-and-swap, and a Done/snooze landing mid-send isn't clobbered.
      // The chore was read at the top of the tick, so the claim also checks it
      // is still unpaused: a /pause landing since must not be answered with a
      // fresh nag.
      const next = deferQuietHours(now + interval * 60000, tz);
      const claim = await env.DB.prepare(
        `UPDATE firings SET nag_count = ?, next_nag_at = ? WHERE id = ? AND state = 'nagging' AND next_nag_at IS ?
           AND EXISTS (SELECT 1 FROM reminders WHERE id = firings.reminder_id AND paused = 0)
           AND NOT EXISTS (SELECT 1 FROM settings WHERE chat_id = firings.chat_id AND paused_until > ?)`
      ).bind(nagCount, next, f.id, f.next_nag_at, now).run();
      if (!claim.meta.changes) continue;

      const outcome = await replaceNag(env, { ...f, next_nag_at: next },
        overdue ? overdueHtml(r, f.fired_at, tz, { ...f, nag_count: nagCount }) : nagHtml(r, nagCount, f.cat, f.id),
        nagButtons(f.id, isScored(f)), { silent: nagCount === 1 });
      if (outcome === 'rejected') {
        // A definite rejection did not escalate the nag. Retry within five
        // minutes without clobbering a snooze, Done or another replacement.
        const retry = deferQuietHours(now + Math.min(interval, 5) * 60000, tz);
        await env.DB.prepare(
          `UPDATE firings SET nag_count = ?, next_nag_at = ?
           WHERE id = ? AND state = 'nagging' AND nag_count = ? AND next_nag_at = ?
             AND last_message_id IS ? AND nag_user_id IS ? AND snoozes_used = ?`
        ).bind(f.nag_count, retry, f.id, nagCount, next, f.last_message_id, f.nag_user_id ?? null, f.snoozes_used).run();
      }
      // Self-heal: recreate the dashboard if it is missing (e.g. deleted by hand
      // or the nag predates the dashboard feature).
      await updateDashboard(env, f.chat_id);
    } catch (e) {
      console.log(`re-nag for firing ${f.id} failed: ${e.stack || e}`);
    }
  }
}
