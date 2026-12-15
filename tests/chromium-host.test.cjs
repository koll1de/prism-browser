'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const {EventEmitter} = require('node:events');
const {createHash} = require('node:crypto');
const path = require('node:path');
const vm = require('node:vm');
const {protectShell, extractProbe} = require('../tools/chromium/prepare.cjs');
const {webURL, command, testProfile, SHELL} = require('../tools/chromium/app/policy.cjs');
const {shellResources} = require('../tools/chromium/app/shell.cjs');
const {createViews} = require('../tools/chromium/app/views.cjs');
const read = file => fs.readFileSync(path.join(__dirname, '..', file),'utf8');

test('packaged shell permits only its own scripts, including on Windows line endings', () => {
  const sources = ['memory','dock','media','bridge'].map(name =>
    '<script>\r\n'+read('ui/'+name+'.js')+'\r\n</script>');
  const html = protectShell(read('ui/prism.html').replace('</body>', sources.join('')+'</body>'));
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/gi)];
  assert.equal(scripts.length, 5);
  for (const [,script] of scripts) {
    const hash = createHash('sha256').update(script).digest('base64');
    assert.ok(html.includes("'sha256-"+hash+"'"));
    new vm.Script(script);
  }
  assert.match(html, /default-src 'none'/);
  assert.match(html, /img-src data:;/);
  assert.match(html, /media-src 'self' blob:;/);
  assert.doesNotMatch(html, /script-src 'unsafe-inline'/);
  assert.throws(() => protectShell('<head></head><script></script>'));
  for (const [file,key] of [['media_probe','MEDIA_EXPRESSION'], ['tabs','IDLE_EXPRESSION']]) {
    const expr = extractProbe(read('crates/prism/src/'+file+'.rs'), key);
    assert.ok(expr.startsWith('(() =>'));
    new vm.Script(expr);
  }
});

test('one embedded loop stays on the selection through repeated Home switches and respects reduced motion', () => {
  const html = read('ui/prism.html');
  const data = html.match(/const pinFile='(data:image\/webp;base64,[^']+)'/)[1];
  assert.ok(Buffer.from(data.split(',')[1], 'base64').includes('ANIM'));
  assert.ok(html.includes("selection.querySelector('.homeBadge').append(homeLoop)"));
  let assigned = 0, selected = null, motion = true;
  const loop = {
    hasAttribute(name) { assert.equal(name,'src'); return assigned > 0 },
    set src(value) { assert.equal(value,data); assigned++ },
    toggleAttribute(name,value) { assert.equal(name,'hidden'); this.hidden = value },
  };
  const bind = vm.runInNewContext('(' + html.slice(html.indexOf('function attachGlass(){'),
    html.indexOf('rimAtlas.onload=')) + ')', {
    $: selector => selector === '#tabs .tab.on[data-ic="home"]' ? selected : null,
    document:{body:{classList:{toggle(){}}}}, selection:{classList:{toggle(){}},querySelector(){}},
    pinFile:data, homeLoop:loop, prefs:{wall:'black'}, wallpaper:{checkContrast(){}}, movingAllowed:() => motion, resumeGlass(){},
  });
  for (const id of [1,2,3,2,3,1]) {
    selected = {id};
    bind(); bind();
    assert.equal(loop.hidden,false);
  }
  motion = false;
  bind();
  assert.equal(loop.hidden,true);
  motion = true;
  bind();
  assert.equal(loop.hidden,false);
  selected = null;
  bind();
  assert.equal(loop.hidden,true);
  assert.equal(assigned,1);
});

test('shell validation excludes private commands, web credentials, bad ranges and local files', () => {
  for (const cmd of ['probed','check','reserve','download_start','list_begin','list_chunk','list_end','document']) {
    assert.equal(command({cmd,tab:1,id:2,url:'https://example.test/'}), null);
  }
  for (const url of ['file:///C:/bad','chrome://version','prism-ui://shell/','javascript:void(0)',
    'data:text/html,test', 'https://bad:pass@user.test/', 'https://example.test/\\test', 'bad']) {
    assert.equal(webURL(url),null);
    assert.equal(command({cmd:'load',tab:42,url}),null);
  }
  const msg = {cmd:'save_video',tab:3,id:42,start:5400,end:5460};
  assert.deepEqual(command({...msg, path:'somewhere', url:'https://other.invalid'}),msg);
  for (const end of [-1,0,5400,Infinity,5460.2]) assert.equal(command({...msg,end}),null);
  assert.equal(command({cmd:'allow',host:'a/evil',allow:true}),null);
  assert.equal(command({cmd:'allow',host:'www.tiktok.com',allow:true}).host,'www.tiktok.com');
  assert.equal(command({cmd:'sync',cur:6,web:[3],show:true,modal:false,rect:{}}),null);
});

test('test URL is restricted to the isolated origin and never reuses a profile', () => {
  const base = 'http://127.0.0.1:49153/prism-benchmark';
  assert.equal(webURL(base,base),base);
  assert.equal(webURL('https://www.tiktok.com/',base),null);
  assert.equal(webURL('http://127.0.0.1:49154/',base),null);
  assert.equal(testProfile(undefined,undefined),null);
  assert.throws(() => testProfile(undefined,base));
  assert.throws(() => testProfile(__dirname,base));
});

test('benchmark accepts an empty temporary profile and rejects reuse after it is populated', () => {
  const url = 'http://127.0.0.1:49153/prism-benchmark';
  const profile = path.join(require('node:os').tmpdir(), 'PrismBench-' + require('node:crypto').randomBytes(16).toString('hex'));
  const marker = path.join(profile, 'marker');
  fs.mkdirSync(profile);
  try {
    assert.deepEqual(testProfile(profile, url), {profile, url});
    assert.throws(() => testProfile(profile, 'https://www.tiktok.com/'), /loopback/);
    fs.writeFileSync(marker, '', {flag:'wx'});
    assert.throws(() => testProfile(profile, url), /not empty/);
  } finally {
    fs.rmSync(marker, {force:true});
    fs.rmdirSync(profile);
  }
});

test('only the current approved preview resolves, without a local file URL in the shell', async () => {
  const file='file:///C:/Users/Test/.prism-0123456789abcdef/video.webm';
  let request;
  const session={protocol:{handle:(scheme,fn) => {assert.equal(scheme,'prism-ui');request=fn;}}};
  const net={fetch:async url => {assert.equal(url,file); return new Response('local media');}};
  const resources=shellResources({session,net,directory:__dirname});
  const get=url=>request({url,method:'GET',headers:new Headers()});
  assert.equal((await get('file:///C:/Windows/win.ini')).status,404);
  assert.equal((await get(SHELL+'#bad')).status,404);
  assert.equal(resources.preview({url:'file:///C:/test.mp4'}).url,undefined);
  const event=resources.preview({evt:'preview',url:file});
  assert.match(event.url,/^prism-ui:\/\/shell\/preview\/[0-9a-f]{32}\.webm$/);
  assert.equal(await (await get(event.url)).text(),'local media');
  resources.reset();
  assert.equal((await get(event.url)).status,404);
});

function fixture() {
  const created=[], sent=[], events=[], focused=[];
  class View {
    constructor({webPreferences}) {
      this.options=webPreferences;
      this.webContents=Object.assign(new EventEmitter(),{
        id:created.length+1, isDestroyed(){return !!this.dead;},close(){this.dead=true;this.emit('destroyed');},
        setWindowOpenHandler(f){this.popup=f;}, loadURL(url){this.url=url;return Promise.resolve();},
        getURL(){return this.url;},getTitle(){return 'Title';},isLoadingMainFrame(){return false;},
        navigationHistory:{canGoBack:()=>false,canGoForward:()=>false,length:()=>1},
      });
      created.push(this);
    }
    setVisible(v){this.visible=v;}
    setBounds(b){this.bounds=b;}
  }
  const win={webContents:{focus:()=>focused.push(1)},isDestroyed:()=>false,
    contentView:{addChildView(){},removeChildView(){}},getContentBounds:()=>({width:1150,height:820})};
  const manager=createViews({win,WebContentsView:View,session:{},send:m=>sent.push(m),
    emit:m=>events.push(m), online:()=>true, benchmark:null, probes:{media:'MEDIA',idle:'IDLE'}});
  const load=(tab,url='https://www.tiktok.com/') => manager.handle({cmd:'load',tab,url});
  const sync=(cur,web,w=1100,modal=false) => manager.handle(command({cmd:'sync',web,show:true,
    cur,modal,rect:{x:50,y:72,w,h:900}}));
  return {created, sent, events, focused, manager, load, sync};
}

test('only the selected view may start loading or authorize a request', () => {
  const {created,manager,load,sync} = fixture();
  load(1);
  assert.equal(created[0].webContents.getURL(), undefined);
  sync(1,[1]);
  assert.equal(created[0].webContents.getURL(), 'https://www.tiktok.com/');
  load(2);
  assert.equal(manager.getSource(2),undefined);
  assert.equal(created[1].webContents.getURL(),undefined);
  sync(2,[1,2]);
  assert.equal(manager.getSource(1),undefined);
  assert.equal(manager.getSource(2).tab,2);
  sync(0,[1,2]);
  assert.equal(manager.getSource(2),undefined);
  assert.deepEqual(command({cmd:'refresh_lists',url:'https://other.test'}), {cmd:'refresh_lists'});
  assert.equal(command({cmd:'refresh_lists'}, 'http://127.0.0.1:8000/prism-benchmark'),null);
  manager.close();
});

test('live views stay inside the page area when switching tabs and docking a menu', () => {
  const {created,manager,load,sync,focused}=fixture();
  load(1);sync(1,[1]);load(2);sync(2,[1,2]);
  const [a,b]=created;
  assert.equal(a.visible,false);
  assert.equal(b.visible,true);
  assert.equal(b.options.sandbox,true);
  assert.equal(b.options.contextIsolation,true);
  assert.equal(b.options.nodeIntegration,false);
  assert.equal(b.options.preload,undefined);
  assert.deepEqual(b.bounds,{x:50,y:72,width:1100,height:748});
  sync(2,[1,2],710,true);
  assert.equal(b.visible,true);assert.equal(b.bounds.width,710);
  assert.equal(focused.length,1);
  let prevented=false;
  b.webContents.emit('before-mouse-event',{preventDefault(){prevented=true;}});
  assert.ok(prevented);
  sync(1,[1]);
  assert.equal(a.visible,true);assert.equal(b.webContents.dead,true);
  assert.equal(manager.getSource(2),undefined);
  manager.close();
  assert.equal(a.webContents.dead,true);
});

test('native navigation never invokes the downloader or a page probe without a click', async () => {
  const {created,sent,manager,load,sync}=fixture();
  load(1);sync(1,[1]);
  const wc=created[0].webContents;
  const url='https://www.tiktok.com/@demo/video/754301001';
  wc.emit('did-start-navigation',{isMainFrame:true,isSameDocument:false,url});
  wc.url=url;
  wc.emit('did-navigate',{},url,200);
  assert.ok(sent.every(m=>['sync','document'].includes(m.cmd)));
  wc.executeJavaScriptInIsolatedWorld=async(world,[script])=>{
    assert.equal(world,1001);assert.equal(script.code,'MEDIA');return {id:'754301001'};
  };
  manager.handle({cmd:'probe_media',tab:1,id:42});
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(sent.at(-1),{cmd:'probed',tab:1,id:42,url,value:{id:'754301001'}});
  manager.handle({cmd:'probe_media',tab:1,id:43});
  wc.emit('did-navigate-in-page',{},url+'?next',true);
  await new Promise(resolve=>setImmediate(resolve));
  assert.ok(!sent.some(m=>m.cmd==='probed'&&m.id===43));
  manager.close();
});

test('canceled navigation restores the document URL for the shield and download controls', () => {
  const {created,load,sync,events,manager}=fixture();
  load(1);sync(1,[1]);
  const wc=created[0].webContents;
  const url=wc.getURL();
  wc.emit('did-start-navigation',{isMainFrame:true,isSameDocument:false,url:'https://other.invalid/'});
  wc.emit('did-stop-loading');
  assert.equal(manager.getSource(wc.id).url,url);
  assert.equal(events.at(-1).url,url);
  manager.close();
});

test('untrusted frames cannot open the trusted shell or invoke other applications', () => {
  const {created,load,sync}=fixture();
  load(1);sync(1,[1]);
  const wc=created[0].webContents;
  for (const url of [SHELL,'file:///C:/local','mailto:unknown','data:text/html,hi','javascript:alert(1)']) {
    let count=0;
    for(const event of ['will-redirect','will-frame-navigate']) {
      wc.emit(event,{url,isMainFrame:true,preventDefault:()=>count++});
    }
    assert.equal(count,2);
    assert.deepEqual(wc.popup({url}),{action:'deny'});
  }
});
