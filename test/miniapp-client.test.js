import { readFileSync } from 'node:fs';
import { parseRemind } from '../src/parse.js';
import { createContext, runInContext } from 'node:vm';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

// Run the shipped page scripts with fake timers and controllable network
// replies. The tiny DOM retains text and handlers for the retry checks.
const html = readFileSync(new URL('../public/app/index.html', import.meta.url), 'utf8');
const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
const noop = () => {};
const element = () => ({
  nodeType: 1, children: [], focus: noop, setSelectionRange: noop,
  setAttribute(key, value) { this[key] = value; },
  classList: { add: noop, remove: noop, toggle: noop },
  addEventListener(event, handler) { this[event] = handler; },
  append(child) { child.parentNode = this; this.children.push(child); },
  replaceChildren(...children) { this.children = children; },
  set textContent(textContent) { this.children = [{ textContent }]; },
  get textContent() { return this.children.map((c) => c.textContent).join(''); },
});
const chore = { id: 1, text: 'Laundry', parents: [], family: [] };
const list = { ok: true, me: { id: 2 }, chores: [chore], members: [] };
const stats = { ok: true, view: 'week', people: [], total: 0, recent: [] };
function findNode(root, matches) {
  if (matches(root)) return root;
  for (const child of root.children || []) {
    const hit = findNode(child, matches);
    if (hit) return hit;
  }
}

function launch(fetch = vi.fn(), initData = 'signed') {
  const nodes = { app: element(), toast: element() };
  const document = {
    head: element(), body: element(), documentElement: element(), addEventListener: noop,
    createElement: element, createTextNode: (textContent) => ({ textContent }), getElementById: (id) => nodes[id] || findNode(nodes.app, (n) => n.id === id),
  };
  const tg = { initData, onEvent: noop, ready: noop, BackButton: { onClick: noop, show: noop, hide: noop } };
  const window = { Telegram: { WebApp: tg }, scrollTo: noop };
  const context = createContext({
    window, document, location: { hash: '#tgWebAppData=signed', hostname: 'app.test' },
    URLSearchParams, AbortController, fetch, setTimeout, clearTimeout,
  });
  const run = (source) => runInContext(source, context);
  const ready = scripts.map(run).at(-1);
  return { ...nodes, fetch, run, ready, sdk: document.head.children[0] };
}
async function opened() {
  const page = launch(vi.fn().mockResolvedValueOnce(Response.json(list)));
  page.sdk.onload();
  await page.ready;
  expect(page.run('state.screen')).toBe('list');
  return page;
}
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it('sorts by remaining value and locks checkout on an open detail screen and its Back stack', async () => {
  const page = await opened();
  page.run(`
    const sampleLink = (name, left) => ({
      name, left, state: 'live', art: 'cdc', url: 'https://example.invalid/home',
      urls: { heartland: 'https://example.invalid/heartland' },
      heartland: { left, total: 5000 }, supermarket: { left: 0, total: 5000 }
    });
    voucherDeadline = Date.now() + 60000;
    lastVouchers = { live: [sampleLink('Smaller', 100), sampleLink('Larger', 400)], done: [] };
    go('vouchers', {data: lastVouchers}, false);
  `);
  expect(page.app.textContent).toMatch(/Larger.*Open Heartland.*Smaller/);
  expect(page.app.textContent).not.toContain('Open Supermarket');
  page.run(`
    go('voucher', { v: {...lastVouchers.live[0]}, history: {items: []} });
    voucherDeadline = Date.now() - 1;
    openVoucher(state.v, false, 'heartland');
  `);
  expect(page.run('state.v.url')).toBeNull();
  expect(page.run('state.v.urls')).toBeNull();
  expect(page.run('trail[0].data.live.every(v => !v.url && !v.urls)')).toBe(true);
  expect(page.app.textContent).toContain('Unlock Heartland');
});

it('offers a reload when the SDK stalls and never shows the unverified early response', async () => {
  const page = launch(vi.fn().mockResolvedValueOnce(Response.json(list)));
  await vi.advanceTimersByTimeAsync(12000);
  await page.ready;
  expect(page.app.textContent).toContain('Try again');
  expect(page.app.textContent).not.toContain(chore.text);
});

it('fetches again if the SDK launch data differs', async () => {
  const page = launch(vi.fn().mockResolvedValueOnce(Response.json(list))
    .mockResolvedValueOnce(Response.json({ ...list, chores: [] })), 'new');
  page.sdk.onload();
  await page.ready;
  expect(page.fetch).toHaveBeenCalledTimes(2);
  expect(page.run('lastList.chores')).toEqual([]);
});

it.each(['success', 'failure'])('ignores a late launch %s after Add succeeds', async (outcome) => {
  const initial = Promise.withResolvers();
  const page = launch(vi.fn().mockReturnValueOnce(initial.promise)
    .mockResolvedValueOnce(Response.json({ ...list, message: 'Added', chore })));
  page.sdk.onload();
  await vi.advanceTimersByTimeAsync(0);
  await page.run("openAdd(); state.values.text = 'Laundry 9pm'; save(null)");
  if (outcome === 'success') initial.resolve(Response.json({ ...list, chores: [] }));
  else initial.reject(new Error('offline'));
  await page.ready;
  expect(page.run('state.data.chores')).toEqual([chore]);
  expect(page.run('lastList.chores')).toEqual([chore]);
});

it('keeps a new draft when the previous Add completes after Back', async () => {
  const page = await opened();
  const save = Promise.withResolvers();
  const newer = { ...list, chores: [chore, { ...chore, id: 2 }] };
  page.fetch.mockReturnValueOnce(save.promise)
    .mockResolvedValueOnce(Response.json(newer)).mockResolvedValueOnce(Response.json(newer));
  const first = page.run("openAdd(); state.values.text = 'Laundry 9pm'; save(null)");
  page.run("back(); openAdd(); state.values.text = 'Dishes 8am'");
  await vi.advanceTimersByTimeAsync(0);
  save.resolve(Response.json({ ...list, message: 'Added', chore }));
  await first;
  expect(page.run('state.values.text')).toBe('Dishes 8am');
  expect(page.run('trail[0].data.chores')).toEqual(newer.chores);
});

it('ignores a Back refresh that started during save but finished after it', async () => {
  const page = await opened();
  const save = Promise.withResolvers(), slow = Promise.withResolvers();
  page.fetch.mockReturnValueOnce(save.promise).mockReturnValueOnce(slow.promise)
    .mockResolvedValueOnce(Response.json(list));
  const first = page.run("openAdd(); state.values.text = 'Laundry 9pm'; save(null)");
  page.run('back()');
  save.resolve(Response.json({ ...list, message: 'Added', chore }));
  await first;
  slow.resolve(Response.json({ ...list, chores: [] }));
  await vi.advanceTimersByTimeAsync(0);
  expect(page.run('state.data.chores')).toEqual([chore]);
});

it('discards an old response after reopening the same chore', async () => {
  const page = await opened();
  const slow = Promise.withResolvers();
  page.fetch.mockReturnValueOnce(slow.promise).mockResolvedValueOnce(Response.json(list))
    .mockResolvedValueOnce(Response.json({ ok: true, chore, members: [] }));
  const first = page.run('openChore(1)');
  await page.run('back(); openChore(1)');
  slow.resolve(Response.json({ ok: true, chore: { ...chore, text: 'stale' }, members: [] }));
  await first;
  expect(page.run('state.chore.text')).toBe('Laundry');
});

it.each(['<html>', '{"ok":', '{"ok":true}', '{"ok":true,"chores":[null],"members":[],"me":{"id":2}}'])(
  'rejects malformed success %s', async (body) => {
    const page = launch(vi.fn().mockResolvedValueOnce(new Response(body)));
    page.sdk.onload();
    await page.ready;
    expect(page.run('state.screen')).toBe('failed');
  });

it('keeps the draft and refreshes without replaying an unconfirmed POST', async () => {
  const page = await opened();
  page.fetch.mockResolvedValueOnce(Response.json({ ...list, chore, message: 'Added', status: 200 }, { status: 500 }))
    .mockResolvedValueOnce(Response.json(list));
  await page.run("openAdd(); state.values.text = 'Dishes 7pm'; save(null)");
  expect(page.fetch.mock.calls.map(([, init]) => init.method || 'GET')).toEqual(['GET', 'POST', 'GET']);
  expect(page.run('state.values.text')).toBe('Dishes 7pm');
  expect(page.toast.textContent).toContain('Couldn’t confirm');
});

it.each(['headers', 'body'])('aborts a stalled launch at the %s stage', async (stage) => {
  const page = launch(vi.fn(async (_, { signal }) => {
    const stalled = new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    return stage === 'headers' ? stalled : { ok: true, status: 200, json: () => stalled };
  }));
  page.sdk.onload();
  await vi.advanceTimersByTimeAsync(15000);
  await page.ready;
  expect(page.run('state.screen')).toBe('failed');
});

it('keeps a Stats retry visible and ignores out-of-order replies', async () => {
  const page = await opened();
  page.fetch.mockRejectedValueOnce(new Error('offline'));
  await page.run("showStats('week')");
  await vi.advanceTimersByTimeAsync(5000);
  expect(page.app.textContent).toContain('Try again');
  const slow = Promise.withResolvers();
  page.fetch.mockReturnValueOnce(slow.promise).mockResolvedValueOnce(Response.json(stats));
  const first = page.app.children.find((c) => c.textContent === 'Try again').click();
  await page.run("showStats('week')");
  slow.resolve(Response.json({ ...stats, total: 99 }));
  await first;
  expect(page.run('state.data.total')).toBe(0);
  expect(page.run('statsCache.week.total')).toBe(0);
});

it.each([true, false])('a stale Back refresh cannot restore a finished chore, GET first=%s', async (getFirst) => {
  const page = await opened();
  page.fetch.mockResolvedValueOnce(Response.json({ ok: true, members: [], chore: { ...chore, done: 'now' } }));
  await page.run('openChore(1)');
  const write = Promise.withResolvers(), read = Promise.withResolvers();
  page.fetch.mockReturnValueOnce(write.promise).mockReturnValueOnce(read.promise);
  const saving = page.run("done(null, state.chore, {how: 'me'})");
  page.run('back()');
  if (getFirst) {
    read.resolve(Response.json(list));
    await vi.advanceTimersByTimeAsync(0);
  }
  write.resolve(Response.json({ ...list, chores: [], chore: null, message: 'Done' }));
  await saving;
  if (!getFirst) read.resolve(Response.json(list));
  await vi.advanceTimersByTimeAsync(0);
  expect(page.run('state.data.chores')).toEqual([]);
  expect(page.run('lastList.chores')).toEqual([]);
});

it('keeps typing in the same Add screen while the earlier submission finishes', async () => {
  const page = await opened();
  const pending = Promise.withResolvers();
  page.fetch.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(Response.json(list));
  const saving = page.run("openAdd(); state.values.text = 'Laundry 9pm'; save(null)");
  page.run("state.values.text = 'Water plants 7am'");
  pending.resolve(Response.json({ ...list, message: 'Added', chore }));
  await saving;
  expect(page.run('state.values.text')).toBe('Water plants 7am');
  expect(JSON.parse(page.fetch.mock.calls[1][1].body).text).toBe('Laundry 9pm');
});

it('fills the assignee picker without replacing the focused input on late launch', async () => {
  const pending = Promise.withResolvers();
  const page = launch(vi.fn().mockReturnValueOnce(pending.promise));
  page.sdk.onload();
  await vi.advanceTimersByTimeAsync(0);
  page.run("openAdd(); state.values.text = 'Laundry'");
  const input = page.run("document.getElementById('text')");
  pending.resolve(Response.json({ ...list, members: [{ userId: 3, name: 'Alex' }] }));
  await page.ready;
  expect(page.run("document.getElementById('text')")).toBe(input);
  expect(page.run("document.getElementById('assignee').textContent")).toContain('Alex');
  expect(page.run('state.values.text')).toBe('Laundry');
});

it('groups chores by urgency, keeps snoozes upcoming and offers Done only for live due chores', async () => {
  const page = await opened();
  const groups = page.run(`choreGroups(['paused','overdue','parked','nagging','upcoming']
    .map((state, i) => ({ id: i, state, text: state, live: true, scored: true })))`);
  expect(groups.map(g => g.children[0].textContent)).toEqual(['Due now2','Upcoming2','Paused1']);
  expect(groups[1].textContent).toContain('parked');
  expect(groups[1].textContent).not.toContain('Done');
  expect(groups[2].textContent).not.toContain('Done');
  expect(groups[0].textContent.match(/Done/g)).toHaveLength(2);
});

it('offers complete schedule examples accepted by the production parser', async () => {
  const page = await opened();
  for (const example of page.run('EXAMPLES')) {
    const text = 'Laundry ' + example;
    expect(parseRemind(text, text, [], Date.UTC(2026, 8, 5), 'Asia/Singapore').text).toBe('Laundry');
  }
});

it('keeps Add validation visible until the input changes and never sends a name-free chip', async () => {
  const page = await opened();
  page.run('openAdd()');
  const button = findNode(page.app, n => n.textContent === '7pm daily');
  button.click({ currentTarget: button });
  await page.run('save(null)');
  expect(page.fetch).toHaveBeenCalledTimes(1);
  expect(page.app.textContent).toContain('Add a name');
  const input = page.run("document.getElementById('text')");
  input.input({ target: { value: 'Laundry 7pm daily' } });
  expect(page.app.textContent).not.toContain('Add a name');
  page.fetch.mockResolvedValueOnce(Response.json({ ok: false, message: 'Choose another time.' }));
  await page.run('save(null)');
  await vi.advanceTimersByTimeAsync(8000);
  expect(page.app.textContent).toContain('Choose another time.');
});

it('warns about a failed refresh without hiding the list and clears the warning after Retry', async () => {
  const page = await opened();
  page.fetch.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(Response.json(list));
  await page.run('refreshList()');
  expect(page.app.textContent).toContain('Laundry');
  expect(page.app.textContent).toContain('Couldn’t refresh');
  const retry = findNode(page.app, n => n.textContent === 'Retry');
  await retry.click({ currentTarget: retry });
  expect(page.app.textContent).not.toContain('Couldn’t refresh');
  expect(page.app.textContent).toContain('Laundry');
});

it.each([true, false])('reconciles two quick completions when commits and replies disagree, A replies first=%s', async (aFirst) => {
  const a = { ...chore, state: 'nagging', live: true, done: 'now' };
  const b = { ...a, id: 2, text: 'Dishes' };
  const page = launch(vi.fn().mockResolvedValueOnce(Response.json({ ...list, chores: [a, b] })));
  page.sdk.onload();
  await page.ready;
  const left = Promise.withResolvers(), right = Promise.withResolvers();
  page.fetch.mockReturnValueOnce(left.promise).mockReturnValueOnce(right.promise)
    .mockResolvedValueOnce(Response.json({ ...list, chores: [] }));
  const first = page.run("done(null, state.data.chores[0], {how: 'me'})");
  const second = page.run("done(null, state.data.chores[1], {how: 'me'})");
  const response = chores => Response.json({ ...list, chores, chore: null, message: 'Done' });
  (aFirst ? left : right).resolve(response([]));
  await (aFirst ? first : second);
  (aFirst ? right : left).resolve(response([aFirst ? a : b]));
  await Promise.all([first, second]);
  await vi.advanceTimersByTimeAsync(0);
  expect(page.run('state.data.chores')).toEqual([]);
  expect(page.fetch.mock.calls.map(([, init]) => init.method || 'GET')).toEqual(['GET', 'POST', 'POST', 'GET']);
});
