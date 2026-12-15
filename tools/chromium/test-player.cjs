'use strict';
// Run as resources/app/main.cjs in a disposable copy of the packaged browser.
// Everything is generated locally. The shell, website and player use separate
// sessions. No real profile, external URL, microphone or speaker is involved.
const {app, BrowserWindow, WebContentsView, ipcMain, session, net, protocol} = require('electron');
const {setTimeout:wait} = require('node:timers/promises');
const {SHELL,command,webPreferences} = require('./policy.cjs');
const {shellResources} = require('./shell.cjs');
const {createViews} = require('./views.cjs');
const fs=require('node:fs'),path=require('node:path'),http=require('node:http');
const assert=require('node:assert/strict');
const out=fs.mkdtempSync(path.join(__dirname,'player-test-'));
const profile=path.join(out,'profile');
const log=(...line)=>fs.appendFileSync(path.join(out,'result.txt'),line.map(x=>typeof x==='string'?x:JSON.stringify(x)).join(' ')+'\n');
app.setPath('userData',profile);
app.setPath('sessionData',profile);
app.enableSandbox();
for (const flag of ['disable-background-networking','disable-component-update','disable-breakpad',
  'disable-backgrounding-occluded-windows','disable-sync','mute-audio','no-proxy-server']) app.commandLine.appendSwitch(flag);
app.commandLine.appendSwitch('host-resolver-rules','MAP * ~NOTFOUND, EXCLUDE 127.0.0.1');
app.commandLine.appendSwitch('force-device-scale-factor','1');
protocol.registerSchemesAsPrivileged([{
  scheme:'prism-ui',privileges:{standard:true,secure:true,stream:true,supportFetchAPI:true}
}]);

// A seekable mono file, long enough for simultaneous tabs.
function sound() {
  const hz=16000, frames=hz*90, audio=Buffer.alloc(44+frames*2);
  audio.write('RIFF');audio.writeUInt32LE(audio.length-8,4);audio.write('WAVEfmt ',8);
  audio.writeUInt32LE(16,16);audio.writeUInt16LE(1,20);audio.writeUInt16LE(1,22);
  audio.writeUInt32LE(hz,24);audio.writeUInt32LE(hz*2,28);
  audio.writeUInt16LE(2,32);audio.writeUInt16LE(16,34);
  audio.write('data',36);audio.writeUInt32LE(audio.length-44,40);
  for(let i=0;i<frames;i++) audio.writeInt16LE(Math.sin(i*.083)*700,44+i*2);
  return audio;
}
async function until(fn,why) {
  for (let i=0;i<120;i++) {
    if (await fn()) return;
    await wait(60);
  }
  throw Error(why);
}
async function check() {
  const audio=sound();
  const server=http.createServer((req,res)=>{
    if (req.url==='/tone.wav') {
      const start=Number(/^bytes=(\d+)-/.exec(req.headers.range)?.[1])||0;
      res.setHeader('content-type','audio/wav');
      res.setHeader('accept-ranges','bytes');
      res.setHeader('content-length',audio.length-start);
      if (req.headers.range) {
        res.statusCode=206;
        res.setHeader('content-range','bytes '+start+'-'+(audio.length-1)+'/'+audio.length);
      }
      return res.end(audio.subarray(start));
    }
    res.setHeader('content-type','text/html');
    res.end('<title>Local media</title><body style="background:#191920"><audio controls src="/tone.wav"></audio></body>');
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const origin='http://127.0.0.1:'+server.address().port;
  const shell=session.fromPartition('persist:player-test-shell');
  const pages=session.fromPartition('persist:player-test-web');
  shell.webRequest.onBeforeRequest((req,next)=>next({cancel:req.url!==SHELL&&!/^(data:|blob:prism-ui:\/\/shell\/)/.test(req.url)}));
  pages.webRequest.onBeforeRequest((req,next)=>next({cancel:!req.url.startsWith(origin+'/')&&!req.url.startsWith('data:')}));
  shellResources({session:shell,net,directory:__dirname});
  const win=new BrowserWindow({width:1440,height:900,frame:false,show:false,
    webPreferences:{...webPreferences,session:shell,backgroundThrottling:false,preload:path.join(__dirname,'preload.cjs')}});
  const wc=win.webContents;
  const run=code=>wc.executeJavaScript(code);
  const errors=[];
  function monitor(target) {
    target.on('preload-error',(_e,_name,e)=>errors.push(e.message));
    target.on('console-message',e=>{if(e.level==='error') {errors.push(e.message);log('error',e.message.slice(0,200));}});
    target.on('render-process-gone',(_e,info)=>errors.push(info.reason));
  }
  monitor(wc);
  app.on('web-contents-created',(_e,child)=>monitor(child));
  const emit=msg=>{if(!wc.isDestroyed())wc.send('prism:event',msg);};
  const views=createViews({win,WebContentsView,BrowserWindow,session:pages,
    playerSession:session.fromPartition('player-test-overlay'),benchmark:origin,probes:{},emit,send(){},online:()=>true});
  ipcMain.on('prism:ui',(e,raw)=>{
    if (e.sender!==wc||e.senderFrame!==wc.mainFrame) return;
    const msg=command(raw,origin);
    if(msg && ['load','sync','stop','back','forward'].includes(msg.cmd)) views.handle(msg);
  });
  const children=()=>win.contentView.children.filter(v=>v.webContents&&!v.webContents.isDestroyed());
  const overlay=()=>children().find(v=>v.webContents.getURL()==='prism-ui://player/');
  const player=code=>overlay()?.webContents.executeJavaScript(code);
  const shot=async(name,contents=wc)=>{
    const capture=()=>contents.capturePage(undefined,{stayHidden:true,stayAwake:true}).catch(()=>null);
    // Hidden views can hand out their last frame before the compositor
    // has painted the new size. Request a fresh one for visual review.
    await capture();
    contents.invalidate();
    await wait(240);
    const image=await capture();
    if (!image) return;
    if(!image.isEmpty())fs.writeFileSync(path.join(out,name+'.png'),image.toPNG());
    return image;
  };
  const page=slug=>children().find(v=>v.webContents.getURL()===origin+'/'+slug)?.webContents;
  async function track(slug,title,artist) {
    await run("newTab(); navigate('"+origin+"/"+slug+"');void 0");
    await until(()=>page(slug)&&!page(slug).isLoadingMainFrame(),'No media page');
    const target=page(slug);
    assert.equal(await target.executeJavaScript("typeof window.prismHost"),'undefined');
    await target.executeJavaScript('navigator.mediaSession.metadata=new MediaMetadata('+JSON.stringify({title,artist})+');document.querySelector("audio").play()',true);
    await until(()=>target.executeJavaScript('document.querySelector("audio").currentTime>.18'),'Playback did not start');
    log('track',slug,target.isCurrentlyAudible());
    return code=>target.executeJavaScript('(()=>{const a=document.querySelector("audio");return '+code+'})()');
  }
  await win.loadURL(SHELL);
  await wait(700);
  const home=async()=>{
    await run("selectTab(tabs[0].id);void 0");
    await until(()=>run("!!$('#home')"),'Home did not open');
  };
  const absent=async reason=>{
    await until(async()=>!overlay() && await run("$('#playerGlass').hidden"),reason);
    await wait(300);
    assert.ok(!overlay() && await run("$('#playerGlass').hidden"),reason);
  };
  try {
    assert.ok(!overlay(),'Idle pages must not create a player');
    const a=await track('first','Afterglow','Velvet Lake');
    await absent('Player covered its source website');
    await run("newTab();navigate('"+origin+"/silent');void 0");
    await until(()=>page('silent')&&!page('silent').isLoadingMainFrame(),'No other site');
    await absent('Player covered an unrelated website');
    await home();
    await until(()=>overlay()?.getVisible(),'No player on Home');
    assert.equal(await player("typeof window.prismHost"),'undefined');
    assert.equal(await player("typeof window.require"),'undefined');
    const title="document.getElementById('title').textContent";
    await wait(540);
    log('single',overlay().getBounds(),await player("document.body.innerText"));
    await shot('first',overlay().webContents);
    assert.equal(await player(title),'Afterglow');
    const b=await track('second','Sea Glass','Iris Vale');
    await absent('Player covered the second source');
    await home();
    const icons="!document.getElementById('sources').hidden&&document.querySelectorAll('#sources button').length===2";
    await until(()=>player(icons),'Two playing tabs did not collapse to two icons');
    await wait(350);
    assert.equal(await run("$('#playerGlass').childElementCount"),2);
    assert.equal(await player("getComputedStyle(document.querySelector('#sources button')).borderRadius"),'13px');
    await shot('icons',overlay().webContents);
    const click=async selector=>{
      const [x,y]=await player("(()=>{const r=document.querySelector("+JSON.stringify(selector)+").getBoundingClientRect();return [Math.floor(r.x+r.width/2),Math.floor(r.y+r.height/2)]})()");
      for (const type of ['mouseMove','mouseDown','mouseUp']) overlay().webContents.sendInputEvent({type,x,y,button:'left',clickCount:1});
    };
    await click('#sources button');
    await until(()=>player("!document.getElementById('player').hidden&&"+title+"==='Afterglow'"),'First source did not open');
    await wait(480);
    assert.deepEqual(await player("[document.getElementById('sources').hidden,document.getElementById('more').textContent]"),[true,'+1']);
    await shot('two',overlay().webContents);
    await player("(()=>{const e=document.getElementById('seek');e.value=455;e.dispatchEvent(new Event('change'))})()");
    await until(()=>a('a.currentTime>=40&&a.currentTime<50'),'Seek did not reach the selected source');
    await player("(()=>{const e=document.getElementById('volume');e.value=31;e.dispatchEvent(new Event('input'))})()");
    await until(()=>a('a.volume===.31'),'Volume did not change');
    assert.equal(await b('a.volume'),1);
    await wait(640);
    await click('#mute');
    await until(()=>a('a.muted'),'Mute did not apply');
    await wait(360);
    await click('#mute');
    await until(()=>a('!a.muted'),'Unmute did not apply');
    await click('#more');
    await until(()=>player(icons),'Count did not open source list');
    await wait(350);
    await click('#sources button:nth-child(2)');
    await until(()=>player(title+"==='Sea Glass'"),'Second source did not open');
    log('PASS Only Home shows the player. Two real tabs, expand, count, switch, seek, mute and independent volume');
    await until(()=>run("!!$('#home')&&!$('#playerGlass').hidden"),'Missing player on Home');
    assert.equal(await run("$('#playerGlass').childElementCount"),0);
    assert.equal(await player("getComputedStyle(document.getElementById('player')).borderRadius"),'18px');
    assert.equal(await run("getComputedStyle($('#playerGlass')).borderRadius"),'18px');
    await wait(600);
    log('home',overlay().getBounds(),await run("$('#playerGlass').getBoundingClientRect().toJSON()"));
    await shot('home');
    await shot('home-overlay',overlay().webContents);
    win.setContentSize(360,480);
    await until(()=>overlay().getBounds().width===110,'Short window did not collapse to icons');
    await wait(480);
    await click('#sources button:nth-child(2)');
    await until(()=>overlay().getBounds().height===98,'Short window would not expand');
    await wait(450);
    assert.ok(overlay().getBounds().width<340);
    assert.ok(await run("$('#qF').getBoundingClientRect().bottom") < overlay().getBounds().y,'Player covers search');
    assert.ok(await run("$('#pinned').getBoundingClientRect().bottom") < overlay().getBounds().y,'Player covers shortcuts');
    await shot('short',overlay().webContents);
    win.setContentSize(1440,900);
    await until(()=>overlay().getBounds().width===386,'Player did not follow resize');
    await run("$('#menuBtn').click();void 0");
    await until(()=>!overlay().getVisible(),'Overlay blocked menu');
    await run('closePops();void 0');
    await until(()=>overlay().getVisible(),'Player did not come back');
    await wait(350);
    await click('#track');
    await until(()=>run("current().s==='web'&&current().q.endsWith('/second')"),'Go to source selected the wrong tab');
    await absent('Player stayed on the playing page');
    page('second').emit('enter-html-full-screen');
    await absent('Player covered fullscreen playback');
    page('second').emit('leave-html-full-screen');
    await absent('Player appeared on a website after fullscreen');
    await home();
    await until(()=>player(title+"==='Sea Glass'"),'Source selection was lost on return');
    await wait(360);
    await click('#play');
    await until(()=>b('a.paused'),'Second player did not pause');
    assert.equal(await a('a.paused'),false);
    const resume=()=>player("document.getElementById('play').title==='Resume'");
    await until(resume,'Pause did not offer a way back');
    await click('#play');
    await until(()=>b('!a.paused'),'Resume did not reach the paused source');
    await until(()=>player("document.getElementById('play').title==='Pause'"),'Pause did not return');
    // Pausing at the source still removes the tile immediately.
    await page('second').executeJavaScript('document.querySelector("audio").pause()');
    await until(()=>player(title+"==='Afterglow'&&document.getElementById('more').hidden"),'Paused source remained');
    await click('#play');
    await until(()=>a('a.paused'),'First player did not pause');
    await until(resume,'Last source did not offer Resume');
    await wait(9200);
    await absent('A player remained when both sources were paused');
    await run("selectTab(tabs.find(t=>t.q.endsWith('/first')).id);void 0");
    await page('first').executeJavaScript('document.querySelector("audio").play()',true);
    await until(()=>a('!a.paused'),'Did not resume at source');
    await absent('Resuming at the source created a player on a website');
    await home();
    await until(()=>player(title+"==='Afterglow'&&document.getElementById('more').hidden"),'Resumed source missing');
    await page('first').executeJavaScript('document.querySelector("audio").currentTime=89.8');
    await until(()=>a('a.ended'),'First source did not finish');
    await absent('Player remained after the song ended');
    await page('second').executeJavaScript('document.querySelector("audio").play()',true);
    await until(()=>player(title+"==='Sea Glass'"),'Second source missing');
    await run("closeTab(tabs.find(t=>t.q.endsWith('/second')).id);void 0");
    await absent('Player remained after closing the playing tab');
    assert.deepEqual(errors,[]);
    log('PASS Home, menus, source tab activation, pausing, resuming, closing and ending playback');
  } finally {
    views.close();
    server.close();
    server.closeAllConnections();
    win.destroy();
  }
}
setTimeout(()=>{log('TIMEOUT');app.exit(2);},75000).unref();
app.whenReady().then(check).then(()=>{log('PASS');app.exit(0);},err=>{log('FAIL',String(err.stack||err).slice(0,1400));app.exit(1);});
