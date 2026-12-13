// Chore icons (13 Dec 2026): the bot names each chore's icon and the Mini App
// draws it in a tile; the pinned board keeps emoji and leads with how things
// stand. Real SQLite behind the D1 shim.
import { DatabaseSync } from 'node:sqlite';
import { existsSync, readFileSync } from 'node:fs';
import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import { choreEmoji, choreIcon, choreListHtml, CHORE_ICON_NAMES } from '../src/dashboard.js';
import { d1 } from './d1.js';

const TZ = 'Asia/Singapore';
const HOUR = 3600000;
const NOW = Date.UTC(2026, 11, 13, 4); // Sun 13 Dec, noon in Singapore
const page = readFileSync(new URL('../public/app/index.html', import.meta.url), 'utf8');
const asset = (path) => new URL(`../public/app/${path}`, import.meta.url);

describe('what a chore is about', () => {
  it.each([
    ['brush cattos teeth', '🪥', 'toothbrush'],
    ['change toothbrush head', '🪥', 'toothbrush'],
    ['clean robovac', '🤖', 'bot'],
    ['to check out infant care for poppy', '🍼', 'baby'],
    ['Town Council Bill', '🏛️', 'landmark'],
    ['renew passport', '🛂', 'book-user'],
    ['clear poop', '💩', 'shovel'],
    ['cat fountain', '💧', 'droplets'],
    ['wash the car', '🚗', 'car'],
    ['vacuum', '🧹', 'brush-cleaning'],
    ['something unheard of', '📌', ''],
  ])('%s is %s, drawn as %s', (text, emoji, icon) => {
    expect(choreEmoji(text)).toBe(emoji);
    expect(choreIcon(text)).toBe(icon);
  });

  it.each([
    ['wash neakasa', 'neakasa'], ['pay MyRepublic bill', 'myrepublic'], ['login healthy365', 'healthy365'],
  ])('%s wears the brand\'s mark', (text, icon) => {
    expect(choreIcon(text)).toBe(icon);
  });

  it('leaves a chore typed with its own emoji alone', () => {
    expect(choreEmoji('🎂 bake for neakasa party')).toBe('');
    expect(choreIcon('🎂 bake for neakasa party')).toBe('');
  });
});

describe('the page can draw every icon the bot names', () => {
  const glyphs = page.match(/const GLYPHS = \{([\s\S]*?)\n\};/)[1];
  const hues = page.match(/const ICON_HUES = \{([\s\S]*?)\n\};/)[1];
  const brands = page.match(/const BRAND_MARKS = new Set\(\[([^\]]*)\]\)/)[1];

  it.each([...new Set(CHORE_ICON_NAMES)])('%s', (name) => {
    if (brands.includes(`'${name}'`)) {
      expect(existsSync(asset(`brands/${name}.png`))).toBe(true);
    } else {
      expect(glyphs).toContain(`'${name}': '`);
      expect(hues).toContain(`'${name}': '`);
    }
  });
});

describe('the pinned board', () => {
  let sql, env;
  beforeEach(() => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    sql = new DatabaseSync(':memory:');
    sql.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
    env = { BOT_TOKEN: 'test', ALLOWED_CHATS: '1', DB: d1(sql) };
  });
  afterEach(() => { sql.close(); vi.restoreAllMocks(); });

  function chore(id, text, next = NOW + 24 * HOUR) {
    sql.prepare(`INSERT INTO reminders (id, chat_id, display_num, text, schedule_kind, schedule_detail, nag_intervals,
      next_fire_at, paused, created_at, scored) VALUES (?, 1, ?, ?, 'daily', '{"h":12,"mi":0}', '[15,30,60]', ?, 0, 0, 1)`)
      .run(id, id, text, next);
  }
  function nagging(id, text) {
    sql.prepare(`INSERT INTO firings (id, reminder_id, chat_id, reminder_text, fired_at, state, nag_count, next_nag_at,
      last_message_id, scored) VALUES (?, ?, 1, ?, ?, 'nagging', 1, ?, 700, 1)`).run(id, id, text, NOW - HOUR, NOW + HOUR);
  }

  it('leads each chore with its emoji', async () => {
    chore(1, 'wash neakasa');
    chore(2, 'brush cattos teeth');
    const board = await choreListHtml(env, 1, TZ);
    expect(board).toContain('📌 <b>wash neakasa</b>');
    expect(board).toContain('🪥 <b>brush cattos teeth</b>');
  });

  it('says on its first line how things stand, for the pin bar', async () => {
    chore(1, 'clear poop');
    chore(2, 'trash');
    expect((await choreListHtml(env, 1, TZ)).split('\n')[0]).toBe('🐾 <b>Chores</b> · all caught up');
    nagging(1, 'clear poop');
    expect((await choreListHtml(env, 1, TZ)).split('\n')[0]).toBe('🐾 <b>Chores</b> · 1 due now');
    sql.prepare('INSERT INTO settings (chat_id, paused_until) VALUES (1, ?)').run(NOW + 48 * HOUR);
    expect((await choreListHtml(env, 1, TZ)).split('\n')[0]).toBe('🐾 <b>Chores</b>');
  });
});
