// Cloudflare Worker entry point.
//  - fetch: Telegram webhook (validated with the secret token header)
//  - scheduled: every-minute cron that fires reminders and re-nags

import { acceptUpdate, runClaimedUpdate } from './updates.js';
import { updateDashboard } from './dashboard.js';
import { drawPad } from './quick.js';
import { runCron } from './cron.js';
import { listTags } from './stickers.js';
import { answerCallback, armWebhookAnswer, tg } from './tg.js';
import { handleMiniAppApi } from './miniapp-api.js';
import { notePublicOrigin, fetchGroup } from './vouchers.js';
import { drawVoucherPin } from './voucher-pin.js';

// How long the webhook response may wait for the first toast. Every callback
// path answers, so this only matters when Telegram itself is slow — past the
// bound, a plain ok goes back and the answer falls back to HTTPS, so Telegram
// is never left holding the webhook long enough to redeliver the update.
const WEBHOOK_ANSWER_WAIT_MS = 2000;

// Secrets compared in constant time, so the answer's timing says nothing
// about how much of a guess was right.
function sameSecret(given, expected) {
  const a = new TextEncoder().encode(String(given ?? ''));
  const b = new TextEncoder().encode(String(expected ?? ''));
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

function adminAuthorized(request, env) {
  if (!env.ADMIN_SECRET) return false;
  return sameSecret(request.headers.get('Authorization'), `Bearer ${env.ADMIN_SECRET}`);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === 'POST' && url.pathname === '/webhook') {
      if (!env.WEBHOOK_SECRET || !sameSecret(request.headers.get('X-Telegram-Bot-Api-Secret-Token'), env.WEBHOOK_SECRET)) {
        return new Response('forbidden', { status: 403 });
      }
      // The Worker's own address, for the voucher artwork Telegram previews.
      notePublicOrigin(request.url);
      let update;
      try {
        update = await request.json();
      } catch {
        return new Response('bad request', { status: 400 });
      }
      if (!update || !Number.isSafeInteger(update.update_id)) {
        return new Response('bad update', { status: 400 });
      }
      let accepted;
      try {
        accepted = await acceptUpdate(env, update);
      } catch (e) {
        console.log(`could not persist update: ${e}`);
        return new Response('temporarily unavailable', { status: 503 });
      }
      if (accepted === 'rejected') return new Response('ok');
      // A claim recovered after a batch error says whether its roster write
      // went with it (acceptUpdate).
      const memberRecorded = typeof accepted === 'object' ? accepted.memberRecorded : true;
      if (typeof accepted === 'object') accepted = accepted.result;
      // Stored and claimed in one round trip (acceptUpdate). A repeated POST
      // of the same update claims nothing and is only acknowledged. Handling
      // starts on the next microtask, so the toast capture below is armed
      // before anything can answer.
      const handling = Promise.resolve().then(async () => {
        if (accepted === 'claimed') {
          await runClaimedUpdate(env, update, { memberRecorded });
        } else if (update.callback_query?.id) {
          await answerCallback(env, update.callback_query.id, 'Already received 👍');
        }
      }).catch(async (e) => {
        console.log(`update failed: ${e.stack || e}`);
        // A tap must never die silently: an unanswered callback leaves the
        // button spinning, which reads as a dead bot. Answering twice is
        // harmless — Telegram ignores the second answer.
        if (update.callback_query && update.callback_query.id) {
          await answerCallback(env, update.callback_query.id, '⚠️ Something went wrong. Please try again.');
        }
      });
      const callback = update && update.callback_query;
      if (callback && callback.id) {
        const started = Date.now();
        // The first toast rides back on this very response when it is ready in
        // time, sparing the tapper a separate answerCallbackQuery round trip.
        const reply = armWebhookAnswer(callback.id);
        ctx.waitUntil(handling.finally(() => reply.disarm()));
        const answer = await Promise.race([
          reply.promise,
          new Promise((resolve) => setTimeout(() => resolve(null), WEBHOOK_ANSWER_WAIT_MS)),
        ]);
        if (!answer) reply.disarm();
        // One line per tap for `wrangler tail`: the colo names which side of
        // the world this ran on — next to Telegram (EU colos) or not — and the
        // duration is what the tapper waited for their toast. Slowness blames
        // whichever backend is far away.
        console.log(
          `Webhook callback handled at ${(request.cf && request.cf.colo) || 'unknown colo'}: `
          + `${answer ? 'toast rode the response' : 'no toast in time'} `
          + `after ${Date.now() - started}ms`
        );
        return answer
          ? new Response(JSON.stringify(answer), {
            headers: { 'Content-Type': 'application/json' },
          })
          : new Response('ok');
      }
      ctx.waitUntil(handling);
      return new Response('ok');
    }
    // The Mini App's API; the page itself is a static asset at /app/.
    if (url.pathname.startsWith('/api/app/')) {
      return handleMiniAppApi(request, env, url.pathname.slice('/api/app/'.length), Date.now(), ctx);
    }
    // One-time helper: POST /setup with ADMIN_SECRET as a bearer token makes
    // the Worker register its own webhook with Telegram. WEBHOOK_SECRET is
    // reserved exclusively for Telegram's webhook-authentication header.
    if (url.pathname === '/setup') {
      if (request.method !== 'POST') {
        return new Response('method not allowed', { status: 405, headers: { Allow: 'POST' } });
      }
      if (!adminAuthorized(request, env)) {
        return new Response('forbidden', { status: 403 });
      }
      if (!env.BOT_TOKEN) {
        return new Response('BOT_TOKEN secret is not set — run: npx wrangler secret put BOT_TOKEN', { status: 500 });
      }
      // Registering without a secret token would make every later delivery
      // fail the /webhook header check — a silently dead bot. Refuse instead.
      if (!env.WEBHOOK_SECRET || !String(env.WEBHOOK_SECRET).trim()) {
        return new Response(
          'WEBHOOK_SECRET secret is not set — run: npx wrangler secret put WEBHOOK_SECRET',
          { status: 500 }
        );
      }
      const res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN.trim()}/setWebhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: `${url.origin}/webhook`,
          secret_token: env.WEBHOOK_SECRET,
          // message_reaction needs the bot to be a group admin (it is, for pins).
          // chat_member is never delivered by default and has to be named here;
          // without it, someone who leaves stays on the household roster.
          // edited_message is asked for only so a voucher link edited into
          // an old group message is taken off the group too (handlers.js).
          allowed_updates: ['message', 'edited_message', 'callback_query', 'message_reaction', 'chat_member'],
        }),
      });
      const data = await res.json();
      // Register the "/" autocomplete menu while we're at it.
      // Registered under both scopes: the default one covers DMs, and the
      // explicit group scope is the one that matters here, since an ephemeral
      // command only means anything in a chat with other people in it.
      // Telegram stores is_ephemeral under either, verified via getMyCommands.
      const commandScopes = [undefined, { type: 'all_group_chats' }];
      let cmdData = { ok: true };
      for (const scope of commandScopes) {
      const cmdRes = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN.trim()}/setMyCommands`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // Only entry points that nothing can tap its way to. Anything acting
        // on an existing chore — done, edit, delete, pause, resume, skip — is
        // a button on the nag or the dashboard item menu, and the sticker
        // commands are one-time setup. All stay typeable, just out of the menu.
        //
        // Deliberately NOT is_ephemeral. An ephemeral command is never
        // delivered to a bot running with Group Privacy on, which is how this
        // bot is configured — commands simply vanished. Privacy is worth more
        // than hiding the command text, and the bot deletes the command message
        // straight after handling it anyway. Reply privacy is unaffected: it
        // comes from ephemeral_message_parameters on the send, not this flag.
        body: JSON.stringify({
          commands: [
            { command: 'chore', description: 'New chore — counts on the leaderboard' },
            { command: 'remind', description: 'Plain reminder — no points' },
            { command: 'list', description: 'Active chores and reminders' },
            { command: 'stats', description: 'Leaderboard — this week, last week, history' },
            { command: 'quick', description: 'Quick log pad — one tap for Vacuum, Laundry…' },
            { command: 'vouchers', description: 'CDC and SG60 voucher balances and links' },
            { command: 'addcdc', description: 'Track a voucher link — best sent to me in a DM' },
            { command: 'invite', description: 'Calendar file for a meeting — tap to add' },
            { command: 'help', description: 'Quick guide and more options' },
          ],
          ...(scope ? { scope } : {}),
        }),
      });
        const res2 = await cmdRes.json();
        if (!res2.ok) cmdData = res2;
      }
      return new Response(
        data.ok ? `✅ Webhook registered. Command menu: ${cmdData.ok ? 'registered' : `failed ${JSON.stringify(cmdData)}`}. The bot is fully live.`
                : `Telegram said: ${JSON.stringify(data)}`,
        { status: data.ok ? 200 : 500 }
      );
    }
    // Admin helper: POST /admin?name=...&desc=...&short=... with ADMIN_SECRET
    // as a bearer token updates the bot profile via its own token.
    if (url.pathname === '/admin') {
      if (request.method !== 'POST') {
        return new Response('method not allowed', { status: 405, headers: { Allow: 'POST' } });
      }
      if (!adminAuthorized(request, env)) {
        return new Response('forbidden', { status: 403 });
      }
      if (!env.BOT_TOKEN) {
        return new Response('BOT_TOKEN secret is not set', { status: 500 });
      }
      const token = env.BOT_TOKEN.trim();
      // Tag inspection: &stickers&chat=<id> lists tags; &stickerimg=N&chat=<id>
      // proxies the Nth sticker image for review.
      const chatParam = url.searchParams.get('chat');
      if (url.searchParams.get('stickers') !== null && chatParam) {
        const res = await listTags(env, +chatParam);
        return new Response(JSON.stringify(res, null, 2), { status: 200 });
      }
      const imgN = url.searchParams.get('stickerimg');
      if (imgN && chatParam) {
        const res = await listTags(env, +chatParam);
        if (!res.ok) return new Response('no pack', { status: 404 });
        const e = res.entries.find((x) => x.pos === +imgN);
        if (!e) return new Response('no such sticker', { status: 404 });
        const f = await tg(env, 'getFile', { file_id: e.fileId });
        if (!f.ok) return new Response('getFile failed', { status: 500 });
        const img = await fetch(`https://api.telegram.org/file/bot${token}/${f.result.file_path}`);
        return new Response(img.body, {
          status: 200,
          headers: { 'Content-Type': 'image/webp' },
        });
      }
      // Can this Worker (placed in Europe) reach RedeemSG? Asks about an id
      // that does not exist: 'gone' (a 404) means the API answered. With
      // &draw, the voucher pin of every allowed chat is drawn too (links
      // added straight to the database, a pin deleted by hand).
      if (url.searchParams.get('vouchers') !== null) {
        if (url.searchParams.get('draw') !== null) {
          for (const id of String(env.ALLOWED_CHATS || '').split(',').map((s) => s.trim()).filter(Boolean)) {
            await drawVoucherPin(env, +id);
          }
        }
        const started = Date.now();
        const probe = await fetchGroup('A'.repeat(30));
        return new Response(JSON.stringify({
          reachable: probe.error === 'gone', answer: probe.error || 'ok', ms: Date.now() - started,
          key: Boolean(env.VOUCHER_KEY && String(env.VOUCHER_KEY).length >= 16),
        }, null, 2), { status: 200 });
      }
      if (url.searchParams.get('info') !== null) {
        return new Response(JSON.stringify({
          webhook: await tg(env, 'getWebhookInfo', {}),
          commands_default: await tg(env, 'getMyCommands', {}),
          commands_groups: await tg(env, 'getMyCommands', { scope: { type: 'all_group_chats' } }),
        }, null, 2), { status: 200 });
      }
      // Diagnosis helper: is the bot still in the chat, did the chat migrate to
      // a supergroup (new id — ALLOWED_CHATS would then silently drop it), and
      // is privacy mode hiding group messages? Defaults to the first allowed chat.
      // Rebuild and re-pin the dashboard for every allowed chat. Recovery path
      // for a lost pin — a group upgrade drops it, and nothing else repins
      // until the next chore change or the morning refresh.
      if (url.searchParams.get('board') !== null) {
        const out = [];
        const me = await tg(env, 'getMe', {});
        const meId = me.ok ? me.result.id : null;
        for (const id of String(env.ALLOWED_CHATS || '').split(',').map((s) => s.trim()).filter(Boolean)) {
          const chatId = +id;
          await updateDashboard(env, chatId);
          // A pad deleted by hand comes back here too, before the walk, and
          // so does the voucher pin.
          await drawPad(env, chatId);
          await drawVoucherPin(env, chatId);
          const row = await env.DB.prepare('SELECT dashboard_msg_id, quick_msg_id, voucher_msg_id FROM settings WHERE chat_id = ?')
            .bind(chatId).first();
          const current = row && row.dashboard_msg_id;
          // The voucher pin is unpinned on the walk too, never deleted, and
          // pinned again under the board.
          const vouchers = row && row.voucher_msg_id;
          // The quick log pad was once pinned too: unpinned on the walk like
          // the rest, but never deleted.
          const pad = row && row.quick_msg_id;
          // Retire boards the bot pinned earlier and lost track of — a group
          // upgrade orphans them and they look identical to the live one.
          // getChat only ever reports the TOP of the pin stack, so walk down by
          // unpinning each bot-authored pin in turn (including the live board,
          // re-pinned at the end) and stop at the first pin a human made.
          let removed = 0;
          const seen = new Set();
          for (let i = 0; i < 12; i++) {
            const chat = await tg(env, 'getChat', { chat_id: chatId });
            const pin = chat.ok && chat.result.pinned_message;
            if (!pin || seen.has(pin.message_id)) break;
            if (!meId || !pin.from || pin.from.id !== meId) break; // a human pinned this — leave it
            seen.add(pin.message_id);
            await tg(env, 'unpinChatMessage', { chat_id: chatId, message_id: pin.message_id });
            if (pin.message_id !== current && pin.message_id !== pad && pin.message_id !== vouchers) {
              await tg(env, 'deleteMessage', { chat_id: chatId, message_id: pin.message_id });
              removed++;
            }
          }
          if (vouchers) {
            await tg(env, 'pinChatMessage', { chat_id: chatId, message_id: vouchers, disable_notification: true });
          }
          if (current) {
            await tg(env, 'pinChatMessage', {
              chat_id: chatId, message_id: current, disable_notification: true,
            });
          }
          out.push(`${chatId}: dashboard_msg_id=${current || 'none'}, quick_msg_id=${pad || 'none'}, stale boards removed=${removed}`);
        }
        return new Response(out.join('\n') || 'no allowed chats', { status: 200 });
      }
      if (url.searchParams.get('diag') !== null) {
        const id = url.searchParams.get('diag')
          || String(env.ALLOWED_CHATS || '').split(',')[0].trim();
        const me = await tg(env, 'getMe', {});
        const chat = await tg(env, 'getChat', { chat_id: id });
        const member = me.ok
          ? await tg(env, 'getChatMember', { chat_id: id, user_id: me.result.id })
          : null;
        // &user=<id> answers "why can't this person do X" — status and rights.
        const who = url.searchParams.get('user');
        const user = who ? await tg(env, 'getChatMember', { chat_id: id, user_id: +who }) : null;
        return new Response(JSON.stringify({
          allowed_chats: env.ALLOWED_CHATS, probed_chat: id, me, chat, member, user,
        }, null, 2), { status: 200 });
      }
      const out = [];
      const calls = [
        ['name', 'setMyName', 'name'],
        ['desc', 'setMyDescription', 'description'],
        ['short', 'setMyShortDescription', 'short_description'],
      ];
      for (const [param, method, field] of calls) {
        const value = url.searchParams.get(param);
        if (value === null) continue;
        const data = await tg(env, method, { [field]: value });
        out.push(`${method}: ${data.ok ? 'ok' : JSON.stringify(data)}`);
      }
      return new Response(out.join('\n') || 'nothing to do', { status: 200 });
    }
    return new Response('nag-bot is running', { status: 200 });
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(runCron(env).catch((e) => console.log(`cron failed: ${e.stack || e}`)));
  },
};
