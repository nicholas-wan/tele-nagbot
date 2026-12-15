// Voucher links (14 Dec 2026): /addcdc, /vouchers, a pasted link, the DM
// path, the Mini App's Vouchers tab and the 9am expiry reminder. A link is a
// bearer secret, so most of these pin where it must never end up: the stored
// update, the logs, a public message, the database in plain text, the Mini
// App for a stale or unconfirmed session. Real SQLite behind the D1 shim.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import worker from '../src/index.js';
import { signInitData } from '../src/miniapp-auth.js';
import { miniAppLink } from '../src/miniapp-link.js';
import { sendVoucherReminders, runCron } from '../src/cron.js';
import { voucherPinHtml } from '../src/voucher-pin.js';
import { checkBoardOnTop } from '../src/dashboard.js';
import {
  addLink, listLinks, refreshLinks, removeLink, restoreLink, voucherIds, redactVoucherLinks, encryptId, decryptId, hashId, summarise, voucherBoard, vouchersHtml,
  shortName, nudgeDue, daysLeft, MAX_LINKS, FORCE_FLOOR_MS, SETTLED_KEEP_MS,
} from '../src/vouchers.js';
import { d1 } from './d1.js';

const TZ = 'Asia/Singapore';
const NOW = Date.UTC(2026, 11, 14, 2, 0); // Mon 14 Dec 2026, 10:00 SGT
const GROUP = -100123;
const SG60 = 'TestSg60LinkAAAAAAAAAAAAAAAAAA';
const JAN = 'TestCdcJanLinkBBBBBBBBBBBBBBBB';
const JUN = 'TestCdcJunLinkCCCCCCCCCCCCCCCC';
const link = (id) => `https://voucher.redeem.gov.sg/${id}?lang=en-US&survey=claim`;
const KEY = 'test-voucher-key-0123456789abcdef';

const vouchers = (spec) => spec.flatMap(([type, value, unused, used]) => [
  ...Array.from({ length: unused }, () => ({ type, voucher_value: value, state: 'unused', last_redeemed_timestamp: null, merchant_name: null })),
  ...Array.from({ length: used }, () => ({
    type, voucher_value: value, state: 'redeemed', last_redeemed_timestamp: '2026-06-02T18:27:50.501+08:00',
    merchant_name: 'Neighbourhood Mart',
  })),
]);
// A made-up household address: RedeemSG sends one with every link.
const ADDRESS = { block: '1A', street: 'EXAMPLE STREET 1', unit: '101', postal_code: '000001',
  virtual_address: '1A EXAMPLE STREET 1, #01-101, SINGAPORE 000001' };
const GROUPS = {
  [SG60]: {
    campaign: { name: 'SG60 Vouchers (Adults)', features: { categoryPrefix: 'SG60' },
      validity_start: '2025-07-22T09:00:00.000+08:00', validity_end: '2026-12-31T23:59:59.999+08:00' },
    data: { ...ADDRESS, vouchers: vouchers([['heartland', 2, 6, 9], ['heartland', 5, 8, 12], ['heartland', 10, 0, 17],
      ['supermarket', 10, 11, 3], ['supermarket', 20, 3, 5]]) },
  },
  [JAN]: {
    campaign: { name: 'CDC Vouchers 2026 (January)', validity_start: '2026-01-02T07:00:00.000+08:00',
      validity_end: '2026-12-31T23:59:59.999+08:00' },
    data: { ...ADDRESS, vouchers: vouchers([['heartland', 2, 1, 14], ['heartland', 5, 2, 10], ['heartland', 10, 0, 6],
      ['supermarket', 10, 0, 15]]) },
  },
  [JUN]: {
    campaign: { name: 'CDC Vouchers 2026 (June)', validity_start: '2026-06-11T07:00:00.000+08:00',
      validity_end: '2027-12-31T23:59:59.999+08:00' },
    data: { ...ADDRESS, vouchers: vouchers([['heartland', 2, 0, 25], ['heartland', 5, 0, 20], ['heartland', 10, 0, 10],
      ['supermarket', 10, 0, 25]]) },
  },
};

let sql, env, calls, logs, redeemUp, ephemeralRefused, tasks;
beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(NOW);
  logs = [];
  vi.spyOn(console, 'log').mockImplementation((...args) => logs.push(args.join(' ')));
  sql = new DatabaseSync(':memory:');
  sql.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  sql.exec(`INSERT INTO settings (chat_id, dashboard_msg_id) VALUES (${GROUP}, 99)`);
  sql.exec(`INSERT INTO members (chat_id, user_id, username, first_name, last_seen) VALUES
    (${GROUP}, 2, 'nicholaswan', 'Nicholas', 0), (${GROUP}, 3, 'Dodgerblueee', 'Yx', 0)`);
  env = {
    BOT_TOKEN: 'test', WEBHOOK_SECRET: 'hook', ALLOWED_CHATS: String(GROUP), VOUCHER_KEY: KEY,
    MINI_APP_URL: 'https://t.me/NagBot/chores', DB: d1(sql),
  };
  calls = [];
  tasks = [];
  redeemUp = true;
  ephemeralRefused = false;
  vi.stubGlobal('fetch', vi.fn(async (url, init = {}) => {
    const href = String(url);
    if (href.startsWith('https://api-cdc.redeem.gov.sg/')) {
      calls.push({ redeem: href });
      if (!redeemUp) throw new TypeError(`fetch failed for ${href}`);
      const id = href.split('/').pop();
      return GROUPS[id] ? new Response(JSON.stringify({ object: 'grouped_vouchers', ...GROUPS[id] }))
        : new Response('{"message":"not found"}', { status: 404 });
    }
    const body = init.body ? JSON.parse(init.body) : {};
    const method = href.split('/').pop();
    calls.push({ method, body });
    if (method === 'getChatMember') {
      return new Response(JSON.stringify({ ok: true, result: { status: [2, 3].includes(body.user_id) ? 'member' : 'left' } }));
    }
    if (method === 'sendMessage' && body.ephemeral_message_parameters) {
      if (ephemeralRefused) return new Response(JSON.stringify({ ok: false, error_code: 400, description: 'Bad Request: cannot send' }));
      return new Response(JSON.stringify({ ok: true, result: { message_id: 0, ephemeral_message_id: 500 + calls.length } }));
    }
    return new Response(JSON.stringify({ ok: true, result: { message_id: 700 + calls.length } }));
  }));
});
afterEach(() => { sql.close(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

let updateId = 1;
async function webhook(update) {
  const response = await worker.fetch(new Request('https://nag.test/webhook', {
    method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': 'hook' },
    body: JSON.stringify({ update_id: updateId++, ...update }),
  }), env, { waitUntil: (task) => tasks.push(task) });
  for (let i = 0; i < tasks.length; i++) await tasks[i];
  return response;
}
const nick = { id: 2, first_name: 'Nicholas', username: 'nicholaswan' };
const groupMessage = (text, extra = {}) => ({ message: { message_id: 41, chat: { id: GROUP, type: 'supergroup' }, from: nick, text, ...extra } });
const dmMessage = (text, from = nick) => ({ message: { message_id: 9, chat: { id: from.id, type: 'private' }, from, text } });
const sends = () => calls.filter((c) => c.method === 'sendMessage');
const isPin = (c) => String(c.body.text || '').startsWith('🎫 <b>Vouchers:');
// Public messages other than the voucher pin (which is public by design).
const publicSends = () => sends().filter((c) => !c.body.ephemeral_message_parameters && !isPin(c));
const pinSends = () => sends().filter(isPin);
const privateSends = () => sends().filter((c) => c.body.ephemeral_message_parameters || c.body.chat_id > 0);
const everythingSaid = () => JSON.stringify(calls.filter((c) => c.method)) + logs.join('\n');
// A Singapore wall-clock time, and the clock moved on to it.
const sgt = (y, mo, d, h = 0, mi = 0) => Date.UTC(y, mo - 1, d, h - 8, mi);
const later = (ms) => vi.spyOn(Date, 'now').mockReturnValue(ms);
const tableText = () => JSON.stringify(sql.prepare('SELECT * FROM voucher_links').all());
const inbox = () => JSON.stringify(sql.prepare('SELECT payload FROM webhook_updates').all());

describe('finding and redacting links', () => {
  it('finds ids in text, captions and hidden text links', () => {
    expect(voucherIds({ text: `here ${link(SG60)} and voucher.redeem.gov.sg/${JAN}` })).toEqual([SG60, JAN]);
    expect(voucherIds({ caption: link(JUN) })).toEqual([JUN]);
    expect(voucherIds({ text: 'my vouchers', entities: [{ type: 'text_link', offset: 3, length: 8, url: link(SG60) }] })).toEqual([SG60]);
    expect(voucherIds({ text: 'https://voucher.redeem.gov.sg/short' })).toEqual([]);
    expect(voucherIds({ text: `https://evil.example/${SG60}` })).toEqual([]);
  });

  it('keeps adjacent links and deduplicates repeats', () => {
    expect(voucherIds({ text: `${link(JAN)},${link(JUN)};${link(JAN)}` })).toEqual([JAN, JUN]);
  });

  it('recovers a redacted hidden link without turning the caption into a chore', async () => {
    await webhook(redactVoucherLinks(groupMessage('/chore shopping 7pm', {
      entities: [{ type: 'text_link', url: link(JAN) }],
    })));
    expect(sql.prepare('SELECT COUNT(*) AS n FROM reminders').get().n).toBe(0);
    expect(privateSends().at(-1).body.text).toContain('Send it again');
  });

  it('finds and removes a link carried percent-encoded inside another URL', () => {
    const wrapped = `https://www.example.com/url?q=https%3A%2F%2Fvoucher.redeem.gov.sg%2F${SG60}%3Flang%3Den-US`;
    expect(voucherIds({ text: wrapped })).toEqual([SG60]);
    expect(voucherIds({ text: `voucher.redeem.gov.sg%252F${JAN}` })).toEqual([JAN]);
    expect(JSON.stringify(redactVoucherLinks({ message: { text: wrapped } }))).not.toContain(SG60);
  });

  it('takes every link out of a nested update, and leaves the rest', () => {
    const out = redactVoucherLinks({ message: { text: `x ${link(SG60)}`, entities: [{ url: link(JAN) }],
      reply_to_message: { text: link(JUN) } }, n: 3 });
    const text = JSON.stringify(out);
    for (const id of [SG60, JAN, JUN]) expect(text).not.toContain(id);
    expect(out.message.text).toBe('x https://voucher.redeem.gov.sg/[link removed]?lang=en-US&survey=claim');
    expect(out.n).toBe(3);
  });
});

describe('balance integrity', () => {
  it('never invents a check time for an unverified balance', async () => {
    const { row } = await addLink(env, GROUP, nick, JAN);
    const board = voucherBoard([{ ...row, balance_at: null, check_error: 'unreachable' }], NOW, TZ);
    const pin = voucherPinHtml(board, NOW, TZ);
    expect(pin).not.toContain('Checked');
    expect(pin).toContain('Balance could not be confirmed');
  });

  it('rejects incomplete or unknown notes instead of treating them as spent', () => {
    const note = GROUPS[JAN].data.vouchers[0];
    for (const notes of [[], [null], [note, { ...note, state: 'pending' }],
      [{ ...note, type: 'unknown' }], [{ ...note, voucher_value: 'invalid' }]]) {
      expect(summarise({ campaign: GROUPS[JAN].campaign, data: { vouchers: notes } })).toBeNull();
    }
  });

  it('keeps the last good balance and retries after an unreadable response', async () => {
    await addLink(env, GROUP, nick, JAN);
    fetch.mockResolvedValueOnce(Response.json({ campaign: GROUPS[JAN].campaign, data: { vouchers: [] } }));
    const now = NOW + FORCE_FLOOR_MS;
    const [failed] = await refreshLinks(env, GROUP, { force: true, now });
    expect(failed).toMatchObject({ heartland_left: 1200, balance_at: NOW, check_error: 'unreadable' });
    const [ok] = await refreshLinks(env, GROUP, { force: true, now: now + 15000 });
    expect(ok).toMatchObject({ heartland_left: 1200, check_error: null, balance_at: now + 15000 });
  });

  it('discards an older failed check and omits links removed during a refresh', async () => {
    await addLink(env, GROUP, nick, JAN);
    const rows = await listLinks(env, GROUP);
    const now = NOW + FORCE_FLOOR_MS;
    await refreshLinks(env, GROUP, { force: true, now: now + 1 });
    redeemUp = false;
    const [latest] = await refreshLinks(env, GROUP, { rows, force: true, now });
    expect(latest).toMatchObject({ checked_at: now + 1, check_error: null });
    await removeLink(env, GROUP, latest.id);
    expect(await refreshLinks(env, GROUP, { rows, force: true, now: now + 2 })).toEqual([]);
  });

  it('enforces the last slot across racing adds, re-add and undo', async () => {
    const { row } = await addLink(env, GROUP, nick, JAN);
    await removeLink(env, GROUP, row.id);
    for (let i = 1; i < MAX_LINKS; i++) {
      sql.prepare("INSERT INTO voucher_links (chat_id, id_hash, id_enc, added_at) VALUES (?, ?, 'x', 0)").run(GROUP, `h${i}`);
    }
    const results = await Promise.all([SG60, JUN].map((id) => addLink(env, GROUP, nick, id)));
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(await restoreLink(env, GROUP, row.id)).toBe(false);
    expect((await addLink(env, GROUP, nick, JAN)).ok).toBe(false);
    expect(await listLinks(env, GROUP)).toHaveLength(MAX_LINKS);
    await removeLink(env, GROUP, results.find((r) => r.ok).row.id);
    expect(await addLink(env, GROUP, nick, JAN)).toMatchObject({ status: 'restored', row: { id: row.id } });
  });
});

describe('encryption at rest', () => {
  it('round-trips, never stores the id, and hashes the same id the same way', async () => {
    const sealed = await encryptId(env, SG60, GROUP);
    expect(sealed).not.toContain(SG60);
    expect(await decryptId(env, sealed, GROUP)).toBe(SG60);
    expect(await encryptId(env, SG60, GROUP)).not.toBe(sealed);
    expect(await hashId(env, SG60)).toBe(await hashId(env, SG60));
    await expect(decryptId({ VOUCHER_KEY: 'another-key-0123456789abcdef' }, sealed, GROUP)).rejects.toThrow();
    // Bound to its household: copied into another chat's row, it is useless.
    await expect(decryptId(env, sealed, -999)).rejects.toThrow();
  });
});

describe('balances', () => {
  it('sums each kind, in cents, and drops the address', () => {
    const s = summarise(GROUPS[SG60]);
    expect(s).toMatchObject({ campaignName: 'SG60 Vouchers (Adults)', prefix: 'SG60',
      heartlandLeft: 5200, heartlandTotal: 30000, supermarketLeft: 17000, supermarketTotal: 30000 });
    expect(s.denoms.heartland).toEqual({ 200: 6, 500: 8 });
    expect(JSON.stringify(s)).not.toMatch(/EXAMPLE STREET|000001/);
  });

  it('names tranches shortly', () => {
    expect(shortName('CDC Vouchers 2026 (January)')).toBe('CDC Jan 2026');
    expect(shortName('SG60 Vouchers (Adults)')).toBe('SG60 Adults');
  });

  it('counts calendar days in Singapore', () => {
    expect(daysLeft(Date.parse('2026-12-31T23:59:59.999+08:00'), NOW, TZ)).toBe(17);
  });

  const row = (id, group, extra = {}) => {
    const s = summarise(GROUPS[group]);
    return { id, campaign_name: s.campaignName, campaign_prefix: s.prefix, valid_end: s.validEnd,
      heartland_left: s.heartlandLeft, heartland_total: s.heartlandTotal, supermarket_left: s.supermarketLeft,
      supermarket_total: s.supermarketTotal, denoms: JSON.stringify(s.denoms), owner_name: 'Nicholas',
      checked_at: NOW, last_used_at: s.lastUsedAt, ...extra };
  };

  it('puts money that ends soonest first, and spent or expired links last, struck through', () => {
    const board = voucherBoard([row(3, JUN), row(2, JAN), row(1, SG60),
      row(4, JAN, { campaign_name: 'CDC Vouchers 2025 (May)', valid_end: Date.parse('2025-12-31T23:59:59+08:00') })], NOW, TZ);
    expect(board.total).toBe(23400);
    expect(board.live.map((i) => i.id)).toEqual([1, 2]);
    expect(board.live[1].supermarket.left).toBe(0);
    expect(board.done.map((i) => [i.id, i.state])).toEqual([[3, 'spent'], [4, 'expired']]);
    expect(board.live[0].showOwner).toBe(true); // SG60 is per person
    expect(board.live[1].showOwner).toBe(false);
    const html = vouchersHtml(board, NOW, TZ);
    expect(html).toContain('Vouchers · $234 left');
    expect(html).toContain('🛒 <s>Supermarket $0</s>');
    expect(html).toContain('<s>CDC Vouchers 2026 (June)</s> · all $500 spent');
    expect(html).toContain('<s>CDC Vouchers 2025 (May)</s> · expired 31 Dec 2025, $12 unused');
    expect(html.indexOf('SG60')).toBeLessThan(html.indexOf('January'));
    expect(html.indexOf('January')).toBeLessThan(html.indexOf('June'));
  });

  it('reminds monthly from three months out, then at 14, 7 and 1 days and on the last day, only while money is left', () => {
    const at = (days) => ({ state: days <= 30 ? 'ending' : 'live', left: 100, daysLeft: days });
    expect(nudgeDue(at(120), null)).toBe(null);
    expect(nudgeDue(at(90), null)).toBe(90);
    expect(nudgeDue(at(75), 90)).toBe(null);
    expect(nudgeDue(at(60), 90)).toBe(60);
    expect(nudgeDue(at(30), 60)).toBe(30);
    expect(nudgeDue(at(17), 30)).toBe(null);
    expect(nudgeDue(at(17), null)).toBe(30);
    expect(nudgeDue(at(14), 30)).toBe(14);
    expect(nudgeDue(at(10), 14)).toBe(null);
    expect(nudgeDue(at(7), 14)).toBe(7);
    expect(nudgeDue(at(5), null)).toBe(7);
    expect(nudgeDue(at(1), 7)).toBe(1);
    expect(nudgeDue(at(0), 1)).toBe(0);
    // The day before was missed: the last day still gets its one line.
    expect(nudgeDue(at(0), 7)).toBe(0);
    expect(nudgeDue(at(0), 0)).toBe(null);
    expect(nudgeDue({ ...at(3), left: 0 }, null)).toBe(null);
    // A link RedeemSG no longer knows is still reminded about (with a warning).
    expect(nudgeDue({ ...at(7), error: 'gone' }, 14)).toBe(7);
  });
});

describe('/addcdc in the group', () => {
  it('deletes the message first, answers privately, and keeps the link nowhere in plain text', async () => {
    await webhook(groupMessage(`/addcdc ${link(SG60)}`));
    const deleteAt = calls.findIndex((c) => c.method === 'deleteMessage' && c.body.message_id === 41);
    const fetchAt = calls.findIndex((c) => c.redeem);
    expect(deleteAt).toBeGreaterThanOrEqual(0);
    expect(deleteAt).toBeLessThan(fetchAt);
    expect(publicSends()).toEqual([]);
    const reply = privateSends().at(-1).body;
    expect(reply.ephemeral_message_parameters.receiver_user_id).toBe(2);
    expect(reply.text).toContain('Added: <b>SG60 Vouchers (Adults)</b> · $222 left');
    expect(reply.text).not.toContain(SG60);
    // The link lives only in its button, and Telegram previews the artwork.
    expect(JSON.stringify(reply.reply_markup)).toContain(`https://voucher.redeem.gov.sg/${SG60}`);
    expect(reply.link_preview_options).toMatchObject({ url: 'https://nag.test/app/brands/sg60-vouchers.png?v=1', show_above_text: true });
    expect(tableText()).not.toContain(SG60);
    expect(tableText()).not.toMatch(/EXAMPLE STREET|000001/);
    expect(inbox()).not.toContain(SG60);
    expect(logs.join('\n')).not.toContain(SG60);
  });

  // 15 Dec 2026: a command needed a space after its name, so "/addcdc:<link>"
  // was neither a command nor let through to the link check, and the link
  // stayed in the group with nobody told.
  it('takes the link off the group when punctuation follows the command', async () => {
    for (const [i, form] of [':', ',', '.'].entries()) {
      calls.length = 0;
      await webhook({ update_id: 900 + i, ...groupMessage(`/addcdc${form}${link(SG60)}`) });
      expect(calls.some((c) => c.method === 'deleteMessage' && c.body.message_id === 41), form).toBe(true);
    }
    expect(inbox()).not.toContain(SG60);
  });

  it('treats a link inside any other message as an add, so it never becomes a chore', async () => {
    await webhook(groupMessage(`/chore spend these ${link(JAN)} 7pm`));
    expect(sql.prepare('SELECT COUNT(*) AS n FROM reminders').get().n).toBe(0);
    expect(sql.prepare('SELECT COUNT(*) AS n FROM voucher_links').get().n).toBe(1);
    expect(calls.some((c) => c.method === 'deleteMessage' && c.body.message_id === 41)).toBe(true);
    expect(inbox()).not.toContain(JAN);
  });

  it('takes a link off the group even when the command names another bot', async () => {
    await webhook(groupMessage(`/addcdc@SomeOtherBot ${link(JAN)}`));
    expect(calls.some((c) => c.method === 'deleteMessage' && c.body.message_id === 41)).toBe(true);
  });

  it('says so when it cannot delete the message', async () => {
    const original = globalThis.fetch;
    vi.stubGlobal('fetch', vi.fn(async (url, init) => (String(url).endsWith('/deleteMessage')
      ? new Response(JSON.stringify({ ok: false, description: 'message can\'t be deleted' })) : original(url, init))));
    await webhook(groupMessage(link(JAN)));
    expect(privateSends().at(-1).body.text).toContain('I couldn’t delete your message with the link');
  });

  it('never falls back to a public message with the link', async () => {
    ephemeralRefused = true;
    await webhook(groupMessage(`/addcdc ${link(SG60)}`));
    const out = publicSends();
    expect(out).toHaveLength(1);
    expect(out[0].body.text).toContain('DM me /vouchers');
    expect(JSON.stringify(out)).not.toContain(SG60);
  });

  it('with EPHEMERAL=0 keeps the link out of the group too', async () => {
    env.EPHEMERAL = '0';
    await webhook(groupMessage(`/addcdc ${link(SG60)}`));
    expect(JSON.stringify(publicSends())).not.toContain(SG60);
    expect(sql.prepare('SELECT COUNT(*) AS n FROM voucher_links').get().n).toBe(1);
  });

  it('refuses a link RedeemSG does not know, and one it cannot reach', async () => {
    await webhook(groupMessage(`/addcdc ${link('Z'.repeat(30))}`));
    expect(privateSends().at(-1).body.text).toContain('RedeemSG doesn’t know that link');
    redeemUp = false;
    await webhook(groupMessage(`/addcdc ${link(JAN)}`));
    expect(privateSends().at(-1).body.text).toContain('Couldn’t reach RedeemSG');
    expect(sql.prepare('SELECT COUNT(*) AS n FROM voucher_links').get().n).toBe(0);
    expect(logs.join('\n')).not.toContain(JAN);
  });

  it('adds a link once, and caps the list', async () => {
    await webhook(groupMessage(`/addcdc ${link(JAN)}`));
    await webhook(groupMessage(`/addcdc ${link(JAN)}`));
    expect(privateSends().at(-1).body.text).toContain('Already tracking');
    expect(sql.prepare('SELECT COUNT(*) AS n FROM voucher_links').get().n).toBe(1);
    for (let i = 1; i < MAX_LINKS; i++) {
      sql.prepare(`INSERT INTO voucher_links (chat_id, id_hash, id_enc, added_at) VALUES (?, ?, 'x', 0)`).run(GROUP, `h${i}`);
    }
    await webhook(groupMessage(`/addcdc ${link(SG60)}`));
    expect(privateSends().at(-1).body.text).toContain(`That’s ${MAX_LINKS} links already`);
  });

  it('is off, and still deletes the link, without VOUCHER_KEY', async () => {
    delete env.VOUCHER_KEY;
    await webhook(groupMessage(`/addcdc ${link(JAN)}`));
    expect(calls.some((c) => c.method === 'deleteMessage' && c.body.message_id === 41)).toBe(true);
    expect(privateSends().at(-1).body.text).toContain('isn’t switched on');
    expect(inbox()).not.toContain(JAN);
  });
});

describe('/vouchers', () => {
  beforeEach(async () => {
    for (const id of [SG60, JAN, JUN]) await webhook(groupMessage(`/addcdc ${link(id)}`));
    calls.length = 0;
  });

  it('lists balances privately with a button for each kind that has money left, straight to that kind on RedeemSG', async () => {
    await webhook(groupMessage('/vouchers'));
    const reply = privateSends().at(-1).body;
    expect(reply.ephemeral_message_parameters).toBeTruthy();
    const urls = reply.reply_markup.inline_keyboard.flat().filter((b) => b.url && b.url.includes('voucher.redeem'));
    expect(urls.map((b) => [b.text, b.url])).toEqual([
      ['🎫 SG60 Adults (Nicholas) · $52', `https://voucher.redeem.gov.sg/${SG60}/heartland`],
      ['🛒 SG60 Adults (Nicholas) · $170', `https://voucher.redeem.gov.sg/${SG60}/supermarket`],
      // Its supermarket vouchers are spent, so there is nothing to open there.
      ['🎫 CDC Jan 2026 · $12', `https://voucher.redeem.gov.sg/${JAN}/heartland`],
    ]);
    // Long labels get a row each; a lone one has its own anyway.
    expect(reply.reply_markup.inline_keyboard.slice(0, 3).map((row) => row.length)).toEqual([1, 1, 1]);
    expect(reply.text).toContain('🎫 and 🛒 open that kind’s vouchers on RedeemSG');
    expect(reply.reply_markup.inline_keyboard.flat().some((b) => b.url === 'https://t.me/NagBot/chores?startapp=g-100123_v&mode=compact')).toBe(true);
    // Fresh balances are not fetched again.
    expect(calls.filter((c) => c.redeem)).toEqual([]);
  });

  it('/vouchers link lists every link, spent ones last', async () => {
    await webhook(groupMessage('/vouchers link'));
    const buttons = privateSends().at(-1).body.reply_markup.inline_keyboard.flat().filter((b) => b.url && b.url.includes('voucher.redeem'));
    expect(buttons.map((b) => b.text)).toEqual(['🎫 SG60 Adults (Nicholas) · $222', '🎫 CDC Jan 2026 · $12', '▫️ CDC Jun 2026 · spent']);
    // The whole link, not one kind of it.
    expect(buttons.map((b) => b.url)).toEqual([SG60, JAN, JUN].map((id) => `https://voucher.redeem.gov.sg/${id}`));
  });

  it('puts two short kind buttons side by side', async () => {
    // Money in both kinds of a link with a short name and no owner shown.
    sql.prepare('UPDATE voucher_links SET supermarket_left = 3000 WHERE campaign_name LIKE ?').run('%January%');
    await webhook(groupMessage('/vouchers'));
    const rows = privateSends().at(-1).body.reply_markup.inline_keyboard;
    expect(rows.find((row) => row[0].text.startsWith('🎫 CDC Jan 2026')).map((b) => b.text))
      .toEqual(['🎫 CDC Jan 2026 · $12', '🛒 CDC Jan 2026 · $30']);
  });

  it('refresh asks RedeemSG again for live links only, and not twice within a minute', async () => {
    // Asked about seconds ago (the add): a forced refresh leaves them alone.
    await webhook(groupMessage('/vouchers refresh'));
    expect(calls.filter((c) => c.redeem)).toEqual([]);
    later(NOW + FORCE_FLOOR_MS);
    await webhook(groupMessage('/vouchers refresh'));
    expect(calls.filter((c) => c.redeem).map((c) => c.redeem.split('/').pop()).sort()).toEqual([JAN, SG60].sort());
  });

  it('five taps on the pin’s 🔄 ask RedeemSG once', async () => {
    later(NOW + 5 * 60000);
    for (let i = 0; i < 5; i++) {
      await webhook({ callback_query: { id: `tap${i}`, data: 'vp', from: nick, message: { message_id: 800, chat: { id: GROUP } } } });
    }
    expect(calls.filter((c) => c.redeem)).toHaveLength(2); // the two live links, once each
  });

  it('retries sooner after a failed check than after a good one', async () => {
    redeemUp = false;
    later(NOW + 5 * 60000);
    await webhook(groupMessage('/vouchers refresh'));
    calls.length = 0;
    redeemUp = true;
    later(NOW + 5 * 60000 + 20000);
    await webhook(groupMessage('/vouchers refresh'));
    expect(calls.filter((c) => c.redeem)).toHaveLength(2);
  });

  it('says how old the balances are, not when it last failed to ask', async () => {
    redeemUp = false;
    later(NOW + 3 * 86400000);
    await webhook(groupMessage('/vouchers'));
    const text = privateSends().at(-1).body.text;
    expect(text).toContain('Checked 3 days ago · couldn’t reach RedeemSG');
    const pin = calls.filter((c) => c.method === 'editMessageText').at(-1).body.text;
    expect(pin).toContain('Checked 14 Dec, 10:00 am');
    expect(pin).toContain('Balance could not be confirmed');
  });

  it('takes three links from one message and says the fourth was left out', async () => {
    sql.exec('DELETE FROM voucher_links');
    const fourth = 'TestFourthLinkDDDDDDDDDDDDDDDD';
    await webhook(groupMessage([SG60, JAN, JUN, fourth].map(link).join(' ')));
    expect(sql.prepare('SELECT COUNT(*) AS n FROM voucher_links').get().n).toBe(3);
    expect(privateSends().at(-1).body.text).toContain('I take 3 links at a time: the last one wasn’t added. Send it again.');
  });

  it('/vouchers name says whose a link is, by its number, and the pin shows it', async () => {
    await webhook(groupMessage('/vouchers name'));
    const jan = sql.prepare('SELECT id FROM voucher_links WHERE campaign_name LIKE ?').get('%January%').id;
    expect(privateSends().at(-1).body.text).toContain(`<code>/vouchers name ${jan} Mum</code> · CDC Jan 2026`);
    await webhook(groupMessage(`/vouchers name ${jan}  Mum's  `));
    expect(privateSends().at(-1).body.text).toContain('now shows as <b>Mum\'s</b>');
    expect(sql.prepare('SELECT label FROM voucher_links WHERE id = ?').get(jan).label).toBe('Mum\'s');
    const pin = calls.filter((c) => c.method === 'editMessageText').at(-1).body.text;
    expect(pin).toContain('<b>CDC Jan 2026</b> · Mum\'s: <b>$12</b>');
    // No name puts back the adder's, which a lone CDC link does not show.
    await webhook(groupMessage(`/vouchers name ${jan}`));
    expect(sql.prepare('SELECT label FROM voucher_links WHERE id = ?').get(jan).label).toBe(null);
  });

  it('never keeps a link typed as a name', async () => {
    const jan = sql.prepare('SELECT id FROM voucher_links WHERE campaign_name LIKE ?').get('%January%').id;
    const { labelLink } = await import('../src/vouchers.js');
    await labelLink(env, GROUP, jan, `voucher.redeem.gov.sg/${SG60}`);
    expect(tableText()).not.toContain(SG60);
  });

  it('removes one of two identical links by its number', async () => {
    // The same campaign twice, both pasted by one person: names cannot tell them apart.
    sql.prepare('UPDATE voucher_links SET campaign_name = ?, campaign_prefix = NULL WHERE campaign_name LIKE ?')
      .run('CDC Vouchers 2026 (January)', '%SG60%');
    await webhook(groupMessage('/vouchers remove jan'));
    const text = privateSends().at(-1).body.text;
    expect(text).toContain('More than one matches');
    const [first, second] = [...text.matchAll(/\/vouchers remove (\d+)/g)].map((m) => Number(m[1]));
    expect(second).toBeTruthy();
    await webhook(groupMessage(`/vouchers remove ${second}`));
    expect(privateSends().at(-1).body.text).toContain('Removed');
    expect(sql.prepare('SELECT removed_at FROM voucher_links WHERE id = ?').get(second).removed_at).toBeTruthy();
    expect(sql.prepare('SELECT removed_at FROM voucher_links WHERE id = ?').get(first).removed_at).toBe(null);
  });

  it('remove takes a link off, and Undo brings it back within the day', async () => {
    await webhook(groupMessage('/vouchers remove jan'));
    const reply = privateSends().at(-1).body;
    expect(reply.text).toContain('Removed <b>CDC Vouchers 2026 (January)</b>');
    const undo = reply.reply_markup.inline_keyboard[0][0].callback_data;
    await webhook({ callback_query: { id: 'cb', data: undo, from: nick,
      message: { message_id: 0, ephemeral_message_id: 77, chat: { id: GROUP } } } });
    expect(sql.prepare('SELECT removed_at FROM voucher_links WHERE campaign_name LIKE ?').get('%January%').removed_at).toBe(null);
  });

  it('the nightly prune deletes a removed link for good after a day', async () => {
    await webhook(groupMessage('/vouchers remove jun'));
    sql.prepare('UPDATE voucher_links SET removed_at = ? WHERE removed_at IS NOT NULL').run(NOW - 2 * 86400000);
    const { purgeStatement } = await import('../src/vouchers.js');
    await purgeStatement(env).run();
    expect(sql.prepare('SELECT COUNT(*) AS n FROM voucher_links').get().n).toBe(2);
  });

  it('the cron purges a removed link with no expired draft or deleted chore to ride on', async () => {
    await webhook(groupMessage('/vouchers remove jun'));
    expect(sql.prepare('SELECT COUNT(*) AS n FROM drafts').get().n + sql.prepare('SELECT COUNT(*) AS n FROM trash').get().n).toBe(0);
    later(NOW + 86400000 - 60000);
    await runCron(env);
    expect(sql.prepare('SELECT COUNT(*) AS n FROM voucher_links').get().n).toBe(3); // still inside the Undo day
    later(NOW + 86400000 + 60000);
    await runCron(env);
    expect(sql.prepare('SELECT COUNT(*) AS n FROM voucher_links').get().n).toBe(2);
  });
});

describe('the pinned voucher message', () => {
  const pins = () => calls.filter((c) => c.method === 'pinChatMessage').map((c) => c.body.message_id);
  const boardId = () => sql.prepare(`SELECT dashboard_msg_id FROM settings WHERE chat_id = ${GROUP}`).get().dashboard_msg_id;
  // A chore, so the household has a board (message 99) to keep on top.
  beforeEach(() => {
    sql.prepare(`INSERT INTO reminders (id, chat_id, display_num, text, schedule_kind, schedule_detail, nag_intervals,
      next_fire_at, paused, created_at, scored) VALUES (1, ?, 1, 'trash', 'daily', '{"h":19,"mi":0}', '[15,30,60]', ?, 0, 0, 1)`)
      .run(GROUP, NOW + 86400000);
  });

  it('is posted once, pinned under the board, and holds balances but no link', async () => {
    await webhook(groupMessage(`/addcdc ${link(SG60)}`));
    expect(pinSends()).toHaveLength(1);
    const pin = pinSends()[0].body;
    expect(pin.text).toContain('🎫 <b>Vouchers: $222 left</b> · 1 ends in 17 days');
    expect(pin.text).toContain('<b>SG60 Adults</b> · Nicholas: <b>$222</b> · ends 31 Dec');
    expect(pin.disable_notification).toBe(true);
    expect(JSON.stringify(pin)).not.toContain(SG60);
    expect(pin.reply_markup.inline_keyboard[0].map((b) => b.text)).toEqual(['🐾 Vouchers', '🔄 Refresh']);
    const pinId = sql.prepare(`SELECT voucher_msg_id FROM settings WHERE chat_id = ${GROUP}`).get().voucher_msg_id;
    expect(pinId).toBeTruthy();
    // Telegram puts the newest pinned message on top, so the board is sent
    // again after the voucher pin, pinned, and the old board (99) deleted.
    const board = boardId();
    expect(board).toBeGreaterThan(pinId);
    expect(pins()).toEqual([pinId, board]);
    expect(calls.some((c) => c.method === 'deleteMessage' && c.body.message_id === 99)).toBe(true);
    // Drawn again later, it is edited, and the board stays where it is.
    calls.length = 0;
    await webhook(groupMessage(`/addcdc ${link(JAN)}`));
    expect(pinSends()).toEqual([]);
    expect(boardId()).toBe(board);
  });

  it('is edited in place after that, with spent kinds and links struck through', async () => {
    await webhook(groupMessage(`/addcdc ${link(JAN)}`));
    await webhook(groupMessage(`/addcdc ${link(JUN)}`));
    expect(pinSends()).toHaveLength(1);
    const edit = calls.filter((c) => c.method === 'editMessageText').at(-1).body;
    expect(edit.text).toContain('🛒 <s>$0</s>');
    expect(edit.text).toContain('<s>CDC Jun 2026</s> · spent');
    expect(JSON.stringify(edit)).not.toMatch(new RegExp(`${JAN}|${JUN}`));
  });

  it('is taken down when the last link goes', async () => {
    await webhook(groupMessage(`/addcdc ${link(JAN)}`));
    const pinId = sql.prepare(`SELECT voucher_msg_id FROM settings WHERE chat_id = ${GROUP}`).get().voucher_msg_id;
    await webhook(groupMessage('/vouchers remove jan'));
    expect(calls.some((c) => c.method === 'deleteMessage' && c.body.message_id === pinId)).toBe(true);
    expect(sql.prepare(`SELECT voucher_msg_id FROM settings WHERE chat_id = ${GROUP}`).get().voucher_msg_id).toBe(null);
  });

  it('🔄 Refresh asks RedeemSG again and redraws it', async () => {
    await webhook(groupMessage(`/addcdc ${link(JAN)}`));
    const pinId = sql.prepare(`SELECT voucher_msg_id FROM settings WHERE chat_id = ${GROUP}`).get().voucher_msg_id;
    calls.length = 0;
    await webhook({ callback_query: { id: 'cb', data: 'vp', from: { id: 3, first_name: 'Yx' },
      message: { message_id: pinId, chat: { id: GROUP } } } });
    expect(calls.filter((c) => c.redeem)).toHaveLength(0); // asked a moment ago, by the add
    later(NOW + FORCE_FLOOR_MS);
    await webhook({ callback_query: { id: 'cb2', data: 'vp', from: { id: 3, first_name: 'Yx' },
      message: { message_id: pinId, chat: { id: GROUP } } } });
    expect(calls.filter((c) => c.redeem)).toHaveLength(1);
    expect(calls.some((c) => c.method === 'editMessageText' && c.body.message_id === pinId)).toBe(true);
  });

  it('a board that only lost its pin is pinned again, over the voucher pin', async () => {
    // The usual order: the board (900) is the newer message, the voucher pin (800) under it.
    sql.exec(`UPDATE settings SET dashboard_msg_id = 900, voucher_msg_id = 800 WHERE chat_id = ${GROUP}`);
    const original = globalThis.fetch;
    vi.stubGlobal('fetch', vi.fn(async (url, init) => (String(url).endsWith('/getChat')
      ? new Response(JSON.stringify({ ok: true, result: { pinned_message: { message_id: 800 } } })) : original(url, init))));
    expect(await checkBoardOnTop(env, GROUP)).toBe('fixed');
    expect(pins()).toEqual([900]);
    expect(boardId()).toBe(900);
    expect(calls.some((c) => c.method === 'unpinChatMessage')).toBe(false);
  });

  it('never sits above the chore board', async () => {
    const { checkBoardOnTop } = await import('../src/dashboard.js');
    sql.exec(`UPDATE settings SET voucher_msg_id = 555 WHERE chat_id = ${GROUP}`);
    const original = globalThis.fetch;
    vi.stubGlobal('fetch', vi.fn(async (url, init) => (String(url).endsWith('/getChat')
      ? new Response(JSON.stringify({ ok: true, result: { pinned_message: { message_id: 555 } } })) : original(url, init))));
    expect(await checkBoardOnTop(env, GROUP)).toBe('fixed');
    // A new board, newer than the voucher pin; the voucher pin stays pinned.
    expect(boardId()).toBeGreaterThan(555);
    expect(pins()).toEqual([boardId()]);
    expect(calls.some((c) => c.method === 'unpinChatMessage' && c.body.message_id === 555)).toBe(false);
  });
});

describe('in a DM', () => {
  it('adds a pasted link for the sender’s household, and deletes the message that held it', async () => {
    await webhook(dmMessage(link(SG60)));
    const deleteAt = calls.findIndex((c) => c.method === 'deleteMessage' && c.body.chat_id === 2 && c.body.message_id === 9);
    expect(deleteAt).toBeGreaterThanOrEqual(0);
    expect(deleteAt).toBeLessThan(calls.findIndex((c) => c.redeem));
    const reply = privateSends().at(-1).body;
    expect(reply.chat_id).toBe(2);
    expect(reply.text).toContain('Added: <b>SG60 Vouchers (Adults)</b>');
    expect(reply.text).toContain('I deleted your message, so the link isn’t left in this chat');
    // A command with no link in it is the person's own to keep.
    calls.length = 0;
    await webhook(dmMessage('/vouchers'));
    expect(calls.some((c) => c.method === 'deleteMessage')).toBe(false);
    expect(sql.prepare('SELECT chat_id FROM voucher_links').get().chat_id).toBe(GROUP);
    expect(inbox()).not.toContain(SG60);
  });

  it('takes a /vouchers subcommand from a member, arguments and all', async () => {
    await webhook(dmMessage(link(JAN)));
    const jan = sql.prepare('SELECT id FROM voucher_links').get().id;
    await webhook({ update_id: 950, ...dmMessage(`/vouchers name ${jan} Mum`) });
    expect(sql.prepare('SELECT label FROM voucher_links WHERE id = ?').get(jan).label).toBe('Mum');
    expect(privateSends().at(-1).body.text).toContain('now shows as <b>Mum</b>');
  });

  it('ignores a stranger and fetches nothing', async () => {
    await webhook(dmMessage(`/addcdc ${link(SG60)}`, { id: 99, first_name: 'Eve' }));
    expect(calls).toEqual([]);
  });

  it('hands out nothing to someone still on the roster who has left the group', async () => {
    sql.exec(`INSERT INTO members (chat_id, user_id, username, first_name, last_seen) VALUES (${GROUP}, 7, 'gone', 'Gone', 0)`);
    await webhook(dmMessage('/vouchers link', { id: 7, first_name: 'Gone' }));
    expect(calls.filter((c) => c.redeem)).toEqual([]);
    expect(JSON.stringify(sends())).not.toContain('voucher.redeem.gov.sg');
    expect(privateSends().at(-1).body.text).toContain('Chores happen in the family group');
  });

  it('points anything else back to the group', async () => {
    await webhook(dmMessage('hello'));
    expect(privateSends().at(-1).body.text).toContain('Chores happen in the family group');
  });
});

describe('the 9am reminder', () => {
  it('posts once per threshold, without the link', async () => {
    await webhook(groupMessage(`/addcdc ${link(SG60)}`));
    calls.length = 0;
    const nineAm = (date, month = 11) => Date.UTC(2026, month, date, 1, 1); // 09:01 SGT
    // 2 Oct is 90 days out: the first monthly reminder.
    await sendVoucherReminders(env, nineAm(1, 9));
    expect(publicSends()).toEqual([]);
    await sendVoucherReminders(env, nineAm(2, 9));
    await sendVoucherReminders(env, nineAm(2, 9) + 60000);
    expect(publicSends()).toHaveLength(1);
    const text = publicSends()[0].body.text;
    expect(text).toContain('<b>SG60 Vouchers (Adults)</b> · Nicholas: <b>$222</b> left');
    expect(text).toContain('ends in about 3 months (31 Dec)');
    await sendVoucherReminders(env, nineAm(1, 10)); // 1 Nov: 60 days
    await sendVoucherReminders(env, nineAm(1, 11)); // 1 Dec: 30 days
    await sendVoucherReminders(env, nineAm(17)); // 14 days
    await sendVoucherReminders(env, nineAm(24)); // 7 days
    expect(publicSends().map((c) => c.body.text.match(/ends (.*?) \(/)[1])).toEqual([
      'in about 3 months', 'in about 2 months', 'in about a month', 'in 14 days', 'in 7 days']);
    expect(JSON.stringify(publicSends())).not.toContain(SG60);
  });

  it('puts links that are due on the same morning in one message', async () => {
    await webhook(dmMessage(`/addcdc ${link(SG60)}`));
    await webhook(dmMessage(`/addcdc ${link(JAN)}`));
    calls.length = 0;
    await sendVoucherReminders(env, sgt(2026, 12, 17, 9, 1));
    expect(publicSends()).toHaveLength(1);
    const text = publicSends()[0].body.text;
    expect(text).toContain('⏳ <b>Vouchers ending soon</b>');
    expect(text).toContain('• <b>SG60 Vouchers (Adults)</b> · Nicholas: <b>$222</b> left (Heartland $52 · Supermarket $170), ends in 14 days (31 Dec).');
    expect(text).toContain('• <b>CDC Vouchers 2026 (January)</b>: <b>$12</b> left (Heartland $12), ends in 14 days (31 Dec).');
    expect(text).toContain('/vouchers has the links.');
    // The next minute, and a second isolate, say nothing more.
    await sendVoucherReminders(env, sgt(2026, 12, 17, 9, 2));
    expect(publicSends()).toHaveLength(1);
  });

  it('reminds the day before and again on the last day', async () => {
    await webhook(dmMessage(`/addcdc ${link(JAN)}`));
    calls.length = 0;
    await sendVoucherReminders(env, sgt(2026, 12, 30, 9, 0));
    await sendVoucherReminders(env, sgt(2026, 12, 31, 9, 0));
    expect(publicSends().map((c) => c.body.text.match(/, ([^,]*)\.\n/)[1])).toEqual(['ends tomorrow', 'today is the last day']);
    // Expired: nothing more.
    await sendVoucherReminders(env, sgt(2027, 1, 1, 9, 0));
    expect(publicSends()).toHaveLength(2);
  });

  it('waits for RedeemSG within the window rather than remind on an old balance', async () => {
    await webhook(dmMessage(`/addcdc ${link(JAN)}`));
    calls.length = 0;
    redeemUp = false;
    await sendVoucherReminders(env, sgt(2026, 12, 17, 9, 0));
    expect(calls.filter((c) => c.redeem)).toHaveLength(1);
    expect(publicSends()).toEqual([]);
    // RedeemSG is back a minute later: asked again, and the reminder goes out plain.
    redeemUp = true;
    await sendVoucherReminders(env, sgt(2026, 12, 17, 9, 1));
    expect(calls.filter((c) => c.redeem)).toHaveLength(2);
    expect(publicSends()).toHaveLength(1);
    expect(publicSends()[0].body.text).not.toContain('Balance as of');
  });

  it('on the window’s last tick, says it anyway with the date the balance is from', async () => {
    await webhook(dmMessage(`/addcdc ${link(JAN)}`));
    calls.length = 0;
    redeemUp = false;
    for (let mi = 0; mi < 4; mi++) await sendVoucherReminders(env, sgt(2026, 12, 17, 9, mi));
    expect(publicSends()).toEqual([]);
    await sendVoucherReminders(env, sgt(2026, 12, 17, 9, 4));
    expect(publicSends()).toHaveLength(1);
    expect(publicSends()[0].body.text).toContain('<i>Balance as of 14 Dec: I couldn’t reach RedeemSG this morning.</i>');
    expect(calls.filter((c) => c.redeem)).toHaveLength(5);
  });

  it('still reminds about a link RedeemSG no longer knows, with a warning', async () => {
    await webhook(dmMessage(`/addcdc ${link(JAN)}`));
    calls.length = 0;
    const known = GROUPS[JAN];
    delete GROUPS[JAN];
    try {
      await sendVoucherReminders(env, sgt(2026, 12, 17, 9, 4));
    } finally {
      GROUPS[JAN] = known;
    }
    expect(publicSends()).toHaveLength(1);
    const pin = calls.find((c) => c.method === 'editMessageText' && isPin(c));
    expect(pin.body.text).toContain('Link unavailable. Showing the last known balance.');
    expect(pin.body.text).not.toContain(JAN);
    expect(publicSends()[0].body.text).toContain('⚠️ RedeemSG no longer knows this link (balance as of 14 Dec)');
  });

  it('retires links spent or expired a month ago, and the pin with the last of them', async () => {
    await webhook(dmMessage(`/addcdc ${link(JUN)}`)); // all spent, last used 2 Jun 2026
    const pinId = sql.prepare(`SELECT voucher_msg_id FROM settings WHERE chat_id = ${GROUP}`).get().voucher_msg_id;
    expect(pinId).toBeTruthy();
    calls.length = 0;
    await sendVoucherReminders(env, sgt(2026, 12, 15, 9, 0));
    expect(sql.prepare('SELECT removed_at FROM voucher_links').get().removed_at).toBe(sgt(2026, 12, 15, 9, 0));
    expect(calls.some((c) => c.method === 'deleteMessage' && c.body.message_id === pinId)).toBe(true);
    expect(publicSends()).toEqual([]);
  });

  it('keeps a link that was spent or expired only lately', async () => {
    await webhook(dmMessage(`/addcdc ${link(JAN)}`));
    sql.prepare('UPDATE voucher_links SET heartland_left = 0, supermarket_left = 0, last_used_at = ?').run(NOW);
    expect(NOW + SETTLED_KEEP_MS).toBeGreaterThan(sgt(2027, 1, 13, 9, 0));
    await sendVoucherReminders(env, sgt(2027, 1, 13, 9, 0));
    expect(sql.prepare('SELECT removed_at FROM voucher_links').get().removed_at).toBe(null);
    await sendVoucherReminders(env, sgt(2027, 1, 14, 9, 0));
    expect(sql.prepare('SELECT removed_at FROM voucher_links').get().removed_at).toBeTruthy();
  });
});

describe('a link edited into a group message', () => {
  const edited = (text) => ({ edited_message: { message_id: 41, chat: { id: GROUP, type: 'supergroup' }, from: nick, text, edit_date: 1 } });

  it('handles a link edited into a DM without replaying unrelated commands', async () => {
    await webhook({ edited_message: dmMessage('/vouchers remove 1').message });
    expect(sends()).toEqual([]);
    await webhook({ edited_message: dmMessage(link(JAN)).message });
    expect(calls.some((c) => c.method === 'deleteMessage' && c.body.chat_id === nick.id)).toBe(true);
    expect(await listLinks(env, GROUP)).toHaveLength(1);
    expect(inbox()).not.toContain(JAN);
  });

  it('is taken off the group and added, like a pasted one', async () => {
    await webhook(edited(`see ${link(JAN)}`));
    expect(calls.some((c) => c.method === 'deleteMessage' && c.body.message_id === 41)).toBe(true);
    expect(sql.prepare('SELECT COUNT(*) AS n FROM voucher_links').get().n).toBe(1);
    expect(publicSends()).toEqual([]);
    expect(inbox()).not.toContain(JAN);
  });

  it('does nothing else: an edited /chore is not a second chore', async () => {
    await webhook(edited('/chore trash 7pm daily'));
    expect(sql.prepare('SELECT COUNT(*) AS n FROM reminders').get().n).toBe(0);
    expect(sends()).toEqual([]);
    expect(calls.some((c) => c.method === 'deleteMessage')).toBe(false);
  });
});

describe('the Mini App', () => {
  async function initData({ user = nick, startParam = `g${GROUP}_v`, age = 0 } = {}) {
    const signed = { auth_date: String(Math.floor((Date.now() - age) / 1000)), start_param: startParam, user: JSON.stringify(user) };
    signed.hash = await signInitData('test', signed);
    return new URLSearchParams(signed).toString();
  }
  async function call(path, body, opts = {}) {
    const response = await worker.fetch(new Request(`https://nag.test/api/app/${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: `tma ${await initData(opts)}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    }), env, { waitUntil: (task) => tasks.push(task) });
    for (let i = 0; i < tasks.length; i++) await tasks[i];
    return { status: response.status, ...await response.json() };
  }

  it('opens on the Vouchers tab from the chat’s link', () => {
    expect(miniAppLink(env, GROUP, 'v')).toBe('https://t.me/NagBot/chores?startapp=g-100123_v&mode=compact');
  });

  it('adds a pasted link and draws the board, with the link only for a fresh sign-in', async () => {
    const added = await call('vouchers', { link: link(SG60) });
    expect(added.ok).toBe(true);
    expect(added.vouchers.live[0]).toMatchObject({ name: 'SG60 Vouchers (Adults)', art: 'sg60', left: 22200, owner: 'Nicholas',
      daysLeft: 17, ends: '31 Dec', url: `https://voucher.redeem.gov.sg/${SG60}`,
      urls: { heartland: `https://voucher.redeem.gov.sg/${SG60}/heartland`, supermarket: `https://voucher.redeem.gov.sg/${SG60}/supermarket` } });
    expect(JSON.stringify(added)).not.toMatch(/EXAMPLE STREET|000001/);
    const stale = await call('vouchers', null, { age: 2 * 3600000 });
    expect(stale.ok).toBe(true);
    expect(stale.vouchers.linksLocked).toBe(true);
    expect(stale.vouchers.live[0]).toMatchObject({ url: null, urls: null });
    expect(JSON.stringify(stale)).not.toContain(SG60);
  });

  it('rejects future launches and locks links at the one-hour boundary', async () => {
    await addLink(env, GROUP, nick, JAN);
    expect((await call('vouchers', null, { age: -3600000 })).status).toBe(401);
    const result = await call('vouchers', null, { age: 3600000 });
    expect(result.vouchers.linksLocked).toBe(true);
    expect(JSON.stringify(result)).not.toContain(JAN);
  });

  it('omits bearer URLs for spent, expired and unavailable links even on fresh launches', async () => {
    await addLink(env, GROUP, nick, JUN);
    const expired = await addLink(env, GROUP, nick, JAN);
    const gone = await addLink(env, GROUP, nick, SG60);
    sql.prepare('UPDATE voucher_links SET valid_end = ? WHERE id = ?').run(NOW - 1, expired.row.id);
    sql.prepare("UPDATE voucher_links SET check_error = 'gone' WHERE id = ?").run(gone.row.id);
    const result = await call('vouchers');
    expect(result.vouchers.done).toHaveLength(2);
    expect(result.vouchers.live).toHaveLength(1);
    for (const id of [JUN, JAN, SG60]) expect(JSON.stringify(result)).not.toContain(id);
  });

  it('lets no one outside the chat in, and never asks RedeemSG for them', async () => {
    const out = await call('vouchers', { link: link(SG60) }, { user: { id: 99, first_name: 'Eve' } });
    expect(out.status).toBe(403);
    expect(calls.filter((c) => c.redeem)).toEqual([]);
  });

  it('checks membership again even immediately after a successful request', async () => {
    expect((await call('vouchers', { link: link(JAN) })).ok).toBe(true);
    fetch.mockResolvedValueOnce(Response.json({ ok: true, result: { status: 'left' } }));
    const out = await call('vouchers');
    expect(out.status).toBe(403);
    expect(JSON.stringify(out)).not.toContain(JAN);
  });

  it('blocks changes too when tracking is disabled', async () => {
    const { row } = await addLink(env, GROUP, nick, JAN);
    delete env.VOUCHER_KEY;
    for (const op of ['remove', 'label', 'restore']) {
      expect((await call(`vouchers/${row.id}/${op}`, { label: 'New' })).ok).toBe(false);
    }
    expect(await listLinks(env, GROUP)).toMatchObject([{ id: row.id, label: null }]);
  });

  it('needs Telegram’s own yes, not the roster, when Telegram is slow', async () => {
    const original = globalThis.fetch;
    vi.stubGlobal('fetch', vi.fn(async (url, init) => (String(url).endsWith('/getChatMember')
      ? new Response('<html>bad gateway</html>', { status: 502 }) : original(url, init))));
    const out = await call('vouchers', null, { user: { id: 3, first_name: 'Yx', username: 'Dodgerblueee' } });
    expect(out.status).toBe(503);
    expect(out.retry).toBe(true);
  });

  it('shows where the money went, and nothing about the household', async () => {
    const added = await call('vouchers', { link: link(JAN) });
    const history = await call(`vouchers/${added.vouchers.live[0].id}/history`);
    expect(history.ok).toBe(true);
    expect(history.history[0]).toMatchObject({ merchant: 'Neighbourhood Mart' });
    expect(JSON.stringify(history)).not.toMatch(/EXAMPLE STREET|000001|1A EXAMPLE/);
  });

  it('reports a failed refresh without losing the last confirmed amount', async () => {
    await call('vouchers', { link: link(JAN) });
    later(NOW + FORCE_FLOOR_MS);
    redeemUp = false;
    const result = await call('vouchers/refresh', {});
    expect(result.message).toContain('last known');
    expect(result.vouchers).toMatchObject({ checked: NOW, total: 1200, failing: 1 });
  });

  it('refuses a voucher link typed as a chore', async () => {
    const out = await call('chores', { text: `spend ${link(JAN)} 7pm`, scored: true });
    expect(out.ok).toBe(false);
    expect(out.message).toContain('Vouchers tab');
    expect(sql.prepare('SELECT COUNT(*) AS n FROM reminders').get().n).toBe(0);
  });

  it('removes and restores', async () => {
    const added = await call('vouchers', { link: link(JAN) });
    const id = added.vouchers.live[0].id;
    const removed = await call(`vouchers/${id}/remove`, {});
    expect(removed.vouchers.live).toEqual([]);
    expect(removed.undo).toEqual({ kind: 'voucher', id });
    const back = await call(`vouchers/${id}/restore`, {});
    expect(back.vouchers.live).toHaveLength(1);
  });

  it('names a link, and takes the name away again', async () => {
    const added = await call('vouchers', { link: link(JAN) });
    const id = added.vouchers.live[0].id;
    expect(added.vouchers.live[0]).toMatchObject({ owner: null, label: null });
    const named = await call(`vouchers/${id}/label`, { label: '  Mum  ' });
    expect(named.vouchers.live[0]).toMatchObject({ owner: 'Mum', label: 'Mum' });
    expect(named.message).toBe('Named Mum');
    const cleared = await call(`vouchers/${id}/label`, { label: '' });
    expect(cleared.vouchers.live[0]).toMatchObject({ owner: null, label: null });
  });

  it('gives a locked page its own link to open afresh, and an unlocked one none', async () => {
    await call('vouchers', { link: link(JAN) });
    const locked = await call('vouchers', null, { age: 2 * 3600000 });
    expect(locked.vouchers.reopen).toBe('https://t.me/NagBot/chores?startapp=g-100123_v&mode=compact');
    const fresh = await call('vouchers', null);
    expect(fresh.vouchers.reopen).toBe(null);
  });
});
