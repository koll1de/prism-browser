const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const html = fs.readFileSync(require.resolve('../ui/prism.html'), 'utf8');
const script = html.split('<script>')[1].split('</script>')[0];
new vm.Script(script, { filename: 'prism.html' });

// Run the shell's handlers without starting the animation loop or a real profile.
function section(start, end) {
  const i = script.indexOf(start), j = script.indexOf(end, i);
  assert.ok(i >= 0 && j > i, 'Missing script section ' + start);
  return script.slice(i, j);
}
const handlers = new vm.Script([
  section('const $ =', 'function homePage('),
  section('function content(', '// All effects'),
  section('const defaults=', 'const pending='),
  section('function parseURL(', 'function navigate('),
  section('function suggest()', "$('#page').oninput"),
  section('function closePops(', 'function positionPanel('),
  section('function togglePanel(', "window.addEventListener('resize',positionPanel)"),
  section('function drawLists()', 'function markFullscreen('),
  section('const openNew=entry', 'if(tab){'),
  '({ tabs, openNew })',
].join('\n'));

const key = 'prism.v1.bookmarks';
function shell(storage = {}) {
  const nodes = new Map(), writes = [];
  let focused;
  function element(id) {
    return {
      id, hidden: true, addEventListener() {}, removeAttribute() {}, setAttribute() {},
      select() {}, focus() { focused = id }, replaceChildren() { this.innerHTML = '' },
      showModal() { this.open = true }, close() { this.open = false },
    };
  }
  function $(selector) {
    const id = selector.slice(1);
    if (!nodes.has(id)) {
      assert.ok(html.includes('id="' + id + '"'), 'Missing ' + selector);
      nodes.set(id, element(id));
    }
    return nodes.get(id);
  }
  const fields = $('#editForm').elements = { label: element('label'), url: element('url') };
  const host = {
    URL, document: { querySelector: $, querySelectorAll: () => [] },
    localStorage: {
      getItem: k => storage[k] ?? null,
      setItem(k, v) { storage[k] = v; writes.push(k) },
    },
    positionPanel() {},
    toast(message) { host.message = message },
    refreshHome() { host.pins = host.pinnedSites() },
    drawNav() { host.navUpdated = true },
  };
  const { tabs, openNew } = handlers.runInNewContext(host);
  host.togglePanel('bookP');
  return {
    $, host, tabs, openNew, writes, storage, focus: () => focused,
    save(label, url) {
      fields.label.value = label;
      if (url) fields.url.value = url;
      $('#editForm').onsubmit({ preventDefault() {} });
    },
    suggestions(query) {
      $('#q').value = query;
      host.suggest();
      return $('#suggestions').innerHTML;
    },
  };
}

test('first launch opens Home alone and keeps the animation on the menu', () => {
  const { tabs, writes } = shell();
  assert.deepEqual(Array.from(tabs, t => t.s), ['newtab']);
  assert.deepEqual(writes, []);
  assert.match(html, /data-action="loop"/);
});

test('single-label hosts retain their scheme and rejected links cannot open tabs', () => {
  const { host, tabs, openNew } = shell();
  assert.equal(host.displayURL(new URL('https://intranet/')), 'https://intranet/');
  assert.equal(host.displayURL(new URL('https://example.org/')), 'example.org');
  openNew(host.resolve(''));
  assert.equal(tabs.length, 1);
});

test('fresh, empty and unreadable lists show only Add shortcut, with no sample suggestions', () => {
  for (const raw of [undefined, '[]', 'null', '{}', '{', '[null,{}]']) {
    const { $, host, writes, suggestions } = shell({ [key]: raw });
    assert.match($('#bookList').innerHTML, /No bookmarks yet/);
    assert.equal($('#clearBooks').hidden, true);
    assert.match(host.pinnedSites(), /data-action="add"/);
    assert.doesNotMatch(host.pinnedSites(), /data-open/);
    assert.deepEqual(writes, []);
    for (const q of ['wiki', 'github', 'youtube', 'news', 'unrelated']) {
      assert.doesNotMatch(suggestions(q), /data-choice="bookmark"/);
      const search = host.content({ s: 'search', q });
      assert.match(search, /Search DuckDuckGo/);
      assert.doesNotMatch(search, /data-site|Matching pages|sample pages/);
    }
  }
});

test('add, rename and delete update pins, suggestions and the next session', () => {
  const { $, host, save, suggestions, storage } = shell();
  host.editBook();
  save('First', 'https://example.org/');
  assert.match(host.pins, /aria-label="First"/);
  assert.match(suggestions('example'), /data-choice="bookmark"/);
  host.editBook(0);
  save('Renamed');
  assert.match(shell(storage).$('#bookList').innerHTML, /Renamed/);
  assert.doesNotMatch(host.pins, /First/);
  host.editBook(0);
  $('#removeLink').onclick();
  assert.equal(storage[key], '[]');
  assert.doesNotMatch(host.pins, /data-open/);
  assert.doesNotMatch(shell(storage).suggestions('example'), /data-choice="bookmark"/);
});

const saved = JSON.stringify([
  { label: 'Personal', url: 'example.org', ic: 'custom' },
  { label: 'Wikipedia', url: 'en.wikipedia.org/wiki/Prism_(optics)', ic: 'wiki' },
]);

test('cancel and closing the panel preserve saved links, including old sample entries', () => {
  const { $, host, focus, writes, storage } = shell({ [key]: saved });
  assert.match($('#bookList').innerHTML, /Personal/);
  assert.match(host.pinnedSites(), /Wikipedia/);
  assert.equal($('#clearBooks').hidden, false);
  $('#clearBooks').onclick();
  assert.equal(focus(), 'keepBooks');
  $('#keepBooks').onclick();
  assert.equal(focus(), 'clearBooks');
  assert.equal($('#clearPrompt').hidden, true);
  $('#clearBooks').onclick();
  host.closePops();
  host.togglePanel('bookP');
  assert.equal($('#clearPrompt').hidden, true);
  assert.equal($('#bookMain').hidden, false);
  assert.deepEqual(writes, []);
  assert.equal(storage[key], saved);
});

test('only confirmation clears all bookmarks, including pins, and leaves other data alone', () => {
  const { $, host, writes, storage } = shell({ [key]: saved, 'prism.v1.settings': '{}' });
  $('#clearBooks').onclick();
  assert.equal($('#clearPrompt').hidden, false);
  assert.equal(storage[key], saved);
  $('#clearAll').onclick();
  assert.deepEqual(writes, [key]);
  assert.equal(storage[key], '[]');
  assert.equal($('#clearBooks').hidden, true);
  assert.equal($('#clearPrompt').hidden, true);
  assert.equal(host.navUpdated, true);
  assert.doesNotMatch(host.pins, /data-open/);
  assert.match(shell(storage).$('#bookList').innerHTML, /No bookmarks yet/);
});

test('failed clear retains the list and reports a storage error', () => {
  const { $, host } = shell({ [key]: saved });
  host.localStorage.setItem = () => { throw Error('Storage unavailable') };
  $('#clearBooks').onclick();
  $('#clearAll').onclick();
  assert.match(host.message, /Could not clear/);
  assert.match(host.pinnedSites(), /Personal/);
  assert.equal($('#clearPrompt').hidden, false);
});
