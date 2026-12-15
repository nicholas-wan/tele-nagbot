// The no-time wizard: a /remind without a time parks its parsed pieces as a
// draft and offers tap-to-choose times (plus one confirmed-only AI guess).
// Handles the w: callbacks and the typed custom-time replies.

import { sendPrivate, deleteMessage, esc, mentionHtml, editRef, deleteRef, msgRef,
         answerCallback, isPublicMessage, keepSourceMessage, okButton } from './tg.js';
import { nextOccurrence, localParts, zonedEpoch, fmtTime, DAY_NAMES } from './time.js';
import { parseRemind, ParseError, NoTimeError, DEFAULT_NAGS, refusalHtml, firstFireFromDate } from './parse.js';
import { suggestSchedule } from './ai.js';
import { getTz, senderName, nicknames } from './household.js';
import { createFromDraft, confirmNewChore, undoButtons, fireIfDue } from './chores.js';
import { ordinal, fmtWhen, intervalWords } from './dashboard.js';

// Bare /chore or /remind — the "/" autocomplete menu sends the command with
// no text. Ask what to nag about instead of erroring; the reply is parsed as
// the full command, and the time wizard follows if the reply has no time.
// An empty text marks the draft as awaiting the whole command.
export async function startTextPrompt(env, ctx, from, scored) {
  const res = await env.DB.prepare(
    `INSERT INTO drafts (chat_id, text, assignee_name, assignee_user_id, schedule_kind,
       schedule_detail, nag_intervals, created_at, scored, user_id)
     VALUES (?, '', NULL, NULL, 'once', '{}', ?, ?, ?, ?)`
  ).bind(ctx.chatId, JSON.stringify(DEFAULT_NAGS), Date.now(), scored ? 1 : 0, ctx.userId).run();
  const id = res.meta.last_row_id;
  // selective force_reply only auto-opens the reply box for a mentioned user.
  const mention = from.username
    ? `@${from.username}`
    : mentionHtml(from.first_name || 'you', from.id);
  const prompt = await sendPrivate(env, ctx,
    `🐾 ${mention} — what should Latte &amp; Mocha nag about? Reply with the chore, ` +
    // The assignee example is one of this household's shortcuts when it has any.
    `e.g. <code>trash 7pm daily</code>, <code>dishes now</code>, or <code>${esc([...nicknames(env).keys()].pop() || '@jane')} plants mon 8am</code>.`,
    { force_reply: true, selective: true });
  const pRef = msgRef(prompt);
  if (pRef) {
    await env.DB.prepare('UPDATE drafts SET prompt_msg_id = ?, prompt_msg_ephemeral = ? WHERE id = ?')
      .bind(pRef.id, pRef.ephemeral ? 1 : 0, id).run();
  }
}

// A reply to the "what should the cats nag about?" prompt carries the whole
// command. A time-less reply hands over to the time wizard rather than
// bouncing the person back to square one.
async function resolveTextPrompt(env, msg, ctx, draft) {
  const chatId = msg.chat.id;
  const now = Date.now();
  const tz = await getTz(env, chatId);
  const scored = Boolean(draft.scored);
  // The reply is the command here, and is kept like one: it stays until the
  // confirmation's ✅ OK, so a misread chore can be checked against it.
  const sourceMsgId = await keepSourceMessage(env, chatId, msg);
  let p;
  try {
    p = parseRemind(msg.text, msg.text, msg.entities || [], now, tz, nicknames(env));
  } catch (err) {
    if (err instanceof NoTimeError) {
      // Claim the prompt draft before opening the wizard, so a second reply
      // racing this one cannot spawn two wizards for the same ask.
      const claim = await env.DB.prepare('DELETE FROM drafts WHERE id = ? AND chat_id = ?')
        .bind(draft.id, chatId).run();
      if (!claim.meta.changes) return;
      const promptRef = draftRef(draft, 'prompt');
      if (promptRef) await deleteRef(env, ctx, chatId, promptRef);
      return startWizard(env, ctx, err.partial, msg.text, tz, scored, sourceMsgId);
    }
    // An unusable reply keeps the draft alive — replying to the prompt again
    // gets another try. The reply itself stays on show to be copied and
    // fixed, and the refusal's OK takes it away, as a confirmation's does.
    if (err instanceof ParseError) {
      return sendPrivate(env, ctx, refusalHtml(err), { inline_keyboard: [[okButton(sourceMsgId)]] });
    }
    throw err;
  }
  p.scored = scored;
  p.sourceMsgId = sourceMsgId;
  const by = senderName(msg.from);
  const made = await createFromDraft(env, draft, p, by, tz);
  if (!made) return;
  const promptRef = draftRef(draft, 'prompt');
  if (promptRef) await deleteRef(env, ctx, chatId, promptRef);
  await confirmNewChore(env, ctx, by, p, tz, made.id, made.html);
  await fireIfDue(env, made.id, tz, { dueAt: p.firstFireAt });
}

// How long the wizard waits for Workers AI's guess. The card never waits for
// it: it goes out at once, and a guess back inside this bound is edited in as
// the ✨ button on top. Past it the card simply keeps its presets.
const AI_WAIT_MS = 2500;

function withinMs(promise, ms) {
  let timer;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((resolve) => { timer = setTimeout(() => resolve(null), ms); }),
  ]);
}

// No time given: park the parsed pieces as a draft and offer tap-to-choose
// times instead of an error. Workers AI gets one shot at guessing the intent;
// a valid guess becomes the top button — applied only if someone taps it.
// sourceMsgId is the public command the chore was typed in; it rides on the
// draft so the eventual confirmation's ✅ OK can remove it.
//
// The guess used to come first, with no bound: the card waited on a language
// model before the person saw anything. Now the draft and the card go first
// and the guess runs alongside them; only a guess that arrives in time, for a
// draft still open, is stored and edited onto the card.
export async function startWizard(env, ctx, partial, rawArgs, tz, scored, sourceMsgId = null) {
  const chatId = ctx.chatId;
  const now = Date.now();
  const guess = rawArgs && env.AI
    ? withinMs(Promise.resolve().then(() => suggestSchedule(env, rawArgs, tz, now)).catch((e) => {
      console.log(`ai suggest failed: ${e}`);
      return null;
    }), AI_WAIT_MS)
    : null;
  // A stated start date ("every month starting 31 jan") has to survive the
  // wizard, and drafts have no column for it — so it travels inside
  // schedule_detail as startDate and is stripped back out before the reminder
  // is created. Without it the anchor was simply dropped and the chore began
  // on whatever day the time was chosen.
  const detail = { ...partial.detail,
    ...(partial.date ? { startDate: partial.date } : {}),
    ...(partial.startDay != null ? { startDay: partial.startDay } : {}),
    ...(partial.onDate ? { onDate: partial.onDate } : {}),
  };
  // user_id is whose wizard this is: a bare typed time resolves only the
  // typer's own draft, and the wizard card (usually ephemeral to them) can
  // only be edited on their behalf.
  const res = await env.DB.prepare(
    `INSERT INTO drafts (chat_id, text, assignee_name, assignee_user_id, schedule_kind,
       schedule_detail, nag_intervals, ai_json, created_at, scored, source_msg_id, user_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(
    chatId, partial.text, partial.assigneeName, partial.assigneeUserId, partial.kind,
    JSON.stringify(detail), JSON.stringify(partial.nagIntervals),
    null, Date.now(), scored ? 1 : 0, sourceMsgId, ctx.userId
  ).run();
  const id = res.meta.last_row_id;

  const btn = (label, code) => ({ text: label, callback_data: `w:${id}:${code}` });
  const seven = nextOccurrence('daily', { h: 19, mi: 0 }, now, tz);
  const p = localParts(now, tz);
  const endOfToday = zonedEpoch(p.y, p.mo, p.d, 23, 59, tz);
  const tomorrowNine = nextOccurrence('daily', { h: 9, mi: 0 }, endOfToday, tz);
  // The day said as the board says it ("Today 7:00 PM", "Tomorrow 9:00 AM"),
  // not as a date to work out.
  const when = (ms) => { const w = fmtWhen(ms, tz); return w[0].toUpperCase() + w.slice(1); };
  const keyboard = partial.kind === 'once' && !hasDateConstraint(detail)
    ? [
        [btn('In 15 min', 'r15'), btn('In 1 hour', 'r60')],
        [btn(when(seven), `a${seven}`), btn(when(tomorrowNine), `a${tomorrowNine}`)],
        [btn('Every day 7pm', 'd19'), btn('✏️ Type a time', 'custom')],
      ]
    : [
        WIZARD_HOURS.map((h) => btn(fmtTime(h, 0), `h${h}`)),
        [btn('✏️ Type a time', 'custom')],
      ];
  const cancel = [btn('✕ Cancel', 'cancel')];

  const html = `🐾 When should Latte &amp; Mocha pester ${partial.assigneeName ? esc(partial.assigneeName) : 'you'} ` +
    `about <b>${esc(partial.text)}</b>${wizardNote(partial, now, tz)}?\n` +
    'Tap a time, or just type one — e.g. <code>7:30pm</code>.';
  const sent = await sendPrivate(env, ctx, html, { inline_keyboard: [...keyboard, cancel] });
  const ref = msgRef(sent);
  if (ref) {
    await env.DB.prepare('UPDATE drafts SET wizard_msg_id = ?, wizard_msg_ephemeral = ? WHERE id = ?')
      .bind(ref.id, ref.ephemeral ? 1 : 0, id).run();
  }
  const ai = guess && await guess;
  if (!ai || !ref) return;
  // Stored only while the draft is still open: a tap or a reply that already
  // claimed it has turned the card into something else.
  const stored = await env.DB.prepare('UPDATE drafts SET ai_json = ? WHERE id = ? AND chat_id = ?')
    .bind(JSON.stringify(ai), id, chatId).run();
  if (!stored.meta.changes) return;
  await editRef(env, ctx, chatId, ref, html, { inline_keyboard: [[btn(`✨ ${ai.label}`, 'ai')], ...keyboard, cancel] });
}

// What the wizard already knows, in brackets after the chore: its cadence
// ("every Sun", "every 2 weeks", "monthly") and any day it was given ("Sat",
// "tomorrow", "13 Sep"). A one-off typed with a day used to show only the
// hour presets, with nothing saying which day they were for.
const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function wizardNote(partial, now, tz) {
  const d = partial.detail || {};
  const bits = [];
  if (partial.kind === 'weekly') bits.push(`every ${d.days.map((i) => DAY_NAMES[i]).join(',')}`);
  else if (partial.kind === 'monthly') bits.push(`on the ${ordinal(d.dom)}`);
  else if (partial.kind === 'interval') bits.push(intervalWords(d));
  else if (partial.kind === 'daily') bits.push('daily');
  const lead = partial.kind === 'once' ? '' : 'starting ';
  if (partial.date) {
    const { dom, mon, y } = partial.date;
    bits.push(`${lead}${dom} ${MONTH_NAMES[mon]}${y && y !== localParts(now, tz).y ? ` ${y}` : ''}`);
  }
  else if (partial.onDate) {
    const n = localParts(now, tz);
    const today = partial.onDate.d === n.d && partial.onDate.mo === n.mo;
    bits.push(`${lead}${today ? 'today' : 'tomorrow'}`);
  } else if (partial.startDay != null) bits.push(`${lead}${DAY_NAMES[partial.startDay]}`);
  return bits.length ? ` (${bits.join(', ')})` : '';
}

// An assigned chore's confirmation is the wizard card itself, edited in place
// — the only confirmation it gets, since the group is not told about someone
// else's chore. If that edit fails (the card was swept, or it is ephemeral to
// somebody else) the chore used to exist with no confirmation and no Undo
// anywhere, so a failed edit falls back to a fresh private line.
async function confirmOnWizard(env, ctx, chatId, wizardRef, html, buttons) {
  const res = wizardRef ? await editRef(env, ctx, chatId, wizardRef, html, buttons) : null;
  if (res && res.ok) return res;
  return sendPrivate(env, ctx, html, buttons);
}

// Rebuild a stored { id, ephemeral } pair from a drafts row.
function draftRef(draft, field) {
  const id = draft[`${field}_msg_id`];
  return id ? { id, ephemeral: Boolean(draft[`${field}_msg_ephemeral`]) } : null;
}

// The draft's schedule, with the start-date passenger taken off: startDate is
// how the anchor rides in drafts.schedule_detail, and it must never reach a
// reminder row.
function draftSchedule(draft) {
  const { startDate, startDay, onDate, ...detail } = JSON.parse(draft.schedule_detail);
  return { detail, startDate: startDate || null, startDay, onDate };
}

function hasDateConstraint(detail) {
  return Boolean(detail.startDate || detail.onDate || detail.startDay != null);
}

function constrainedFirstFire(draft, kind, detail, now, tz) {
  const { startDate, startDay, onDate } = draftSchedule(draft);
  if (startDate) return anchoredFirstFire(startDate, kind, detail, now, tz);
  if (onDate) {
    const midnight = zonedEpoch(onDate.y, onDate.mo, onDate.d, 0, 0, tz);
    const at = kind === 'once' || kind === 'interval'
      ? zonedEpoch(onDate.y, onDate.mo, onDate.d, detail.h, detail.mi, tz)
      : nextOccurrence(kind, detail, midnight - 1, tz);
    return at > now ? at : null;
  }
  if (startDay != null) return nextOccurrence('weekly', { ...detail, days: [startDay] }, now, tz);
  if (kind === 'interval') return intervalFirstFire(detail, now, tz);
  return nextOccurrence(kind === 'once' ? 'daily' : kind, detail, now, tz);
}

// An interval's first fire with no date to start on, the parser's rule: a
// month interval with a stated day on that day, anything else at the next h:mi
// slot. A month interval with no day then repeats on its first fire's day
// (createFromDraft). Month intervals with a stated day took the next slot too,
// so "rent on the 15th monthly" answered on the 15th at 10pm nagged on the
// 16th and then on the 15th of every month after.
function intervalFirstFire(detail, now, tz) {
  return detail.months && detail.dom != null
    ? nextOccurrence('monthly', { dom: detail.dom, h: detail.h, mi: detail.mi || 0 }, now, tz)
    : nextOccurrence('daily', { h: detail.h, mi: detail.mi || 0 }, now, tz);
}

// First fire for a draft that named a start date: that date at the chosen
// time, by the parser's own rule (firstFireFromDate), or null when that can't
// be ahead any more.
function anchoredFirstFire(startDate, kind, detail, now, tz) {
  try {
    return firstFireFromDate(startDate, kind, detail, now, tz);
  } catch (error) {
    if (error instanceof ParseError) return null;
    throw error;
  }
}

// "rotate" rides in the draft's detail. A schedule rebuilt from a preset, the
// AI's guess or a typed time starts from a fresh detail, and dropped it.
const keepRotate = (detail, draftDetail) => (draftDetail.rotate ? { ...detail, rotate: true } : detail);

function scheduleFromCode(code, draft, now, tz) {
  const kind = draft.schedule_kind;
  const { detail } = draftSchedule(draft);
  const absolute = code.match(/^a(\d+)$/);
  if (absolute) {
    const firstFireAt = +absolute[1];
    return firstFireAt > now ? { kind: 'once', detail: keepRotate({}, detail), firstFireAt } : null;
  }
  if (code === 'r15' || code === 'r60') {
    return { kind: 'once', detail: keepRotate({}, detail), firstFireAt: now + (code === 'r15' ? 15 : 60) * 60000 };
  }
  if (code === 'd19') {
    const d = keepRotate({ h: 19, mi: 0 }, detail);
    return { kind: 'daily', detail: d, firstFireAt: nextOccurrence('daily', d, now, tz) };
  }
  const hm = code.match(/^h(\d+)$/);
  if (hm) {
    const d = { ...detail, h: +hm[1], mi: 0 };
    // A stated start date decides the first fire; otherwise an interval takes
    // the next h:mi slot, not a full gap out.
    const firstFireAt = constrainedFirstFire(draft, kind, d, now, tz);
    return firstFireAt == null ? null : { kind, detail: d, firstFireAt };
  }
  return null;
}

// The hour presets a recurring draft's wizard offers. Also what a tapped
// `h<N>` is checked against: callback data is not bound to the button it came
// from, and an unchecked code took any hour (h25 rolled into the next day)
// and applied a recurring preset to a one-off draft, which then never fired.
const WIZARD_HOURS = [8, 12, 19, 21];

// Whether a wizard code is one the draft's own keyboard offers. The once
// keyboard has relative, absolute and the daily-7pm shortcut; the recurring
// keyboard has the hour presets. Everything else is answered, not applied.
function codeOffered(code, draft) {
  if (draft.schedule_kind === 'once' && !hasDateConstraint(JSON.parse(draft.schedule_detail))) {
    return /^(r15|r60|d19|a\d+)$/.test(code);
  }
  const hm = code.match(/^h(\d+)$/);
  return Boolean(hm) && WIZARD_HOURS.includes(+hm[1]);
}

// A plain-text message resolving a pending draft: a reply to the wizard or
// prompt message, or (after "✏️ Type a time") a message that is purely a time.
export async function tryDraftTime(env, msg, ctx, replyRef) {
  const chatId = msg.chat.id;
  const now = Date.now();
  let draft = null;
  let bareTime = false;
  if (replyRef) {
    // Ephemeral and public ids come from separate sequences, so the flag has to
    // be part of the match or a stray collision could resolve the wrong draft.
    const eph = replyRef.ephemeral ? 1 : 0;
    draft = await env.DB.prepare(
      `SELECT * FROM drafts WHERE chat_id = ?
         AND ((prompt_msg_id = ? AND prompt_msg_ephemeral = ?)
           OR (wizard_msg_id = ? AND wizard_msg_ephemeral = ?))`
    ).bind(chatId, replyRef.id, eph, replyRef.id, eph).first();
    // An empty text marks a "what should the cats nag about?" prompt: the
    // reply is the whole command, not just a time.
    if (draft && !draft.text) return resolveTextPrompt(env, msg, ctx, draft);
  }
  if (!draft) {
    // The wizard invites "reply with a custom time", but not every client
    // makes replying obvious — so a message that is PURELY a time also counts
    // while the typer's own wizard is fresh (the parsed.text check below
    // rejects ambient chat). Their own: the newest draft in the chat used to
    // do, and with two wizards open, whoever typed "10am" next scheduled the
    // other person's chore, credited to themselves, and the other's card was
    // edited on the wrong person's behalf. Awaiting-text drafts are still
    // excluded: only a direct reply may resolve them, or any group chat with
    // a time in it would become a chore with no name.
    draft = await env.DB.prepare(
      `SELECT * FROM drafts WHERE chat_id = ? AND user_id = ? AND text <> ''
         AND created_at > ? ORDER BY id DESC LIMIT 1`
    ).bind(chatId, msg.from ? msg.from.id : null, now - 15 * 60000).first();
    bareTime = true;
  }
  if (!draft) return;

  const tz = await getTz(env, chatId);
  let parsed;
  try {
    // Dummy task word satisfies the parser; we only want the schedule.
    parsed = parseRemind(`x ${msg.text}`, `x ${msg.text}`, [], now, tz);
  } catch (err) {
    if (!bareTime && err instanceof ParseError) {
      await sendPrivate(env, ctx,
        '😿 The cats couldn\'t read that as a time — try <code>10am</code>, <code>tomorrow 9:30am</code>, or <code>in 30m</code>.');
    }
    return;
  }
  // Non-reply path: anything beyond the bare time means normal conversation.
  if (bareTime && parsed.text !== 'x') return;

  // The typed reply carries the time; the draft carries everything else.
  let { kind, detail, firstFireAt } = parsed;
  const { detail: draftDetail } = draftSchedule(draft);
  // A recurring draft needs a time of day to repeat at. "in 30m" or "now"
  // names an instant, not a clock time, and used to turn the chore into a
  // one-off at that instant — the weekly rule the person typed silently gone.
  if (kind === 'once' && draft.schedule_kind !== 'once' && parsed.detail.h == null) {
    return sendPrivate(env, ctx,
      `😿 <b>${esc(draft.text)}</b> repeats, so it needs a time of day — try <code>10am</code> or <code>7:30pm</code>.`);
  }
  if (kind === 'once' && draft.schedule_kind !== 'once' && parsed.detail.h != null) {
    kind = draft.schedule_kind;
    detail = { ...draftDetail, h: parsed.detail.h, mi: parsed.detail.mi };
    // A reply that names a day ("sat 9am", "tomorrow 9am") starts the chore
    // then; it used to keep only the clock time. The parsed one-off is later
    // than the next h:mi slot exactly when the reply named a day.
    const named = parsed.firstFireAt > nextOccurrence('daily', { h: detail.h, mi: detail.mi }, now, tz)
      ? parsed.firstFireAt : null;
    const day = named && localParts(named, tz);
    // From the start of the day named, or from now.
    const from = named ? zonedEpoch(day.y, day.mo, day.d, 0, 0, tz) - 1 : now;
    if (kind === 'interval' && !(detail.months && detail.dom != null)) {
      // An interval's first occurrence is the next slot (an interval
      // nextOccurrence would put it a whole gap away), or the day named. A
      // month interval with no stated day then repeats on that day
      // (createFromDraft).
      firstFireAt = named || intervalFirstFire(detail, now, tz);
    } else if (kind === 'interval') {
      // A month interval's stated day of the month wins over a weekday in the
      // reply, which only says "not before": "rent every 2 months on the
      // 15th" answered "fri 9am" took Friday's 18th as its day, the 15th lost.
      firstFireAt = nextOccurrence('monthly', { dom: detail.dom, h: detail.h, mi: detail.mi }, from, tz);
    } else {
      firstFireAt = nextOccurrence(kind, detail, from, tz);
    }
  }
  // A draft that named a start date starts on it, once the missing time
  // arrives — a typed clock time says when, not which day. A relative reply
  // ("in 30m", "now") carries no time of day and means exactly what it says,
  // so it keeps its own instant.
  if (hasDateConstraint(JSON.parse(draft.schedule_detail)) && parsed.detail.h != null) {
    firstFireAt = constrainedFirstFire(draft, kind, detail, now, tz);
    if (firstFireAt == null) {
      return sendPrivate(env, ctx, '😿 That time has passed on the requested date. Choose a later time or cancel and start again.');
    }
  }
  detail = keepRotate(detail, draftDetail);
  const p = {
    text: draft.text, assigneeName: draft.assignee_name, assigneeUserId: draft.assignee_user_id,
    nagIntervals: JSON.parse(draft.nag_intervals), kind, detail, firstFireAt, scored: draft.scored,
    sourceMsgId: draft.source_msg_id || null,
  };
  // Claim the draft and create the chore together. A second reply or wizard
  // tap racing this one loses the conditional delete and creates nothing.
  const by = senderName(msg.from);
  const made = await createFromDraft(env, draft, p, by, tz);
  if (!made) return;
  const { id, html } = made;
  const wizardRef = draftRef(draft, 'wizard');
  const promptRef = draftRef(draft, 'prompt');
  if (promptRef) await deleteRef(env, ctx, chatId, promptRef);
  if (isPublicMessage(msg)) await deleteMessage(env, chatId, msg.message_id);
  // The wizard message becomes the confirmation for an assigned chore; an
  // unassigned one is announced instead, so the wizard is cleared away.
  if (p.assigneeName || p.assigneeUserId) {
    await confirmOnWizard(env, ctx, chatId, wizardRef, html, undoButtons(id, p.sourceMsgId));
  } else {
    if (wizardRef) await deleteRef(env, ctx, chatId, wizardRef);
    await confirmNewChore(env, ctx, by, p, tz, id, html);
  }
  await fireIfDue(env, id, tz, { dueAt: p.firstFireAt });
}

// The w: callback family: time-choice taps on the wizard message.
export async function handleWizardCallback(env, cb, ctx, ref) {
  const wiz = (cb.data || '').match(/^w:(\d+):([a-z]+\d*)$/);
  if (!wiz) return answerCallback(env, cb.id, '');
  const draft = await env.DB.prepare('SELECT * FROM drafts WHERE id = ? AND chat_id = ?')
    .bind(+wiz[1], cb.message.chat.id).first();
  if (!draft) return answerCallback(env, cb.id, 'That one expired — send /chore again.');
  const tz = await getTz(env, draft.chat_id);
  if (wiz[2] === 'cancel') {
    const claim = await env.DB.prepare('DELETE FROM drafts WHERE id = ? AND chat_id = ?')
      .bind(draft.id, draft.chat_id).run();
    if (!claim.meta.changes) return answerCallback(env, cb.id, 'Already closed.');
    const promptRef = draftRef(draft, 'prompt');
    if (promptRef) await deleteRef(env, ctx, draft.chat_id, promptRef);
    // Cancel is often "that's not what I meant", so the command stays to be
    // copied back, like Undo leaves it; this OK is what then clears both. The
    // cancelled line used to have no buttons at all, and the command it kept
    // had no way out but the daily sweep.
    await editRef(env, ctx, draft.chat_id, ref,
      `✕ Cancelled <s>${esc(draft.text)}</s>`, { inline_keyboard: [[okButton(draft.source_msg_id)]] });
    return answerCallback(env, cb.id, 'Cancelled');
  }
  if (wiz[2] === 'custom') {
    // selective force_reply only auto-opens the reply box for a mentioned
    // user in groups — so mention whoever tapped the button.
    const mention = cb.from.username
      ? `@${cb.from.username}`
      : mentionHtml(cb.from.first_name || 'you', cb.from.id);
    const prompt = await sendPrivate(env, ctx,
      `⏰ ${mention} — reply with a time for <b>${esc(draft.text)}</b> — e.g. <code>10am</code>, ` +
      // A repeating chore needs a clock time; "in 30m" is refused for it.
      (draft.schedule_kind === 'once'
        ? '<code>tomorrow 9:30am</code>, <code>in 30m</code>, or <code>now</code>.'
        : 'or <code>7:30pm</code>.'),
      { force_reply: true, selective: true });
    const pRef = msgRef(prompt);
    if (pRef) {
      await env.DB.prepare('UPDATE drafts SET prompt_msg_id = ?, prompt_msg_ephemeral = ? WHERE id = ?')
        .bind(pRef.id, pRef.ephemeral ? 1 : 0, draft.id).run();
      await editRef(env, ctx, draft.chat_id, ref,
        `🐾 Waiting for a time for <b>${esc(draft.text)}</b>…`,
        { inline_keyboard: [[{ text: '✕ Cancel', callback_data: `w:${draft.id}:cancel` }]] });
    }
    return answerCallback(env, cb.id, 'Type the time as a reply ⏰');
  }
  let sched;
  if (wiz[2] === 'ai') {
    // Apply the confirmed AI suggestion; recompute recurring first-fires so
    // a late tap doesn't schedule into the past.
    let ai = null;
    try { ai = draft.ai_json && JSON.parse(draft.ai_json); } catch { /* fall through */ }
    if (!ai) return answerCallback(env, cb.id, 'That suggestion expired — pick a time below.');
    if (ai.kind === 'once' && ai.firstFireAt <= Date.now()) {
      return answerCallback(env, cb.id, 'That suggested time has passed — choose another.');
    }
    const firstFireAt = ai.kind === 'once' ? ai.firstFireAt
      // Interval first occurrence: the next h:mi slot, not a full gap out.
      : ai.kind === 'interval'
        ? intervalFirstFire(ai.detail, Date.now(), tz)
        : nextOccurrence(ai.kind, ai.detail, Date.now(), tz);
    sched = { kind: ai.kind, detail: keepRotate(ai.detail, draftSchedule(draft).detail), firstFireAt };
  } else {
    if (!codeOffered(wiz[2], draft)) return answerCallback(env, cb.id, 'That option is not on this menu.');
    sched = scheduleFromCode(wiz[2], draft, Date.now(), tz);
  }
  if (!sched) return answerCallback(env, cb.id, 'That time has passed — choose another.');
  // Claim the draft and create the chore in one transaction. Telegram can
  // deliver multiple taps close together; only the first claim creates.
  const wizBy = senderName(cb.from);
  const wizP = {
    text: draft.text, assigneeName: draft.assignee_name, assigneeUserId: draft.assignee_user_id,
    nagIntervals: JSON.parse(draft.nag_intervals), scored: draft.scored, ...sched,
    sourceMsgId: draft.source_msg_id || null,
  };
  const made = await createFromDraft(env, draft, wizP, wizBy, tz);
  if (!made) return answerCallback(env, cb.id, 'Already scheduled.');
  // The chore exists: said at once, and the confirmation follows.
  await answerCallback(env, cb.id, 'Scheduled 📝');
  const { id: newId, html } = made;
  if (wizP.assigneeName || wizP.assigneeUserId) {
    await confirmOnWizard(env, ctx, draft.chat_id, ref, html, undoButtons(newId, wizP.sourceMsgId));
  } else {
    await deleteRef(env, ctx, draft.chat_id, ref);
    await confirmNewChore(env, ctx, wizBy, wizP, tz, newId, html);
  }
}
