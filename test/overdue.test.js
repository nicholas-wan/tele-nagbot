import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { beforeEach, afterEach, it, expect, vi } from 'vitest';
import { renagPending } from '../src/cron.js';
import { choreListHtml } from '../src/dashboard.js';
import { handleUpdate } from '../src/handlers.js';
import { d1 } from './d1.js';

const NOW = Date.UTC(2026, 8, 5, 6);
let sql, env, calls;
beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(NOW);
  sql = new DatabaseSync(':memory:');
  sql.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  sql.exec(`INSERT INTO settings (chat_id, dashboard_msg_id) VALUES (1, 99);
    INSERT INTO reminders (id, chat_id, text, schedule_kind, schedule_detail, nag_intervals, created_at, scored)
    VALUES (10, 1, 'test reminder', 'once', '{}', '[15,30,60]', ${NOW - 90000000}, 0);
    INSERT INTO firings (id, reminder_id, chat_id, reminder_text, fired_at, next_nag_at, nag_user_id, last_message_ephemeral, scored)
    VALUES (5, 10, 1, 'test reminder', ${NOW - 90000000}, ${NOW - 60000}, 2, 1, 0);`);
  env = { BOT_TOKEN: 'test', ALLOWED_CHATS: '1', DB: d1(sql) };
  calls = [];
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url: String(url), body });
    return new Response(JSON.stringify({ ok: true, result: { message_id: 99 } }));
  }));
});
afterEach(() => { sql.close(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const firing = () => sql.prepare('SELECT * FROM firings WHERE id = 5').get();
const reminder = () => sql.prepare('SELECT * FROM reminders WHERE id = 10').get();
const tap = (data) => handleUpdate(env, { callback_query: {
  id: 'tap', data, from: { id: 2, first_name: 'Nick' },
  message: { chat: { id: 1 }, message_id: 99 },
} });

// 20 Oct 2026: a one-off past its 24h used to go quiet, and a household that
// missed the 8am digest never heard about it again. It now keeps nagging,
// hourly, on the ⏰ card — never a tombstone, never expired.
it('keeps nagging an overdue one-off hourly, without a tombstone', async () => {
  const sends = () => calls.filter((c) => c.url.endsWith('/sendMessage'));
  await renagPending(env, NOW);
  expect(reminder()).toBeTruthy();
  expect(firing()).toMatchObject({ state: 'nagging', next_nag_at: NOW + 3600000 });
  expect(await choreListHtml(env, 1, 'Asia/Singapore')).toContain('⏰ overdue · nagging since yesterday 1:00 PM');
  expect(sends()).toHaveLength(1);
  expect(sends()[0].body.text).toMatch(/^⏰/);
  const first = sends()[0].body.text;
  calls.length = 0;
  await renagPending(env, NOW + 30 * 60000);
  expect(sends()).toHaveLength(0);
  await renagPending(env, NOW + 3600000);
  expect(sends()).toHaveLength(1);
  expect(sends()[0].body.text).toMatch(/^⏰/);
  expect(sends()[0].body.text).not.toBe(first);
  expect(firing().state).toBe('nagging');
});

it.each(['m:done:10', 'd:5'])('allows completion after expiry via %s', async (button) => {
  await renagPending(env, NOW);
  await tap(button);
  expect(firing()).toMatchObject({ state: 'done', done_by: 'Nick', scored: 0 });
  expect(reminder()).toBeUndefined();
  await tap(button);
  expect(sql.prepare("SELECT count(*) AS n FROM firings WHERE state='done'").get().n).toBe(1);
});

it('keeps Done and Delete available in the pinned manager', async () => {
  await renagPending(env, NOW);
  await tap('m:item:10');
  const keys = calls.find(c => c.url.endsWith('/editMessageReplyMarkup')).body.reply_markup.inline_keyboard.flat();
  expect(keys.some(k => k.callback_data === 'm:done:10')).toBe(true);
  expect(keys.some(k => k.callback_data === 'm:delete:10')).toBe(true);
  await tap('m:confirm:10');
  expect(reminder()).toBeUndefined();
  expect(firing()).toBeUndefined();
});

// 9 Nov 2026: a recurring occurrence used to be expired here instead, with a
// 🪦 tombstone — a chore nobody had marked done simply vanished from the
// board. It now gets exactly the one-off's treatment: ⏰ overdue, hourly,
// until someone marks it done; the schedule carries on underneath.
it('keeps nagging an overdue recurring occurrence hourly too, never expiring it', async () => {
  sql.exec(`UPDATE reminders SET schedule_kind='daily', schedule_detail='{"h":14,"mi":0}', next_fire_at=${NOW + 86400000}`);
  const sends = () => calls.filter((c) => c.url.endsWith('/sendMessage'));
  await renagPending(env, NOW);
  expect(firing()).toMatchObject({ state: 'nagging', next_nag_at: NOW + 3600000 });
  expect(reminder()).toBeTruthy();
  expect(sends()).toHaveLength(1);
  expect(sends()[0].body.text).toMatch(/^⏰/);
  expect(sends().some((c) => /🪦|24 hours and nobody/.test(c.body.text))).toBe(false);
  expect(await choreListHtml(env, 1, 'Asia/Singapore')).toContain('⏰ overdue · nagging since yesterday 1:00 PM');
  calls.length = 0;
  await renagPending(env, NOW + 3600000);
  expect(sends()).toHaveLength(1);
  expect(sends()[0].body.text).toMatch(/^⏰/);
  expect(firing().state).toBe('nagging');
});

it('lets a snooze on an overdue recurring occurrence run as chosen, with no 24h cap', async () => {
  sql.exec(`UPDATE reminders SET schedule_kind='daily', schedule_detail='{"h":14,"mi":0}', next_fire_at=${NOW + 86400000}`);
  await tap('z:5:360');
  expect(firing()).toMatchObject({ state: 'nagging', snoozes_used: 1, next_nag_at: NOW + 6 * 3600000, snoozed_until: NOW + 6 * 3600000 });
  const toast = calls.find((c) => c.url.endsWith('/answerCallbackQuery')).body.text;
  expect(toast).toMatch(/^Snoozed until .* · 2 snoozes left$/);
});
