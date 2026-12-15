import { describe, it, expect } from 'vitest';
import { parseRemind, ParseError, NoTimeError } from '../src/parse.js';
import { localParts, nextOccurrence } from '../src/time.js';

const TZ = 'Asia/Singapore';
// Monday 2026-08-10 12:00 SGT.
const NOW = Date.UTC(2026, 7, 10, 4, 0, 0);

const parse = (args) => parseRemind(args, args, [], NOW, TZ);
const local = (ms) => localParts(ms, TZ);

describe('time of day', () => {
  it('parses 7.30pm as 19:30', () => {
    const r = parse('dinner 7.30pm');
    expect(r.detail).toMatchObject({ h: 19, mi: 30 });
    expect(r.text).toBe('dinner');
  });

  it('rejects an out-of-range 12h hour instead of wrapping it', () => {
    expect(() => parse('dinner 7 30pm')).toThrow(ParseError); // "30pm"
  });

  it('rejects out-of-range minutes', () => {
    expect(() => parse('x 7:99pm')).toThrow(ParseError);
    expect(() => parse('x 25:00')).toThrow(ParseError);
  });

  it('still parses plain forms', () => {
    expect(parse('x 7pm').detail).toMatchObject({ h: 19, mi: 0 });
    expect(parse('x 9:30am').detail).toMatchObject({ h: 9, mi: 30 });
    expect(parse('x at 19:00').detail).toMatchObject({ h: 19, mi: 0 });
  });
});

describe('schedule tokens vs chore text', () => {
  it('keeps a mid-text weekday word as text', () => {
    const r = parse('buy sun hat 5pm');
    expect(r.text).toBe('buy sun hat');
    expect(local(r.firstFireAt)).toMatchObject({ y: 2026, mo: 8, d: 10, h: 17 });
  });

  it('treats a trailing weekday as a date', () => {
    const r = parse('trash sun 7pm');
    expect(r.text).toBe('trash');
    expect(local(r.firstFireAt)).toMatchObject({ d: 16, wd: 0, h: 19 });
  });

  it('treats "on <day>" as a date anywhere', () => {
    const r = parse('groceries on fri 5pm');
    expect(r.text).toBe('groceries');
    expect(local(r.firstFireAt)).toMatchObject({ d: 14, wd: 5 });
  });

  it('keeps "on the 2nd floor" as text', () => {
    const r = parse('view flat on the 2nd floor 5pm');
    expect(r.kind).toBe('once');
    expect(r.text).toBe('view flat on the 2nd floor');
  });

  it('parses "on the 1st" (and "at" after it) as monthly', () => {
    expect(parse('pay rent on the 1st 10am')).toMatchObject({ kind: 'monthly', detail: { dom: 1 } });
    expect(parse('pay rent on the 1st at 10am')).toMatchObject({ kind: 'monthly', detail: { dom: 1 } });
    expect(parse('pay rent monthly on the 3rd 9am')).toMatchObject({ kind: 'monthly', detail: { dom: 3 } });
  });

  it('combines "every month" with an explicit day of month', () => {
    const now = Date.UTC(2026, 8, 4, 3, 0); // Fri 4 Sep 2026, 11:00 SGT
    const s = 'Town Council Bill every month on the 1st at 10am';
    const r = parseRemind(s, `/chore ${s}`, [], now, TZ);

    expect(r).toMatchObject({
      text: 'Town Council Bill',
      kind: 'monthly',
      detail: { dom: 1, h: 10, mi: 0 },
    });
    expect(local(r.firstFireAt)).toMatchObject({ y: 2026, mo: 10, d: 1, h: 10 });
  });

  it('keeps an explicit day on multi-month intervals', () => {
    const r = parse('service aircon every 3 months on the 2nd at 9am');
    expect(r).toMatchObject({
      text: 'service aircon',
      kind: 'interval',
      detail: { months: 3, dom: 2, h: 9, mi: 0 },
    });
    expect(local(r.firstFireAt)).toMatchObject({ y: 2026, mo: 9, d: 2, h: 9 });
  });

  it('starts "tomorrow ... daily" tomorrow with clean text', () => {
    const r = parse('trash tomorrow 7pm daily');
    expect(r.kind).toBe('daily');
    expect(r.text).toBe('trash');
    expect(local(r.firstFireAt)).toMatchObject({ d: 11, h: 19 });
  });

  it('reads "tmr" as tomorrow and removes attached filler', () => {
    const short = parse('book train ticket tmr 9am');
    expect(short.text).toBe('book train ticket');
    expect(local(short.firstFireAt)).toMatchObject({ d: 11, h: 9 });

    const withFiller = parse('train ticket this tmr 10am');
    expect(withFiller.text).toBe('train ticket');
    expect(local(withFiller.firstFireAt)).toMatchObject({ d: 11, h: 10 });
  });

  it('keeps a meaningful "this" in the task text', () => {
    expect(parse('buy this book tomorrow 9am').text).toBe('buy this book');
  });

  it('removes conversational filler from task-name edges', () => {
    expect(parse('please remind me to book train ticket tmr 9am thanks').text)
      .toBe('book train ticket');
    expect(parse('could you please cancel grab subscription tomorrow 10am please!').text)
      .toBe('cancel grab subscription');
    expect(parse('I need to cut nails 5pm').text).toBe('cut nails');
  });

  it('also removes filler before handing a task to the time picker', () => {
    try {
      parse('kindly remember to wash bowls');
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(NoTimeError);
      expect(e.partial.text).toBe('wash bowls');
    }
  });

  it('does not remove the same words from inside a task name', () => {
    expect(parse('buy a thank you card tomorrow 9am').text).toBe('buy a thank you card');
  });
});

describe('assignee', () => {
  it('does not treat an email domain as an assignee', () => {
    const r = parse('email bob@work.com 5pm');
    expect(r.assigneeName).toBeNull();
    expect(r.text).toBe('email bob@work.com');
  });

  it('picks up a standalone @mention', () => {
    const r = parse('@jane dishes 8pm');
    expect(r.assigneeName).toBe('@jane');
    expect(r.text).toBe('dishes');
  });
});

describe('other forms', () => {
  it('relative and immediate one-offs', () => {
    expect(parse('check oven in 20m').firstFireAt).toBe(NOW + 20 * 60000);
    expect(parse('dishes now').firstFireAt).toBe(NOW);
  });

  it('nag override', () => {
    expect(parse('trash 7pm nag:10m').nagIntervals).toEqual([10]);
  });

  it('every N months', () => {
    const r = parse('nexgard vaccine every 3 months from this friday 7pm');
    expect(r).toMatchObject({ kind: 'interval', detail: { months: 3, h: 19 } });
    expect(r.text).toBe('nexgard vaccine');
    expect(local(r.firstFireAt)).toMatchObject({ d: 14, wd: 5, h: 19 }); // Fri Aug 14
  });

  it('from <day> anchors the first occurrence', () => {
    const r = parse('cut nails every 2 weeks from friday 5pm');
    expect(r).toMatchObject({ kind: 'interval', detail: { days: 14 } });
    expect(r.text).toBe('cut nails');
    expect(local(r.firstFireAt)).toMatchObject({ d: 14, wd: 5, h: 17 });
    const d = parse('water plants daily from monday 9am'); // today is Mon 12:00
    expect(local(d.firstFireAt)).toMatchObject({ d: 17, wd: 1, h: 9 });
  });

  it('rotate flag', () => {
    const r = parse('litterbox daily 9pm rotate');
    expect(r.detail.rotate).toBe(true);
    expect(r.text).toBe('litterbox');
    expect(parse('dishes now rotate').detail).toMatchObject({ rotate: true });
  });

  it('weekly multi-day', () => {
    expect(parse('plants every mon,thu 8am')).toMatchObject({ kind: 'weekly', detail: { days: [1, 4] } });
  });

  it('every N weeks becomes an N*7-day interval', () => {
    const r = parse('cat fountain every 2 weeks 7pm');
    expect(r).toMatchObject({ kind: 'interval', detail: { days: 14 } });
    expect(r.text).toBe('cat fountain');
    expect(parse('filters every 1 week 9am')).toMatchObject({ kind: 'interval', detail: { days: 7 } });
  });

  it('natural phrasings', () => {
    expect(parse('stretch every morning')).toMatchObject({ kind: 'daily', detail: { h: 8 } });
    expect(parse('wash up every night')).toMatchObject({ kind: 'daily', detail: { h: 21 } });
    expect(parse('gym weekdays 6pm')).toMatchObject({ kind: 'weekly', detail: { days: [1, 2, 3, 4, 5], h: 18 } });
    expect(parse('brunch weekends noon')).toMatchObject({ kind: 'weekly', detail: { days: [0, 6], h: 12 } });
    expect(parse('water every other day 9am')).toMatchObject({ kind: 'interval', detail: { days: 2 } });
    expect(parse('sheets every other week 10am')).toMatchObject({ kind: 'interval', detail: { days: 14 } });
    expect(parse('meds midnight')).toMatchObject({ kind: 'once', detail: { h: 0, mi: 0 } });
    expect(parse('tea in an hour').firstFireAt).toBe(NOW + 3600000);
    expect(parse('tea in half an hour').firstFireAt).toBe(NOW + 1800000);
    expect(parse('lunch at noon').detail).toMatchObject({ h: 12, mi: 0 });
  });

  it('missing time raises the wizard with the partial intact', () => {
    try {
      parse('take out trash daily');
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(NoTimeError);
      expect(e.partial).toMatchObject({ text: 'take out trash', kind: 'daily' });
    }
  });

  it('rejects chore descriptions over 200 characters', () => {
    expect(() => parse(`${'x'.repeat(201)} 7pm`)).toThrow(/200 characters/);
    expect(() => parse('x'.repeat(201))).toThrow(/200 characters/);
  });

  it('past time today errors', () => {
    expect(() => parse('x today 9am')).toThrow(ParseError); // it is 12:00
  });
});

describe('fortnightly weekdays and calendar start dates', () => {
  const now = Date.UTC(2026, 7, 14, 4, 0); // Fri 14 Aug 2026, noon SGT
  const p = (s) => parseRemind(s, `/chore ${s}`, [], now, 'Asia/Singapore');
  const sgt = (ms) => new Date(ms + 8 * 3600000).toISOString().slice(0, 16);

  it('reads "every other <weekday>" as fortnightly on that day', () => {
    const r = p('bedsheets every other saturday 10am');
    expect(r.text).toBe('bedsheets');
    expect(r.kind).toBe('interval');
    expect(r.detail.days).toBe(14);
    // Anchors to the coming Saturday, then every 14 days from there.
    expect(sgt(r.firstFireAt)).toBe('2026-08-15T10:00');
  });

  it('honours a stated start date over the next matching slot', () => {
    const r = p('bedsheets every other saturday starting from 29 aug 10am');
    expect(r.text).toBe('bedsheets');
    expect(r.detail.days).toBe(14);
    expect(sgt(r.firstFireAt)).toBe('2026-08-29T10:00');
  });

  it('accepts either date order and rolls a past date to next year', () => {
    expect(sgt(p('x every 2 weeks starting aug 29 7pm').firstFireAt)).toBe('2026-08-29T19:00');
    expect(sgt(p('passport from 3 jan 9am').firstFireAt)).toBe('2027-01-03T09:00');
  });

  it('rolls a past start date on by the cadence, not by a year', () => {
    // A week after the anchor: "every 2 weeks starting 29 aug" means the
    // fortnight that began on the 29th, so the next slot is 12 Sep — jumping to
    // next August would silence the chore for a year.
    const later = Date.UTC(2026, 8, 5, 4, 0); // Sat 5 Sep 2026, noon SGT
    const s = 'x every 2 weeks starting 29 aug 9pm';
    const r = parseRemind(s, `/chore ${s}`, [], later, 'Asia/Singapore');
    expect(r.kind).toBe('interval');
    expect(r.detail.days).toBe(14);
    expect(sgt(r.firstFireAt)).toBe('2026-09-12T21:00');
  });

  // The roll-forward used to walk the cadence one hop at a time, capped at 400.
  // "every other day starting 1 jan" typed in late December cost ~31ms of CPU —
  // three times a Worker's budget — so the webhook died mid-parse and Telegram
  // retried the same update for ever. Since 15 Dec 2026 "1 jan" typed in late
  // December is the coming one (start dates, below), so the old anchor takes
  // its year.
  it('rolls an anchor most of a year old without walking it', () => {
    const dec = Date.UTC(2026, 11, 30, 4, 0); // Wed 30 Dec 2026, noon SGT
    const s = 'mop every other day starting 1 jan 2026 9am';
    const t0 = performance.now();
    const r = parseRemind(s, `/chore ${s}`, [], dec, 'Asia/Singapore');
    const elapsed = performance.now() - t0;
    expect(r.text).toBe('mop');
    expect(r.detail.days).toBe(2);
    expect(sgt(r.firstFireAt)).toBe('2026-12-31T09:00');
    expect(elapsed, 'the jump is arithmetic, not 180 hops').toBeLessThan(10);
  });

  // Month intervals carry the day they were started on, so a chore begun on the
  // 31st is only clamped for the short months it passes through.
  it('remembers the intended day of month across a past anchor', () => {
    const sep = Date.UTC(2026, 8, 4, 4, 0); // Fri 4 Sep 2026, noon SGT
    // 31 Aug, four days ago, is when the cycle began.
    const s = 'water filter every 1 month starting 31 aug 9am';
    const r = parseRemind(s, `/chore ${s}`, [], sep, 'Asia/Singapore');
    expect(r.text).toBe('water filter');
    expect(r.kind).toBe('interval');
    expect(r.detail).toMatchObject({ months: 1, dom: 31, h: 9, mi: 0 });
    // September has 30 days; the intended 31st clamps to it, once.
    expect(sgt(r.firstFireAt)).toBe('2026-09-30T09:00');
    // And it climbs back to the 31st rather than sticking on the 30th.
    const oct = nextOccurrence('interval', r.detail, r.firstFireAt, 'Asia/Singapore');
    expect(sgt(oct)).toBe('2026-10-31T09:00');
  });

  it('takes the intended day from the first fire when there is no start date', () => {
    const r = p('descale every 2 months 9am'); // now: Fri 14 Aug 2026, noon SGT
    expect(r.detail).toMatchObject({ months: 2, dom: 15 });
    expect(sgt(r.firstFireAt)).toBe('2026-08-15T09:00');
  });

  // The wizard path used to lose both halves of the anchor: detail.dom was
  // only assigned once a time existed, so "every month starting 31 jan" with
  // no time became a bare { months: 1 } — the February drift, reintroduced —
  // and the stated date never left the parser at all.
  it('carries the month day and the start date into the no-time partial', () => {
    try {
      p('rent every month starting 31 jan');
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(NoTimeError);
      expect(e.partial.text).toBe('rent');
      expect(e.partial.kind).toBe('interval');
      expect(e.partial.detail).toMatchObject({ months: 1, dom: 31 });
      // Its year is settled at parse time: on 10 Aug this year's 31 Jan is
      // long past, so the date is the next one.
      expect(e.partial.date).toEqual({ dom: 31, mon: 0, y: 2027 });
    }
  });

  // Since 15 Dec 2026 a day nobody stated is left to the first fire, as for a
  // typed time ("descale every 2 months 9am", above): the chore takes it when
  // the wizard makes it (createFromDraft, test/audit-fixes.test.js).
  it('leaves the day of month to the first fire when none is stated', () => {
    try {
      p('descale every 3 months'); // now: Fri 14 Aug 2026, noon SGT
      expect.unreachable();
    } catch (e) {
      expect(e.partial.detail).toEqual({ months: 3 });
      expect(e.partial.date).toBeUndefined();
    }
  });

  it('keeps "every other day" at two days, not a fortnight', () => {
    expect(p('bins every other day 10am').detail.days).toBe(2);
  });

  it('does not mistake prose for a start date', () => {
    expect(p('buy sun hat 5pm').text).toBe('buy sun hat');
    expect(p('call mom on the 3rd 9am').kind).toBe('monthly');
  });
});

// "today" on a recurring schedule is a promise: silently rolling a passed
// time to tomorrow once turned "every 2 weeks today 6pm" into a Sunday chore.
describe('a stated "today" on recurring schedules', () => {
  const now = Date.UTC(2026, 7, 22, 10, 22); // Sat 22 Aug 2026, 6:22pm SGT
  const p = (s) => parseRemind(s, s, [], now, 'Asia/Singapore');
  const sgt = (ms) => new Date(ms + 8 * 3600000).toISOString().slice(0, 16);

  it('errors when the time has already passed today', () => {
    expect(() => p('sheets every 2 weeks today 6pm')).toThrow(/already passed/);
    expect(() => p('dishes today 5pm daily')).toThrow(/already passed/);
  });

  it('starts today when the time is still ahead', () => {
    const r = p('sheets every 2 weeks today 9pm');
    expect(r.kind).toBe('interval');
    expect(sgt(r.firstFireAt)).toBe('2026-08-22T21:00');
  });
});

// The weekday marker is part of the date phrase: "this saturday" must not
// leave "this" behind in the task text.
describe('weekday phrases with markers', () => {
  const now = Date.UTC(2026, 7, 10, 4, 0); // Mon 10 Aug 2026, noon SGT
  const p = (s) => parseRemind(s, s, [], now, 'Asia/Singapore');
  const sgt = (ms) => new Date(ms + 8 * 3600000).toISOString().slice(0, 16);

  it('consumes "this saturday" whole', () => {
    const r = p('book something this saturday 2pm');
    expect(r.text).toBe('book something');
    expect(sgt(r.firstFireAt)).toBe('2026-08-15T14:00');
  });

  it('anchors "starting saturday" without leaving words behind', () => {
    const r = p('gift every 2 weeks starting saturday 10am');
    expect(r.text).toBe('gift');
    expect(r.kind).toBe('interval');
    expect(sgt(r.firstFireAt)).toBe('2026-08-15T10:00');
  });
});

describe('assignee nicknames', () => {
  const NICKS = new Map([['nic', '@nicholaswan'], ['yx', '@Dodgerblueee']]);
  const withNicks = (args) => parseRemind(args, args, [], NOW, TZ, NICKS);

  it('reads a leading shortcut as the assignee', () => {
    const r = withNicks('nic clear poop 9pm');
    expect(r.assigneeName).toBe('@nicholaswan');
    expect(r.assigneeUserId).toBeNull();
    expect(r.text).toBe('clear poop');
  });

  it('takes "for <shortcut>" anywhere, and the "for" with it', () => {
    const r = withNicks('cancel grab subscription for yx tomorrow 10am');
    expect(r.assigneeName).toBe('@Dodgerblueee');
    expect(r.text).toBe('cancel grab subscription');
  });

  it('matches case-insensitively and at the end', () => {
    expect(withNicks('cut nails 5pm YX')).toMatchObject({ assigneeName: '@Dodgerblueee', text: 'cut nails' });
  });

  it('only counts a whole word', () => {
    const r = withNicks('book picnic spot 9am');
    expect(r.assigneeName).toBeNull();
    expect(r.text).toBe('book picnic spot');
  });

  it('strips the shortcut even when its letters appear in an earlier word', () => {
    const r = withNicks('picnic basket nic 9am');
    expect(r.assigneeName).toBe('@nicholaswan');
    expect(r.text).toBe('picnic basket');
  });

  it('lets an explicit mention win over a shortcut in the text', () => {
    const r = withNicks('@jane call nic 9am');
    expect(r.assigneeName).toBe('@jane');
    expect(r.text).toBe('call nic');
  });

  it('is inert without a map', () => {
    expect(parse('nic clear poop 9pm')).toMatchObject({ assigneeName: null, text: 'nic clear poop' });
  });

  it('survives the no-time wizard', () => {
    try {
      withNicks('yx water plants');
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(NoTimeError);
      expect(e.partial).toMatchObject({ assigneeName: '@Dodgerblueee', text: 'water plants' });
    }
  });
});

// "/chore neakasa every 6 weeks saturday 9pm" (10 Oct 2026) became a chore
// named "neakasa saturday" whose first nag fell on the next 9pm — a Sunday —
// and every 42 days after. A weekday beside an "every N weeks|days" cadence
// is its start day, as "from saturday" already was.
describe('a weekday beside an every-N cadence', () => {
  const now = Date.UTC(2026, 9, 10, 14, 47); // Sat 10 Oct 2026, 22:47 SGT
  const p = (s) => parseRemind(s, `/chore ${s}`, [], now, 'Asia/Singapore');
  const sgt = (ms) => new Date(ms + 8 * 3600000).toISOString().slice(0, 16);

  it.each([
    'neakasa every 6 weeks saturday 9pm',
    'neakasa every 6 weeks on saturday 9pm',
    'neakasa every 6 weeks on saturdays 9pm',
    'neakasa every 6 weeks sat 9pm',
    'neakasa every 6 weeks on sat 9pm',
    'neakasa every 6 weeks 9pm saturday',
    'neakasa on saturday every 6 weeks 9pm',
  ])('%s', (s) => {
    const r = p(s);
    expect(r.text).toBe('neakasa');
    expect(r.kind).toBe('interval');
    expect(r.detail).toMatchObject({ days: 42, h: 21, mi: 0 });
    expect(sgt(r.firstFireAt)).toBe('2026-10-17T21:00');
  });

  it('works for day counts too', () => {
    expect(sgt(p('water every 10 days friday 8am').firstFireAt)).toBe('2026-10-16T08:00');
  });

  it('leaves an abbreviation that is ordinary chat text alone', () => {
    const r = p('wipe sun visor every 2 weeks 9am');
    expect(r.text).toBe('wipe sun visor');
    expect(sgt(r.firstFireAt)).toBe('2026-10-11T09:00');
  });

  it('keeps the start day when the time is left for the wizard', () => {
    try { p('neakasa every 6 weeks saturday'); throw new Error('parsed'); }
    catch (e) {
      expect(e).toBeInstanceOf(NoTimeError);
      expect(e.partial).toMatchObject({ text: 'neakasa', kind: 'interval', startDay: 6 });
    }
  });
});
