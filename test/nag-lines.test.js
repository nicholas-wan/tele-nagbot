import { describe, it, expect } from 'vitest';
import { nagLine } from '../src/nag-lines.js';
import { nagHtml, firingCard } from '../src/nag.js';

describe('nag lines follow the chore', () => {
  it.each([
    ['clear poop', /poop|litter box/i],
    ['shake neakasa', /shake/i],
    ['wash neakasa', /wash/i],
    ['add litter', /litter/i],
    ['brush cattos teeth', /brush/i],
    ['clean cattos ears', /ear/i],
    ['trim cats’ nails', /nails|pawdicure/i],
    ['clean cat fountain', /fountain/i],
    ['change cat water filter', /water filter/i],
    ['change toothbrush head', /toothbrush head/i],
    ['clean robovac', /robovac/i],
    ['vacuum', /vacuum/i],
    ['change bedsheets', /sheets/i],
    ['service aircons', /service/i],
    ['on all aircon', /aircon/i],
    ['pay Town Council Bill', /bill/i],
    ['wash plates', /plates/i],
    ['clearing dishwasher', /dishwasher/i],
    ['login healthy365', /healthy ?365/i],
  ])('%s stays relevant across openings and follow-ups', (text, expected) => {
    for (let id = 1; id <= 24; id++) {
      for (const count of [0, id]) {
        const line = nagLine(text, count, 'latte', id);
        expect(line).toMatch(expected);
        expect(line).toContain('Latte');
        expect(line).not.toMatch(/[{}]|undefined/);
      }
    }
  });

  it('keeps ambiguous or unrelated tasks verbatim', () => {
    for (const text of ['buy a toothbrush', 'whitelist', 'nexgard vaccine', 'buy tickets',
      'rent a car', 'check Town Council Bill', 'wash litter tray', 'order water filter',
      'bring uob credit card', 'book aircon service', 'wash plates and buy litter']) {
      for (let n = 0; n <= 12; n++) expect(nagLine(text, n)).toContain(text);
    }
    expect(nagLine('to check out infant care for poppy', 0)).toContain('check out infant care for poppy');
  });

  it('varies recurring openings and never gets stuck on a final line', () => {
    for (const text of ['wash plates', 'whitelist']) {
      const openings = Array.from({ length: 50 }, (_, id) => nagLine(text, 0, 'mocha', id));
      expect(new Set(openings).size).toBeGreaterThanOrEqual(6);
      const lines = Array.from({ length: 60 }, (_, i) => nagLine(text, i + 1, 'mocha', 8));
      expect(new Set(lines.slice(0, 12)).size).toBe(12);
      for (let i = 1; i < lines.length; i++) expect(lines[i]).not.toBe(lines[i - 1]);
    }
  });

  it('escapes a quoted chore once and keeps the excerpt short', () => {
    expect(nagLine('<b>x</b> & {cat}', 0, 'latte')).toContain('&lt;b&gt;x&lt;/b&gt; &amp; {cat}');
    expect(nagLine('z'.repeat(200), 0)).toContain('z'.repeat(39) + '…');
    expect(nagLine('something', 2, 'both')).toContain('Latte &amp; Mocha');
  });

  it('keeps the same wording when a card is redrawn', () => {
    const r = { text: 'clear poop', scored: 1 };
    const f = { id: 42, fired_at: 1000, nag_count: 1, cat: 'mocha' };
    const [html] = firingCard(r, f, 'Asia/Singapore', 2000);
    expect(html).toBe(nagHtml(r, 1, 'mocha', 42));
    expect(html).toContain('Mocha');
    expect(html).toContain('nag #2');
  });
});

describe('Latte and Mocha', () => {
  it.each([
    ['brush cattos teeth', /toothbrush/i],
    ['brush Mocha’s teeth', /toothbrush/i],
    ['cut nails', /hiding|under here/i],
    ['trim mocha’s nails', /hiding|under here/i],
    ['feed cats', /Latte/],
    ['play with cattos', /turn|pounce/i],
  ])('keeps Mocha in character for %s', (task, habit) => {
    const openings = new Set();
    for (let id = 1; id <= 40; id++) {
      const line = nagLine(task, 0, 'mocha', id);
      expect(line).toContain(task);
      expect(line).toContain('Mocha');
      expect(line).toMatch(habit);
      openings.add(line);
    }
    expect(openings.size).toBe(3);
  });

  it('lets Latte lead play and keeps the food thief straight', () => {
    for (let id = 1; id <= 30; id++) {
      expect(nagLine('feed cattos', 0, 'latte', id)).toMatch(/Mocha|second bowl/);
      expect(nagLine('play with cats', 0, 'latte', id)).toMatch(/first|lead|already started/);
      expect(nagLine('feed cats', 0, 'both', id)).toMatch(/Latte.*Mocha|Mocha.*Latte/);
    }
  });

  it('keeps unrelated tasks free of feeding and grooming jokes', () => {
    for (const task of ['buy a toothbrush', 'trim Latte’s nails', 'feed Latte', 'buy cat food']) {
      for (let id = 1; id <= 20; id++) {
        expect(nagLine(task, 0, 'latte', id)).not.toMatch(/Mocha|bowl|hiding|clippers/);
      }
    }
  });

  it('keeps all twelve follow-ups distinct for every voice', () => {
    for (const cat of ['latte', 'mocha', 'both']) {
      const lines = Array.from({ length: 13 }, (_, n) => nagLine('feed cats', n, cat, 39));
      expect(new Set(lines).size).toBe(13);
    }
  });
});
