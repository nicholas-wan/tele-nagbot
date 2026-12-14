// Thin Telegram Bot API client.

// Bounded, as squashbot's are: a fetch that never resolves is worse than one
// that fails. It dies with the isolate's grace period, past every catch — no
// log, no apology, half-written state — and everything queued behind it in
// the same update (the board redraw, the bookkeeping) never happens. Fifteen
// seconds is far beyond any healthy Telegram round trip.
const TELEGRAM_TIMEOUT_MS = 15 * 1000;

// A call cut off by that bound may still have reached Telegram: the request
// went, only the answer never came. A private send that times out is
// therefore never retried in public — that could show the whole group a
// message meant for one person, twice.
const isTimeout = (e) => Boolean(e && (e.name === 'TimeoutError' || e.name === 'AbortError'));

export async function tg(env, method, body, { timeoutMs = TELEGRAM_TIMEOUT_MS } = {}) {
  for (let attempt = 0; ; attempt++) {
    let data;
    try {
      const res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN.trim()}/${method}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      // Telegram 5xx pages are HTML; degrade to {ok:false} instead of throwing.
      data = await res.json();
      if (typeof data?.ok !== 'boolean') throw new Error('Malformed Telegram response');
    } catch (e) {
      console.log(`telegram ${method} failed: ${e}`);
      return { ok: false, description: String(e), timedOut: isTimeout(e), uncertain: true };
    }
    if (data.ok) return data;
    // Rate limited: honor retry_after once (capped, to fit Worker limits).
    if (data.error_code === 429 && attempt === 0) {
      const wait = Math.min((data.parameters && data.parameters.retry_after) || 1, 5);
      await new Promise((resolve) => setTimeout(resolve, wait * 1000));
      continue;
    }
    // "message is not modified" is a routine no-op edit (the dashboard refresh
    // hits it constantly); callers that care check the description themselves.
    if (!String(data.description || '').includes('message is not modified')) {
      console.log(`telegram ${method} failed: ${JSON.stringify(data)}`);
    }
    return data;
  }
}

// Telegram caps messages at 4096 chars; split on line boundaries (every
// message here is line-oriented HTML with no tags spanning lines), hard-
// splitting the rare absurdly long single line.
const TG_MAX = 4096;
function* chunkLines(html) {
  let chunk = '';
  for (let line of html.split('\n')) {
    while (line.length > TG_MAX) {
      if (chunk) { yield chunk; chunk = ''; }
      yield line.slice(0, TG_MAX);
      line = line.slice(TG_MAX);
    }
    if (chunk && chunk.length + 1 + line.length > TG_MAX) {
      yield chunk;
      chunk = '';
    }
    chunk = chunk ? `${chunk}\n${line}` : line;
  }
  if (chunk) yield chunk;
}

export async function sendLong(env, chatId, html, opts = {}) {
  if (html.length <= TG_MAX) return sendMessage(env, chatId, html, null, opts);
  let last;
  for (const chunk of chunkLines(html)) last = await sendMessage(env, chatId, chunk, null, opts);
  return last;
}

// Anything the bot says that carries no controls of its own gets a single OK,
// so the group can be cleared without hunting for a delete option. Messages
// with their own keyboard — the pinned board, nags, the wizard — keep theirs.
// opts.noOk opts out for the rare message that must not be dismissable.
const OK_ROW = { inline_keyboard: [[okButton()]] };
const withOk = (replyMarkup, opts) => replyMarkup || (opts.noOk ? null : OK_ROW);

// The ✅ OK button. Given the id of the public message a chore was typed in,
// OK removes that command along with the confirmation: the command stays in
// the group until whoever typed it has seen the parse and agreed with it, so a
// misread chore can still be copied and retyped instead of typed from memory.
export function okButton(sourceMsgId = null) {
  return { text: '✅ OK', callback_data: sourceMsgId ? `ok:${sourceMsgId}` : 'ok' };
}

// Everything the bot sends is tidied away after a day; only the pinned
// dashboard and the quick log pad are kept (opts.keep). Telegram cannot list a bot's own messages,
// so each one is recorded at send time and a cron sweep deletes what is due.
// OK just gets there sooner; the sweep is the backstop nobody has to tap.
export const SENT_TTL_MS = 86400000;
// Receipts and celebrations have a useful life of about the time it takes the
// other person to glance at the chat; they don't earn the full day.
export const RECEIPT_TTL_MS = 2 * 3600000;

// Put a message on the daily sweep. Also the backstop for a kept command
// message (see okButton): if nobody taps OK, it still goes with the day.
//
// Inside a webhook update, a Mini App request or a cron tick (deferBoards in
// dashboard.js) the records are queued and written in one batch when the work
// is done (flushSweepRecords), instead of one round trip after every send —
// each sent message used to cost its sender a D1 write before it could move
// on. Nothing reads a record in the request that made it: the sweep only takes
// rows a day old, a kept command's OK is a later tap, and a retime of a queued
// record changes the queued copy.
export const SWEEP_QUEUE = Symbol('sweep');

export async function recordForSweep(env, chatId, messageId, { ephemeral = false, receiverUserId = null, ttlMs = SENT_TTL_MS } = {}) {
  if (!env.DB || !messageId) return;
  const row = {
    chatId, messageId, ephemeral, receiverUserId: ephemeral ? receiverUserId : null,
    deleteAfter: Date.now() + ttlMs, createdAt: Date.now(),
  };
  if (env[SWEEP_QUEUE]) {
    env[SWEEP_QUEUE].push(row);
    return;
  }
  try {
    await sweepStatement(env, row).run();
  } catch (e) {
    // A message that outlives its day is a nuisance, not a failure.
    console.log(`recordForSweep failed: ${e}`);
  }
}

function sweepStatement(env, row) {
  return env.DB.prepare(
    `INSERT INTO sent_messages (chat_id, receiver_user_id, message_id, is_ephemeral, delete_after, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).bind(row.chatId, row.receiverUserId, row.messageId, row.ephemeral ? 1 : 0, row.deleteAfter, row.createdAt);
}

// Writes the queued records in one batch. Awaited by flushBoards, which runs
// inside the request's waitUntil (or the cron tick) after every send is done.
export async function flushSweepRecords(env) {
  const queue = env[SWEEP_QUEUE];
  if (!queue || !queue.length) return;
  const rows = queue.splice(0);
  try {
    await env.DB.batch(rows.map((row) => sweepStatement(env, row)));
  } catch (e) {
    console.log(`recording ${rows.length} sent messages failed: ${e}`);
  }
}

// The queued records as statements, taken off the queue, for a caller that
// is about to send a batch anyway (a fire's last write). The queue holds the
// whole scope's records — in the cron, other chores' and other chats' — so a
// batch that fails puts them back (`restore`) for flushBoards to write; a
// batch that committed before its answer was lost then records some twice,
// and the sweep's second delete is refused harmlessly.
export function drainSweepStatements(env) {
  const queue = env[SWEEP_QUEUE];
  if (!queue || !queue.length) return { statements: [], restore() {} };
  const rows = queue.splice(0);
  return {
    statements: rows.map((row) => sweepStatement(env, row)),
    restore: () => { queue.unshift(...rows); },
  };
}

export async function recordSentMessage(env, chatId, res, { receiverUserId = null, ttlMs = SENT_TTL_MS } = {}) {
  if (!env.DB || !res || !res.ok || !res.result) return res;
  const r = res.result;
  const ephemeral = Boolean(r.ephemeral_message_id);
  const id = ephemeral ? r.ephemeral_message_id : r.message_id;
  if (!id) return res;
  await recordForSweep(env, chatId, id, { ephemeral, receiverUserId, ttlMs });
  return res;
}

// Re-time an already-recorded message — a nag that just turned into a done
// receipt shouldn't keep the nag's full day. A record still in the queue is
// re-timed there.
export async function retimeSentMessage(env, chatId, ref, ttlMs) {
  if (!env.DB || !ref) return;
  const queued = (env[SWEEP_QUEUE] || []).filter((row) => row.chatId === chatId
    && row.messageId === ref.id && row.ephemeral === Boolean(ref.ephemeral));
  for (const row of queued) row.deleteAfter = Date.now() + ttlMs;
  try {
    await env.DB.prepare(
      'UPDATE sent_messages SET delete_after = ? WHERE chat_id = ? AND message_id = ? AND is_ephemeral = ?'
    ).bind(Date.now() + ttlMs, chatId, ref.id, ref.ephemeral ? 1 : 0).run();
  } catch (e) {
    console.log(`retimeSentMessage failed: ${e}`);
  }
}

// sendLong's chunking, but private. Only the final chunk keeps the callback
// credential, which sendPrivate consumes on first use anyway.
export async function sendPrivateLong(env, ctx, html) {
  if (html.length <= TG_MAX) return sendPrivate(env, ctx, html);
  let last;
  for (const chunk of chunkLines(html)) last = await sendPrivate(env, ctx, chunk);
  return last;
}

// True only for a real public group message. Ephemeral messages report
// message_id 0, so a falsy check is the guard — not `!== undefined`.
export function isPublicMessage(msg) {
  return Boolean(msg && msg.message_id && !msg.ephemeral_message_id);
}

// The public message a chore was typed in, put on the sweep as the backstop
// for the ✅ OK that removes it (okButton). Null for an ephemeral command:
// there is no public copy to keep or remove.
export async function keepSourceMessage(env, chatId, msg) {
  if (!isPublicMessage(msg)) return null;
  await recordForSweep(env, chatId, msg.message_id);
  return msg.message_id;
}

export async function sendMessage(env, chatId, html, replyMarkup, opts = {}) {
  const body = { chat_id: chatId, text: html, parse_mode: 'HTML' };
  const markup = withOk(replyMarkup, opts);
  if (markup) body.reply_markup = markup;
  if (opts.silent) body.disable_notification = true;
  if (opts.preview) body.link_preview_options = opts.preview;
  const res = await tg(env, 'sendMessage', body);
  if (!opts.keep) await recordSentMessage(env, chatId, res, { ttlMs: opts.ttl || SENT_TTL_MS });
  return res;
}

export function deleteMessage(env, chatId, messageId) {
  return tg(env, 'deleteMessage', { chat_id: chatId, message_id: messageId });
}

export function editReplyMarkup(env, chatId, messageId, replyMarkup) {
  return tg(env, 'editMessageReplyMarkup', { chat_id: chatId, message_id: messageId, reply_markup: replyMarkup });
}

export function editMessage(env, chatId, messageId, html, replyMarkup, opts = {}) {
  const body = { chat_id: chatId, message_id: messageId, text: html, parse_mode: 'HTML' };
  if (replyMarkup) body.reply_markup = replyMarkup;
  if (opts.preview) body.link_preview_options = opts.preview;
  return tg(env, 'editMessageText', body);
}

// The first answer to a tap can ride back on the webhook's own HTTP response
// instead of costing a separate round trip to api.telegram.org (Bot API,
// "Making requests when getting updates"). That round trip is most of the
// toast latency: the API is served from Amsterdam, which is also where
// Telegram's webhooks land and therefore where this Worker runs. The webhook
// route arms a capture before handling starts; the first answerCallback for
// that id resolves it, and every later answer — or any answer with no arm, as
// in tests and cron — travels over HTTPS as before. Keyed by callback id,
// which Telegram makes unique per tap, so concurrent updates in one isolate
// cannot take each other's answers.
const webhookAnswers = new Map();

export function armWebhookAnswer(callbackId) {
  let capture;
  const promise = new Promise((resolve) => { capture = resolve; });
  webhookAnswers.set(callbackId, capture);
  return {
    promise,
    // Always undone: an armed id whose answer never comes would leak, and once
    // the webhook has been answered without the toast, the eventual answer has
    // to fall back to HTTPS rather than resolve a response nobody is waiting
    // on. Resolving twice is a no-op, so disarming after a capture is harmless.
    disarm() {
      webhookAnswers.delete(callbackId);
      capture(null);
    },
  };
}

export function answerCallback(env, callbackId, text) {
  const capture = webhookAnswers.get(callbackId);
  if (capture) {
    webhookAnswers.delete(callbackId);
    capture({ method: 'answerCallbackQuery', callback_query_id: callbackId, text });
    // Telegram never reports the outcome of a method returned on the webhook,
    // so success is asserted rather than known — the same blindness every
    // fired-and-forgotten HTTPS answer already has in practice.
    return Promise.resolve({ ok: true, result: true });
  }
  return tg(env, 'answerCallbackQuery', { callback_query_id: callbackId, text });
}

// ---------------------------------------------------------------------------
// Ephemeral messages (Bot API 10.2, July 2026)
//
// An ephemeral message lives in the group but is visible only to one member.
// Telegram needs receiver_user_id to address it, and for 15 seconds after a
// button tap the callback_query_id is what authorizes reaching a user the bot
// has no other recent contact with. The bot must be a group administrator, and
// even then Telegram does not promise delivery to an offline user — so every
// private send falls back to a public one rather than dropping the reply.
//
// Ephemeral messages carry message_id 0 and a separate ephemeral_message_id,
// and they need their own edit/delete methods. A "ref" here is the pair
// { id, ephemeral } that says which id space a stored message id belongs to.
// ---------------------------------------------------------------------------

const CALLBACK_WINDOW_MS = 15000;

// Per-update context describing who a private reply is for. Built once in
// handleUpdate and threaded down; never module-level, because one Worker
// isolate serves concurrent updates from different users.
export function replyCtx(env, chatId, userId, opts = {}) {
  return {
    chatId,
    userId: userId || null,
    callbackQueryId: opts.callbackQueryId || null,
    replyEphemeralId: opts.replyEphemeralId || null,
    // EPHEMERAL=0 is the kill switch: one deploy reverts to all-public.
    ephemeral: String(env.EPHEMERAL ?? '1') !== '0' && Boolean(userId),
    at: Date.now(),
  };
}

// The callback id authorizes exactly one send, and only inside the window.
function takeCallbackId(ctx) {
  if (!ctx.callbackQueryId || Date.now() - ctx.at > CALLBACK_WINDOW_MS) return null;
  const id = ctx.callbackQueryId;
  ctx.callbackQueryId = null;
  return id;
}

// Where an outgoing message ended up, in whichever id space applies.
export function msgRef(res) {
  if (!res || !res.ok || !res.result) return null;
  const r = res.result;
  // Checked first: ephemeral results also carry message_id, always 0.
  if (r.ephemeral_message_id) return { id: r.ephemeral_message_id, ephemeral: true };
  return r.message_id ? { id: r.message_id, ephemeral: false } : null;
}

// `opts.privateOnly`: for a message that must never reach the group (one
// carrying a voucher link). With EPHEMERAL=0, or when Telegram refuses the
// ephemeral send, it is not repeated in public: `opts.fallback`, a harmless
// text, is sent instead (or nothing), and the answer says { private: false }.
export async function sendPrivate(env, ctx, html, replyMarkup, opts = {}) {
  if (!ctx.ephemeral) {
    if (opts.privateOnly) return privateRefused(env, ctx, opts);
    return sendMessage(env, ctx.chatId, html, replyMarkup, opts);
  }
  const cbId = takeCallbackId(ctx);
  const body = {
    chat_id: ctx.chatId,
    // Bot API 10.3 moved these two out of the send method's own parameters.
    ephemeral_message_parameters: {
      receiver_user_id: ctx.userId,
      ...(cbId ? { callback_query_id: cbId } : {}),
    },
    text: html,
    parse_mode: 'HTML',
  };
  const markup = withOk(replyMarkup, opts);
  if (markup) body.reply_markup = markup;
  if (opts.silent) body.disable_notification = true;
  if (ctx.replyEphemeralId) body.reply_parameters = { ephemeral_message_id: ctx.replyEphemeralId };
  if (opts.preview) body.link_preview_options = opts.preview;
  const res = await tg(env, 'sendMessage', body);
  if (res.ok) {
    return recordSentMessage(env, ctx.chatId, res,
      { receiverUserId: ctx.userId, ttlMs: opts.ttl || SENT_TTL_MS });
  }
  if (res.uncertain || res.timedOut) return res;
  if (opts.privateOnly) {
    console.log(`ephemeral send failed, not repeated in public: ${res.description || ''}`);
    return privateRefused(env, ctx, opts);
  }
  console.log(`ephemeral send failed, falling back to public: ${res.description || ''}`);
  return sendMessage(env, ctx.chatId, html, replyMarkup, opts);
}

async function privateRefused(env, ctx, opts) {
  if (!opts.fallback) return { ok: false, private: false };
  const res = await sendMessage(env, ctx.chatId, opts.fallback, null, { silent: true });
  return { ...res, private: false };
}

export function editEphemeral(env, ctx, ephemeralId, html, replyMarkup, opts = {}) {
  const body = {
    chat_id: ctx.chatId,
    receiver_user_id: ctx.userId,
    ephemeral_message_id: ephemeralId,
    text: html,
    parse_mode: 'HTML',
  };
  if (replyMarkup) body.reply_markup = replyMarkup;
  if (opts.preview) body.link_preview_options = opts.preview;
  return tg(env, 'editEphemeralMessageText', body);
}

// Send a file. Follows sendPrivate's contract: ephemeral to the requester when
// the ctx allows it, falling back to a public send if Telegram refuses.
export async function sendDocument(env, ctx, filename, content, caption, opts = {}) {
  const upload = async (ephemeral) => {
    const form = new FormData();
    form.append('chat_id', String(ctx.chatId));
    if (ephemeral) {
      form.append('ephemeral_message_parameters', JSON.stringify({ receiver_user_id: ctx.userId }));
    }
    form.append('document', new Blob([content], { type: 'text/calendar' }), filename);
    if (caption) {
      form.append('caption', caption);
      form.append('parse_mode', 'HTML');
    }
    try {
      const res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN.trim()}/sendDocument`, {
        method: 'POST',
        body: form,
        signal: AbortSignal.timeout(TELEGRAM_TIMEOUT_MS),
      });
      const data = await res.json();
      if (typeof data?.ok !== 'boolean') throw new Error('Malformed Telegram response');
      return data;
    } catch (e) {
      console.log(`telegram sendDocument failed: ${e}`);
      return { ok: false, description: String(e), timedOut: isTimeout(e), uncertain: true };
    }
  };
  let res = await upload(ctx.ephemeral);
  if (!res.ok && ctx.ephemeral && !res.uncertain) {
    console.log(`ephemeral document failed, falling back to public: ${res.description || ''}`);
    res = await upload(false);
  }
  if (res.ok) {
    await recordSentMessage(env, ctx.chatId, res,
      { receiverUserId: ctx.userId, ttlMs: opts.ttl || SENT_TTL_MS });
  }
  return res;
}

export function deleteEphemeral(env, ctx, ephemeralId) {
  return tg(env, 'deleteEphemeralMessage', {
    chat_id: ctx.chatId,
    receiver_user_id: ctx.userId,
    ephemeral_message_id: ephemeralId,
  });
}

// The ways Telegram says "that message no longer exists / can never be
// edited". Everything else an edit can fail with is transient — a network
// blip, a 429 that outlived tg()'s one retry — and is worth retrying next time
// rather than sending a replacement beside a message that is still there.
const GONE = /message to edit not found|message to be edited not found|MESSAGE_ID_INVALID|message can['’]?t be edited|message identifier is not specified/i;

export function messageIsGone(description) {
  return GONE.test(String(description || ''));
}

// Takes down a pinned message with nothing left to show. True when it is gone
// and its id can be forgotten. Telegram can refuse a message past 48 hours; the
// id used to be forgotten anyway, leaving a stale copy in the chat beside the
// next one. A refused message is blanked and kept, to be drawn over when there
// is something to show again. A transient failure keeps the id for a retry.
export async function removePinned(env, chatId, messageId, emptyHtml) {
  const removed = await deleteMessage(env, chatId, messageId);
  const why = String(removed.description || '');
  if (removed.ok || /message to delete not found/i.test(why)) return true;
  if (!/message can.t be deleted/i.test(why)) return false;
  const blank = () => editMessage(env, chatId, messageId, emptyHtml, { inline_keyboard: [] });
  let edited = await blank();
  // Nothing redraws an emptied pin until the 8am refresh, so a blip gets one
  // more try. A timeout may have landed, and has already held the update long.
  if (!edited.ok && !edited.timedOut && !messageIsGone(edited.description)
    && !String(edited.description || '').includes('not modified')) {
    edited = await blank();
  }
  if (!edited.ok && messageIsGone(edited.description)) {
    await unpinMessage(env, chatId, messageId);
    return true;
  }
  return false;
}

// Edit/delete a stored message without the caller caring which kind it is.
export function editRef(env, ctx, chatId, ref, html, replyMarkup, opts = {}) {
  if (!ref) return Promise.resolve({ ok: false, description: 'no message ref' });
  if (ref.ephemeral) return editEphemeral(env, ctx, ref.id, html, replyMarkup, opts);
  return editMessage(env, chatId, ref.id, html, replyMarkup, opts);
}

export function deleteRef(env, ctx, chatId, ref) {
  if (!ref) return Promise.resolve({ ok: false, description: 'no message ref' });
  if (ref.ephemeral) return deleteEphemeral(env, ctx, ref.id);
  return deleteMessage(env, chatId, ref.id);
}

// The id of the message a callback came from, in its own id space.
export function callbackRef(cb) {
  if (!cb || !cb.message) return null;
  if (cb.message.ephemeral_message_id) {
    return { id: cb.message.ephemeral_message_id, ephemeral: true };
  }
  return cb.message.message_id ? { id: cb.message.message_id, ephemeral: false } : null;
}

// Pinning needs the bot to be a group admin with "Pin messages"; both calls
// fail quietly (logged) without it.
export function pinMessage(env, chatId, messageId) {
  return tg(env, 'pinChatMessage', { chat_id: chatId, message_id: messageId, disable_notification: true });
}

export function unpinMessage(env, chatId, messageId) {
  return tg(env, 'unpinChatMessage', { chat_id: chatId, message_id: messageId });
}

export function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// Renders the assignee as a tapping mention. Users with a public @username get
// the plain @username (Telegram auto-links it); users without one get an
// inline text mention via tg://user, which requires their numeric id.
export function mentionHtml(name, userId) {
  if (userId) return `<a href="tg://user?id=${userId}">${esc(name)}</a>`;
  return esc(name);
}
