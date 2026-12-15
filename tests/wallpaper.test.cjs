'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const html = fs.readFileSync(require.resolve('../ui/prism.html'), 'utf8');
const start = html.indexOf('const wallpaper = (() => {');
const end = html.indexOf('function drawSettings()', start);
assert.ok(start > 0 && end > start);
const script = new vm.Script(html.slice(start, end) + '\nwallpaper', { filename: 'prism.html' });
const png = new Blob([Uint8Array.of(137,80,78,71,13,10,26,10)]);
const jpeg = new Blob([Uint8Array.of(255,216,255)]);
const webp = new Blob(['RIFF1234WEBP']);
const mp4 = new Blob(['1234ftypisom']);
const webm = new Blob([Uint8Array.of(0x1a,0x45,0xdf,0xa3)]);

function setup(store = {}, motion = true) {
  const elements = new Map(), draws = [], videos = [], urls = new Set();
  function $(id) {
    if (!elements.has(id)) {
      const flags = new Set();
      elements.set(id, {
        style: {}, dataset: {}, flags, clicks: 0,
        click() { this.clicks++; },
        append(video) { this.clip = video; },
        querySelector: child => $(id + ' ' + child),
        toggleAttribute(key, value) { this[key] = value; },
        hasAttribute(key) { return !!this[key]; },
        classList: {
          toggle: (k, on) => on ? flags.add(k) : flags.delete(k),
          add: k => flags.add(k), remove: k => flags.delete(k)
        }
      });
    }
    return elements.get(id);
  }
  // Mock only the local I/O boundary. No network APIs are available in the context.
  const prefs = { wall: store.wall || 'black' };
  const ctx = {
    $, prefs, activePop: null, Blob,
    movingAllowed: () => motion, drawSettings() {},
    saveLocal(k, v) { assert.equal(k, 'settings'); store.wall = v.wall; },
    setTimeout(cb) { ctx.finish = cb; }, clearTimeout() { ctx.finish = null; },
    createImageBitmap: async () => ({width: 8000, height: 4000, close() { ctx.closed = true; }}),
    URL:{
      createObjectURL(blob) { const url='blob:local/'+videos.length;urls.add(url);return url; },
      revokeObjectURL(url) { urls.delete(url); }
    },
    document: { createElement: tag => {
      if (tag==='video') {
        const clip={
          paused:true, videoWidth:store.width??1920, videoHeight:1080,duration:12,
          play() { this.paused=false;return Promise.resolve(); },
          pause() { this.paused=true; }, requestVideoFrameCallback() {},
          removeAttribute(k) { delete this[k]; }, load() {},remove(){this.removed=true;}
        };
        videos.push(clip);
        queueMicrotask(()=>{clip.onloadedmetadata?.();clip.onloadeddata?.();});
        return clip;
      }
      return {
      getContext: () => ({ drawImage: (_, x, y, w, h) => draws.push([w, h]) }),
      toBlob(cb, type) { cb(new Blob(['converted'], {type})); }
      };
    } },
    FileReader: class {
      readAsDataURL(blob) { this.result = 'data:' + blob.type + ';base64,YWJj'; this.onload(); }
    },
    indexedDB: { open() {
      const req = { result: { close() {}, transaction() {
        const tx = { objectStore() { return {
          put(blob,key) { store[key==='home'?'blob':key] = blob; return {}; },
          get(key) { return { result: store[key==='home'?'blob':key] }; },
          delete(key) { delete store[key==='home'?'blob':key]; return {}; }
        }; } };
        queueMicrotask(() => tx.oncomplete());
        return tx;
      } } };
      queueMicrotask(() => store.fail ? req.onerror() : req.onsuccess());
      return req;
    } }
  };
  const wall = script.runInNewContext(ctx);
  async function choose(source,selector='#wallFile') {
    const file = $(selector);
    file.files = [source];
    file.onchange();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(file.value, '');
    assert.equal($('#removeWall').disabled, false);
  }
  return { wall, choose, $, store, prefs, ctx, draws, videos, urls, movie:source=>choose(source,'#wallVideo') };
}

test('older Home settings gain safe opacity defaults while zero remains transparent', () => {
  const source = html.slice(html.indexOf('const defaults='),html.indexOf('let books=getLocal('));
  const read = values => vm.runInNewContext(source + '\n[prefs.frameOpacity,prefs.buttonOpacity,prefs.wall].join(",")', {
    localStorage: {getItem: () => JSON.stringify({wallVersion:3,wall:'custom',...values})},
  });
  assert.equal(read({}), '52,38,custom');
  assert.equal(read({frameOpacity:0,buttonOpacity:0}), '0,0,custom');
  assert.equal(read({frameOpacity:24,buttonOpacity:95}), '24,95,custom');
  assert.equal(read({frameOpacity:-1,buttonOpacity:101}), '0,100,custom');
  assert.equal(read({frameOpacity:null,buttonOpacity:'bad'}), '52,38,custom');
});

test('Home offers Black, Graphite and separate local image and video slots', () => {
  const panel = html.slice(html.indexOf('id="wallpapers"'), html.indexOf('id="wallFile"'));
  assert.deepEqual([...panel.matchAll(/data-wall="([^"]+)"/g)].map(m => m[1]), ['black', 'plain', 'custom','video']);
  const { wall, $, prefs } = setup();
  wall.select('custom');
  assert.equal($('#wallFile').clicks, 1);
  wall.select('video');
  assert.equal($('#wallVideo').clicks, 1);
  assert.equal(prefs.wall, 'black');
});

test('importing a still stores a scaled copy, restores it after restart and removes it on request', async () => {
  const h = setup();
  await h.choose(png);
  assert.equal(h.ctx.closed, true);
  assert.deepEqual(h.draws, [[4096, 2048]]);
  assert.equal(h.store.blob.type, 'image/webp');
  assert.equal(h.store.wall, 'custom');
  const again = setup(h.store);
  await again.wall.restore();
  assert.match(again.$('#wallCurrent').style.backgroundImage, /data:image\/webp/);
  assert.equal(again.$('#win').dataset.wall, 'custom');
  assert.equal(again.$('#home').dataset.wall, 'custom');
  assert.equal(again.$('#wallActions').hidden, false);
  again.wall.select('plain');
  assert.match(again.$('#wallCurrent').style.backgroundImage, /gradient/);
  again.wall.select('custom');
  assert.equal(again.$('#wallFile').clicks, 0);
  await again.$('#removeWall').onclick();
  assert.equal(h.store.blob, undefined);
  assert.equal(h.store.wall, 'black');
  assert.equal(again.$('#wallCurrent').style.backgroundImage, 'none');
  assert.equal(again.$('#wallActions').hidden, true);
});

test('cancellation, unsupported files and storage errors keep the previous wallpaper', async () => {
  const h = setup();
  await h.choose(jpeg);
  const saved = h.store.blob;
  assert.ok(saved);
  await h.choose(undefined);
  for (const bad of [new Blob(['<svg/>'], {type:'image/png'}), {size: 21*1024*1024}]) {
    await h.choose(bad);
    assert.equal(h.$('#wallNote')['data-error'], true);
    assert.equal(h.store.blob, saved);
  }
  assert.equal(h.draws.length, 1);
  h.store.fail = true;
  await h.choose(webp);
  assert.equal(h.draws.length, 2);
  assert.equal(h.store.blob, saved);
  assert.equal(h.prefs.wall, 'custom');
  assert.match(h.$('#wallNote').textContent, /unchanged/);
});

test('MP4 and WebM loop silently on Home, freeze on websites and do not replace the photo',async()=>{
  const h=setup();
  await h.choose(jpeg);
  const still=h.store.blob;
  for (const [file,mime] of [[mp4,'video/mp4'],[webm,'video/webm']]) {
    await h.movie(file);
    assert.equal(h.store.wall,'video');
    assert.equal(h.store.blob,still);
    assert.equal(h.store.video.blob.type,mime);
    assert.equal(h.store.video.poster.type,'image/webp');
    const clip=h.$('#wallCurrent').clip;
    assert.ok(clip.loop && clip.muted && clip.playsInline && clip.disablePictureInPicture);
    assert.equal(clip.paused,false);
    assert.equal(h.urls.size,1);
    // Navigating to a search or a website replaces Home with a native view.
    clip.currentTime=5.75;
    h.ctx.$=selector=>selector==='#home'?null:h.$(selector);
    h.wall.syncVideo();
    assert.equal(clip.paused,true);
    assert.equal(h.$('#wallCurrent').clip,clip);
    assert.equal(h.urls.size,1);
    h.$('#win').inert=true;
    h.wall.syncVideo();
    assert.equal(clip.paused,true);
    h.$('#win').inert=false;
    h.wall.syncVideo();
    assert.equal(clip.paused,true);
    h.ctx.$=h.$;
    h.wall.syncVideo();
    assert.equal(h.$('#wallCurrent').clip,clip);
    assert.equal(clip.currentTime,5.75);
    assert.equal(clip.paused,false);
    h.$('#win').hidden=true;
    h.wall.syncVideo();
    assert.equal(clip.paused,true);
    h.$('#win').hidden=false;
    h.ctx.document.hidden=true;
    h.wall.syncVideo();
    assert.equal(clip.paused,true);
    h.ctx.document.hidden=false;
    h.wall.syncVideo();
    assert.equal(clip.paused,false);
    h.wall.select('plain');
    assert.ok(clip.removed && clip.paused);
    assert.equal(h.urls.size,0);
    h.wall.select('video');
  }
  const again=setup(h.store,false);
  await again.wall.restore();
  assert.equal(again.prefs.wall,'video');
  assert.equal(again.videos.length,0);
  assert.match(again.$('#wallCurrent').style.backgroundImage,/data:image\/webp/);
  await again.$('#removeWall').onclick();
  assert.equal(again.store.video,undefined);
  assert.equal(again.store.blob,still);
  assert.equal(again.store.wall,'black');
  again.wall.select('custom');
  assert.equal(again.prefs.wall,'custom');
});

test('a restored website uses the saved poster until the first visit to Home',async()=>{
  const saved=setup();
  await saved.choose(png);
  await saved.movie(mp4);
  const h=setup(saved.store);
  h.ctx.$=selector=>selector==='#home'?null:h.$(selector);
  await h.wall.restore();
  assert.equal(h.videos.length,0);
  assert.equal(h.urls.size,0);
  assert.equal(h.$('#win').dataset.wall,'video');
  assert.match(h.$('#wallCurrent').style.backgroundImage,/data:image\/webp/);
  h.ctx.$=h.$;
  h.wall.syncVideo();
  const clip=h.$('#wallCurrent').clip;
  assert.ok(clip && clip.muted && !clip.paused);
  h.wall.select('custom');
  assert.ok(clip.removed && clip.paused);
  assert.equal(h.$('#win').dataset.wall,'custom');
  assert.match(h.$('#wallCurrent').style.backgroundImage,/data:image\/webp/);
  h.wall.select('plain');
  assert.match(h.$('#wallCurrent').style.backgroundImage,/gradient/);
});

test('a failed video import releases decoder URLs and keeps the previous wallpaper',async()=>{
  const h=setup();
  await h.movie(webm);
  const saved=h.store.video;
  h.store.width=8000;
  for (const bad of [mp4,new Blob(['<video>'],{type:'video/webm'}),{size:251*1024*1024},new Blob()]) {
    await h.movie(bad);
    assert.ok(h.$('#wallNote')['data-error']);
    assert.equal(h.urls.size,1);
    assert.equal(h.store.video,saved);
    assert.equal(h.$('#wallCurrent').clip.paused,false);
  }
  h.store.fail=true;
  h.store.width=1920;
  await h.movie(mp4);
  assert.equal(h.urls.size,1);
  assert.equal(h.store.video,saved);
  assert.match(h.$('#wallNote').textContent,/unchanged/);
});

test('wallpaper glass transition is temporary and respects reduced motion', () => {
  for (const motion of [true, false]) {
    const h = setup({}, motion);
    h.wall.select('plain');
    h.wall.select('black');
    assert.equal(h.$('#homeWall').flags.has('shifting'), motion);
    if (motion) {
      assert.match(h.$('#wallPrevious').style.backgroundImage, /gradient/);
      h.ctx.finish();
    }
    assert.equal(h.$('#wallPrevious').style.backgroundImage, '');
    assert.equal(h.$('#homeWall').flags.size, 0);
  }
});

test('a late read preserves a newly selected preset and missing images fall back to black', async () => {
  const h = setup({wall: 'custom', blob: new Blob(['image'], {type:'image/webp'})});
  const restored = h.wall.restore();
  h.wall.select('plain');
  await restored;
  assert.equal(h.prefs.wall, 'plain');
  assert.match(h.$('#wallCurrent').style.backgroundImage, /gradient/);
  for (const fail of [true, false]) {
    const missing = setup({wall:'custom', fail});
    await missing.wall.restore();
    assert.equal(missing.prefs.wall, 'black');
    assert.equal(missing.$('#win').dataset.wall, 'black');
  }
});
