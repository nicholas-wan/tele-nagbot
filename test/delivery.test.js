import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { renagPending, sendDigests, sendWeeklyRecap } from '../src/cron.js';
import { acceptUpdate } from '../src/updates.js';
import { deferBoards } from '../src/dashboard.js';
import { createStickerSet } from '../src/stickers.js';
import { sendDocument, replyCtx } from '../src/tg.js';
import { d1 } from './d1.js';

// Wrangler loads private .txt modules as strings.
vi.mock('../src/stickers-data.txt', async () => ({
  default: (await import('node:fs')).readFileSync(new URL('../src/stickers-data.txt', import.meta.url), 'utf8'),
}));

const NOW = Date.UTC(2026, 9, 11, 0); // Sunday, 8am Singapore
const MIN = 60000;
let db, env, calls, reply;
const firing = () => db.prepare('SELECT * FROM firings WHERE id = 5').get();
const fail = () => Response.json({ ok: false, error_code: 500 });
beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(NOW);
  db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  db.exec(`INSERT INTO settings (chat_id, dashboard_msg_id) VALUES (1, 50);
    INSERT INTO reminders (id, chat_id, text, schedule_kind, schedule_detail, nag_intervals, created_at, scored)
    VALUES (10, 1, 'test', 'once', '{}', '[15,30,60]', 1, 1);
    INSERT INTO firings (id, reminder_id, chat_id, reminder_text, fired_at, next_nag_at, last_message_id, last_sticker_id, scored)
    VALUES (5, 10, 1, 'test', ${NOW - 90000000}, ${NOW - MIN}, 42, 43, 1);`);
  env = deferBoards({ DB: d1(db), BOT_TOKEN: 'test', ALLOWED_CHATS: '1' });
  calls = [];
  reply = () => Response.json({ ok: true, result: { message_id: 99 } });
  vi.stubGlobal('fetch', async (url, init) => {
    const method = url.split('/').pop();
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : init.body;
    calls.push({ method, body });
    return reply(method, body);
  });
});
afterEach(() => { db.close(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('keeps a rejected card and sticker, then replaces them after recovery', async () => {
  const success = reply;
  reply = fail;
  await renagPending(env, NOW);
  expect(firing()).toMatchObject({ last_message_id: 42, last_sticker_id: 43, nag_count: 0, next_nag_at: NOW + 5 * MIN });
  expect(calls.map(c => c.method)).toEqual(['sendMessage']);
  reply = success;
  await renagPending(env, NOW + 5 * MIN);
  expect(firing()).toMatchObject({ last_message_id: 99, last_sticker_id: null, nag_count: 1 });
  expect(calls.slice(2).map(c => c.body.message_id)).toEqual([42, 43]);
});

it.each(['broken', '{}', 'null'])('keeps an uncertain private response (%s) private and waits until normal cadence', async (body) => {
  db.exec('UPDATE firings SET nag_user_id = 2, last_message_ephemeral = 1');
  reply = () => new Response(body);
  await renagPending(env, NOW);
  expect(calls.map(c => c.method)).toEqual(['sendMessage']);
  expect(firing()).toMatchObject({ last_message_id: 42, last_message_ephemeral: 1, next_nag_at: NOW + 60 * MIN });
});

it.each(['vacation', 'snooze', 'done'])('removes only the new card after mid-send %s', async (change) => {
  const success = reply;
  reply = (method) => {
    if (method === 'sendMessage') db.exec({
      vacation: `UPDATE settings SET paused_until = ${NOW + MIN}`,
      snooze: `UPDATE firings SET next_nag_at = ${NOW + 15 * MIN}`,
      done: "UPDATE firings SET state = 'done'",
    }[change]);
    return success();
  };
  await renagPending(env, NOW);
  expect(firing().last_message_id).toBe(42);
  expect(calls.filter(c => c.method === 'deleteMessage').map(c => c.body.message_id)).toEqual([99]);
});

it('does not mistake a different claim in the same millisecond for a lost response', async () => {
  const update = { update_id: 123, message: { chat: { id: 1 }, from: { id: 2, first_name: 'Test' }, text: '/help' } };
  expect(await acceptUpdate(env, update)).toBe('claimed');
  env.DB.batch = async () => { throw new Error('lost connection'); };
  expect(await acceptUpdate(env, update)).toBe('duplicate');
});

it.each(['digest', 'weekly'])('allows only one retry of a rejected %s even under overlapping ticks', async (kind) => {
  if (kind === 'weekly') db.exec(`UPDATE firings SET state='done', done_by='Test', done_at=${NOW}`);
  const run = () => kind === 'weekly' ? sendWeeklyRecap(env, NOW + 720 * MIN) : sendDigests(env, NOW);
  const success = reply;
  let attempts = 0;
  reply = (method, body) => {
    if (method === 'sendMessage' && /Still waiting on|Weekly wrap/.test(body.text)) {
      attempts++;
      return fail();
    }
    return success();
  };
  await run();
  await Promise.all([run(), run()]);
  await run();
  expect(attempts).toBe(2);
});

it('does not repeat a digest after a lost response', async () => {
  const success = reply;
  let attempts = 0;
  reply = (method, body) => {
    if (method === 'sendMessage' && /Still waiting on/.test(body.text)) {
      attempts++;
      throw new Error('connection reset');
    }
    return success();
  };
  await sendDigests(env, NOW);
  await sendDigests(env, NOW + MIN);
  expect(attempts).toBe(1);
});

it('builds a complete pack from the private sticker module', async () => {
  reply = (method) => Response.json(method === 'getStickerSet' ? { ok: false } : { ok: true, result: { username: 'TestBot' } });
  expect((await createStickerSet(env, 2)).ok).toBe(true);
  const form = calls.find(c => c.method === 'createNewStickerSet').body;
  expect(JSON.parse(form.get('stickers'))).toHaveLength(5);
  for (let i = 0; i < 5; i++) expect(await form.get('s' + i).slice(8, 12).text()).toBe('WEBP');
});

it.each([true, false])('preserves a snooze matching the claimed slot even when rejected=%s', async (rejected) => {
  const success = reply;
  reply = (method) => {
    if (method === 'sendMessage') {
      db.exec('UPDATE firings SET snoozes_used = 1, snoozed_until = next_nag_at');
      if (rejected) return fail();
    }
    return success();
  };
  await renagPending(env, NOW);
  expect(firing()).toMatchObject({
    last_message_id: 42, snoozes_used: 1, snoozed_until: NOW + 60 * MIN, next_nag_at: NOW + 60 * MIN,
  });
  expect(calls.filter(c => c.method === 'deleteMessage').map(c => c.body.message_id)).toEqual(rejected ? [] : [99]);
});

it('never re-sends a calendar document publicly after an ambiguous response', async () => {
  reply = () => Response.json({});
  const result = await sendDocument(env, replyCtx(env, 1, 2), 'test.ics', 'test', 'test');
  expect(result.uncertain).toBe(true);
  expect(calls).toHaveLength(1);
  expect(calls[0].body.has('ephemeral_message_parameters')).toBe(true);
});
