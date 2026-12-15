'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { installDownloads } = require('../tools/chromium/app/downloads.cjs');

const pathFor = id => 'C:\\Users\\Tester\\Downloads\\.prism-' + id.toString(16).padStart(16, '0') + '\\incoming.prism-part';

function setup(benchmark = null, reject = '') {
  const session = new EventEmitter();
  const messages = [], events = [];
  const page = { id: 8, mainFrame: {}, selected:true, generation:7 };
  const host = { benchmark, session, online: () => true,
    send(msg) { messages.push(msg); return msg.cmd !== reject; },
    emit(msg) { events.push(msg); },
    getSource(id) { return id === 8 && page.selected ?
      { tab: 1, url: 'https://example.test/', generation:page.generation } : undefined; }
  };
  const manager = installDownloads(host);
  const commands = cmd => messages.filter(m => m.cmd === cmd);
  const reserve = (id, path = pathFor(id)) => manager.reserved({ id, path });
  function attempt(overrides = {}, contents = page, frame = page.mainFrame) {
    const event = { preventDefault() { this.denied = true; } };
    const item = Object.assign(new EventEmitter(), {
      getURL: () => 'https://example.test/test',
      getFilename: () => 'video.mp4',
      getTotalBytes: () => 100,
      getReceivedBytes: () => 42,
      cancel() { this.cancelled = true; this.emit('done', {}, 'cancelled'); },
      setSavePath(path) { this.path = path; },
      getSavePath() { return this.path; }
    }, overrides);
    session.emit('will-download', event, item, contents, frame);
    return { event, item };
  }
  return { manager, commands, reserve, events, attempt, page };
}

test('ordinary downloads require a synchronous, one-use Rust reservation and scan by id', () => {
  const { commands, reserve, events, attempt } = setup();
  assert.deepEqual(commands('reserve').map(m => m.id), [1, 2]);
  assert.ok(attempt().event.denied);
  reserve(2);
  reserve(2, pathFor(7));
  const { event, item } = attempt({ getFilename: () => '..\\hidden\u202e.mp4' });
  assert.equal(event.denied, undefined);
  assert.equal(item.path, pathFor(2));
  assert.deepEqual(commands('download_start'), [{ cmd: 'download_start', id: 2, name: '.._hidden_.mp4' }]);
  assert.ok(attempt().event.denied);
  item.emit('updated', {}, 'progressing');
  item.emit('updated', {}, 'progressing');
  assert.deepEqual(events, [{ evt: 'download', id: 2, name: '.._hidden_.mp4', state: 'downloading', percent: 42 }]);
  item.emit('done', {}, 'completed');
  item.emit('done', {}, 'completed');
  assert.deepEqual(commands('download_done'), [{ cmd: 'download_done', id: 2, ok: true }]);
  assert.equal(commands('reserve').length, 3);
  assert.ok(!events.some(m => m.state === 'clean'));
});

test('missing, forged or unusable paths never open a default save dialog', () => {
  for (const bad of [null, 'C:\\Downloads\\test.exe', '..\\test', pathFor(1).replace('Tester', '..')]) {
    const { commands, reserve, attempt } = setup();
    reserve(1, bad);
    reserve(1);
    reserve(99);
    assert.equal(commands('reserve').length, 2);
    assert.ok(attempt().event.denied);
    assert.equal(commands('download_start').length, 0);
  }
  const { commands, reserve, attempt } = setup();
  reserve(1);
  assert.ok(attempt({ setSavePath() { throw new Error('IO failure'); } }).event.denied);
  assert.equal(commands('download_done')[0].ok, false);
});

test('only known main frames can request a supported download and the pool limits concurrency', () => {
  const { reserve, commands, attempt } = setup();
  reserve(1);
  reserve(2);
  assert.ok(attempt({}, { id: 12 }, null).event.denied);
  assert.ok(attempt({}, null, null).event.denied);
  assert.ok(attempt({}, undefined, {}).event.denied);
  assert.ok(attempt({ getURL: () => 'file:///local' }).event.denied);
  assert.equal(attempt().item.path, pathFor(1));
  assert.equal(attempt().item.path, pathFor(2));
  assert.ok(attempt().event.denied);
  assert.equal(commands('reserve').length, 2);
});

test('a failed private channel cancels before Chromium can choose a destination', () => {
  const { reserve, commands, attempt } = setup(null, 'download_start');
  reserve(1);
  assert.ok(attempt().event.denied);
  assert.deepEqual(commands('download_done'), [{ cmd: 'download_done', id: 1, ok: false }]);
  const unavailable = setup(null, 'reserve');
  unavailable.reserve(1);
  assert.ok(unavailable.attempt().event.denied);
  assert.equal(unavailable.commands('download_start').length, 0);
});

test('interruptions, cancellation and redirected final paths never report success', () => {
  const { reserve, commands, attempt } = setup();
  reserve(1);
  reserve(2);
  const a = attempt().item, b = attempt().item;
  a.emit('updated', {}, 'interrupted');
  assert.ok(a.cancelled);
  b.path = 'C:\\other';
  b.emit('done', {}, 'completed');
  assert.deepEqual(commands('download_done').map(m => m.ok), [false, false]);
});

test('pause cancels running transfers, discards late reservations and resumes with new ids', () => {
  const { manager, commands, reserve, attempt } = setup();
  reserve(1);
  const item = attempt().item;
  manager.setOnline(false);
  assert.ok(item.cancelled);
  item.emit('done', {}, 'completed');
  assert.deepEqual(commands('download_done').map(m => [m.id, m.ok]), [[1, false], [2, false]]);
  reserve(2);
  assert.ok(attempt().event.denied);
  manager.setOnline(true);
  reserve(3);
  assert.equal(attempt().item.path, pathFor(3));
  manager.close();
  manager.setOnline(true);
  assert.ok(attempt().event.denied);
  assert.equal(commands('reserve').length, 4);
});

test('benchmark mode never creates download folders and refuses every download', () => {
  const { manager, commands, attempt } = setup('http://127.0.0.1:1234/prism-benchmark');
  manager.setOnline(true);
  assert.ok(attempt().event.denied);
  assert.equal(commands('reserve').length, 0);
});

test('repeated small downloads are rate limited even when they finish immediately', () => {
  const { reserve, commands, attempt } = setup();
  for (let id = 1; id <= 8; id++) {
    reserve(id);
    const { event, item } = attempt();
    assert.ok(!event.denied);
    item.emit('done', {}, 'completed');
  }
  reserve(9);
  assert.ok(attempt().event.denied);
  assert.equal(commands('download_start').length, 8);
});

const chosen='D:\\Media\\Movie.mp4', video='https://example.test/clip.mp4';
const selectedPath=pathFor(3).replace('C:\\Users\\Tester\\Downloads','D:\\Media');

test('only the requested video uses the new directory, once, and still completes by Rust ID', async () => {
  const {manager,commands,reserve,attempt,page}=setup();
  reserve(1);
  const ready=manager.saveAs({contents:page,frame:page.mainFrame,file:chosen,url:video,
    current:()=>true,start:async()=>true});
  assert.deepEqual(commands('reserve_video'),[{cmd:'reserve_video',id:3,directory:'D:\\Media'}]);
  reserve(3,selectedPath);
  const other=attempt().item;
  assert.equal(other.path,pathFor(1));
  const {item}=attempt({getURL:()=>'https://cdn.example/video',getURLChain:()=>[video],
    getFilename:()=>'wrong.exe',getMimeType:()=>'video/mp4'});
  assert.equal(await ready,true);
  assert.equal(item.path,selectedPath);
  assert.deepEqual(commands('download_start').at(-1),{cmd:'download_start',id:3,name:'Movie.mp4'});
  item.emit('done',{},'completed');other.emit('done',{},'completed');
  assert.ok(commands('download_done').some(m=>m.id===3&&m.ok));
  assert.ok(attempt({getURL:()=>video}).event.denied);
  manager.close();
});

test('a frame reservation can only accept an image from the matching child', async () => {
  const {manager,reserve,attempt,page}=setup();
  const child={};
  const ready=manager.saveAs({contents:page,frame:child,file:'D:\\Media\\Still.png',url:null,
    current:()=>true,start:async()=>true});
  reserve(3,selectedPath);
  const image={getURL:()=>'blob:https://example.test/abcdefgh',getFilename:()=>'videoframe_25.png',
    getMimeType:()=>'image/png'};
  assert.ok(attempt(image,page,{}).event.denied);
  const {item}=attempt(image,page,child);
  assert.equal(await ready,true);
  assert.equal(item.path,selectedPath);
  item.emit('done',{},'completed');
  manager.close();
});

test('cancel stale, mismatched and paused saves without a fallback download', async () => {
  for (const reason of ['wrong folder','pause','navigation','html','start failed']) {
    const {manager,reserve,attempt,commands,page}=setup();
    reserve(1);
    let active=true;
    const ready=manager.saveAs({contents:page,frame:page.mainFrame,file:chosen,url:video,
      current:()=>active,start:async()=>reason!=='start failed'});
    if (reason==='pause') manager.setOnline(false);
    if (reason==='navigation') active=false;
    reserve(3,reason==='wrong folder'?pathFor(3):selectedPath);
    if (reason==='html') assert.ok(attempt({getURL:()=>video,getMimeType:()=>'text/html'}).event.denied);
    assert.equal(await ready,false);
    assert.equal(commands('download_start').length,0);
    assert.equal(commands('download_done').filter(x=>x.id===3&&!x.ok).length,1);
    manager.close();
  }
});

test('only the confirmed URL can start after a tab switch, with the original scan reservation',async()=>{
  const {manager,commands,reserve,attempt,page}=setup();
  reserve(1);
  const ready=manager.saveAs({contents:page,frame:page.mainFrame,file:chosen,url:video,
    current:()=>true,start:async()=>true});
  page.selected=false;
  reserve(3,selectedPath);
  assert.ok(attempt().event.denied);
  const {item}=attempt({getURL:()=>video,getMimeType:()=>'video/mp4'});
  assert.equal(await ready,true);
  assert.equal(item.path,selectedPath);
  item.emit('done',{},'completed');
  assert.deepEqual(commands('download_done'),[{cmd:'download_done',id:3,ok:true}]);
  assert.ok(attempt({getURL:()=>video}).event.denied);
  assert.equal(await manager.saveAs({contents:page,frame:page.mainFrame,file:chosen,url:video,
    current:()=>true,start:async()=>true}),false);
  manager.close();
});

test('navigation and destruction before response cannot inherit a pending confirmation',async()=>{
  for(const invalidate of [p=>p.generation++,p=>p.isDestroyed=()=>true,p=>{p.selected=false;p.valid=false;}]){
    const {manager,commands,reserve,attempt,page}=setup();
    reserve(1);
    const ready=manager.saveAs({contents:page,frame:page.mainFrame,file:chosen,url:video,
      current:()=>page.valid!==false,start:async()=>true});
    reserve(3,selectedPath);
    invalidate(page);
    assert.ok(attempt({getURL:()=>video,getMimeType:()=>'video/mp4'}).event.denied);
    assert.equal(await ready,false);
    assert.equal(commands('download_start').length,0);
    manager.close();
  }
});

test('late responses never consume a default slot after an expired video or frame save',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for(const image of [false,true]) {
    const {manager,commands,reserve,attempt,page}=setup();
    reserve(1);
    let message;
    const ready=manager.saveAs({contents:page,frame:page.mainFrame,file:image?'D:\\Media\\Still.png':chosen,
      url:image?null:video,current:()=>true,start:()=>true,onError:m=>{message=m;}});
    reserve(3,selectedPath);
    t.mock.timers.tick(15001);
    assert.equal(await ready,false);
    assert.match(message,/timed out/);
    const late=image ? {getURL:()=>'blob:https://example.test/123',getFilename:()=>'videoframe_234.png',
      getMimeType:()=>'image/png'} : {getURL:()=>'https://cdn.example/video',getURLChain:()=>[video],
      getMimeType:()=>'video/mp4'};
    assert.ok(attempt(late).event.denied);
    assert.deepEqual(commands('download_done'),[{cmd:'download_done',id:3,ok:false}]);
    assert.equal(commands('download_start').length,0);
    assert.equal(attempt().item.path,pathFor(1));
    manager.close();
  }
});

test('extensionless URLs use the response format, conflicting suffixes and unknown bytes fail closed',async()=>{
  for (const [mime,stem,expected] of [
    ['video/webm','Clip','Clip.webm'],['VIDEO/MP4; codecs="avc1"','Take','Take.mp4'],
    ['video/quicktime','Scene','Scene.mov'],['video/ogg','Scene.ogg','Scene.ogg'],
    ['video/webm','Clip.mp4',null],['application/octet-stream','Clip',null],['text/html','Clip',null],
  ]) {
    const {manager,commands,reserve,attempt,page}=setup();
    const url='https://example.test/media?token=short';
    const ready=manager.saveAs({contents:page,frame:page.mainFrame,file:'D:\\Media\\'+stem,
      url,current:()=>true,start:()=>true});
    reserve(3,selectedPath);
    const {item,event}=attempt({getURL:()=>url,getMimeType:()=>mime,getFilename:()=>'wrong.mp4'});
    assert.equal(await ready,!!expected);
    assert.equal(!!event.denied,!expected);
    if (expected) {
      assert.deepEqual(commands('download_start'),[{cmd:'download_start',id:3,name:expected}]);
      assert.equal(item.path,selectedPath);
      item.emit('done',{},'completed');
    } else assert.equal(commands('download_start').length,0);
    manager.close();
  }
});
