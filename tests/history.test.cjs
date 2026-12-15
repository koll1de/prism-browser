// Exercise the actual shell navigation stack with synthetic CEF state replies.
// No site is contacted and no browser profile is used.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const ui = fs.readFileSync(require.resolve('../ui/prism.html'), 'utf8');
const bridge = fs.readFileSync(require.resolve('../ui/bridge.js'), 'utf8');
function section(source, from, until) {
  const start = source.indexOf(from);
  const end = source.indexOf(until, start + 1);
  assert.ok(start >= 0 && end > start, 'missing source section ' + from);
  return source.slice(start, end);
}
const shell = [
  section(ui, 'const sites = {', 'function pinnedSites()'),
  section(ui, 'function navigate(input)', 'function snapshot()'),
  section(ui, 'function go(s,', 'function selectTab('),
  section(bridge, 'parseURL = function', '  // Counts on the shield'),
  'function on(msg) {',
  section(bridge, "if (msg.evt === 'state')", "} else if (msg.evt === 'nav')"),
  '}}',
  'Object.assign(globalThis, { resolve, navigate, move, on, displayURL });',
].join('\n');

function harness() {
  const tab = { id: 1, s: 'newtab', q: '', back: [], fwd: [] };
  const nodes = {}, commands = [], live = new Map();
  const host = {
    URL, document: {}, vpn: true, visits: [], cur: 1, tabs: [tab], live, pending: new Map(),
    prismMediaUI() {}, prismVideoSite() { return null },
    $: key => nodes[key] ??= { dataset: {}, blur() {}, setAttribute() {}, removeAttribute() {} },
    state(id) { if (!live.has(id)) live.set(id, {}); return live.get(id) },
    views: { cancel() {}, release() {}, handle: id => live.has(id) },
    icon: name => name, send: cmd => commands.push(cmd), current: () => tab,
    asPage: t => ({ s: t.s, q: t.q }), content() {}, stop() {}, load() {},
    toast() {}, drawNav() {}, drawTabs() {}, snapshot() {}, closePops() {},
    draw() { host.drawNav() },
  };
  host.window = host;
  vm.runInNewContext(shell, host);
  host.reply = (url, patch = {}) => host.on({
    evt: 'state', tab: 1, url, title: 'Page', loading: false, back: false, fwd: false, ...patch,
  });
  return { host, commands, tab, nodes };
}

test('open public and local hosts without sending the address to a search engine', () => {
  const { host } = harness();
  for (const [input, expected] of [
    ['tiktok.com', 'https://tiktok.com/'],
    ['www.youtube.com/watch?v=example', 'https://www.youtube.com/watch?v=example'],
    ['http://localhost:3000/demo', 'http://localhost:3000/demo'],
    ['localhost:8080', 'https://localhost:8080/'],
    ['http://[::1]:8000/test', 'http://[::1]:8000/test'],
    ['http://10.0.0.1/', 'http://10.0.0.1/'],
    ['https://intranet/payroll', 'https://intranet/payroll'],
    ['https://example.test/a file.txt', 'https://example.test/a%20file.txt'],
  ]) {
    assert.equal(host.resolve(input).q, expected);
    assert.equal(host.resolve(host.displayURL(new URL(expected))).q, expected);
  }
  assert.equal(host.resolve('coffee in Berlin').q, 'https://duckduckgo.com/?q=coffee%20in%20Berlin');
  assert.equal(host.resolve('about:blank').s, 'newtab');
});

test('reject unsupported, malformed and credential-bearing addresses without any navigation', () => {
  const { host, commands } = harness();
  for (const input of [
    'https://user:pass@example.test', 'username@example.test', 'ftp://example.test',
    'file:///local/document', 'javascript:alert(1)', 'https://', 'http:////test',
    'http://[::1', 'localhost:99999', 'https://bad host/path', 'example.test:abc/path',
    'C:\\private\\document.txt', '/local/private.txt', '//localhost/path',
    'custom.scheme://host', 'https://test\n.example', '\ud800',
  ]) {
    host.navigate(input);
    assert.equal(commands.length, 0, input);
  }
});

test('plain HTTP does not display a lock', () => {
  const { host, nodes } = harness();
  host.navigate('http://intranet/');
  assert.equal(nodes['#scheme'].innerHTML, 'globe');
  assert.match(nodes['#scheme'].dataset.tip, /not encrypted/);
});

test('two Back actions from Home -> A -> B return to Home without reloading A', () => {
  const { host, tab, commands } = harness();
  const a = 'https://example.test/a', b = 'https://example.test/b';
  host.navigate(a); host.reply(a);
  host.navigate(b); host.reply(b, { back: true });
  assert.equal(tab.back.length, 1);
  assert.equal(tab.back[0].s, 'newtab');
  host.move('back'); host.reply(a, { fwd: true });
  host.move('fwd'); host.reply(b, { back: true });
  host.move('back'); host.reply(a, { fwd: true });
  host.move('back');
  assert.equal(tab.s, 'newtab');
  assert.deepEqual(commands.map(m => m.cmd), ['load', 'load', 'back', 'forward', 'back']);
  host.move('fwd');
  assert.equal(commands.at(-1).url, a);
});

test('title-only state after clearing history stays cleared, new visits still register', () => {
  const { host } = harness();
  const a = 'https://example.test/a', b = 'https://example.test/b';
  host.navigate(a); host.reply(a);
  assert.equal(host.visits.length, 1);
  host.visits = [];
  host.reply(a, { title: 'New heading' });
  assert.equal(host.visits.length, 0);
  host.reply(b);
  assert.equal(host.visits.length, 1);
  assert.equal(host.visits[0].q, b);
});

test('typed web-to-web navigation preserves the earlier visit before CEF replies', () => {
  const { host } = harness();
  const a = 'https://example.test/a', b = 'https://example.test/b';
  host.navigate(a); host.reply(a);
  host.navigate(b);
  assert.deepEqual(Array.from(host.visits, p => p.q), [b, a]);
  host.reply(b, { back: true });
  assert.deepEqual(Array.from(host.visits, p => p.q), [b, a]);
});
