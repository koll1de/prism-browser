'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const vm = require('node:vm');
const { installDownloads } = require('../tools/chromium/app/downloads.cjs');
const { videoItems, capabilities, clock } = require('../tools/chromium/app/video-menu.cjs');
const { pageMenuItems, pickColor } = require('../tools/chromium/app/page-menu.cjs');
const { listenForVideo } = require('../tools/chromium/app/video-target.cjs');
const { command } = require('../tools/chromium/app/policy.cjs');

const stage = (dir, id) => dir + '\\.prism-' + id.toString(16).padStart(16, '0') + '\\incoming.prism-part';

test('a picked folder takes the next download, and Downloads comes back on reset', () => {
  const session = new EventEmitter(), messages = [];
  const page = {id:8, mainFrame:{}};
  const d = installDownloads({session, online:() => true, emit() {}, send(msg) { messages.push(msg); return true; },
    getSource:id => id === 8 ? {tab:1, url:'https://example.test/', generation:1} : undefined});
  const project = 'D:\\Projects\\Trailer';
  d.reserved({id:1, path:stage('C:\\Users\\T\\Downloads', 1)});
  assert.equal(d.setFolder(project), project);
  // The unused Downloads reservation is released, new ones point at the folder.
  assert.deepEqual(messages.filter(m => m.cmd === 'download_done'), [{cmd:'download_done', id:1, ok:false}]);
  const asked = messages.filter(m => m.cmd === 'reserve_video');
  assert.deepEqual(asked.map(m => m.directory), [project, project]);
  // A late reservation for the old folder is not used.
  d.reserved({id:asked[0].id, path:stage('C:\\Users\\T\\Downloads', asked[0].id)});
  d.reserved({id:asked[1].id, path:stage(project, asked[1].id)});
  const item = Object.assign(new EventEmitter(), {getURL:() => 'https://example.test/a.zip', getFilename:() => 'a.zip',
    getTotalBytes:() => 1, getReceivedBytes:() => 0, setSavePath(p) { this.path = p; }, getSavePath() { return this.path; }});
  const event = {preventDefault() { this.denied = true; }};
  session.emit('will-download', event, item, page, page.mainFrame);
  assert.equal(event.denied, undefined);
  assert.equal(item.path, stage(project, asked[1].id));
  assert.equal(d.folder(), project);
  assert.equal(d.setFolder('relative\\path'), null);
  assert.equal(d.folder(), null);
  assert.equal(messages.at(-1).cmd, 'reserve');
});

test('the video menu offers frame steps and a loop section with readable times', () => {
  assert.deepEqual([0, 75.44, 3725.06, 9.96, 59.99].map(clock), ['0:00.0', '1:15.4', '1:02:05.1', '0:10.0', '1:00.0']);
  const base = {loop:false, controls:false, frame:true, step:true, time:12.34, section:null};
  const labels = state => videoItems(state, capabilities(state, {mediaType:'video', mediaFlags:{}}, false), false, () => {})
    .filter(i => i.label).map(i => i.label);
  const plain = labels(base);
  for (const label of ['Previous frame', 'Next frame', 'Loop from 0:12.3']) assert.ok(plain.includes(label), label);
  assert.ok(!plain.some(l => l.startsWith('Loop until') || l.startsWith('Clear loop')));
  const started = labels({...base, section:{start:5, end:null}});
  assert.ok(started.includes('Loop until 0:12.3'));
  assert.ok(started.includes('Clear loop 0:05.0 to end'));
  assert.ok(labels({...base, section:{start:5, end:9}}).includes('Clear loop 0:05.0 to 0:09.0'));
  // Live streams and players without a timeline get no frame tools.
  assert.ok(!labels({...base, step:false}).includes('Next frame'));
  assert.ok(!labels({...base, live:true}).includes('Next frame'));
});

function page() {
  // A tiny DOM: one playing video, enough for the in-page helper.
  const listeners = {};
  const video = Object.assign(new EventEmitter(), {currentTime:10, duration:60, paused:false, ended:false,
    readyState:4, videoWidth:1920, loop:false, controls:false, currentSrc:'https://cdn.example/v.mp4',
    isConnected:true, getAttribute:() => 'https://cdn.example/v.mp4', srcObject:null,
    getClientRects:() => [{}], getRootNode:() => doc, pause() { this.paused = true; },
    addEventListener(type, fn) { this.on(type, fn); }, callbacks:[],
    requestVideoFrameCallback(fn) { this.callbacks.push(fn); }});
  const doc = {pictureInPictureElement:null};
  class HTMLVideoElement {}
  Object.setPrototypeOf(video, Object.assign(Object.create(HTMLVideoElement.prototype), EventEmitter.prototype));
  const context = {window:{addEventListener(type, fn) { listeners[type] = fn; }}, document:doc,
    performance:{now:() => 0}, HTMLVideoElement, Element:class {}, getComputedStyle:() => ({})};
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext('(' + listenForVideo + ')(false)', context);
  listeners.contextmenu({isTrusted:true, button:2, clientX:1, clientY:1, composedPath:() => [video],
    stopImmediatePropagation() {}});
  return {video, act:(name, id) => context.__prismVideoTarget(name, id)};
}

test('frame steps pause the video and move by the measured frame length', async () => {
  const {video, act} = page();
  const state = await act('take');
  assert.equal(state.step, true);
  assert.equal(state.time, 10);
  // Twelve painted frames at 25 fps.
  for (let i = 0; i < 12; i++) video.callbacks.shift()(0, {mediaTime:10 + i * 0.04});
  await act('frameNext', state.id);
  assert.equal(video.paused, true);
  assert.ok(Math.abs(video.currentTime - (10 + 0.04)) < 1e-9);
  await act('frameBack', state.id);
  await act('frameBack', state.id);
  assert.ok(Math.abs(video.currentTime - (10 - 0.04)) < 1e-9);
});

test('a loop section jumps back to its start', async () => {
  const {video, act} = page();
  const {id} = await act('take');
  video.currentTime = 5;
  await act('loopStart', id);
  video.currentTime = 8;
  await act('loopEnd', id);
  video.paused = false;
  video.currentTime = 8.2;
  video.emit('timeupdate');
  assert.equal(video.currentTime, 5);
  video.currentTime = 6;
  video.emit('timeupdate');
  assert.equal(video.currentTime, 6);
  await act('loopClear', id);
  video.currentTime = 9;
  video.emit('timeupdate');
  assert.equal(video.currentTime, 9);
});

test('the page menu picks a colour and copies it', async () => {
  const copied = [], notes = [];
  const run = result => ({executeJavaScriptInIsolatedWorld:async (world, scripts, gesture) => {
    assert.equal(gesture, true);
    assert.match(scripts[0].code, /EyeDropper/);
    return result;
  }});
  assert.equal(await pickColor(run('#A1B2C3')), '#a1b2c3');
  assert.equal(await pickColor(run('')), '');
  assert.equal(await pickColor(run(null)), null);
  assert.equal(await pickColor(run('red; alert(1)')), '');
  const items = pageMenuItems({params:{}, canBack:false, canForward:false, openTab() {}, navigate() {},
    wc:run('#00ff00'), clipboard:{writeText:t => copied.push(t)}, search:() => null, notify:m => notes.push(m)});
  items.find(i => i.label === 'Pick a colour').click();
  await new Promise(setImmediate);
  assert.deepEqual(copied, ['#00ff00']);
  assert.deepEqual(notes, ['#00ff00 copied']);
  // Without a way to tell the user, the item is not offered.
  const quiet = pageMenuItems({params:{}, canBack:false, canForward:false, openTab() {}, navigate() {},
    wc:run(''), clipboard:{writeText() {}}, search:() => null});
  assert.ok(!quiet.some(i => i.label === 'Pick a colour'));
});

test('the folder command takes only pick or reset', () => {
  assert.deepEqual(command({cmd:'download_folder', action:'pick', path:'C:\\x'}), {cmd:'download_folder', action:'pick'});
  assert.deepEqual(command({cmd:'download_folder', action:'reset'}), {cmd:'download_folder', action:'reset'});
  assert.equal(command({cmd:'download_folder', action:'set'}), null);
});
