import { readFileSync } from 'node:fs';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { pickNagSticker, portrait } from '../src/sticker-moods.js';
import { nagLine, nagScene } from '../src/nag-lines.js';
import { sendRandomSticker, primePack, primeTags } from '../src/stickers.js';
import { nagHtml } from '../src/nag.js';

const pack = JSON.parse(readFileSync(new URL('../assets/stickers/index.json', import.meta.url), 'utf8')).stickers;

describe('matching the sticker to the public nag', () => {
  it('covers every reviewed file by stable ID and respects corrected identities', () => {
    for (const s of pack) {
      const p = portrait(s.uid);
      expect(p.activity && p.expression && p.mood).toBeTruthy();
      if (s.cat) expect(p.cat).toBe(s.cat);
      expect(portrait(s.uid, 'both').cat).toBe('both');
    }
  });

  it.each([
    ['feed cats', ['lick', 'sniff', 'dinner']],
    ['to brush cattos teeth', ['wary', 'protest', 'cover']],
    ['cut nails', ['wary', 'protest', 'cover']],
    ['play with the cats', ['chase', 'watch', 'pounce']],
    ['buy a toothbrush', ['watching']],
    ['trim Latte’s nails', ['watching']],
  ])('rotates compatible photos for %s', (task, cues) => {
    const seen = new Set();
    const photos = new Set();
    for (let id = 1; id <= 80; id++) {
      const pick = pickNagSticker(pack, new Map(), nagScene(task), id);
      seen.add(pick.cue);
      photos.add(pick.uid);
      const line = nagLine(task, 0, pick.cat, id, pick.cue);
      expect(line).toContain(task.replace(/^to /, ''));
      expect(line).not.toMatch(/undefined|[{}]/);
      if (pick.cat !== 'mocha') expect(line).toContain('Latte');
      if (pick.cat !== 'latte') expect(line).toContain('Mocha');
    }
    expect(seen).toEqual(new Set(cues));
    expect(photos.size).toBeGreaterThan(2);
  });

  it('avoids guessing on a different pack', () => {
    const stickers = [{ uid: 'unknown' }];
    expect(pickNagSticker(stickers, new Map(), 'play', 1)).toBeNull();
    const pick = pickNagSticker(stickers, new Map([['unknown', 'mocha']]), 'play', 1);
    expect(pick.cue).toBe('neutral');
    expect(nagLine('play with cats', 0, pick.cat, 1, pick.cue)).not.toMatch(/pounce|hiding/);
  });

  afterEach(() => vi.unstubAllGlobals());

  it.each([true, false])('only uses a pose after successful delivery (%s)', async (ok) => {
    const env = { DB: { prepare: () => ({ bind: () => ({ run: async () => ({}) }) }) }, BOT_TOKEN: 'test' };
    primePack(env, 1, 'pose-test-' + ok);
    primeTags(env, []);
    const stickers = [{ file_id: 'open-mouth', file_unique_id: 'AgADsh8AAgl2wVc' }];
    const calls = [];
    vi.stubGlobal('fetch', async (url, init) => {
      calls.push(JSON.parse(init.body));
      return Response.json(url.endsWith('/getStickerSet') ? { ok: true, result: { stickers } }
        : ok ? { ok, result: { message_id: 82 } } : { ok, error_code: 400 });
    });
    const text = 'cut nails';
    const s = await sendRandomSticker(env, 1, 17, text);
    expect(calls[1].sticker).toBe('open-mouth');
    if (ok) {
      expect(s.messageId).toBe(82);
      expect(s.cue).toBe('protest');
      expect(nagHtml({ text }, 0, s.cat, 17, s.cue)).toMatch(/MROWW|loud complaint|MEEOW/);
    } else {
      expect(s).toEqual({ cat: 'both', messageId: null });
    }
  });
});
