'use strict';
// Test entry point for an isolated copy of the packaged Chromium runtime.
// Load the protected interface and its real preload. No user data or live sites.
const { app, BrowserWindow, WebContentsView, session, protocol, net } = require('electron');
const { createViews } = require('./views.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: wait } = require('node:timers/promises');
const { SHELL, webPreferences } = require('./policy.cjs');
const { shellResources } = require('./shell.cjs');
const { installShield } = require('./shield.cjs');
const { installPrivacyHeaders } = require('./privacy-headers.cjs');
const profile = fs.mkdtempSync(path.join(__dirname, 'motion-'));
const report = path.join(__dirname, 'motion.txt');
app.setPath('userData', profile);
app.setPath('sessionData', profile);
app.enableSandbox();
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('disable-background-networking');
// An occluded test window can receive browser input before its renderer
// has produced the first hit-test frame on Windows.
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.commandLine.appendSwitch('no-proxy-server');
app.commandLine.appendSwitch('host-resolver-rules','MAP * ~NOTFOUND, EXCLUDE 127.0.0.1');
app.commandLine.appendSwitch('force-device-scale-factor', '1');
protocol.registerSchemesAsPrivileged([{
  scheme:'prism-ui', privileges:{standard:true, secure:true, stream:true, supportFetchAPI:true},
}]);

function finish(error) {
  fs.appendFileSync(report, error ? String(error.stack || error) : 'PASS\n');
  app.exit(error ? 1 : 0);
}
// Exercise the actual Chromium request hooks against a loopback-only server.
// The two cookie names are fixtures. The isolated session never reads a profile.
async function checkPrivacy() {
  const seen = new Map();
  const server = require('node:http').createServer((req,res) => {
    seen.set(req.url,req.headers);
    if (req.url === '/') res.setHeader('Set-Cookie',['_ga=fixture; Path=/','login=fixture; Path=/']);
    res.setHeader('Content-Type','text/html');
    res.setHeader('Cache-Control','no-store');
    res.end('<title>Prism local privacy check</title>');
  });
  await new Promise((ok,fail) => server.once('error',fail).listen(0,'127.0.0.1',ok));
  const url = 'http://127.0.0.1:' + server.address().port + '/';
  const ses = session.fromPartition('privacy-test');
  await installPrivacyHeaders(ses);
  const win = new BrowserWindow({show:false,webPreferences:{...webPreferences,session:ses,offscreen:true}});
  const wc = win.webContents;
  let selected = true, block = null;
  const shield = installShield({
    session:ses, online:() => true, benchmark:url, emit() {},
    getSource:id => selected && id === wc.id ? {tab:1,url} : undefined,
    send(msg) {
      if (msg.cmd !== 'check') return false;
      queueMicrotask(() => shield.decision({id:msg.id,block}));
      return true;
    },
  });
  try {
    await win.loadURL(url);
    const fetchPath = name => wc.executeJavaScript("fetch('/" + name + "').then(r=>r.ok,()=>false)");
    assert.equal(await fetchPath('active'),true);
    assert.equal(seen.get('/active')?.['sec-gpc'],'1');
    assert.equal(seen.get('/active')?.cookie,'login=fixture');
    selected = false;
    // Requests without a tab, such as workers, load through the same filter.
    assert.equal(await fetchPath('background'),true);
    block = 0;
    assert.equal(await fetchPath('blocked'),false);
    assert.equal(seen.has('/blocked'),false);
    block = null;
    selected = true;
    assert.equal(await fetchPath('resumed'),true);
    fs.appendFileSync(report,'Local privacy check passed\n');
  } finally {
    shield.close();
    win.destroy();
    server.close();
    server.closeAllConnections();
  }
}
function localAudio() {
  // A quiet 48 kHz mono PCM fixture. No microphone, capture or volume changes.
  const rate=48000, samples=rate*4, bytes=samples*2, b=Buffer.alloc(44+bytes);
  b.write('RIFF');b.writeUInt32LE(36+bytes,4);b.write('WAVEfmt ',8);
  b.writeUInt32LE(16,16);b.writeUInt16LE(1,20);b.writeUInt16LE(1,22);
  b.writeUInt32LE(rate,24);b.writeUInt32LE(rate*2,28);b.writeUInt16LE(2,32);
  b.writeUInt16LE(16,34);b.write('data',36);b.writeUInt32LE(bytes,40);
  for(let i=0;i<samples;i++) b.writeInt16LE(Math.round(52*Math.sin(i*2*Math.PI*330/rate)),44+2*i);
  return b;
}
async function checkWindows() {
  const seen=new Set();
  const server = require('node:http').createServer((req,res) => {
    seen.add(req.url);
    if(req.url.startsWith('/tone.wav')) {
      res.setHeader('Content-Type','audio/wav');
      res.setHeader('Cache-Control','no-store');
      res.end(localAudio());
      return;
    }
    res.setHeader('Content-Type','text/html');
    res.setHeader('Cache-Control','no-store');
    if (req.url === '/callback') {
      res.end('<title>Fixture</title><script>if(opener){opener.postMessage("callback",location.origin);window.close()}</script>');
      return;
    }
    res.end('<style>button{position:absolute;inset:0;width:100%;height:100%}</style>' +
      '<button>Prism local popup check</button><script>' +
      'window.result="idle";window.received=0;' +
      'onmessage=e=>{if(e.origin===location.origin && e.data==="callback" && e.source===window.ref)received++};' +
      'document.querySelector("button").onclick=()=>{' +
      'window.ref=open(received?"/callback":"about:blank","prism_check","popup,width=410,height=500");' +
      'window.result=ref?"opened":"denied";if(ref&&!received)ref.location="/callback"};</script>');
  });
  await new Promise((ok,fail) => server.once('error',fail).listen(0,'127.0.0.1',ok));
  const url = 'http://127.0.0.1:' + server.address().port + '/';
  const ses = session.fromPartition('window-test');
  await installPrivacyHeaders(ses);
  const win = new BrowserWindow({show:false,frame:false,width:760,height:520,
    webPreferences:{...webPreferences,session:ses}});
  const events=[];
  const views = createViews({win, BrowserWindow, WebContentsView, session:ses, online:()=>true,
    emit:msg=>events.push(msg),send:()=>true,probes:{}});
  const shield = installShield({session:ses,online:()=>true,benchmark:url,emit(){},
    getSource:views.requestSource, send(msg){
      if (msg.cmd!=='check') return false;
      queueMicrotask(()=>shield.decision({id:msg.id,block:null}));
      return true;
    }});
  try {
    views.handle({cmd:'load',tab:1,url});
    const view=win.contentView.children.at(-1), wc=view.webContents;
    let presses=0;
    wc.on('before-mouse-event',(_event,mouse)=>{if(mouse.type==='mouseDown')presses++;});
    const run=script=>wc.executeJavaScript(script);
    const loaded=require('node:events').once(wc,'did-finish-load');
    views.handle({cmd:'sync',cur:1,web:[1],show:true,modal:false,rect:{x:0,y:78,w:760,h:442}});
    await loaded;
    assert.equal(await run('!!window.open("about:blank","untouched","popup")'),false);
    win.show();
    for (let i=1;i<=2;i++) {
      win.focus();
      wc.focus();
      await run('new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done(true))))');
      await wait(350);
      for (const type of ['mouseMove','mouseDown','mouseUp']) wc.sendInputEvent({type,x:45,y:52,button:'left',clickCount:1});
      for(let n=0;n<65 && !await run('received === '+i+' && ref.closed');n++) await wait(60);
      const state=await run('({result,received,closed:window.ref?.closed})');
      if (state.received !== i) fs.appendFileSync(report,JSON.stringify({presses,focused:wc.isFocused(),state,children:win.getChildWindows().length})+'\n');
      assert.deepEqual(state,{result:'opened',received:i,closed:true});
      fs.appendFileSync(report,'Local popup callback '+i+' passed\n');
    }
    views.toggleFull();
    await wait(320);
    const bounds=win.getContentBounds();
    assert.equal(win.isFullScreen(),true);
    const fixed={x:0,y:36,width:bounds.width,height:bounds.height-36};
    assert.deepEqual(view.getBounds(),fixed);
    // Synthetic input goes only to this loopback webContents.
    wc.sendInputEvent({type:'mouseMove',x:45,y:0});
    await wait(160);
    assert.deepEqual(view.getBounds(),fixed,'The site moved when the top edge was hovered');
    wc.sendInputEvent({type:'keyDown',keyCode:'Escape'});
    await wait(320);
    assert.equal(win.isFullScreen(),false);
    assert.equal(view.getBounds().y,78);
    assert.deepEqual(events.filter(e=>e.evt==='fullscreen').map(e=>e.on),[true,false]);
    fs.appendFileSync(report,'Full screen and Escape passed\n');
    // Hosted runners can lack an audio output device. Exercise a real player
    // on local Windows, with loopback networking enforced by the shield.
    if (!process.env.GITHUB_ACTIONS) {
      await wc.executeJavaScript('window.player=new Audio("/tone.wav");player.play().then(()=>true)',true);
      for (let i=0;i<25 && !wc.isCurrentlyAudible();i++) await wait(60);
      assert.equal(wc.isCurrentlyAudible(),true,'no audible foreground stream');
      const before=await run('player.currentTime');
      views.handle({cmd:'sync',cur:0,web:[1],show:false,modal:false,rect:{x:0,y:78,w:760,h:442}});
      await wait(420);
      assert.ok(await run('!player.paused && player.playbackRate===1 && player.currentTime>'+before),
        'media stopped on the background tab');
      assert.equal(await run('fetch("/background-probe").then(()=>true,()=>false)'),false);
      assert.equal(seen.has('/background-probe'),false);
      assert.equal(await run('new Promise(resolve=>{window.more=new Audio();more.onloadeddata=()=>resolve(true);more.onerror=()=>resolve(false);more.src="/tone.wav?part=2";more.load()})'),true);
      assert.equal(seen.has('/tone.wav?part=2'),true);
      await run('player.pause()');
      fs.appendFileSync(report,'Background audio advanced, next media request accepted and non-media blocked\n');
    }
  } finally {
    views.close();
    shield.close();
    win.destroy();
    server.close();
    server.closeAllConnections();
  }
}
setTimeout(() => finish(Error('Motion check timed out')), 52000);
app.whenReady().then(async () => {
  const ses = session.defaultSession;
  ses.webRequest.onBeforeRequest((req, done) => done({cancel: ![SHELL, 'data:'].some(p => req.url.startsWith(p))}));
  shellResources({session:ses, net, directory:__dirname});
  const win = new BrowserWindow({
    width:1220, height:800, frame:false, show:false,
    webPreferences:{...webPreferences, preload:path.join(__dirname,'preload.cjs'), offscreen:true, backgroundThrottling:false},
  });
  const wc = win.webContents;
  const run = script => wc.executeJavaScript(script);
  await win.loadURL(SHELL);
  assert.equal(await run("typeof window.prismHost?.send"), 'function');
  // CI machines can have OS animations turned off. Exercise both settings.
  await run("Object.defineProperty(reduce, 'matches', {value:false, configurable:true}); attachGlass(); void 0");
  async function frames(index, home = true) {
    await wait(850); // Ignore the entrance transition and any tab movement.
    const info = await run(`(() => {
      const tab=$('#tabs .tab.on'), r=tab.getBoundingClientRect();
      const loop=$('#selection.glassHome .homeLoop:not([hidden])');
      const badge=loop?.getBoundingClientRect();
      return {index:$$('#tabs .tab').indexOf(tab), loops:$$('.homeLoop').length, hidden:document.hidden,
        ready:!!loop?.naturalWidth, aligned:!!badge && Math.abs(badge.y+badge.height/2-r.y-r.height/2)<2 &&
          Math.abs(badge.x+badge.width/2-r.x-r.height/2)<2};
    })()`);
    assert.deepEqual(info, {index, loops:1, ready:home, aligned:home, hidden:false});
    for (const selector of home ? ['.homeLoop','#crystal canvas'] : ['#selection .lens']) {
      const rect = await run("(() => {const r=$('" + selector + "').getBoundingClientRect();" +
        "return {x:Math.ceil(r.x),y:Math.ceil(r.y),width:Math.floor(r.width)-1,height:Math.floor(r.height)-1}})()");
      assert.ok(rect.width > 20 && rect.height > 20 && rect.x >= 0 && rect.y >= 0, selector);
      const capture = async () => (await wc.capturePage(rect)).toBitmap();
      const a = await capture();
      let moved = false;
      for (let attempt=0; attempt<3 && !moved; attempt++) {
        await wait(370);
        const b = await capture();
        moved = a.length > 0 && a.length === b.length && !a.equals(b);
      }
      assert.ok(moved, selector + ' frozen on tab ' + (index + 1));
      fs.appendFileSync(report, 'Frames changed on tab ' + (index + 1) + ' ' + selector + '\n');
    }
  }
  await frames(0);
  await run("window.firstCrystal=$('#crystal canvas'); window.firstBadge=homeLoop.parentNode;" +
    " $('#q').value='first draft'; suggest(); $('#newTab').click()");
  assert.equal(await run("$('#q').value==='' && $('#suggestions').hidden && document.activeElement===$('#q')"),true);
  await frames(1);
  wc.send('prism:event',{evt:'shortcut', action:'new_tab'});
  await frames(2);
  assert.equal(await run(`(() => {
    const buttons=$$('#tabs .hit');
    for (const i of [1,2,0,2,0,1]) {
      buttons[i].click();
      if ($('#crystal canvas')!==window.firstCrystal || homeLoop.parentNode!==window.firstBadge ||
          $('#q').value!==(i===0?'first draft':'') || !$('#suggestions').hidden) return false;
    }
    return tabs.every(t=>t.s==='newtab');
  })()`), true, 'Home switches replaced an animation layer or leaked search state');
  await wait(5100); // Keep the second Home selected past the full five-second WebP loop.
  await frames(1);
  await run("$$('#tabs .hit')[2].click()");
  await wait(350);
  assert.equal(await run("(() => { $$('#tabs .hit')[1].click(); const a=selection.getAnimations()[0];" +
    " drawTabs(); drawTabs(); return !!a && selection.getAnimations().includes(a) })()"), true,
    'background updates interrupted tab selection');
  await frames(1);
  await run("prefs.vertical=false; setLayout(); $$('#tabs .hit')[2].click(); $$('#tabs .x')[0].click()");
  await frames(1);
  await run("go('web','https://example.test/'); void 0");
  await frames(1, false);
  assert.equal(await run("!!$('#page .nativeHole') && !$('#pageFull').hidden"),true);
  assert.equal(await run("(() => {const e=$('#pageFull');hint.textContent=e.dataset.tip;hint.hidden=false;" +
    "const fits=fitShellHint(e,e.getBoundingClientRect()) && hint.getBoundingClientRect().bottom<=$('#page').getBoundingClientRect().top;" +
    " hideHint();return fits})()"),true,'hover hint covered by the live page');
  fs.appendFileSync(report,'Toolbar hint above page passed\n');
  await run("go('newtab'); void 0");
  await frames(1);
  assert.equal(await run("prefs.motion=false; attachGlass(); homeLoop.hidden"), true);
  assert.equal(await run("prefs.motion=true; Object.defineProperty(reduce, 'matches', {value:true});" +
    " reduce.dispatchEvent(new Event('change')); homeLoop.hidden"), true);
  await run("Object.defineProperty(reduce, 'matches', {value:false}); reduce.dispatchEvent(new Event('change')); void 0");
  await frames(1);
  await checkPrivacy();
  await checkWindows();
}).then(() => finish(), finish);
