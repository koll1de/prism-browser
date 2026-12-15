'use strict';
// Run as resources/app/main.cjs in a disposable copy of the packaged browser.
// All pages and media are generated in this process. No real account, audio
// output, downloads folder, third-party site or license server is used.
const {app,BrowserWindow,WebContentsView,ipcMain,session,net,protocol}=require('electron');
const {setTimeout:wait}=require('node:timers/promises');
const {SHELL,command,webPreferences}=require('./policy.cjs');
const {shellResources}=require('./shell.cjs');
const {createViews}=require('./views.cjs');
const {installDownloads}=require('./downloads.cjs');
const fs=require('node:fs'),path=require('node:path');
const assert=require('node:assert/strict');

const out=fs.mkdtempSync(path.join(__dirname,'soundcloud-test-'));
const profile=path.join(out,'profile');
const log=(...line)=>fs.appendFileSync(path.join(out,'result.txt'),line.join(' ')+'\n');
app.setPath('userData',profile);
app.setPath('sessionData',profile);
app.enableSandbox();
for (const flag of ['disable-background-networking','disable-component-update','disable-breakpad',
  'disable-backgrounding-occluded-windows','disable-sync','mute-audio','no-proxy-server']) app.commandLine.appendSwitch(flag);
app.commandLine.appendSwitch('host-resolver-rules','MAP * ~NOTFOUND');
app.commandLine.appendSwitch('force-device-scale-factor','1');
protocol.registerSchemesAsPrivileged([{
  scheme:'prism-ui',privileges:{standard:true,secure:true,stream:true,supportFetchAPI:true}
}]);

function tone() {
  const hz=8000, frames=hz/4, audio=Buffer.alloc(44+frames*2);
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
    await wait(50);
  }
  throw Error(why);
}

// A native play can skip through other songs before Prism notices the
// failure. Two controls are deliberately present on different rows.
function renderFixture(file) {
  const d=document, one=selector=>d.querySelector(selector);
  const names=['First','Second','Third','Regular','Failed'];
  const grid=one('ul'), badge=one('.playbackSoundBadge__titleLink'), main=one('.playControl');
  const select=name=>{
    badge.href='/band/'+name;
    badge.title=badge.firstElementChild.textContent=name;
    main.classList.add('playing');
  };
  function warning(name) {
    const n=d.createElement('div');
    n.className='drmLicenseError';
    n.setAttribute('role','alert');
    n.innerHTML='<span class="drmLicenseError__track"></span><button class="gritter-close">Close</button>';
    n.firstChild.textContent='Band - '+name;
    n.lastChild.onclick=()=>n.remove();
    d.body.append(n);
  }
  window.select=select;
  window.warning=warning;
  window.attempts=[];
  main.onclick=()=>{
    if (!main.classList.contains('playing') && badge.pathname==='/band/Third')
      one('#Third .playButton').click();
    else main.classList.toggle('playing');
  };
  for (const [index,name] of names.entries()) {
    const item=d.createElement('li');
    item.id=name;
    item.innerHTML='<div class="playableTile"><span class="playableTile__playButton">'+
      '<a class="playButton sc-button-play" role="button" href="">Play</a></span>'+
      '<a class="playableTile__mainHeading" href="/band/'+name+'">'+name+'</a>'+
      '<a class="playableTile__usernameHeading" href="/band">Band</a>'+
      '<button class="sc-button-like" type="button">Like</button>'+
      '<button class="sc-button-more" type="button">More</button></div>';
    grid.append(item);
    const play=item.querySelector('.playButton');
    play.onclick=e=>{
      e.preventDefault();
      if (play.classList.contains('sc-button-disabled')) return;
      select(name);
      if (name==='Regular') return;
      play.classList.add('sc-button-disabled');
      warning(name);
      if (index===0) {
        select('Second');
        item.nextElementSibling.querySelector('.playButton').classList.add('sc-button-disabled');
        setTimeout(()=>{warning('Second');select('Third')},65);
      }
    };
    item.querySelector('.sc-button-like').onclick=()=>window.attempts.push('like');
    item.querySelector('.sc-button-more').onclick=()=>{
      const open=one('.dropdownMenu');
      if (open) return open.remove();
      const menu=d.createElement('div');
      menu.className='dropdownMenu';
      menu.innerHTML='<div class="moreActions"><button type="button" class="sc-button-buy">Buy</button>'+
        '<button class="sc-button-download" form="other">Unrelated form</button>'+
        '<a href="https://elsewhere.test/download" class="sc-button-download">External</a></div>';
      const group=menu.firstElementChild;
      for (const el of group.children) el.onclick=e=>{e.preventDefault();window.attempts.push('wrong')};
      if (name==='First') {
        const save=d.createElement('button');
        // The real menu button has no type attribute or form owner.
        save.className='sc-button-download';
        save.textContent='Download file';
        save.onclick=()=>{
          const a=d.createElement('a');
          a.download='generated-tone.wav';
          a.href=URL.createObjectURL(new Blob([Uint8Array.from(atob(file),c=>c.charCodeAt(0))],{type:'audio/wav'}));
          a.click();
          window.attempts.push(name);
          menu.remove();
        };
        group.append(save);
      }
      d.body.append(menu);
    };
  }
}

function pageHtml(file) {
  return `<!doctype html><meta charset="utf-8"><title>Player test</title>
  <style>body{background:#181818;color:white}ul{display:flex;list-style:none;padding:0}
    li{width:160px}.playButton{display:block;width:120px;height:120px;background:#888}
    .sc-button-disabled{pointer-events:none}.playControls{position:fixed;bottom:15px;left:40px}
    .playbackTimeline__progressWrapper{width:480px;height:24px;background:#383838}
  </style>
  <ul></ul><form id="other"></form>
  <div class="other" role="alert">Unrelated</div>
  <div class="playControls m-visible">
    <button class="playControls__prev">Previous</button>
    <button class="playControls__play playControl" aria-label="Play">
      <svg width="20" height="20" viewBox="0 0 16 16"><path d="M5 3V13L13 8Z"/></svg>
    </button>
    <button class="playControls__next">Next</button>
    <div class="playbackTimeline">
      <span class="playbackTimeline__timePassed"><span aria-hidden="true">0:00</span></span>
      <div class="playbackTimeline__progressWrapper" role="slider">
        <div class="playbackTimeline__progressBar"></div><div class="playbackTimeline__progressHandle"></div>
      </div>
      <span class="playbackTimeline__duration"><span aria-hidden="true">0:00</span></span>
    </div>
    <div class="volume"><div class="volume__sliderWrapper" aria-valuenow="27" aria-valuemax="100"></div></div>
    <div class="playbackSoundBadge"><a class="playbackSoundBadge__lightLink" href="/band">Band</a>
      <a class="playbackSoundBadge__titleLink" href="/band/Initial"><span aria-hidden="true">Initial</span></a>
      <button class="playbackSoundBadge__like">Like</button>
    </div>
  </div>
  <script>(${renderFixture.toString()})('${file}')</script>`;
}

async function check() {
  const song=tone();
  const url='https://soundcloud.com/you/likes';
  const shell=session.fromPartition('test-shell'),pages=session.fromPartition('test-website');
  const opens=[],events=[],started=[],saved=[],paths=new Map();
  shell.webRequest.onBeforeRequest((req,next)=>next({cancel:req.url!==SHELL&&!/^(data:|blob:prism-ui:\/\/shell\/)/.test(req.url)}));
  pages.protocol.handle('https',req=>req.url===url?
    new Response(pageHtml(song.toString('base64')),{headers:{'Content-Type':'text/html'}}):
    new Response('',{status:404}));
  shellResources({session:shell,net,directory:__dirname});
  const win=new BrowserWindow({width:1400,height:850,x:-4000,frame:false,show:false,skipTaskbar:true,
    webPreferences:{...webPreferences,session:shell,backgroundThrottling:false,preload:path.join(__dirname,'preload.cjs')}});
  const ui=win.webContents;
  const run=code=>ui.executeJavaScript(code);
  const emit=msg=>{if(msg.evt==='videoNote') events.push(msg.message);if(!ui.isDestroyed())ui.send('prism:event',msg)};
  let output;
  const soundCloud={open(tab,href,level,changed) {
    const track=new URL(href).pathname,name=track.split('/').at(-1);
    opens.push(name);
    let closed=false;
    const info={playing:true,adjustable:true,controllable:true,position:12,duration:120,title:name,artist:'Band',volume:level,muted:false};
    const audio={track,info,place(){},control(cmd,value) {
      if (cmd==='pause'||cmd==='play') info.playing=cmd==='play';
      if (cmd==='seek') info.position=value*info.duration;
      if (cmd==='volume') info.volume=value;
      return true;
    },close(){if(!closed){closed=true;changed('closed')}},finish(){if(!closed){closed=true;changed('ended')}}};
    output=audio;
    setTimeout(()=>{if(!closed){if(name==='Failed')audio.close();else changed('playing')}},380);
    return audio;
  }};
  const views=createViews({win,WebContentsView,BrowserWindow,session:pages,
    playerSession:session.fromPartition('test-overlay'),soundCloud,probes:{},emit,send(){},online:()=>true});
  const downloads=installDownloads({session:pages,shell:ui,online:()=>true,emit,getSource:views.getSource,
    send(msg) {
      if (msg.cmd==='reserve') {
        const dir=path.join(out,'.prism-'+String(msg.id).padStart(16,'0'));
        fs.mkdirSync(dir);
        const file=path.join(dir,'incoming.prism-part');
        paths.set(msg.id,file);
        queueMicrotask(()=>downloads.reserved({id:msg.id,path:file}));
      }
      if (msg.cmd==='download_start') started.push(msg.name);
      if (msg.cmd==='download_done' && msg.ok) saved.push(fs.readFileSync(paths.get(msg.id)));
      return true;
    }});
  ipcMain.on('prism:ui',(e,raw)=>{
    if (e.sender!==ui||e.senderFrame!==ui.mainFrame) return;
    const msg=command(raw);
    if(msg && ['load','sync','stop','soundcloud_download'].includes(msg.cmd)) views.handle(msg);
  });
  const click=async(wc,selector,x=.5)=>{
    const p=await wc.executeJavaScript('(()=>{const e=document.querySelector('+JSON.stringify(selector)+');'+
      'const r=e.getBoundingClientRect();return {x:Math.floor(r.x+r.width*'+x+'),y:Math.floor(r.y+r.height/2)}})()');
    wc.focus();
    for (const type of ['mouseMove','mouseDown','mouseUp']) wc.sendInputEvent({type,...p,button:'left',clickCount:1});
  };
  const page=()=>win.contentView.children.find(v=>v.webContents?.getURL()===url)?.webContents;
  win.showInactive();
  try {
    await win.loadURL(SHELL);
    await wait(600);
    assert.ok(await run("$('#saveTrack').hidden"));
    await run("newTab();navigate('"+url+"');void 0");
    await until(()=>page()&&!page().isLoadingMainFrame(),'No fixture page');
    const wc=page();
    const read=code=>wc.executeJavaScript(code);
    const press=(sel,x)=>click(wc,sel,x);
    const bar=name=>until(()=>read("document.querySelector('.playbackSoundBadge__titleLink').pathname==='/band/"+name+
      "' && document.querySelector('.playbackTimeline__duration span').textContent==='2:00' && !!document.querySelector('.playControl.playing')"),'Bar stuck, expected '+name);
    const visibleWarnings=()=>read("Array.from(document.querySelectorAll('.drmLicenseError')).filter(el=>el.offsetWidth).length");
    assert.equal(await read('typeof window.prismHost'),'undefined');
    await until(()=>run("!$('#saveTrack').hidden && $('#saveTrack').offsetWidth>0"),'Missing music button');
    await wait(350);
    await press('#First .playButton');
    await until(()=>output,'No public player');
    assert.equal(output.info.volume,.27);
    await wait(100);
    assert.equal(await visibleWarnings(),0);
    await bar('First');
    const glyph=()=>read(`(()=>{
      const svg=document.querySelector('.playControl svg'), p=svg.querySelector('path');
      const {x,y,width,height}=p.getBBox();
      return {box:svg.getAttribute('viewBox'),path:p.getAttribute('d'),x,y,width,height};
    })()`);
    const pause=await glyph();
    assert.equal(pause.box,'0 0 24 24');
    assert.deepEqual([pause.x,pause.y,pause.width,pause.height],[5,4,14,16]);
    assert.equal(await visibleWarnings(),0);
    assert.ok(await read("!!document.querySelector('.other[role=alert]')"));
    assert.deepEqual(opens,['First']);
    log('PASS Two skipped songs, title, time, initial volume, duplicate warnings and unrelated alert');
    await click(ui,'#saveTrack');
    await until(()=>saved.length,'No completed download. '+JSON.stringify(events));
    assert.deepEqual(started,['generated-tone.wav']);
    assert.ok(saved[0].equals(song));
    assert.deepEqual(await read('window.attempts'),['First']);
    log('PASS Toolbar, isolated page, menu, original file, Prism download handoff and identical WAV bytes');
    await press('.playControls__play');
    await until(()=>!output.info.playing,'Pause');
    const play=await glyph();
    assert.equal(play.box,pause.box);
    assert.notEqual(play.path,pause.path);
    assert.ok(play.x>0 && play.y>0 && play.x+play.width<24 && play.y+play.height<24);
    await press('.playControls__play');
    await until(()=>output.info.playing,'Resume');
    assert.deepEqual(await glyph(),pause);
    await press('.playbackTimeline__progressWrapper',.75);
    await until(()=>Math.abs(output.info.position-90)<.4,'Seek');
    await press('.playControls__next');
    await bar('Second');
    await wait(1700);
    await click(ui,'#saveTrack');
    await until(()=>events.some(e=>e.includes('offer a download')),'No unsupported track feedback');
    assert.deepEqual(await read('window.attempts'),['First']);
    assert.equal(saved.length,1);
    log('PASS Pause, resume, seek, Next, unsupported track and excluded purchase and external buttons');
    await press('.playControls__prev');
    await bar('First');
    output.finish();
    await bar('Second');
    output.finish();
    await bar('Third');
    assert.deepEqual(opens,['First','Second','First','Second','Third']);
    await press('.playControls__next');
    await until(()=>read("document.querySelector('.playbackSoundBadge__titleLink').pathname==='/band/Regular' && !!document.querySelector('.playControl.playing')"),'Regular track did not take over');
    await wait(550);
    assert.equal(opens.length,5);
    assert.equal((await glyph()).box,'0 0 16 16');
    assert.equal((await glyph()).path,'M5 3V13L13 8Z');
    log('PASS Centered pause, unclipped play and restored compact native SVG');
    assert.equal(await visibleWarnings(),0);
    log('PASS Previous, two successive natural finishes and returning control to a regular track');
    // A native song can finish without another pointer event.
    await wait(7600);
    await read("select('Second');warning('Second');void 0");
    wc.emit('media-paused');
    await bar('Second');
    assert.equal(await visibleWarnings(),0);
    log('PASS A protected song follows an ordinary one without a new gesture');
    await press('#Failed .playButton');
    await until(()=>opens.at(-1)==='Failed','No failed handoff');
    await until(async()=>await visibleWarnings()===1,'Real failure was suppressed');
    assert.deepEqual(await read('window.attempts'),['First']);
    log('PASS Failed player restores the real error, no unrelated clicks');
  } finally {
    downloads.close();
    views.close();
    win.destroy();
  }
}
setTimeout(()=>{log('TIMEOUT');app.exit(2)},55000).unref();
app.whenReady().then(check).then(()=>{log('PASS');app.exit(0)},err=>{log('FAIL',String(err.stack||err).slice(0,600));app.exit(1)});
