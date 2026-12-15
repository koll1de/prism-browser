const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync(require.resolve('../ui/memory.js'), 'utf8');
const { prismViews, sessionURLs } = vm.runInNewContext(source + '\n({prismViews,sessionURLs})', { URL });
function fixture() {
  const views = prismViews();
  const t = { id: 8, s: 'web', q: 'https://example.org/' };
  const n = { url: t.q, loading: false, back: false, fwd: false };
  const env = { selected: 1, online: true, mode: 'gaming', now: 120000, busy: false };
  const tabs = [{ id: 1, s: 'newtab' }, t];
  const handle = views.acquire(t.id);
  views.reconcile(tabs, env.selected, true, 0);
  return { views, t, n, env, tabs, handle };
}

test('modes use elapsed background time, never tab creation time', () => {
  for (const [mode, delay] of [['gaming', 120000], ['balanced', 900000], ['off', Infinity]]) {
    const { views, t, n, env, tabs } = fixture();
    views.reconcile(tabs, t.id, true, 123);
    views.reconcile(tabs, 1, true, 1000);
    env.mode = mode;
    env.now = Number.isFinite(delay) ? 999 + delay : 1e15;
    assert.equal(views.probe(t, n, env), undefined);
    env.now++;
    assert.equal(!!views.probe(t, n, env), mode !== 'off');
  }
});

test('one accepted reply releases the view, selecting it gets a fresh ID', () => {
  const { views, t, n, env, tabs, handle } = fixture();
  const { id } = views.probe(t, n, env);
  assert.equal(views.probe(t, n, env), undefined);
  const ack = { tab: t.id, attempt: id, safe: true };
  assert.equal(views.accept(t, n, env, { ...ack, attempt: id + 1 }), false);
  assert.equal(views.accept(t, n, env, ack), true);
  assert.equal(views.accept(t, n, env, ack), false);
  assert.equal(views.reconcile(tabs, 1, true, 140000).web.length, 0);
  const next = views.reconcile(tabs, t.id, true, 150000);
  assert.notEqual(next.cur, handle);
  assert.equal(views.owner(handle), undefined);
  assert.equal(views.owner(next.cur), t.id);
});

for (const [name, change] of Object.entries({
  selected: f => f.env.selected = f.t.id,
  download: f => f.env.busy = true,
  paused: f => f.env.online = false,
  off: f => f.env.mode = 'off',
  pinned: f => f.t.keepAwake = true,
  loading: f => f.n.loading = true,
  back: f => f.n.back = true,
  forward: f => f.n.fwd = true,
  timeout: f => f.env.now += 2000,
  changed: f => f.n.url = f.t.q = 'https://example.org/2',
  navigation: f => f.views.cancel(f.t.id),
  closed: f => f.views.reconcile([], 1, true, 120001),
  unknown: f => f.ack.safe = undefined,
  refused: f => f.ack.safe = false,
})) test('reject an idle reply after ' + name, () => {
  const f = fixture();
  const { views, t, n, env } = f;
  f.ack = { tab: t.id, attempt: views.probe(t, n, env).id, safe: true };
  change(f);
  assert.equal(views.accept(t, n, env, f.ack), false);
});

test('restoring and resuming only creates views for selected web tabs', () => {
  const { views, t, tabs, handle } = fixture();
  tabs.push({ id: 9, s: 'web' });
  assert.equal(views.reconcile(tabs, 9, false, 1).web.length, 0);
  assert.equal(views.owner(handle), undefined);
  assert.equal(views.reconcile(tabs, 1, true, 2).web.length, 0);
  assert.equal(views.reconcile(tabs, t.id, true, 3).web.length, 1);
  assert.equal(views.handle(9), undefined);
});

test('session restore excludes credentials, internal URLs and oversized input', () => {
  const urls = sessionURLs([null, {}, 2, 'file:///home', 'javascript:alert(1)', 'prism://home',
    'https://name:pass@example.org/', 'http://user@example.com', 'https://example.org/' + 'a'.repeat(4096),
    'https://good.test', 'http://localhost:9000']);
  assert.deepEqual(Array.from(urls), ['https://good.test/', 'http://localhost:9000/']);
  assert.equal(sessionURLs('https://bad.test/').length, 0);
  assert.equal(sessionURLs(Array(101).fill('https://ok.test')).length, 100);
});
