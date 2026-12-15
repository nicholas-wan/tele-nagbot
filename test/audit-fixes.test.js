// Regressions for the audit of 15 Dec 2026: each test failed before its fix.
// Real SQLite behind the D1 shim; Telegram stubbed.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import worker from '../src/index.js';
import { signInitData } from '../src/miniapp-auth.js';
import { fireReminder } from '../src/firing.js';
import { nagGap } from '../src/nag.js';
import { parseRemind, ParseError } from '../src/parse.js';
import { handleUpdate } from '../src/handlers.js';
import { acceptUpdate, runClaimedUpdate } from '../src/updates.js';
import { applyEditorChoice } from '../src/manage.js';
import { zonedEpoch, nextOccurrence, localParts } from '../src/time.js';
import { d1 } from './d1.js';

const TZ = 'Asia/Singapore';
const MIN = 60000;
const HOUR = 3600000;
const DAY = 24 * HOUR;
const NOW = Date.parse('2026-11-25T12:00:00+08:00'); // a Wednesday, midday

let sql, env, calls, nextId;
beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(NOW);
  sql = new DatabaseSync(':memory:');
  sql.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  sql.exec('INSERT INTO settings (chat_id) VALUES (1)');
  sql.exec(`INSERT INTO members (chat_id, user_id, username, first_name, last_seen) VALUES
    (1, 2, 'nicholaswan', 'Nick', 0), (1, 3, 'Dodgerblueee', 'Yx', 0)`);
  env = { BOT_TOKEN: 'test', ALLOWED_CHATS: '1', DB: d1(sql) };
  calls = [];
  nextId = 500;
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    const method = String(url).split('/').pop();
    calls.push({ method, body: JSON.parse(init.body) });
    const result = method === 'getChatMember' ? { status: 'member' } : { message_id: nextId++ };
    return new Response(JSON.stringify({ ok: true, result }));
  }));
});
afterEach(() => { sql.close(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function chore({ id = 8, text = 'dishes', kind = 'daily', detail = '{"h":12,"mi":0}', next = NOW,
  nags = '[15,30,60]', paused = 0 } = {}) {
  sql.prepare(`INSERT INTO reminders (id, chat_id, display_num, text, schedule_kind, schedule_detail,
    nag_intervals, next_fire_at, paused, created_at, scored) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, 1)`)
    .run(id, id, text, kind, detail, nags, next, paused, NOW - 30 * DAY);
  return sql.prepare('SELECT * FROM reminders WHERE id = ?').get(id);
}
const row = (id = 8) => sql.prepare('SELECT * FROM reminders WHERE id = ?').get(id);
const firings = () => sql.prepare('SELECT * FROM firings ORDER BY id').all();

describe('the parser’s input cap', () => {
  it('refuses over 1,000 characters before any pattern runs, from any command', () => {
    // A whole Telegram message of weekday words cost ~50ms of a ~10ms budget.
    // Text the patterns would squeeze to a short chore: only the cap refuses it.
    expect(() => parseRemind(`trash${' '.repeat(1000)}7pm daily`, 'x', [], NOW, TZ)).toThrow(/200 characters or fewer/);
    expect(parseRemind(`trash${' '.repeat(900)}7pm daily`, 'x', [], NOW, TZ).text).toBe('trash');
  });
});

describe('the nag pace', () => {
  it('is held to a day when typed', () => {
    const p = parseRemind('trash 7pm daily nag:99999999999999', 'x', [], NOW, TZ);
    expect(p.nagIntervals).toEqual([1440]);
    expect(parseRemind('trash 7pm daily nag:0m', 'x', [], NOW, TZ).nagIntervals).toEqual([1]);
    expect(parseRemind('trash 7pm daily nag:10m', 'x', [], NOW, TZ).nagIntervals).toEqual([10]);
  });

  it('read from a stored row is a minute to a day, whatever the row holds', () => {
    expect(nagGap('[15,30,60]')).toBe(15);
    expect(nagGap('[15,30,60]', 1)).toBe(30);
    expect(nagGap('[15,30,60]', 9)).toBe(60);
    expect(nagGap('[99999999999999]')).toBe(1440);
    expect(nagGap('[0]')).toBe(15);
    expect(nagGap('[null]')).toBe(15);
    expect(nagGap('[]')).toBe(15);
    expect(nagGap('not json')).toBe(15);
    expect(nagGap('[0.5]')).toBe(1);
  });

  it('that is huge still lets the chore fire: the next nag is a day out', async () => {
    const r = chore({ nags: '[99999999999999]' });
    await fireReminder(env, r, NOW, TZ);
    const [f] = firings();
    expect(f.next_nag_at).toBe(NOW + DAY);
    expect(row().next_fire_at).toBe(NOW + DAY);
  });
});

describe('the fire claim', () => {
  it('moves a chore fired just before its slot past that slot, so it fires once', async () => {
    // Added at 11:59:59.700 for noon: fireIfDue fires it 300ms early.
    const r = chore({ next: NOW });
    await fireReminder(env, r, NOW - 300, TZ);
    expect(firings()).toHaveLength(1);
    expect(row().next_fire_at).toBe(NOW + DAY);
    for (const kind of [['weekly', '{"days":[3],"h":12,"mi":0}', 7 * DAY]]) {
      sql.exec('DELETE FROM firings; DELETE FROM reminders');
      const w = chore({ kind: kind[0], detail: kind[1], next: NOW });
      await fireReminder(env, w, NOW - 300, TZ);
      expect(row().next_fire_at).toBe(NOW + kind[2]);
    }
  });

  it('loses to a /pause that landed after the cron read the chore', async () => {
    const r = chore(); // read by the cron while unpaused
    sql.exec('UPDATE reminders SET paused = 1 WHERE id = 8');
    await fireReminder(env, r, NOW, TZ);
    expect(firings()).toHaveLength(0);
    expect(row().next_fire_at).toBe(NOW);
    expect(calls.filter((c) => c.method === 'sendMessage')).toHaveLength(0);
  });

  it('loses to vacation mode that started after the cron read the chore', async () => {
    const r = chore();
    sql.prepare('UPDATE settings SET paused_until = ? WHERE chat_id = 1').run(NOW + 3 * DAY);
    await fireReminder(env, r, NOW, TZ);
    expect(firings()).toHaveLength(0);
    expect(row().next_fire_at).toBe(NOW);
  });

  it('still fires once vacation is over', async () => {
    const r = chore();
    sql.prepare('UPDATE settings SET paused_until = ? WHERE chat_id = 1').run(NOW - MIN);
    await fireReminder(env, r, NOW, TZ);
    expect(firings()).toHaveLength(1);
  });
});

describe('the editor’s new time', () => {
  const TONIGHT_8 = NOW + 8 * HOUR;
  it('keeps a done-early chore off tonight', async () => {
    // Done early on tonight's dishes moved the slot to tomorrow 8pm.
    const r = chore({ detail: '{"h":20,"mi":0}', next: TONIGHT_8 + DAY });
    expect(await applyEditorChoice(env, r, 'time', '21', TZ)).toBeNull();
    expect(row().next_fire_at).toBe(TONIGHT_8 + DAY + HOUR);
    expect(JSON.parse(row().schedule_detail)).toMatchObject({ h: 21, mi: 0 });
  });

  it('keeps a postponed weekly chore on the day it was moved to', async () => {
    // Every Wed 8pm, postponed to Friday 8pm.
    const r = chore({ kind: 'weekly', detail: '{"days":[3],"h":20,"mi":0}', next: TONIGHT_8 + 2 * DAY });
    await applyEditorChoice(env, r, 'time', '19:30', TZ);
    expect(row().next_fire_at).toBe(TONIGHT_8 + 2 * DAY - 30 * MIN);
  });

  it('re-times a slot the household never moved from the new time', async () => {
    // 10pm, a daily 00:30 chore: its slot is tomorrow 00:30, the rule's own.
    // Moved to 23:00 it is tonight's 23:00, not tomorrow night's.
    Date.now.mockReturnValue(at('2026-11-25T22:00'));
    const r = chore({ detail: '{"h":0,"mi":30}', next: at('2026-11-26T00:30') });
    await applyEditorChoice(env, r, 'time', '23', TZ);
    expect(sgt(row().next_fire_at)).toBe('2026-11-25T23:00');
  });

  it('does not nag again tonight when moved later straight after its nag', async () => {
    // 8:30pm: tonight's 8pm has fired and the slot is tomorrow's.
    Date.now.mockReturnValue(at('2026-11-25T20:30'));
    const r = chore({ detail: '{"h":20,"mi":0}', next: at('2026-11-26T20:00') });
    await applyEditorChoice(env, r, 'time', '21', TZ);
    expect(sgt(row().next_fire_at)).toBe('2026-11-26T21:00');
  });

  it('keeps a done-early after-midnight slot off tonight, but not two nights', async () => {
    // 3pm: tonight's 00:30 is done early, so the slot is the night after's.
    // Moved to 23:00 it is tomorrow evening's, not tonight's or the next.
    Date.now.mockReturnValue(at('2026-11-25T15:00'));
    const r = chore({ detail: '{"h":0,"mi":30}', next: at('2026-11-27T00:30') });
    await applyEditorChoice(env, r, 'time', '23', TZ);
    expect(sgt(row().next_fire_at)).toBe('2026-11-26T23:00');
  });

  it('keeps a weekly after-midnight slot on its own day', async () => {
    // Mondays 00:30, moved to 23:00 on Sunday night: Sunday is no Monday.
    Date.now.mockReturnValue(at('2026-11-29T22:00'));
    const r = chore({ kind: 'weekly', detail: '{"days":[1],"h":0,"mi":30}', next: at('2026-11-30T00:30') });
    await applyEditorChoice(env, r, 'time', '23', TZ);
    expect(sgt(row().next_fire_at)).toBe('2026-11-30T23:00');
  });

  it('moves today’s slot within today, or to the next slot once the time has passed', async () => {
    const r = chore({ detail: '{"h":20,"mi":0}', next: TONIGHT_8 });
    await applyEditorChoice(env, r, 'time', '21', TZ);
    expect(row().next_fire_at).toBe(TONIGHT_8 + HOUR);
    await applyEditorChoice(env, row(), 'time', '8', TZ); // 8am today is gone
    expect(row().next_fire_at).toBe(NOW - 4 * HOUR + DAY);
  });
});

describe('the Mini App', () => {
  const nick = { id: 2, first_name: 'Nick', username: 'nicholaswan' };
  async function initData() {
    const signed = { auth_date: String(Math.floor(Date.now() / 1000)), start_param: 'g1', user: JSON.stringify(nick) };
    signed.hash = await signInitData('test', signed);
    return new URLSearchParams(signed).toString();
  }
  async function post(path, raw) {
    const tasks = [];
    const response = await worker.fetch(new Request(`https://nag.test/api/app/${path}`, {
      method: 'POST', headers: { Authorization: `tma ${await initData()}`, 'Content-Type': 'application/json' }, body: raw,
    }), env, { waitUntil: (task) => tasks.push(task) });
    for (let i = 0; i < tasks.length; i++) await tasks[i];
    return { status: response.status, ...await response.json() };
  }

  it('refuses a body too big to be a form before asking Telegram or D1 anything', async () => {
    const res = await post('chores', JSON.stringify({ text: `trash 7pm daily ${'x'.repeat(20000)}` }));
    expect(res.status).toBe(413);
    expect(res.ok).toBe(false);
    expect(calls.filter((c) => c.method === 'getChatMember')).toHaveLength(0);
    expect(sql.prepare('SELECT COUNT(*) n FROM reminders').get().n).toBe(0);
  });

  it('refuses text past the parser’s input cap', async () => {
    // Padding the parser would squeeze out: only the cap refuses this, since
    // the chore it names, "trash", is well inside the 200-character limit.
    const res = await post('chores', JSON.stringify({ text: `trash${' '.repeat(1000)}7pm daily` }));
    expect(res.ok).toBe(false);
    expect(res.message).toMatch(/200 characters or fewer/);
    expect(sql.prepare('SELECT COUNT(*) n FROM reminders').get().n).toBe(0);
  });

  it('still adds an ordinary chore', async () => {
    const res = await post('chores', JSON.stringify({ text: 'trash 7pm daily' }));
    expect(res.ok).toBe(true);
    expect(sql.prepare('SELECT text FROM reminders').get().text).toBe('trash');
  });

  it('refuses a body too big to be a form when no length is declared', async () => {
    const big = new TextEncoder().encode(JSON.stringify({ text: `trash 7pm daily ${'x'.repeat(20000)}` }));
    const tasks = [];
    const signed = { auth_date: String(Math.floor(Date.now() / 1000)), start_param: 'g1', user: JSON.stringify(nick) };
    signed.hash = await signInitData('test', signed);
    const response = await worker.fetch(new Request('https://nag.test/api/app/chores', {
      method: 'POST', duplex: 'half',
      headers: { Authorization: `tma ${new URLSearchParams(signed)}`, 'Content-Type': 'application/json' },
      body: new ReadableStream({ start(c) { c.enqueue(big); c.close(); } }),
    }), env, { waitUntil: (task) => tasks.push(task) });
    expect(response.status).toBe(413);
    expect(calls.filter((c) => c.method === 'getChatMember')).toHaveLength(0);
  });

  it('treats a body that is not an object as empty', async () => {
    const res = await post('chores', 'null');
    expect(res.ok).toBe(false);
    expect(res.message).toMatch(/Say what to nag about/);
  });
});

// Start dates. "at" is a Singapore wall-clock time; sgt reads one back.
const at = (iso) => Date.parse(`${iso}+08:00`);
const sgt = (ms) => new Date(ms + 8 * HOUR).toISOString().slice(0, 16);
const parsedAt = (iso, s) => parseRemind(s, `/chore ${s}`, [], at(iso), TZ);
const refusal = (iso, s) => {
  try {
    parsedAt(iso, s);
  } catch (e) {
    expect(e).toBeInstanceOf(ParseError);
    return e.message;
  }
  return null;
};

describe('a start date', () => {
  it('that does not exist is refused, not rolled into the next month', () => {
    expect(refusal('2026-11-25T12:00', 'dentist 31 apr 9am')).toBe('There\'s no 31 Apr.');
    expect(refusal('2026-11-25T12:00', 'filter every month starting 31/6 9am')).toBe('There\'s no 31 Jun.');
    expect(refusal('2026-11-25T12:00', 'x every month starting 30 feb 9am')).toBe('There\'s no 30 Feb.');
    // The coming 29 Feb would be in 2027.
    expect(refusal('2026-11-25T12:00', 'leap party feb 29 9am')).toBe('There\'s no 29 Feb in 2027.');
    expect(refusal('2026-11-25T12:00', 'call 29 feb 2027 9am')).toBe('There\'s no 29 Feb 2027.');
  });

  it('typed in late December for early January means the coming January', () => {
    // It used to be read as this year's: the fortnight began on 2 Jan 2026,
    // so the chore first nagged the very next day.
    expect(sgt(parsedAt('2026-12-31T12:00', 'bins every 2 weeks starting 2 jan 9am').firstFireAt)).toBe('2027-01-02T09:00');
    expect(sgt(parsedAt('2026-12-20T12:00', 'x every 5 months starting 5 jan 9am').firstFireAt)).toBe('2027-01-05T09:00');
  });

  it('typed in January for late December is the cadence begun last month', () => {
    // 20 Dec, 3 Jan, 17 Jan: not a chore that waits eleven months to start.
    expect(sgt(parsedAt('2027-01-10T12:00', 'bins every 2 weeks starting 20 dec 9am').firstFireAt)).toBe('2027-01-17T09:00');
  });

  it('reads a number after a date as its year only when it is last, this or next year', () => {
    // "2030" is as likely 8:30pm as the year 2030, and "2050 pcs" an amount:
    // they stay in the text, as they did before typed years were read.
    try {
      parsedAt('2026-12-15T12:00', 'dinner 13 sep 2030');
      expect.unreachable();
    } catch (e) {
      expect(e.partial.text).toBe('dinner 2030');
      expect(e.partial.date).toEqual({ dom: 13, mon: 8, y: 2027 });
    }
    const r = parsedAt('2026-12-15T12:00', 'order 2 jan 2050 pcs 9am');
    expect(r.text).toBe('order 2050 pcs');
    expect(sgt(r.firstFireAt)).toBe('2027-01-02T09:00');
    expect(sgt(parsedAt('2026-12-15T12:00', 'transfer 5 jan 2000 sgd 9am').firstFireAt)).toBe('2027-01-05T09:00');
  });

  it('passed over a month ago means the next one, for every kind', () => {
    // 16 Dec 2026, Nicholas: "starting 15 oct" typed in January, or in
    // December, is the coming October, not a cycle begun last autumn.
    const at = (iso, s) => sgt(parsedAt(iso, s).firstFireAt);
    expect(at('2027-01-10T12:00', 'service aircon every 3 months starting 15 oct 9am')).toBe('2027-10-15T09:00');
    expect(at('2027-01-10T12:00', 'flush heater every 6 months starting 20 nov 9am')).toBe('2027-11-20T09:00');
    expect(at('2027-02-15T12:00', 'deep clean every 4 weeks starting 1 dec 9am')).toBe('2027-12-01T09:00');
    expect(at('2026-12-16T12:00', 'service aircon every 3 months starting 15 oct 9am')).toBe('2027-10-15T09:00');
    // A daily, weekly or monthly chore's too: "start now" is the one thing
    // the date wasn't typed for.
    expect(at('2027-03-01T12:00', 'water plants daily starting 15 dec 9am')).toBe('2027-12-15T09:00');
    expect(at('2027-02-01T12:00', 'gym every mon starting 1 dec 9am')).toBe('2027-12-06T09:00');
    expect(at('2026-12-16T12:00', 'water plants daily starting 1 jun 9am')).toBe('2027-06-01T09:00');
  });

  it('passed within the last month is the one meant', () => {
    const at = (iso, s) => sgt(parsedAt(iso, s).firstFireAt);
    // An interval's cycle began then.
    expect(at('2026-09-05T12:00', 'x every 2 weeks starting 29 aug 9pm')).toBe('2026-09-12T21:00');
    expect(at('2026-12-16T12:00', 'x every 3 months starting 1 dec 9am')).toBe('2027-03-01T09:00');
    // A daily or weekly chore starts now, not a year on.
    expect(at('2026-12-16T12:00', 'gym every mon starting 1 dec 9am')).toBe('2026-12-21T09:00');
    expect(at('2027-01-05T12:00', 'water plants daily starting 20 dec 9am')).toBe('2027-01-06T09:00');
    // Today's is never passed, whatever the time.
    expect(at('2026-12-16T12:00', 'water plants daily starting 16 dec 9am')).toBe('2026-12-17T09:00');
    expect(at('2026-12-16T12:00', 'x every 2 weeks starting 16 dec 9am')).toBe('2026-12-30T09:00');
  });

  it('takes a typed year, and leaves it out of the chore’s name', () => {
    for (const s of ['call 5 jan 2027 9am', 'call jan 5, 2027 9am', 'call from 5/1/2027 9am']) {
      const r = parsedAt('2026-12-20T12:00', s);
      expect(r.text).toBe('call');
      expect(sgt(r.firstFireAt)).toBe('2027-01-05T09:00');
    }
    expect(refusal('2026-12-20T12:00', 'call 5 jan 2026 9am')).toBe('That date has already passed.');
  });

  it('for a one-off that has just passed is refused, not moved a year on', () => {
    expect(refusal('2026-12-15T10:00', 'call 15 dec 9am')).toBe('That time has already passed today.');
    expect(refusal('2026-12-15T10:00', 'flu shot 1 dec 9am'))
      .toBe('1 Dec has passed. Add the year if you mean next year\'s: 1 Dec 2027.');
    expect(sgt(parsedAt('2026-12-15T10:00', 'flu shot 1 dec 2027 9am').firstFireAt)).toBe('2027-12-01T09:00');
    // Long gone, it is next year's, as before.
    expect(sgt(parsedAt('2026-08-10T12:00', 'passport from 3 jan 9am').firstFireAt)).toBe('2027-01-03T09:00');
  });

  it('starts a calendar chore on its own first slot on or after the date', () => {
    // 29 Aug 2026 is a Saturday: the first Monday from then is the 31st.
    expect(sgt(parsedAt('2026-08-10T12:00', 'x every mon starting 29 aug 9am').firstFireAt)).toBe('2026-08-31T09:00');
    expect(sgt(parsedAt('2026-12-20T12:00', 'water every mon starting 5 jan 8am').firstFireAt)).toBe('2027-01-11T08:00');
    expect(sgt(parsedAt('2026-08-10T12:00', 'rent on the 1st starting 15 sep 10am').firstFireAt)).toBe('2026-10-01T10:00');
    expect(sgt(parsedAt('2026-08-10T12:00', 'x daily starting 29 aug 9am').firstFireAt)).toBe('2026-08-29T09:00');
    // An interval's start date is its anchor, whatever the day.
    expect(sgt(parsedAt('2026-08-10T12:00', 'x every 2 weeks starting 29 aug 9am').firstFireAt)).toBe('2026-08-29T09:00');
  });
});

describe('the wizard', () => {
  const nick = { id: 2, first_name: 'Nick', username: 'nicholaswan' };
  let msgId = 10;
  const say = (text, extra = {}) => handleUpdate(env, {
    message: { message_id: msgId++, chat: { id: 1, type: 'supergroup' }, from: nick, text, ...extra },
  });
  const draft = () => sql.prepare('SELECT * FROM drafts ORDER BY id DESC LIMIT 1').get();
  const tap = (data) => handleUpdate(env, { callback_query: {
    id: 'cb', data, from: nick, message: { chat: { id: 1 }, message_id: draft().wizard_msg_id },
  } });
  const replyToWizard = (text) => {
    const d = draft();
    return say(text, { reply_to_message: d.wizard_msg_ephemeral
      ? { message_id: 0, ephemeral_message_id: d.wizard_msg_id }
      : { message_id: d.wizard_msg_id, chat: { id: 1 } } });
  };
  const made = () => sql.prepare('SELECT * FROM reminders ORDER BY id DESC LIMIT 1').get();

  it('starts a month interval as the typed form does, and repeats on that day', async () => {
    // Wed 25 Nov, noon: 8am today has gone, so tomorrow, the 26th, as
    // "/chore rent monthly 8am" would. It used to nag on the 26th and then on
    // the 25th of each month after.
    await say('/chore rent monthly');
    await tap(`w:${draft().id}:h8`);
    expect(sgt(made().next_fire_at)).toBe('2026-11-26T08:00');
    expect(JSON.parse(made().schedule_detail)).toMatchObject({ months: 1, dom: 26 });
    const typed = parseRemind('rent monthly 8am', 'x', [], NOW, TZ);
    expect(typed.firstFireAt).toBe(made().next_fire_at);
    expect(typed.detail.dom).toBe(26);
  });

  it('starts a month interval with a stated day on that day', async () => {
    await say('/chore rent monthly starting 1 dec');
    await tap(`w:${draft().id}:h8`);
    expect(sgt(made().next_fire_at)).toBe('2026-12-01T08:00');
    expect(JSON.parse(made().schedule_detail)).toMatchObject({ months: 1, dom: 1 });
  });

  it('gives "monthly tomorrow" tomorrow’s day of the month', async () => {
    await say('/chore rent monthly tomorrow');
    await tap(`w:${draft().id}:h8`);
    expect(sgt(made().next_fire_at)).toBe('2026-11-26T08:00');
    expect(JSON.parse(made().schedule_detail)).toMatchObject({ months: 1, dom: 26 });
  });

  it('keeps the day a typed reply names', async () => {
    await say('/chore bins every 2 weeks');
    await replyToWizard('sat 9am');
    expect(made().text).toBe('bins');
    expect(sgt(made().next_fire_at)).toBe('2026-11-28T09:00');
    // A bare time is still the next slot.
    await say('/chore mop every mon');
    await replyToWizard('9am');
    expect(sgt(made().next_fire_at)).toBe('2026-11-30T09:00');
  });

  it('starts a daily or weekly chore on the first slot from the day a reply names', async () => {
    await say('/chore water daily');
    await replyToWizard('sat 9am');
    expect(sgt(made().next_fire_at)).toBe('2026-11-28T09:00');
    await say('/chore mop every mon,thu');
    await replyToWizard('fri 9am'); // Thursday is first without the day; Monday the 30th with it
    expect(sgt(made().next_fire_at)).toBe('2026-11-30T09:00');
    await say('/chore rent monthly on the 26th');
    await replyToWizard('fri 9am'); // tomorrow, the 26th, is before Friday
    expect(sgt(made().next_fire_at)).toBe('2026-12-26T09:00');
  });

  it('keeps a stated day of the month over a weekday in the reply', async () => {
    await say('/chore rent every 2 months on the 15th');
    await replyToWizard('fri 9am');
    expect(sgt(made().next_fire_at)).toBe('2026-12-15T09:00');
    expect(JSON.parse(made().schedule_detail)).toMatchObject({ months: 2, dom: 15 });
    // A start date's day too: the reply's Saturday took it over, so the 31st
    // was the first fire and the 19th every one after.
    await say('/chore rent every month starting 31 jan');
    await replyToWizard('sat 9am');
    expect(sgt(made().next_fire_at)).toBe('2027-01-31T09:00');
    expect(JSON.parse(made().schedule_detail)).toMatchObject({ months: 1, dom: 31 });
  });

  it('starts on a stated date by the parser’s rule, year and weekday', async () => {
    Date.now.mockReturnValue(at('2026-12-20T12:00'));
    await say('/chore water every mon starting 5 jan');
    const wizard = calls.find((c) => /When should Latte/.test(c.body.text || ''));
    expect(wizard.body.text).toContain('starting 5 Jan 2027');
    await tap(`w:${draft().id}:h8`);
    expect(sgt(made().next_fire_at)).toBe('2027-01-11T08:00');
  });
});

describe('a time a spring-forward skips', () => {
  it('reads as the clock after the jump, not an hour early', () => {
    const iso = (...a) => new Date(zonedEpoch(...a)).toISOString();
    // Berlin skips 02:00–03:00 on Sun 29 Mar 2026: 02:30 is 03:30 CEST. It
    // came back as 01:30 CET, as zones ahead of UTC did.
    expect(iso(2026, 3, 29, 2, 30, 'Europe/Berlin')).toBe('2026-03-29T01:30:00.000Z');
    // New York (behind UTC) already landed after the jump.
    expect(iso(2026, 3, 8, 2, 30, 'America/New_York')).toBe('2026-03-08T07:30:00.000Z');
    // A time that exists is untouched, on either side of the jump.
    expect(iso(2026, 3, 29, 1, 30, 'Europe/Berlin')).toBe('2026-03-29T00:30:00.000Z');
    expect(iso(2026, 3, 29, 3, 30, 'Europe/Berlin')).toBe('2026-03-29T01:30:00.000Z');
  });

  it('keeps a midnight chore alive where the clocks skip midnight', () => {
    // Cairo and Beirut jump from 00:00 to 01:00. Midnight came back as 23:00
    // the day before, nextOccurrence found no slot ahead, and the chore,
    // taken for a one-off, stopped for good.
    for (const tz of ['Africa/Cairo', 'Asia/Beirut']) {
      let t = Date.UTC(2026, 0, 1);
      let fires = 0;
      while (t < Date.UTC(2027, 0, 1)) {
        const next = nextOccurrence('daily', { h: 0, mi: 0 }, t, tz);
        expect(next, `${tz} after ${new Date(t).toISOString()}`).not.toBeNull();
        const a = localParts(t, tz);
        const b = localParts(next, tz);
        // Every fire is on the next local day.
        expect(Date.UTC(b.y, b.mo - 1, b.d) - Date.UTC(a.y, a.mo - 1, a.d)).toBe(DAY);
        t = next;
        fires++;
      }
      expect(fires).toBeGreaterThanOrEqual(365);
    }
  });
});

describe('a double tap', () => {
  const yx = { id: 3, first_name: 'Yx', username: 'Dodgerblueee' };
  const tap = (data, messageId) => handleUpdate(env, { callback_query: {
    id: 'cb', data, from: yx, message: { chat: { id: 1 }, message_id: messageId, text: 'x' },
  } });
  const toast = () => calls.filter((c) => c.method === 'answerCallbackQuery').at(-1).body.text;
  const markup = () => calls.filter((c) => c.method === 'editMessageReplyMarkup').at(-1).body.reply_markup;
  const button = (prefix) => markup().inline_keyboard.flat().find((b) => b.callback_data.startsWith(prefix));

  it('on ⏭️ Skip next skips one date, not two', async () => {
    sql.exec('UPDATE settings SET dashboard_msg_id = 50 WHERE chat_id = 1');
    const tonight = NOW + 8 * HOUR;
    chore({ detail: '{"h":20,"mi":0}', next: tonight });
    await tap('m:item:8', 50);
    const skip = button('m:skip:').callback_data;
    expect(skip).toBe(`m:skip:8:${tonight.toString(36)}`);
    await tap(skip, 50);
    expect(row().next_fire_at).toBe(tonight + DAY);
    expect(toast()).toMatch(/^Skipped/);
    await tap(skip, 50);
    expect(row().next_fire_at).toBe(tonight + DAY);
    expect(toast()).toMatch(/^Already moved on — next/);
    // A Skip drawn before the stamp still skips, as it always did.
    await tap('m:skip:8', 50);
    expect(row().next_fire_at).toBe(tonight + 2 * DAY);
  });

  it('on ⏭️ Skip next that loses the race says the chore moved on', async () => {
    sql.exec('UPDATE settings SET dashboard_msg_id = 50 WHERE chat_id = 1');
    const tonight = NOW + 8 * HOUR;
    chore({ detail: '{"h":20,"mi":0}', next: tonight });
    // The twin tap (or the cron) moves the slot between this tap's read and
    // its compare-and-swap.
    env.DB = d1(sql, (q) => {
      if (/^UPDATE reminders SET next_fire_at = \? WHERE id = \? AND next_fire_at = \?$/.test(q.trim())) {
        sql.prepare('UPDATE reminders SET next_fire_at = ? WHERE id = 8 AND next_fire_at = ?').run(tonight + DAY, tonight);
      }
    });
    await tap(`m:skip:8:${tonight.toString(36)}`, 50);
    expect(toast()).toBe('Already moved on — see the board.');
    expect(row().next_fire_at).toBe(tonight + DAY);
  });

  it('on 📅 Tomorrow postpones once and says so', async () => {
    chore();
    sql.prepare(`INSERT INTO firings (id, reminder_id, chat_id, reminder_text, fired_at, state, nag_count,
      next_nag_at, last_message_id, scored) VALUES (5, 8, 1, 'dishes', ?, 'nagging', 0, ?, 700, 1)`)
      .run(NOW - HOUR, NOW + 15 * MIN);
    await tap('z:5:day:0', 700);
    await tap('z:5:day:0', 700);
    expect(sql.prepare('SELECT snoozes_used FROM firings WHERE id = 5').get().snoozes_used).toBe(1);
    expect(toast()).toMatch(/^Already postponed — back .* 📅$/);
  });

  it('on a snooze preset spends one snooze, not two', async () => {
    chore();
    sql.prepare(`INSERT INTO firings (id, reminder_id, chat_id, reminder_text, fired_at, state, nag_count,
      next_nag_at, last_message_id, scored) VALUES (5, 8, 1, 'dishes', ?, 'nagging', 0, ?, 700, 1)`)
      .run(NOW - HOUR, NOW + 15 * MIN);
    await tap('s:5', 700);
    const hour = button('z:5:60').callback_data;
    expect(hour).toBe('z:5:60:0');
    await tap(hour, 700);
    await tap(hour, 700);
    const used = () => sql.prepare('SELECT snoozes_used FROM firings WHERE id = 5').get().snoozes_used;
    expect(used()).toBe(1);
    expect(toast()).toMatch(/^Already snoozed until/);
    // An older menu's preset carries no count and is taken as is.
    await tap('z:5:30', 700);
    expect(used()).toBe(2);
  });
});

describe('↩️ Undo on a new chore’s confirmation', () => {
  // The Mini App and ↩️ Not done already stop after a day; this button had no
  // limit, so a stale or forged u:<id> deleted any chore of any age, with no
  // line in the group.
  const tap = (data) => handleUpdate(env, { callback_query: {
    id: 'cb', data, from: { id: 3, first_name: 'Yx', username: 'Dodgerblueee' },
    message: { chat: { id: 1 }, message_id: 600, text: 'x' },
  } });
  const toast = () => calls.filter((c) => c.method === 'answerCallbackQuery').at(-1).body.text;
  const trashed = () => sql.prepare('SELECT COUNT(*) AS n FROM trash').get().n;

  it('is refused a day after the chore was added, and deletes nothing', async () => {
    chore(); // added 30 days ago
    await tap('u:8');
    expect(toast()).toBe('Too late to undo that. Use /delete instead.');
    expect(row()).toBeTruthy();
    expect(trashed()).toBe(0);
  });

  it('still takes back a chore added within the day', async () => {
    chore();
    sql.prepare('UPDATE reminders SET created_at = ? WHERE id = 8').run(NOW - 23 * HOUR);
    await tap('u:8');
    expect(toast()).toBe('Undone');
    expect(row()).toBeUndefined();
    expect(trashed()).toBe(1);
  });
});

describe('the update inbox', () => {
  const nick = { id: 2, first_name: 'Nick', username: 'nicholaswan' };
  const update = (id, text) => ({ update_id: id, message: {
    message_id: id, chat: { id: 1, type: 'supergroup' }, from: nick, text,
  } });
  const stored = (id) => sql.prepare('SELECT state, payload FROM webhook_updates WHERE update_id = ?').get(id);

  it('keeps no message text once an update is handled, and still turns away its repeat', async () => {
    const u = update(77, 'see you at the clinic at 3');
    expect(await acceptUpdate(env, u)).toBe('claimed');
    expect(stored(77).payload).toContain('clinic');
    await runClaimedUpdate(env, u);
    expect(stored(77)).toEqual({ state: 'done', payload: '{}' });
    expect(await acceptUpdate(env, u)).toBe('duplicate');
  });

  it('keeps a failed update’s payload for diagnosis', async () => {
    let down = false;
    env.DB = d1(sql, (q) => { if (down && !/webhook_updates/.test(q)) throw new Error('D1 down'); });
    const u = update(78, '/list');
    expect(await acceptUpdate(env, u)).toBe('claimed');
    down = true;
    await expect(runClaimedUpdate(env, u)).rejects.toThrow('D1 down');
    expect(stored(78).state).toBe('failed');
    expect(stored(78).payload).toContain('/list');
  });
});
