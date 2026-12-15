'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');

// Exercise the expression compiled into Prism, not a second version of its logic.
const source = readFileSync(join(__dirname, '../crates/prism/src/tabs.rs'), 'utf8');
const expression = source.match(/const IDLE_EXPRESSION: &str = r#"([\s\S]*?)"#;/);
assert.ok(expression, 'Missing the native idle probe');
const probe = new vm.Script(expression[1], { filename: 'idle-page.js' });

function page() {
  const window = { length: 0, onbeforeunload: null, scrollX: 0, scrollY: 0 };
  window.top = window;
  return {
    window,
    navigator: { userActivation: { hasBeenActive: false }, mediaSession: { playbackState: 'none' } },
    document: {
      readyState: 'complete',
      visibilityState: 'hidden',
      hasFocus: () => false,
      contentType: 'text/html',
      designMode: 'off',
      pictureInPictureElement: null,
      fullscreenElement: null,
      querySelector: () => null,
    },
    getSelection: () => ({ isCollapsed: true }),
  };
}

function check(context) {
  return probe.runInNewContext(context, { timeout: 500, contextCodeGeneration: { strings: false, wasm: false } });
}

test('allows an untouched hidden reading page', () => {
  assert.equal(check(page()), true);
});

const ineligible = {
  'visible page': p => { p.document.visibilityState = 'visible'; },
  'loading page': p => { p.document.readyState = 'loading'; },
  'focused page': p => { p.document.hasFocus = () => true; },
  'child window': p => { p.window.top = {}; },
  'nested frame': p => { p.window.length = 1; },
  'PDF viewer': p => { p.document.contentType = 'application/pdf'; },
  'user interaction': p => { p.navigator.userActivation.hasBeenActive = true; },
  'missing user activation API': p => { delete p.navigator.userActivation; },
  'unsaved work warning': p => { p.window.onbeforeunload = () => {}; },
  'editable document': p => { p.document.designMode = 'on'; },
  'picture-in-picture': p => { p.document.pictureInPictureElement = {}; },
  'fullscreen activity': p => { p.document.fullscreenElement = {}; },
  'playing audio': p => { p.navigator.mediaSession.playbackState = 'playing'; },
  'paused playback': p => { p.navigator.mediaSession.playbackState = 'paused'; },
  'unknown playback state': p => { delete p.navigator.mediaSession; },
  'vertical reading position': p => { p.window.scrollY = 90; },
  'horizontal reading position': p => { p.window.scrollX = 12; },
  'selected text': p => { p.getSelection = () => ({ isCollapsed: false }); },
  'failed selection API': p => { p.getSelection = () => null; },
  'failed DOM query': p => { p.document.querySelector = () => { throw Error('unavailable'); }; },
};

for (const [label, change] of Object.entries(ineligible)) {
  test('keeps tab with ' + label, () => {
    const context = page();
    change(context);
    assert.equal(check(context), false);
  });
}

// The test double reports a match only when the probe actually checks the
// selector. Exposing element contents is an error even if the answer is false.
for (const tag of [
  'form', 'input', 'textarea', 'select', '[contenteditable]', '[role="textbox"]',
  '[role="application"]', 'video', 'audio', 'iframe', 'frame', 'fencedframe',
  'embed', 'object', 'canvas', 'dialog', '[onbeforeunload]', '[onload]', '[onerror]', 'script',
]) {
  test('protects ' + tag + ' without reading its contents', () => {
    const context = page();
    let inspected = false;
    context.document.querySelector = selector => {
      const match = selector.split(',').some(s => s === tag || s.startsWith(tag + ':not('));
      return match ? new Proxy({}, { get() { inspected = true; } }) : null;
    };
    assert.equal(check(context), false);
    assert.equal(inspected, false);
  });
}
