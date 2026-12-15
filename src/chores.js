// Chore actions shared by typed commands, dashboard buttons, and the cron:
// create, find, delete, pause/resume, complete-early, and vacation wake-up.

import { sendMessage, sendPrivate, deleteMessage, esc, mentionHtml, okButton, messageIsGone,
         retimeSentMessage, RECEIPT_TTL_MS, SENT_TTL_MS, msgRef, editMessage } from './tg.js';
import { nextOccurrence, advanceOccurrence, deferQuietHours, localParts } from './time.js';
import { ParseError } from './parse.js';
import { isScored, CREDIT_SEP } from './household.js';
import { deleteNag, nagChat, nagRef, showPausedCard, editNag, sendNag, deleteNagRef,
         completeFiring, isHouseholdDeferred, isOverdue, firingCard, stashStatement, readNested,
         OVERDUE_NAG_MIN, nagGap } from './nag.js';
import { updateDashboard, later, cadence, fmtWhen } from './dashboard.js';
import { fireReminder } from './firing.js';
import { coverChildren, uncoverChildren, coverLine } from './nesting.js';

// Done completes the chore from its confirmation: an assigned chore's private
// copy is the only message its owner sees until the nag, and a private nag
// sent while they are offline may never be seen at all — so the one message
// that reliably reached them must be able to finish the job (see c: in
// handlers.js). Undo removes the chore that was just made; OK clears the
// confirmation — and the command it was typed in, which is kept on show until
// then so a misread chore can be compared against what was actually typed, and
// copied back. Undo deliberately leaves the command standing: that is the case
// where the parse was wrong and the text is about to be needed again. Done
// carries the command id too, so its receipt's OK still removes the command.
export function undoButtons(reminderId, sourceMsgId = null) {
  return { inline_keyboard: [
    [{ text: '✅ Done', callback_data: sourceMsgId ? `c:${reminderId}:${sourceMsgId}` : `c:${reminderId}` }],
    [
      { text: '↩️ Undo', callback_data: `u:${reminderId}` },
      okButton(sourceMsgId),
    ],
  ] };
}

// Chores are addressed by name ("/done nails"); bare numbers still work as
// the legacy handles.
export async function findReminder(env, chatId, args, cmd = 'delete') {
  const raw = String(args).replace('#', '').trim();
  const { results } = await env.DB.prepare('SELECT * FROM reminders WHERE chat_id = ?').bind(chatId).all();
  if (!raw) {
    // The example is one of this household's own chores, ready to tap-copy,
    // rather than "nails", which nobody here has.
    const err = new ParseError(`Which chore? e.g. /${cmd} nails (see /list).`);
    const first = [...results].sort((a, b) => (a.display_num || 0) - (b.display_num || 0))[0];
    err.html = first
      ? `😿 Which chore? e.g. <code>/${esc(cmd)} ${esc(first.text)}</code> — see /list.`
      : '😺 No chores yet — add one with <code>/chore trash 7pm daily</code>.';
    throw err;
  }
  // Only an argument that is nothing but a number is a legacy handle — a name
  // that merely starts with digits ("10pm meds") must reach the name match.
  if (/^\d+$/.test(raw)) {
    const num = parseInt(raw, 10);
    const r = results.find((x) => x.display_num === num);
    if (r) return r;
    throw new ParseError(`No chore ${num} here. See /list.`);
  }
  const q = raw.toLowerCase();
  // A name typed in full means that chore, even when a longer one contains it:
  // "trash" beside "trash bins" was ambiguous, with no more specific spelling
  // left to type and no number on show to fall back on.
  const exact = results.filter((x) => x.text.toLowerCase() === q);
  if (exact.length === 1) return exact[0];
  const matches = exact.length ? exact : results.filter((x) => x.text.toLowerCase().includes(q));
  if (matches.length === 1) return matches[0];
  if (!matches.length) {
    // A slip of the thumb ("/done trsh") is offered the chore it is a letter
    // or two away from, as a command to tap-copy — offered, not acted on: a
    // near miss can also be a different real word ("cook" beside "book
    // flights"), and the chore it names may simply be gone.
    const near = results.filter((x) => nearMiss(q, x.text.toLowerCase()));
    const err = new ParseError(`The cats can't find a chore matching "${raw}". See /list.`);
    if (near.length === 1) {
      err.html = `😿 No chore called "${esc(raw)}" — did you mean <b>${esc(near[0].text)}</b>? ` +
        `<code>/${esc(cmd)} ${esc(near[0].text)}</code>`;
    }
    throw err;
  }
  // Two chores with the same name have only their number left to tell them
  // apart, so the refusal says it for those and for nothing else.
  const twins = exact.length > 1;
  const names = matches.map((x) => (twins ? `${x.text} (/${cmd} ${x.display_num})` : x.text));
  throw new ParseError(`"${raw}" matches: ${names.join(', ')} — ${twins ? 'use the number' : 'be more specific'}.`);
}

// Whether a typed name is a typo of a chore's name, or of one of its words:
// within one edit (an insertion, deletion, substitution or swapped pair) for
// short words, two from eight letters on. Under four letters nothing is close
// enough to be sure of.
function nearMiss(typed, name) {
  if ([...typed].length < 4) return false;
  const limit = typed.length >= 8 ? 2 : 1;
  const words = name.split(/\s+/);
  const spans = [name];
  // A typed phrase of n words is compared with each run of n words in the name.
  const n = typed.split(/\s+/).length;
  for (let i = 0; i + n <= words.length; i++) spans.push(words.slice(i, i + n).join(' '));
  return spans.some((s) => Math.abs(s.length - typed.length) <= limit && editDistance(typed, s, limit) <= limit);
}

// Damerau–Levenshtein (optimal string alignment), stopping once past `limit`.
function editDistance(a, b, limit) {
  let prev2 = null;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      if (prev2 && i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, prev2[j - 2] + 1);
      cur.push(v);
      best = Math.min(best, v);
    }
    if (best > limit) return best;
    prev2 = prev;
    prev = cur;
  }
  return prev[b.length];
}

// Allocate inside the INSERT: concurrent requests cannot read the same gap.
const FREE_NUMBER = `(SELECT MIN(candidate) FROM (
  SELECT 1 AS candidate UNION ALL
  SELECT display_num + 1 FROM reminders WHERE chat_id = ? AND display_num > 0
) WHERE NOT EXISTS (SELECT 1 FROM reminders WHERE chat_id = ? AND display_num = candidate))`;

export async function createReminder(env, chatId, p, by, tz) {
  const res = await reminderInsert(env, chatId, p, by).run();
  const id = res.meta.last_row_id;
  await updateDashboard(env, chatId);
  return { id, html: confirmHtml(by, p, tz) };
}

// The chore's INSERT. `gated` makes it a no-op unless the statement before it
// in the batch changed a row — a draft's claim (createFromDraft).
export function reminderInsert(env, chatId, p, by, { gated = false } = {}) {
  const cols = `INSERT INTO reminders (chat_id, display_num, text, assignee_name, assignee_user_id, schedule_kind,
       schedule_detail, next_fire_at, nag_intervals, created_by, created_at, scored)`;
  const values = `?, ${FREE_NUMBER}, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?`;
  return env.DB.prepare(gated ? `${cols} SELECT ${values} WHERE changes() = 1` : `${cols} VALUES (${values})`).bind(
    chatId, chatId, chatId, p.text, p.assigneeName, p.assigneeUserId, p.kind,
    JSON.stringify(p.detail), p.firstFireAt, JSON.stringify(p.nagIntervals), by, Date.now(),
    p.scored != null ? (p.scored ? 1 : 0) : 1
  );
}

// A wizard's draft becomes its chore: the draft is claimed (a second tap or
// reply racing this one loses the conditional delete) and the chore inserted
// in one transaction, one round trip. Null when the claim was lost.
export async function createFromDraft(env, draft, p, by, tz) {
  // A month interval with no stated day repeats on its first fire's, as
  // parseRemind does for a typed time: without a day every hop re-clamps from
  // the last one, and "the 31st" walks down to the 28th and stays there.
  if (p.kind === 'interval' && p.detail?.months && p.detail.dom == null && p.firstFireAt != null) {
    p = { ...p, detail: { ...p.detail, dom: localParts(p.firstFireAt, tz).d } };
  }
  const [claim, ins] = await env.DB.batch([
    env.DB.prepare('DELETE FROM drafts WHERE id = ? AND chat_id = ?').bind(draft.id, draft.chat_id),
    reminderInsert(env, draft.chat_id, p, by, { gated: true }),
  ]);
  if (!claim.meta.changes || !ins.meta.changes) return null;
  await updateDashboard(env, draft.chat_id);
  return { id: ins.meta.last_row_id, html: confirmHtml(by, p, tz) };
}

// The one confirmation shape, public or private: who added what, for whom,
// whether it scores, and when it first fires with its cadence. The public
// line used to say only the time, and neither said chore or reminder — so
// /chore x 7pm and /remind x 7pm confirmed identically. The marker is the
// board's: a chore is the default, the reminder is the thing worth flagging.
function confirmHtml(by, p, tz) {
  const forWho = p.assigneeName ? ` for ${mentionHtml(p.assigneeName, p.assigneeUserId)}` : '';
  const kind = isScored({ scored: p.scored }) ? '' : ' · <i>reminder</i>';
  const each = p.kind !== 'once'
    ? ` · ${cadence({ schedule_kind: p.kind, schedule_detail: JSON.stringify(p.detail) })}` : '';
  return `📝 ${esc(by)} added <b>${esc(p.text)}</b>${forWho}${kind}\n` +
    `First nag: ${fmtWhen(p.firstFireAt, tz)}${each}`;
}

// Exactly one confirmation per new chore, never two saying the same thing.
//
// An unassigned chore is the household's problem, so the public line is the
// confirmation and carries the Undo. An assigned one is deliberately not
// announced — that would hand the group what its private nag hides — so the
// creator's own private copy is the only one. Either way the pinned dashboard
// lists it, so nothing is lost by keeping this to a single message. The public
// one is silent: the group just watched the command being typed.
export async function confirmNewChore(env, ctx, by, p, tz, id, html) {
  const buttons = undoButtons(id, p.sourceMsgId);
  if (p.assigneeName || p.assigneeUserId) return sendPrivate(env, ctx, html, buttons);
  return sendMessage(env, ctx.chatId, html, buttons, { silent: true });
}

// "now" reminders fire on the spot instead of waiting for the next cron tick.
// `dueAt` is the first slot the caller just wrote: when that is still ahead,
// there is nothing to fire and no need to read the row back to find out.
export async function fireIfDue(env, id, tz, { dueAt } = {}) {
  if (dueAt != null && dueAt > Date.now() + 500) return;
  const row = await env.DB.prepare('SELECT * FROM reminders WHERE id = ?').bind(id).first();
  if (!row || row.next_fire_at == null || row.next_fire_at > Date.now() + 500) return;
  // Vacation mode is a household-wide "not now", and this is the one fire path
  // that doesn't go through the cron loop's paused-chat filter. Without the
  // check a chore added during /pause all nagged once on the spot and wakeChat
  // then deleted the nag — a reminder that shouted and vanished. Leaving
  // next_fire_at alone means the wake rolls it and the cron picks it up.
  if (await chatPaused(env, row.chat_id)) return;
  await fireReminder(env, row, Date.now(), tz);
}

// Vacation mode: the whole household said "not now". Exported because three
// other paths need exactly this predicate and a fourth copy of it would be the
// one that drifts.
export async function chatPaused(env, chatId) {
  const st = await env.DB.prepare('SELECT paused_until FROM settings WHERE chat_id = ?')
    .bind(chatId).first();
  return Boolean(st && st.paused_until && st.paused_until > Date.now());
}

// `by` names the person in the log line. A deletion removes the chore for
// everyone, so when it is triggered from a nag the log goes to the group even
// though the nag itself may have been private — both of you need to see it.
// Removes a chore and every live nag it has, and stashes the row in trash for
// a day so a `t:` button can bring it back. Returns the trash id. Shared by
// /delete and the confirmation's Undo: the nagging firings are hard-deleted,
// not expired, so an intentional removal never counts as "expired unclaimed"
// in stats — and both removals are reversible, since the Undo button sits on
// a confirmation for up to a day and the chore may have fired since.
export async function removeReminder(env, r, { onClaim } = {}) {
  const removal = removalStatements(env, r);
  const { won, trashId, firings } = removal.read(await env.DB.batch(removal.statements));
  if (!won) return null;
  // Said as soon as it is true; the cards come down after.
  if (onClaim) await onClaim();
  await later(env, () => takeDownCards(env, firings));
  return trashId;
}

// The removal as statements, for a batch of the caller's own (the Mini App's
// reply reads the board in the same one): the live nags are read and removed,
// the chore deleted and stashed, in one transaction. `read` takes their
// answers and gives the trash id and the rows whose cards come down.
export function removalStatements(env, r) {
  // Conditional all the way down, as deleteTapped is: a second delete of the
  // same chore (the chat's 🗑 and the Mini App at once) finds it gone, stashes
  // nothing and says so — it used to post a second log line whose Undo then
  // clashed with the first one's restore.
  return {
    statements: [
      env.DB.prepare("SELECT * FROM firings WHERE reminder_id = ? AND state = 'nagging'").bind(r.id),
      env.DB.prepare(
        'INSERT INTO trash (chat_id, payload, created_at) SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM reminders WHERE id = ?)'
      ).bind(r.chat_id, JSON.stringify(r), Date.now(), r.id),
      env.DB.prepare('DELETE FROM reminders WHERE id = ? AND changes() = 1').bind(r.id),
      env.DB.prepare("DELETE FROM firings WHERE reminder_id = ? AND state = 'nagging' AND changes() = 1").bind(r.id),
    ],
    read: ([firings, stash, gone]) => (gone.meta.changes
      ? { won: true, trashId: stash.meta.last_row_id, firings: firings.results || [] }
      : { won: false, trashId: null, firings: [] }),
  };
}

function takeDownCards(env, firings) {
  return Promise.all(firings.flatMap((f) => [
    f.last_message_id ? deleteNag(env, f) : null,
    f.last_sticker_id ? deleteMessage(env, nagChat(f), f.last_sticker_id) : null,
  ]));
}

// Every column restoreReminder puts back, which is every column a reminder
// has (test/speed.test.js holds the two lists together): the stash a 🗑 tap
// builds in SQL, from the row as the delete found it.
export const REMINDER_COLUMNS = ['id', 'chat_id', 'text', 'assignee_name', 'assignee_user_id', 'display_num',
  'schedule_kind', 'schedule_detail', 'next_fire_at', 'nag_intervals', 'paused', 'created_by', 'created_at',
  'scored', 'parent_id'];

// 🗑 on a nag, in one round trip: the chore is stashed, deleted and its live
// nags removed only if the tapped firing is in this chat, belongs to the
// tapper when it is a private nag, and still has its chore — the conditions
// the old reads checked first, now the first write's own. Each later write
// goes only if the one before it did (changes()). The rows read first say why
// a lost claim lost, and are the chore and the cards a won one takes down.
// Returns { won, firing, reminder, removed: { trashId, firings } }.
export async function deleteTapped(env, firingId, chatId, userId) {
  const reminderOf = '(SELECT reminder_id FROM firings WHERE id = ? AND chat_id = ?)';
  const [f, r, live, stash, gone] = await env.DB.batch([
    env.DB.prepare('SELECT * FROM firings WHERE id = ? AND chat_id = ?').bind(firingId, chatId),
    env.DB.prepare(
      `SELECT r.* FROM reminders r JOIN firings f ON f.reminder_id = r.id AND r.chat_id = f.chat_id
       WHERE f.id = ? AND f.chat_id = ?`
    ).bind(firingId, chatId),
    env.DB.prepare(`SELECT * FROM firings WHERE reminder_id = ${reminderOf} AND state = 'nagging'`)
      .bind(firingId, chatId),
    env.DB.prepare(
      `INSERT INTO trash (chat_id, payload, created_at)
       SELECT r.chat_id, json_object(${REMINDER_COLUMNS.map((c) => `'${c}', r.${c}`).join(', ')}), ?
       FROM reminders r JOIN firings f ON f.reminder_id = r.id AND r.chat_id = f.chat_id
       WHERE f.id = ? AND f.chat_id = ? AND f.state = 'nagging'
         AND (f.last_message_ephemeral = 0 OR f.nag_user_id IS NULL OR f.nag_user_id = ?)`
    ).bind(Date.now(), firingId, chatId, userId),
    env.DB.prepare(`DELETE FROM reminders WHERE id = ${reminderOf} AND changes() = 1`).bind(firingId, chatId),
    env.DB.prepare(
      `DELETE FROM firings WHERE reminder_id = ${reminderOf} AND state = 'nagging' AND changes() = 1`
    ).bind(firingId, chatId),
  ]);
  const won = Boolean(stash.meta.changes && gone.meta.changes);
  return {
    won,
    firing: (f.results || [])[0] || null,
    reminder: (r.results || [])[0] || null,
    removed: won ? { trashId: stash.meta.last_row_id, firings: live.results || [] } : null,
  };
}

// Puts a trashed reminder row back, under its old id: AUTOINCREMENT never
// reuses one, so it is free, and the firings that still point at it — the
// done history, and a firing being un-done — line up again. The number is
// reclaimed if still free, else the smallest unused. `nextFireAt` overrides
// the stored slot: a one-off with nothing scheduled was nagging when it went,
// so a plain restore makes it due now and it nags again; an undone Done wants
// the firing it already has, not a second one.
export async function restoreReminder(env, r, { nextFireAt } = {}) {
  const slot = nextFireAt !== undefined ? nextFireAt
    : r.next_fire_at != null ? r.next_fire_at : Date.now();
  await env.DB.prepare(
    `INSERT INTO reminders (id, chat_id, display_num, text, assignee_name, assignee_user_id, schedule_kind,
       schedule_detail, next_fire_at, nag_intervals, paused, created_by, created_at, scored, parent_id)
     VALUES (?, ?, CASE WHEN ? > 0 AND NOT EXISTS
       (SELECT 1 FROM reminders WHERE chat_id = ? AND display_num = ?)
       THEN ? ELSE ${FREE_NUMBER} END, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(
    r.id, r.chat_id, r.display_num ?? null, r.chat_id, r.display_num ?? null,
    r.display_num ?? null, r.chat_id, r.chat_id, r.text, r.assignee_name, r.assignee_user_id, r.schedule_kind,
    r.schedule_detail, slot, r.nag_intervals,
    r.paused ? 1 : 0, r.created_by, r.created_at, r.scored != null ? r.scored : 1, r.parent_id ?? null
  ).run();
  return r.id;
}

// A ↩️ tap's reads in one round trip: the done firing (scoped to the chat the
// tap came from), its chore, the stash its completion left, and whether a
// later occurrence has fired since. Returns { firing, read } for undoCompletion
// and undoEarly.
export async function undoReads(env, firingId, chatId) {
  const [f, r, t, l] = await env.DB.batch([
    env.DB.prepare('SELECT * FROM firings WHERE id = ? AND chat_id = ?').bind(firingId, chatId),
    env.DB.prepare(
      `SELECT r.* FROM reminders r JOIN firings f ON f.reminder_id = r.id
       WHERE f.id = ? AND f.chat_id = ?`
    ).bind(firingId, chatId),
    env.DB.prepare(
      "SELECT * FROM trash WHERE chat_id = ? AND json_extract(payload, '$._firing') = ? ORDER BY id DESC LIMIT 1"
    ).bind(chatId, firingId),
    env.DB.prepare(
      `SELECT 1 AS x FROM firings later JOIN firings f ON later.reminder_id = f.reminder_id
       WHERE f.id = ? AND later.id > f.id LIMIT 1`
    ).bind(firingId),
  ]);
  const one = (res) => (res.results || [])[0] || null;
  return { firing: one(f), read: { reminder: one(r), trashed: one(t), later: one(l) } };
}

// How long a Done can be taken back. The trash that holds a finished one-off
// is pruned after a day, so that is the bound for every kind.
export const UNDO_WINDOW_MS = 86400000;

// Takes back a Done: the firing returns to nagging with its credit removed,
// a finished one-off comes back from the trash (with nothing scheduled — the
// firing it already has is the occurrence), and the card is redrawn as what
// it should be showing. A postponed firing (fired_at ahead) simply waits for
// the time the household chose; an overdue one nags again within the hour.
// Every step is bound to the done row that was read, so a second tap loses.
// Returns { ok } or { ok: false, why: 'late' | 'gone' }.
// `read`: the chore and the completion's stash, when the caller read them in
// its own batch (undoReads) — { reminder, trashed }, each a row or null.
export async function undoCompletion(env, firing, by, tz, { onClaim, announce = true, read = null } = {}) {
  const now = Date.now();
  if (firing.state !== 'done' || firing.done_at == null || now - firing.done_at > UNDO_WINDOW_MS) {
    return { ok: false, why: 'late' };
  }
  let r = read ? read.reminder
    : await env.DB.prepare('SELECT * FROM reminders WHERE id = ?').bind(firing.reminder_id).first();
  let trashed = null;
  if (!r) {
    // Only a finished one-off is stashed by its completion, under this
    // firing's id. A chore missing for any other reason was deleted since, and
    // bringing it back is the delete's Undo's job, not this one's.
    trashed = read ? read.trashed : await env.DB.prepare(
      "SELECT * FROM trash WHERE chat_id = ? AND json_extract(payload, '$._firing') = ? ORDER BY id DESC LIMIT 1"
    ).bind(firing.chat_id, firing.id).first();
    if (!trashed) return { ok: false, why: 'gone' };
    r = JSON.parse(trashed.payload);
  }
  const nextNag = firing.fired_at > now ? firing.fired_at
    : isOverdue(firing, now) ? deferQuietHours(now + OVERDUE_NAG_MIN * 60000, tz)
    : firing.snoozed_until > now ? firing.snoozed_until
    : deferQuietHours(now + nagGap(r.nag_intervals) * 60000, tz);
  const claim = await env.DB.prepare(
    `UPDATE firings SET state = 'nagging', done_by = NULL, done_at = NULL, next_nag_at = ?
     WHERE id = ? AND state = 'done' AND done_at = ?
       AND NOT EXISTS (SELECT 1 FROM firings newer WHERE newer.reminder_id = firings.reminder_id AND newer.id > firings.id)`
  ).bind(nextNag, firing.id, firing.done_at).run();
  if (!claim.meta.changes) return { ok: false, why: 'late' };
  if (onClaim) await onClaim();
  await uncoverChildren(env, firing.chat_id, firing.id, tz);
  if (trashed) {
    await restoreReminder(env, r, { nextFireAt: null });
    await env.DB.prepare('DELETE FROM trash WHERE id = ?').bind(trashed.id).run();
  }
  firing = await env.DB.prepare('SELECT * FROM firings WHERE id = ?').bind(firing.id).first() || firing;
  // The Done's celebration sticker goes with the Done (completeFiring left it
  // in last_sticker_id), so a second Done does not leave two in the chat.
  if (firing.last_sticker_id) {
    await Promise.all([
      deleteMessage(env, nagChat(firing), firing.last_sticker_id),
      env.DB.prepare('UPDATE firings SET last_sticker_id = NULL WHERE id = ? AND last_sticker_id = ?')
        .bind(firing.id, firing.last_sticker_id).run(),
    ]);
    firing = { ...firing, last_sticker_id: null };
  }
  const [html, markup] = firingCard(r, firing, tz, now);
  await redrawNag(env, firing, html, markup);
  // The receipt had been given two hours; as a nag again it gets its day back.
  if (firing.last_message_id) await retimeSentMessage(env, nagChat(firing), nagRef(firing), SENT_TTL_MS);
  // Accountability is household-wide: the group hears the credit was withdrawn.
  if (announce) {
    await sendMessage(env, firing.chat_id,
      `↩️ <b>${esc(r.text)}</b> — not done after all, says ${esc(by)}.`, null,
      { silent: true, ttl: RECEIPT_TTL_MS });
  }
  await updateDashboard(env, firing.chat_id);
  return { ok: true };
}

// A postponement a week or more out usually crosses the chore's next
// occurrence, and fireReminder drops a postponed nag as superseded when that
// occurrence arrives first — so "📅 2 weeks" on a weekly chore would have
// meant one week, on the old schedule. The schedule moves past it instead:
// every occurrence up to the postponed nag is skipped, the next one lands
// after it. Compare-and-swap like every other move of next_fire_at; a fire
// that wins the race just means nothing was skipped. Returns how many were.
export async function skipPastPostponement(env, r, until, tz) {
  if (r.schedule_kind === 'once' || r.next_fire_at == null || r.next_fire_at > until) return 0;
  const detail = JSON.parse(r.schedule_detail);
  const next = advanceOccurrence(r.schedule_kind, detail, r.next_fire_at, until, tz);
  if (next == null) return 0;
  let skipped = 0;
  for (let t = r.next_fire_at; t != null && t <= until && skipped < 100;
    t = nextOccurrence(r.schedule_kind, detail, t, tz)) skipped++;
  const res = await env.DB.prepare('UPDATE reminders SET next_fire_at = ? WHERE id = ? AND next_fire_at = ?')
    .bind(next, r.id, r.next_fire_at).run();
  return res.meta.changes ? skipped : 0;
}

// `onClaim` runs once the chore is gone, before the log and the board — where
// a tap's toast goes. `removed`: the removal, when the caller made it in a
// batch of its own (deleteTapped, the Mini App's reply). Returns the trash id,
// which the log's Undo carries (and the Mini App's).
export async function deleteReminder(env, r, ctx = null, by = null, { onClaim, removed = null } = {}) {
  const chatId = r.chat_id;
  let gone = removed;
  if (!gone) {
    const removal = removalStatements(env, r);
    gone = removal.read(await env.DB.batch(removal.statements));
  }
  // Someone else's delete got there first: theirs posts the log.
  if (gone.won === false) return null;
  if (onClaim) await onClaim();
  // OK dismisses the log once everyone has seen it; Undo restores the chore.
  const undo = { inline_keyboard: [[
    { text: '↩️ Undo', callback_data: `t:${gone.trashId}` },
    { text: '✅ OK', callback_data: 'ok' },
  ]] };
  const html = by
    ? `🗑️ ${esc(by)} deleted <s>${esc(r.text)}</s>`
    : `🗑️ Deleted <s>${esc(r.text)}</s>`;
  // The cards and the log touch different messages, so they go together. The
  // stash learns the log's id, so an Undo from the Mini App can turn the line
  // into "Restored" as the log's own Undo does (restoredLog).
  await later(env, () => Promise.all([
    takeDownCards(env, gone.firings),
    (async () => {
      const ref = msgRef(ctx ? await sendPrivate(env, ctx, html, undo)
        : await sendMessage(env, chatId, html, undo, { silent: true }));
      if (!ref || ref.ephemeral || !gone.trashId) return;
      await env.DB.prepare("UPDATE trash SET payload = json_set(payload, '$._log', ?) WHERE id = ?")
        .bind(ref.id, gone.trashId).run()
        .catch((e) => console.log(`noting the delete log for ${gone.trashId} failed: ${e}`));
    })(),
  ]));
  await updateDashboard(env, chatId);
  return gone.trashId;
}

// The delete log, once its chore is back by another way than its own Undo:
// the line says so, and its Undo goes (it would only answer "too late").
export async function restoredLog(env, chatId, stash) {
  if (!stash._log) return;
  await editMessage(env, chatId, stash._log, `↩️ Restored <b>${esc(stash.text)}</b>`,
    { inline_keyboard: [[okButton()]] });
}

// Where a resumed chore's schedule lands. A pause must not cost the chore its
// place in the queue: an "every 8 days" chore that was due tomorrow is still
// due tomorrow. Only a slot that went by during the pause is recomputed, and
// an interval is advanced from its own anchor so the pause never shifts the
// date it has always fired on.
function resumeNextFire(r, now, tz) {
  if (r.next_fire_at != null && r.next_fire_at > now) return r.next_fire_at;
  // Nothing to advance from: a one-off is spent, and a null anchor handed to
  // an interval would count its gaps from 1970.
  if (r.schedule_kind === 'once' || r.next_fire_at == null) return r.next_fire_at;
  const next = advanceOccurrence(
    r.schedule_kind, JSON.parse(r.schedule_detail), r.next_fire_at, now, tz
  );
  return next != null ? next : r.next_fire_at;
}

// A pause freezes an in-flight nag, but fired_at kept ticking underneath it:
// pause a nagging chore for a day and the first tick after resume expired it
// with a public tombstone and a scored failure, for time nobody was asked to
// act in. Nothing expires any more, but the clock still says how long the
// chore has been nagging and when it turns ⏰ overdue, so resuming hands each
// live nag a fresh 24h, and a next_nag_at in the future — otherwise the cron
// would delete and re-send the card the very next minute, right after resume
// restored its buttons.
//
// What resume must not do is overwrite a time somebody chose. A firing snoozed
// into the future, or postponed with 📅 Tomorrow (which carries fired_at
// forward), already says when the household wants to hear about it; a resume
// that restamped those dragged a chore parked until tomorrow back to right now.
// Each restamp binds the pair it read, so a Done, a snooze, or a re-nag landing
// mid-resume simply wins.
//
// A *future* next_nag_at is not by itself a choice, though. The cron pushes one
// to 08:00 whenever a re-nag comes due in quiet hours, and an ordinary pending
// re-nag is always ahead of now — both are the bot's own scheduling. Nor is
// snoozes_used: it is a cap, and stayed set after a snooze had elapsed and the
// cron had pushed the next nag past the 24h, so a chore the household had
// just resumed was tombstoned hours later on that stale clock. What tells them
// apart is isHouseholdDeferred: the snooze's own time, still in force.
//
// Returns a Map of firing id → the columns the restamp wrote (so the caller
// can draw the card from the clock it just set), or false for a firing that
// kept the household's own deferral or whose swap was lost.
async function restampLiveNags(env, r, now, tz) {
  const { results } = await env.DB.prepare(
    "SELECT * FROM firings WHERE reminder_id = ? AND state = 'nagging'"
  ).bind(r.id).all();
  const nextNag = deferQuietHours(now + nagGap(r.nag_intervals) * 60000, tz);
  const restamped = new Map();
  for (const f of results || []) {
    if (isHouseholdDeferred(f, now)) {
      restamped.set(f.id, false);
      continue;
    }
    const upd = await env.DB.prepare(
      `UPDATE firings SET fired_at = ?, next_nag_at = ?, snoozed_until = NULL, snoozed_by = NULL
       WHERE id = ? AND state = 'nagging' AND fired_at = ? AND next_nag_at IS ?`
    ).bind(now, nextNag, f.id, f.fired_at, f.next_nag_at != null ? f.next_nag_at : null).run();
    restamped.set(f.id, upd.meta.changes
      ? { fired_at: now, next_nag_at: nextNag, snoozed_until: null, snoozed_by: null }
      : false);
  }
  return restamped;
}

// Put a live firing's card back on screen. Normally an edit of the card that
// is already there — reading "⏸️ Paused", or a receipt whose Done was taken
// back; but a card recorded before the sweep learned to spare live nags was
// deleted a day into the pause, and an edit of a deleted message leaves the
// board saying "nagging now" with nothing to tap until the next re-nag — or
// 08:00, if the resume landed in quiet hours. Only a message Telegram says is
// gone (or a firing with no card at all) earns a replacement.
export async function redrawNag(env, firing, html, markup) {
  if (firing.last_message_id) {
    const res = await editNag(env, firing, html, markup);
    if (res.ok || String(res.description || '').includes('not modified')) return;
    if (!messageIsGone(res.description)) return;
  }
  const ref = await sendNag(env, firing, html, markup, { silent: true });
  const upd = await env.DB.prepare(
    `UPDATE firings SET last_message_id = ?, last_message_ephemeral = ?
     WHERE id = ? AND state = 'nagging' AND last_message_id IS ? AND nag_user_id IS ?`
  ).bind(ref ? ref.id : null, ref && ref.ephemeral ? 1 : 0, firing.id, firing.last_message_id,
    firing.nag_user_id ?? null).run();
  if (!upd.meta.changes && ref) await deleteNagRef(env, firing, ref);
}

export async function setReminderPaused(env, r, pause, tz, by) {
  const now = Date.now();
  // Resuming what was never paused is not an event. /resume does not check
  // first, so a stray one used to restamp every live nag — handing a chore
  // that had been nagging since morning a fresh 24 hours and pushing its next
  // nag away — and to recompute a schedule nobody had frozen.
  if (!pause && !r.paused) return { firing: null, next: r.next_fire_at };
  let next = r.next_fire_at;
  let restamped = null;
  // The live nag is read back in the same batch as the flag's write.
  const liveNag = env.DB.prepare(
    "SELECT * FROM firings WHERE reminder_id = ? AND state = 'nagging' ORDER BY id DESC LIMIT 1"
  ).bind(r.id);
  let read;
  if (pause) {
    // Only the flag. Writing next_fire_at back as well was the one move of
    // that column with no compare-and-swap: a fire claimed between the read
    // and this write had its consumed slot put back, to fire again on resume.
    [, read] = await env.DB.batch([
      env.DB.prepare('UPDATE reminders SET paused = 1 WHERE id = ?').bind(r.id), liveNag,
    ]);
  } else {
    // Firings first: paused = 0 is what re-arms the cron, so a tick that sees
    // it must already be looking at the restamped clock.
    next = resumeNextFire(r, now, tz);
    restamped = await restampLiveNags(env, r, now, tz);
    [, read] = await env.DB.batch([
      env.DB.prepare('UPDATE reminders SET paused = 0, next_fire_at = ? WHERE id = ?').bind(next, r.id), liveNag,
    ]);
  }
  const firing = (read.results || [])[0] || null;
  if (firing) await later(env, async () => {
    if (pause) {
      await showPausedCard(env, firing, r, by, tz);
    } else if (firing.last_message_id) {
      // The card comes back as what the firing now is — a nag with a fresh
      // clock, or the 😴 notice of a deferral that survived the resume, in
      // the snoozer's name. This path used to draw its own cards and named
      // the resumer as the snoozer. The clock the restamp wrote is laid over
      // the row, so the card is drawn from what was just decided rather than
      // from whatever a re-read happens to return.
      const patch = restamped && restamped.get(firing.id);
      const [html, markup] = firingCard(r, patch ? { ...firing, ...patch } : firing, tz, now);
      await redrawNag(env, firing, html, markup);
    }
  });
  await updateDashboard(env, r.chat_id);
  return { firing, next };
}

// Doing a chore before it nags still deserves the credit: complete the
// upcoming occurrence now and advance the schedule past it, so the diligent
// never have to wait for the nag just to tap Done. Returns false when a race
// got there first and nothing else could be completed.
// `onClaim` runs the moment the occurrence is won, as in completeFiring.
export async function completeEarly(env, r, credit, tz, { onClaim } = {}) {
  const now = Date.now();
  const detail = JSON.parse(r.schedule_detail);
  // Day intervals describe the gap between completed chores. When one is done
  // early, restart that gap from today; advancing from the skipped due slot
  // would make an every-two-weeks chore due more than two weeks after the work
  // was actually done. Calendar schedules still advance past their claimed
  // slot, and a one-off is spent outright.
  const nextFireAt = r.schedule_kind === 'interval' && detail.days
    ? nextOccurrence(r.schedule_kind, detail, now, tz)
    : nextOccurrence(r.schedule_kind, detail, r.next_fire_at, tz);
  // D1 batches are transactions. Each dependent statement is gated by the
  // preceding write, so a lost slot is a no-op and any error rolls it all back.
  // A chore finished within half a cycle is not done early again: each Done
  // early consumes the next slot, so ten /done dishes used to log ten chores
  // and skip ten days of nags, and an interval chore (whose restart counts
  // from now) could be logged without end (pen test, 16 Nov 2026). Half the
  // gap to the slot after next: 12h for a daily chore, 3.5 days for a weekly.
  const gap = r.schedule_kind === 'interval' && detail.days ? detail.days * 86400000
    : nextFireAt != null && r.next_fire_at != null ? nextFireAt - r.next_fire_at : 0;
  const recent = `NOT EXISTS (SELECT 1 FROM firings WHERE reminder_id = ? AND state = 'done' AND done_at > ?)`;
  const consume = r.schedule_kind === 'once'
    ? env.DB.prepare(`DELETE FROM reminders WHERE id = ? AND next_fire_at = ? AND ${recent}`)
        .bind(r.id, r.next_fire_at, r.id, now - gap / 2)
    : env.DB.prepare(`UPDATE reminders SET next_fire_at = ? WHERE id = ? AND next_fire_at = ? AND ${recent}`)
        .bind(nextFireAt, r.id, r.next_fire_at, r.id, now - gap / 2);
  const nested = readNested(env, r.chat_id);
  const [claim, ins] = await env.DB.batch([
    consume,
    env.DB.prepare(
      `INSERT INTO firings (reminder_id, chat_id, reminder_text, fired_at, state, done_by, done_at, scored)
       SELECT ?, ?, ?, ?, 'done', ?, ?, ? WHERE changes() = 1`
    ).bind(r.id, r.chat_id, r.text, now, credit, now, r.scored != null ? r.scored : 1),
    env.DB.prepare(
      `INSERT INTO trash (chat_id, payload, created_at)
       SELECT ?, json_set(?, '$._firing', last_insert_rowid()), ? WHERE changes() = 1`
    ).bind(r.chat_id, JSON.stringify(r), now),
  ]);
  if (!claim.meta.changes) {
    // The occurrence fired while we looked — complete its live nag instead.
    const firing = await env.DB.prepare(
      "SELECT * FROM firings WHERE reminder_id = ? AND state = 'nagging' ORDER BY id DESC LIMIT 1"
    ).bind(r.id).first();
    return Boolean(firing && await completeFiring(env, firing, r, credit, tz,
      { onClaim: onClaim && (() => onClaim('done')) })) && firing.id;
  }
  const firingId = ins.meta.last_row_id;
  if (onClaim) await onClaim();
  // The receipt is the shared record — there is no nag message to edit. The
  // next slot is the one this batch just wrote.
  const { names: covered } = await coverChildren(env, r, firingId, tz, { nested: await nested });
  const next = r.schedule_kind === 'once' ? null : { next_fire_at: nextFireAt };
  await later(env, async () => {
    const receipt = earlyReceipt(r.text, credit, next && next.next_fire_at, tz, firingId, await covered);
    await sendMessage(env, r.chat_id, receipt.html, receipt.markup, { silent: true, ttl: RECEIPT_TTL_MS });
  });
  await updateDashboard(env, r.chat_id);
  return firingId;
}

// The done-early receipt, shared with 🤝 Together too, which redraws it with
// the wider credit. A solo credit carries the fix-up button, because tapping
// Done early when the work was actually shared shouldn't need an admin to
// repair; every credit carries ↩️ Not done, like every other receipt.
export function earlyReceipt(text, credit, nextFireAt, tz, firingId, covered = []) {
  const html = `😻 <s>${esc(text)}</s> — done early by ${esc(credit)}. The cats are impressed.` +
    (nextFireAt ? `\nNext: ${fmtWhen(nextFireAt, tz)}` : '') + coverLine(covered);
  const together = credit.includes(CREDIT_SEP) ? []
    : [{ text: '🤝 Together too', callback_data: `g:${firingId}` }];
  return { html, markup: { inline_keyboard: [[
    ...together,
    { text: '↩️ Not done', callback_data: `ne:${firingId}` },
    okButton(),
  ]] } };
}

// Takes back a Done early: the done row goes (it was never an occurrence),
// and the slot it consumed comes back from the stash — the reminder's old
// next_fire_at, or the whole one-off. Refused once a later occurrence has
// fired, since the slot would then be history, and after a day like every
// undo. The firing claim comes first, so a second tap has nothing to take.
// `read`: what undoReads fetched with the firing — { trashed, later,
// reminder } — so a tap pays one round trip for all of it.
export async function undoEarly(env, firing, by, tz, { onClaim, announce = true, read = null } = {}) {
  const now = Date.now();
  if (firing.state !== 'done' || firing.done_at == null || now - firing.done_at > UNDO_WINDOW_MS) {
    return { ok: false, why: 'late' };
  }
  const trashed = read ? read.trashed : await env.DB.prepare(
    "SELECT * FROM trash WHERE chat_id = ? AND json_extract(payload, '$._firing') = ? ORDER BY id DESC LIMIT 1"
  ).bind(firing.chat_id, firing.id).first();
  if (!trashed) return { ok: false, why: 'gone' };
  const before = JSON.parse(trashed.payload);
  const later = read ? read.later : await env.DB.prepare('SELECT 1 AS x FROM firings WHERE reminder_id = ? AND id > ?')
    .bind(firing.reminder_id, firing.id).first();
  if (later) return { ok: false, why: 'late' };
  // Checked before the claim, which cannot be put back: a one-off done early
  // is missing because that is what done early does to it, but a recurring
  // chore that is missing was deleted since — and the delete's Undo, not this,
  // is what brings it back.
  const r = read ? read.reminder
    : await env.DB.prepare('SELECT * FROM reminders WHERE id = ?').bind(firing.reminder_id).first();
  if (!r && before.schedule_kind !== 'once') return { ok: false, why: 'gone' };
  const claim = await env.DB.prepare(
    "DELETE FROM firings WHERE id = ? AND state = 'done' AND done_at = ?"
  ).bind(firing.id, firing.done_at).run();
  if (!claim.meta.changes) return { ok: false, why: 'late' };
  if (onClaim) await onClaim();
  await uncoverChildren(env, firing.chat_id, firing.id, tz);
  if (r) {
    await env.DB.prepare('UPDATE reminders SET next_fire_at = ? WHERE id = ? AND next_fire_at IS ?')
      .bind(before.next_fire_at, r.id, r.next_fire_at).run();
  } else {
    await restoreReminder(env, before);
  }
  await env.DB.prepare('DELETE FROM trash WHERE id = ?').bind(trashed.id).run();
  if (announce) {
    await sendMessage(env, firing.chat_id,
      `↩️ <b>${esc(before.text)}</b> — not done after all, says ${esc(by)}.`, null,
      { silent: true, ttl: RECEIPT_TTL_MS });
  }
  await updateDashboard(env, firing.chat_id);
  return { ok: true };
}

// A one-off still nagging when vacation mode ends. A recurring chore's stale
// nag can go — its next occurrence stands in for it — but a one-off has no
// next occurrence, and wakeChat used to delete it along with its nag: an
// overdue "renew passport" left on the board went with the holiday, no trash,
// no word. So it stays, and its card, which read "Household paused", is put
// back as what the firing now is. The holiday froze its clock rather than
// excusing it: past its 24h it comes back as the ⏰ card, and the cron's
// hourly re-nag carries on from there. A chore paused on its own stays paused.
async function keepOneOffNag(env, f, r, now, tz) {
  if (r.paused) return showPausedCard(env, f, r, null, tz);
  const [html, markup] = firingCard(r, f, tz, now);
  await redrawNag(env, f, html, markup);
}

// Ends vacation mode: clears the flag, removes stale pre-vacation nags of
// recurring chores, keeps one-offs (keepOneOffNag), rolls recurring schedules
// past the gap.
export async function wakeChat(env, chatId, tz) {
  const now = Date.now();
  // The flag comes off LAST. Every reminder that came due during the holiday
  // is still sitting at its old slot until the roll below, and paused_until is
  // the only thing keeping the cron's fire loop off them — a /resume all from
  // the webhook that cleared it first, with a cron tick landing in between,
  // fired the whole backlog in one burst.
  const firings = await env.DB.prepare(
    "SELECT * FROM firings WHERE chat_id = ? AND state = 'nagging'"
  ).bind(chatId).all();
  for (const f of firings.results) {
    const r = await env.DB.prepare('SELECT * FROM reminders WHERE id = ?').bind(f.reminder_id).first();
    if (r && r.schedule_kind === 'once') {
      await keepOneOffNag(env, f, r, now, tz);
      continue;
    }
    if (f.last_message_id) await deleteNag(env, f);
    if (f.last_sticker_id) await deleteMessage(env, nagChat(f), f.last_sticker_id);
    await env.DB.prepare('DELETE FROM firings WHERE id = ?').bind(f.id).run();
  }
  const rems = await env.DB.prepare(
    "SELECT * FROM reminders WHERE chat_id = ? AND schedule_kind != 'once' AND next_fire_at IS NOT NULL AND next_fire_at <= ?"
  ).bind(chatId, now).all();
  for (const r of rems.results) {
    // Intervals roll from their own anchor, never from the wake-up moment: the
    // gap counts from the date the chore was due, so a fortnight of vacation
    // doesn't quietly move an "every 8 days" chore onto a new day forever.
    // advanceOccurrence does that branch itself; every other kind ignores the
    // anchor, which is why a null one still has to be kept away from it.
    if (r.next_fire_at == null) continue;
    const next = advanceOccurrence(
      r.schedule_kind, JSON.parse(r.schedule_detail), r.next_fire_at, now, tz
    );
    await env.DB.prepare('UPDATE reminders SET next_fire_at = ? WHERE id = ?').bind(next, r.id).run();
  }
  await env.DB.prepare('UPDATE settings SET paused_until = NULL WHERE chat_id = ?').bind(chatId).run();
  await updateDashboard(env, chatId);
  await sendMessage(env, chatId, '😺 The cats are back on duty — chores resume. /list to see what\'s up.', null,
    { silent: true });
}
