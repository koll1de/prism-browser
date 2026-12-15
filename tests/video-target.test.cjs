'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const {listenForVideo} = require('../tools/chromium/app/video-target.cjs');

function fixture(through = false) {
  const listeners = {};
  class Element {
    constructor(name, parent, color = 'rgba(0, 0, 0, 0)') {
      this.name = name;
      this.parent = parent;
      this.style = {backgroundColor:color, opacity:'1', pointerEvents:'auto', backgroundImage:'none'};
    }
    matches(selector) { return selector.split(',').includes(this.name); }
    closest(selector) { return this.matches(selector) ? this : this.parent?.closest(selector); }
    contains(other) { return this === other || !!other?.parent && this.contains(other.parent); }
    getRootNode() { return document; }
  }
  class Video extends Element {
    getAttribute() { return this.currentSrc; }
    getBoundingClientRect() { return {left:0,top:0,right:240,bottom:120}; }
    getClientRects() { return [this.getBoundingClientRect()]; }
    checkVisibility() { return true; }
  }
  const container = new Element('main', null, 'rgb(0, 0, 0)');
  const video = Object.assign(new Video('video', container), {
    currentSrc:'https://example.test/clip.mp4', isConnected:true, controls:true, loop:false,
  });
  if (through) video.style.pointerEvents = 'none';
  const card = new Element('div', container);
  const target = new Element('span', card);
  const document = {
    elementsFromPoint:() => [target, card, ...(through ? [] : [video]), container],
    querySelectorAll:() => [video],
  };
  const context = {
    window:{addEventListener:(type,fn) => {listeners[type] = fn;}},
    document, Element, HTMLVideoElement:Video, performance, getComputedStyle:el => el.style,
  };
  vm.runInNewContext('(' + listenForVideo.toString() + ')(false)', context);
  async function hit() {
    let consumed = false;
    const event = {isTrusted:true, button:2, clientX:90, clientY:60, composedPath:() => [target,card,container],
      stopImmediatePropagation(){consumed = true;}};
    listeners.pointerup(event);
    const fallback = await context.__prismVideoTarget('take');
    listeners.contextmenu(event);
    const normal = await context.__prismVideoTarget('take');
    assert.equal(!!normal, consumed);
    assert.equal(!!fallback, consumed);
    return consumed;
  }
  return {hit,card,target};
}

for (const through of [false,true]) {
  const mode = through ? 'pointer-transparent' : 'regular';
  test('links and opaque cards over a ' + mode + ' video retain the site menu', async () => {
    const {hit,card} = fixture(through);
    card.name = 'a[href]';
    assert.equal(await hit(), false);
    card.name = '[role=link]';
    assert.equal(await hit(), false);
    card.name = 'div';
    for (const color of ['rgb(0, 0, 0)', 'rgba(255, 255, 255, 1)', 'color(srgb 0.1 0.5 0.5 / 0.99)']) {
      card.style.backgroundColor = color;
      assert.equal(await hit(), false);
    }
    card.style.backgroundColor = 'transparent';
    card.style.backgroundImage = 'url("https://example.test/card.png")';
    assert.equal(await hit(), false);
  });
  test('a ' + mode + ' video still accepts transparent surfaces and player controls', async () => {
    const {hit,card} = fixture(through);
    assert.equal(await hit(), true);
    card.style.backgroundColor = 'rgba(0, 0, 0, 0.4)';
    assert.equal(await hit(), true);
    card.style.backgroundColor = 'rgb(20, 20, 20)';
    card.name = 'button';
    assert.equal(await hit(), true);
  });
}
