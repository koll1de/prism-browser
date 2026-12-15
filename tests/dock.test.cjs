const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../ui/dock.js'), 'utf8');
const desktop = { left: 211.4, top: 95.7, width: 1060.3, height: 714.4 };
const phone = { left: 6, top: 100, width: 348, height: 374 };

function element() {
  const values = new Map();
  return {
    dataset: {},
    style: {
      setProperty: (k, v) => values.set(k, v),
      removeProperty: k => values.delete(k),
    },
    bounds() {
      if (!('prismDock' in this.dataset)) return null;
      const [x, y, w, h] = ['x', 'y', 'w', 'h'].map(key => parseInt(values.get('--dock-' + key), 10));
      return { x, y, w, h };
    },
  };
}

function shell(search = '?native=1') {
  const edit = Object.assign(element(), { open: false });
  const context = Object.assign(element(), { hidden: true });
  const env = {
    URLSearchParams, location: { search }, window: {}, activePop: null,
    document: {
      head: { append: style => { env.css = style.textContent } },
      createElement: element,
      getElementById: id => ({ edit, context })[id],
    },
  };
  vm.runInNewContext(source, env);
  return {
    env, edit, context,
    rect: (r, show = true) => ({ ...env.window.prismPageRect(r, show) }),
  };
}

function checkLayout(original, ...boxes) {
  for (const [i, a] of boxes.entries()) {
    assert.ok(a.w > 0 && a.h > 0);
    assert.ok(a.x >= original.x && a.y >= original.y);
    assert.ok(a.x + a.w <= original.x + original.w && a.y + a.h <= original.y + original.h);
    for (const b of boxes.slice(i + 1)) {
      assert.ok(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y);
    }
  }
}

test('standalone prototype is unaffected', () => {
  const { env } = shell('');
  assert.equal(env.css, undefined);
  assert.equal(env.window.prismPageRect, undefined);
});

test('native page resizes beside a panel, then stacks above it on narrow windows', () => {
  const { env, rect } = shell();
  const wide = rect(desktop), narrow = rect(phone);
  assert.deepEqual(wide, { x: 211, y: 96, w: 1060, h: 714 });
  const first = env.activePop = element();
  const page = rect(desktop);
  assert.equal(page.h, wide.h);
  assert.equal(rect(desktop).w, page.w);
  checkLayout(wide, page, first.bounds());
  const stacked = rect(phone);
  assert.equal(stacked.w, narrow.w);
  checkLayout(narrow, stacked, first.bounds());
  const second = env.activePop = element();
  assert.deepEqual(rect(desktop), page);
  assert.equal(first.bounds(), null);
  first.hidden = true;
  assert.deepEqual(rect(desktop, false), wide);
  assert.equal(second.bounds(), null);
  assert.deepEqual(rect(desktop), page);
  env.activePop = null;
  assert.deepEqual(rect(desktop), wide);
  assert.equal(second.bounds(), null);
});

test('context alone, inside a panel and inside a modal always stays out of the web view', () => {
  for (const r of [desktop, phone]) {
    const { env, edit, context, rect } = shell();
    const full = rect(r);
    context.hidden = false;
    checkLayout(full, rect(r), context.bounds());
    const pop = env.activePop = element();
    checkLayout(full, rect(r), context.bounds(), pop.bounds());
    context.hidden = true;
    checkLayout(full, rect(r), pop.bounds());
    assert.equal(context.bounds(), null);
    env.activePop = null;
    edit.open = true;
    const editing = rect(r);
    assert.equal(pop.bounds(), null);
    checkLayout(full, editing, edit.bounds());
    context.hidden = false;
    assert.deepEqual(rect(r), editing);
    checkLayout(full, editing, edit.bounds(), context.bounds());
    assert.equal(edit.open, true);
    context.hidden = true;
    edit.open = false;
    assert.deepEqual(rect(r), full);
    assert.equal(context.bounds(), null);
    assert.equal(edit.bounds(), null);
  }
});
