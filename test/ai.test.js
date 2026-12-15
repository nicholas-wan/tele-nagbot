import { describe, it, expect } from 'vitest';
import { suggestSchedule } from '../src/ai.js';
import { localParts } from '../src/time.js';

// The time wizard's ✨ suggestion comes from a language model, so its answer
// is untrusted text: only a schedule that passes ai.js's checks may reach a
// button, and nothing outside the ranges the parser itself allows.
const TZ = 'Asia/Singapore';
// Wed 25 Nov 2026, 12:00 in Singapore.
const NOW = Date.UTC(2026, 10, 25, 4, 0);
const answering = (response) => ({ AI: { run: async () => ({ response }) } });
const suggest = (response) => suggestSchedule(answering(response), 'water plants', TZ, NOW);
const at = (ms) => {
  const p = localParts(ms, TZ);
  return `${p.y}-${p.mo}-${p.d} ${p.h}:${String(p.mi).padStart(2, '0')}`;
};

describe('the AI schedule suggestion', () => {
  it('takes a daily time, wrapped in prose or not', async () => {
    const s = await suggest('Sure! {"kind":"daily","h":19,"mi":30} Hope that helps.');
    expect(s).toMatchObject({ kind: 'daily', detail: { h: 19, mi: 30 }, label: 'daily 7:30pm' });
    expect(at(s.firstFireAt)).toBe('2026-11-25 19:30');
  });

  it('takes a relative one-off up to a week out, and no further', async () => {
    const s = await suggest('{"kind":"once","in_minutes":90}');
    expect(s).toMatchObject({ kind: 'once', label: 'in 1h30m', firstFireAt: NOW + 90 * 60000 });
    expect(await suggest(`{"kind":"once","in_minutes":${7 * 1440 + 1}}`)).toBeNull();
    expect(await suggest('{"kind":"once","in_minutes":-5}')).toBeNull();
  });

  it('keeps only real weekdays, once each and in order', async () => {
    const s = await suggest('{"kind":"weekly","h":8,"mi":0,"days":[5,1,1,9,-1,"3",2.5]}');
    expect(s.detail.days).toEqual([1, 5]);
    expect(s.label).toBe('every Mon,Fri 8am');
    expect(await suggest('{"kind":"weekly","h":8,"days":[7,"x"]}')).toBeNull();
  });

  it('refuses hours, days of the month and intervals out of range', async () => {
    expect(await suggest('{"kind":"daily","h":24,"mi":0}')).toBeNull();
    expect(await suggest('{"kind":"daily","h":"9","mi":0}')).toBeNull();
    expect(await suggest('{"kind":"monthly","h":9,"dom":32}')).toBeNull();
    expect(await suggest('{"kind":"interval","h":9,"every_days":1}')).toBeNull();
    expect(await suggest('{"kind":"interval","h":9,"every_days":366}')).toBeNull();
  });

  it('falls back to minute 0 when the minute is nonsense', async () => {
    expect((await suggest('{"kind":"daily","h":9,"mi":75}')).detail).toEqual({ h: 9, mi: 0 });
  });

  it('says nothing for no schedule, an unknown kind, or no JSON at all', async () => {
    expect(await suggest('{"kind":null}')).toBeNull();
    expect(await suggest('{"kind":"hourly","h":9}')).toBeNull();
    expect(await suggest('I could not find a time in that.')).toBeNull();
    expect(await suggest('{"kind":"daily","h":9,')).toBeNull();
    expect(await suggestSchedule({ AI: { run: async () => null } }, 'x', TZ, NOW)).toBeNull();
  });
});
