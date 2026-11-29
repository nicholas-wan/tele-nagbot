// The hourly top-pin check (29 Nov 2026): the quick log pad was seen above the
// board. It asks Telegram which pin is on top and puts the board back.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import { checkBoardOnTop } from '../src/dashboard.js';
import { checkPins } from '../src/cron.js';
import { d1 } from './d1.js';

const NOW = Date.parse('2026-11-25T12:00:00+08:00');

let sql, env, calls, top;
beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(NOW);
  sql = new DatabaseSync(':memory:');
  sql.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  sql.exec('INSERT INTO settings (chat_id, dashboard_msg_id, quick_msg_id) VALUES (1, 738, 471)');
  sql.exec("INSERT INTO quick_taps (chat_id, text, created_at) VALUES (1, 'vacuum', 0)");
  sql.prepare(`INSERT INTO reminders (id, chat_id, display_num, text, schedule_kind, schedule_detail,
    nag_intervals, next_fire_at, paused, created_at, scored) VALUES (8, 1, 1, 'slutbed', 'interval',
    '{"days":7,"h":19,"mi":0}', '[15,30,60]', ?, 0, ?, 1)`).run(NOW + 86400000, NOW - 86400000);
  env = { BOT_TOKEN: 'test', ALLOWED_CHATS: '1', DB: d1(sql) };
  calls = [];
  top = 738;
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url: String(url), body });
    if (String(url).endsWith('/getChat')) {
      return new Response(JSON.stringify({ ok: true, result: top ? { pinned_message: { message_id: top } } : {} }));
    }
    return new Response(JSON.stringify({ ok: true, result: { message_id: 900 } }));
  }));
});
afterEach(() => { sql.close(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const sentTo = (method) => calls.filter((c) => c.url.endsWith(`/${method}`));
const pins = () => sentTo('pinChatMessage').map((c) => c.body.message_id);
const ids = () => sql.prepare('SELECT dashboard_msg_id AS board, quick_msg_id AS pad FROM settings').get();

describe('the top pin check', () => {
  it('does nothing while the board is on top', async () => {
    expect(await checkBoardOnTop(env, 1)).toBe('ok');
    expect(calls.map((c) => c.url.split('/').at(-1))).toEqual(['getChat']);
  });

  it('re-pins a newer board the pad has got above', async () => {
    top = 471;
    expect(await checkBoardOnTop(env, 1)).toBe('fixed');
    expect(pins()).toEqual([738]);
    expect(ids()).toEqual({ board: 738, pad: 471 });
  });

  it('trades places when the pad is the newer message', async () => {
    sql.exec('UPDATE settings SET dashboard_msg_id = 471, quick_msg_id = 738');
    top = 738;
    expect(await checkBoardOnTop(env, 1)).toBe('fixed');
    expect(ids()).toEqual({ board: 738, pad: 471 });
    const last = (id) => sentTo('editMessageText').filter((c) => c.body.message_id === id).at(-1).body.text;
    expect(last(738)).toContain('Chores');
    expect(last(471)).toContain('Quick log');
  });

  it('pins both, pad first, when nothing is pinned', async () => {
    top = null;
    expect(await checkBoardOnTop(env, 1)).toBe('fixed');
    expect(pins()).toEqual([471, 738]);
  });

  it('leaves a newer pin someone else made alone', async () => {
    top = 999;
    expect(await checkBoardOnTop(env, 1)).toBe('other');
    expect(pins()).toEqual([]);
  });

  it('skips a chat without both a board and a pad', async () => {
    sql.exec('UPDATE settings SET quick_msg_id = NULL');
    expect(await checkBoardOnTop(env, 1)).toBe('ok');
    expect(calls).toHaveLength(0);
  });

  it('runs for every chat the cron knows', async () => {
    top = 471;
    await checkPins(env, [1]);
    expect(pins()).toEqual([738]);
  });
});
