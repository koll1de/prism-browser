'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {createViews}=require('../tools/chromium/app/views.cjs');
const {installShield}=require('../tools/chromium/app/shield.cjs');
const {privacyBlock}=require('../tools/chromium/app/privacy.cjs');
const {command}=require('../tools/chromium/app/policy.cjs');

function harness(start='https://www.youtube.com/watch?v=fixture'){
  const views=[], windows=[], emitted=[], sent=[];
  let before;
  const session={webRequest:{onBeforeRequest(fn){before=fn;}}};
  function contents(id) {
    return Object.assign(new EventEmitter(),{
      id, isDestroyed(){return !!this.dead;}, close(){this.dead=true;this.emit('destroyed');},
      loadURL(url){this.url=url;return Promise.resolve();},getURL(){return this.url;},
      getTitle:()=>'',navigationHistory:{canGoBack:()=>false,canGoForward:()=>false},
      isLoadingMainFrame:()=>false,focus(){this.focused=true;},
      setWindowOpenHandler(f){this.popup=f;},isAudioMuted(){return !!this.muted;},
      isCurrentlyAudible(){return !!this.audible;},setAudioMuted(on){this.muted=on;},
      setBackgroundThrottling(on){this.throttled=on;},
    });
  }
  class View {
    constructor(){this.webContents=contents(views.length+1);views.push(this);}
    setVisible(on){this.visible=on;}
    setBounds(box){this.box=box;}
  }
  class Child extends EventEmitter {
    constructor(opts){super();this.opts=opts;this.webContents=opts.webContents;windows.push(this);}
    destroy(){this.dead=true;this.emit('closed');}
    isDestroyed(){return !!this.dead;}
    show(){this.visible=true;}
    focus(){this.focused=true;}
    isMinimized(){return !!this.minimized;}
    restore(){this.minimized=false;}
    hide(){this.visible=false;}
    setTitle(title){this.title=title;}
    setMenu(){}
  }
  const win=Object.assign(new EventEmitter(),{webContents:contents(0),isDestroyed:()=>false,
    setFullScreen(on){this.full=on;},isFullScreen(){return !!this.full;},
    getContentBounds:()=>({width:1100,height:840}),contentView:{addChildView(){},removeChildView(){}}});
  const manager=createViews({win,WebContentsView:View,BrowserWindow:Child,session,online:()=>true,
    send:()=>true,emit:msg=>emitted.push(msg),probes:{}});
  const shield=installShield({session,online:()=>true,send:msg=>{sent.push(msg);return true;},
    getSource:manager.requestSource,deferPopup:manager.deferPopup,emit:msg=>emitted.push(msg)});
  manager.handle({cmd:'load',tab:1,url:start});
  const sync=cur=>manager.handle({cmd:'sync',cur,web:[1],modal:false,show:cur===1,rect:{x:12,y:92,w:1050,h:740}});
  sync(1);
  const wc=views[0].webContents;
  const click=()=>wc.emit('before-mouse-event',{}, {type:'mouseDown',button:'left'});
  function request(url,resourceType='xhr',method='GET',id=1,frame){
    const replies=[];
    before({url,resourceType,method,webContentsId:id,frame},r=>replies.push(r.cancel));
    return replies;
  }
  const decide=(block=null)=>shield.decision({id:sent.at(-1).id,block});
  return {wc,views,win,windows,manager,session,emitted,contents,sync,request,decide,click,sent,shield};
}

test('a gesture opens one sandboxed login window that survives a tab switch and closes with its tab',()=>{
  const h=harness(), {wc,manager}=h;
  const popup={url:'about:blank',disposition:'new-window'};
  assert.equal(wc.popup(popup).action,'deny');
  for (const url of ['javascript:1','file:///c:/x','prism-ui://shell/','https://user@unsafe.invalid/']){
    h.click();
    assert.equal(wc.popup({url}).action,'deny');
  }
  h.click();
  const result=wc.popup(popup);
  assert.equal(result.action,'allow');
  assert.equal(wc.popup(popup).action,'deny');
  const web=h.contents(88);
  assert.equal(result.createWindow({webContents:web,frame:false,webPreferences:{nodeIntegration:true}}),web);
  const child=h.windows[0];
  assert.equal(child.opts.frame,true);
  assert.equal(child.opts.webPreferences.session,h.session);
  assert.equal(child.opts.webPreferences.sandbox,true);
  assert.equal(child.opts.webPreferences.nodeIntegration,false);
  assert.equal(child.opts.webPreferences.preload,undefined);
  assert.equal(web.popup(popup).action,'deny');
  assert.equal(manager.getSource(88),undefined);
  const provider='https://accounts.google.com/test?secret=fixture';
  web.emit('did-navigate',{},provider);
  assert.ok(child.title.startsWith('https://accounts.google.com'));
  assert.ok(!child.title.includes('secret'));
  assert.equal(manager.requestSource(88).url,provider);
  let canceled=false;
  web.emit('will-frame-navigate',{url:'file:///private',preventDefault(){canceled=true;}});
  assert.ok(canceled);
  const reply=h.request('https://www.gstatic.com/account.js','script','GET',88);
  assert.deepEqual(reply,[]);
  // Switching tabs leaves the sign-in window open and working.
  h.sync(0);
  h.decide();
  assert.deepEqual(reply,[false]);
  assert.ok(!child.dead);
  // Closing the tab that opened it closes the window too.
  manager.handle({cmd:'sync',cur:0,web:[],modal:false,show:false,rect:{}});
  assert.ok(child.dead);
  assert.equal(manager.requestSource(88),undefined);
});

test('sign-in assets are left to the lists and popup activation expires on focus loss',()=>{
  const h=harness(), url='https://accounts.google.com/auth';
  const script=new URL('https://www.gstatic.com/login.js');
  assert.equal(privacyBlock(script,url,'script'),null);
  assert.equal(privacyBlock(script,'https://www.tiktok.com/','script'),null);
  assert.equal(privacyBlock(new URL('https://google-analytics.com/pixel'),url,'image'),'tracker');
  h.click();h.win.emit('blur');
  assert.equal(h.wc.popup({url}).action,'deny');
  h.wc.emit('before-input-event',{}, {type:'keyDown',key:'Enter'});
  assert.equal(h.wc.popup({url,postBody:{}}).action,'allow');
  h.click();h.sync(0);h.sync(1);
  assert.equal(h.wc.popup({url}).action,'deny');
});

function loginWindow(site='https://soundcloud.com/',provider='https://accounts.google.com/test'){
  const h=harness(site);
  h.click();
  const popup=h.wc.popup({url:'about:blank',disposition:'new-window'});
  const web=h.contents(88);
  popup.createWindow({webContents:web});
  if(provider)web.emit('did-navigate',{},provider);
  return {...h,web,child:h.windows[0]};
}

test('a fresh sign-in replaces a stale Google or SoundCloud return window',()=>{
  const provider='https://accounts.google.com/o/oauth2/v2/auth',callback='https://secure.soundcloud.com/connect';
  for(const [first,next] of [[provider,callback],[callback,provider],[callback,callback],[callback,'about:blank']]){
    const h=loginWindow(undefined,first);
    assert.equal(h.wc.popup({url:next}).action,'deny');
    h.click();
    assert.equal(h.wc.popup({url:next}).action,'allow');
    assert.ok(h.child.dead);
    assert.equal(h.manager.requestSource(88),undefined);
  }
});

test('Prism never suggests a tracking exception for threats, other sites or dismissed windows',()=>{
  for (const kind of ['threat','ad','other','switch','replaced','late','hidden','unrelated','interacted']) {
    const h=harness(kind==='other'?'https://not-soundcloud.test/':'https://soundcloud.com/');
    const denied=h.request(kind==='unrelated'?'https://soundcloud.com/ads.js':
      'https://dwt.soundcloud.com/tags.js','script');
    if (!denied.length) h.decide(kind==='threat'?2:kind==='ad'?0:1);
    h.click();
    const url='https://secure.soundcloud.com/connect';
    const popup=h.wc.popup({url,disposition:'new-window'}), w=h.contents(88);
    popup.createWindow({webContents:w});
    w.emit('did-navigate',{},url);
    if(kind==='switch') h.sync(0);
    if(kind==='hidden') h.manager.close();
    if(kind==='replaced'){h.click();h.wc.popup({url,disposition:'new-window'});}
    if(kind==='late') h.wc.emit('did-start-navigation',{isMainFrame:true,url:'https://example.com/'});
    if(kind==='interacted') w.emit('before-mouse-event',{},{type:'mouseDown',button:'left'});
    h.windows[0].destroy();
    assert.equal(h.emitted.some(e=>e.evt==='soundCloudRetry'),false,kind);
  }
});

test('minimize and restore leave selected audio and a committed sign-in window intact',()=>{
  const h=loginWindow();
  h.wc.audible=true;
  h.wc.emit('audio-state-changed',{}, {audible:true});
  h.click();
  h.win.emit('blur');h.win.emit('minimize');
  assert.equal(h.wc.isAudioMuted(),false);
  assert.equal(h.wc.popup({url:'about:blank'}).action,'deny');
  assert.ok(h.manager.requestSource(88));
  const audio=h.request('https://cf-media.sndcdn.com/song.mp3','media');
  h.decide();assert.deepEqual(audio,[false]);
  h.win.emit('restore');h.sync(1);
  assert.equal(h.wc.isAudioMuted(),false);
  assert.ok(!h.child.dead);
  assert.equal(h.windows.length,1);
});

test('a second sign-in click can acquire a fresh opener without two windows',()=>{
  const h=loginWindow();
  const request={url:'about:blank',disposition:'new-window'};
  assert.ok(h.child.focused);
  assert.equal(h.wc.popup(request).action,'deny');
  assert.ok(!h.child.dead);
  h.click();
  const second=h.wc.popup(request);
  assert.equal(second.action,'allow');
  assert.ok(h.child.dead);
  assert.equal(h.manager.requestSource(88),undefined);
  const wc=h.contents(89);
  assert.equal(second.createWindow({webContents:wc}),wc);
  assert.ok(h.windows[1].visible && h.windows[1].focused);
  assert.equal(h.windows.filter(w=>!w.dead).length,1);
});

test('a gesture can replace a sign-in placeholder stalled before navigation',()=>{
  const h=loginWindow('https://soundcloud.com/',null);
  h.click();
  assert.equal(h.wc.popup({url:'about:blank',disposition:'new-window'}).action,'allow');
  assert.ok(h.child.dead);
});

test('a minimized sign-in window stays open when switching away and back',()=>{
  const h=loginWindow();
  h.child.minimized=true;
  h.sync(0);h.sync(1);
  assert.ok(!h.child.dead && h.child.minimized);
});

test('sign-in, bot checks and CDNs are left to the lists while known trackers stay blocked',()=>{
  const site='https://site.test';
  for(const [address,kind] of [['https://accounts.google.com/gsi/client','script'],
    ['https://accounts.google.com/gsi/button','subdocument'],['https://api-auth.soundcloud.com/connect','xhr'],
    ['https://js.datadome.co/tags.js','script'],['https://geo.captcha-delivery.com/captcha/','subdocument'],
    ['https://www.gstatic.com/recaptcha/releases/x/recaptcha__en.js','script'],
    ['https://fonts.googleapis.com/css2?family=Roboto','stylesheet']])
    assert.equal(privacyBlock(new URL(address),site,kind),null,address);
  for(const address of ['https://www.google-analytics.com/g/collect','https://www.googletagmanager.com/gtm.js',
    'https://stats.g.doubleclick.net/j/collect','https://www.google.com/gen_204',
    'https://connect.facebook.net/en_US/fbevents.js','https://connect.facebook.net/signals/config/1'])
    assert.equal(privacyBlock(new URL(address),site,'script'),'tracker',address);
  // "Log in with Facebook" and Facebook embeds use the SDK on the pixel's host.
  assert.equal(privacyBlock(new URL('https://connect.facebook.net/en_US/sdk.js'),site,'script'),null);
  assert.equal(privacyBlock(new URL(site+'/beacon'),site,'ping'),'tracker');
});

test('a sign-in window keeps loading through Shield while its tab is in the background',()=>{
  const h=loginWindow();
  h.sync(0);
  assert.notEqual(h.child.visible,false);
  assert.ok(h.manager.requestSource(88));
  const poll=h.request('https://accounts.google.com/test','xhr','POST',88);
  assert.deepEqual(poll,[]);
  assert.equal(h.sent.at(-1).cmd,'check');
  h.decide();
  assert.deepEqual(poll,[false]);
  assert.deepEqual(h.request('https://accounts.google.com/gen_204','xhr','GET',88),[true]);
  const blocked=h.request('https://accounts.google.com/test','xhr','GET',88);
  h.decide(2);
  assert.deepEqual(blocked,[true]);
});

test('every sign-in window survives a tab change',()=>{
  for(const [site,provider] of [
    ['https://soundcloud.com.example/'],['https://soundcloud.com:4433/'],
    [undefined,'https://accounts.google.com.example/'],[undefined,'https://example.com/'],
  ]){
    const h=loginWindow(site,provider);
    h.sync(0);
    assert.ok(!h.child.dead);
  }
});

test('switching tabs during a filter decision keeps the sign-in window request',()=>{
  const h=loginWindow();
  const poll=h.request('https://accounts.google.com/test','xhr','GET',88);
  h.sync(0);h.decide();
  assert.deepEqual(poll,[false]);
  assert.equal(h.sent.length,1);
});

test('closing or navigating the opener, pausing, and closing the popup cancel pending sign-in requests',()=>{
  for(const end of [
    h=>h.manager.handle({cmd:'sync',cur:0,web:[],modal:false,show:false,rect:{}}),
    h=>h.wc.emit('did-start-navigation',{isMainFrame:true,url:'https://example.org/'}),
    h=>{h.shield.setOnline(false);h.manager.close();},
    h=>h.child.destroy(),
  ]){
    const h=loginWindow();
    const poll=h.request('https://accounts.google.com/test','xhr','POST',88);
    assert.deepEqual(poll,[]);
    end(h);
    if (h.sent.length) h.decide();
    assert.ok(h.child.dead);
    assert.deepEqual(poll,[true]);
  }
});

test('a sign-in window in a background tab has no time limit',t=>{
  const h=loginWindow();
  h.sync(0);
  const later=performance.now()+600000;
  t.mock.method(performance,'now',()=>later);
  h.sync(1);
  assert.ok(!h.child.dead);
});

test('fullscreen keeps a fixed exit strip and lets the site handle mouse movement, clicks and scrolling',()=>{
  const h=harness(), v=h.views[0];
  assert.deepEqual(command({cmd:'window',action:'fullscreen'}),{cmd:'window',action:'fullscreen'});
  const normal=v.box;
  h.manager.toggleFull();
  const fixed=v.box;
  assert.deepEqual(fixed,{x:0,y:36,width:1100,height:804});
  const event={preventDefault(){assert.fail('The page must receive its own input.');}};
  for (const [x,y] of [[1,1],[550,0],[1099,1],[0,480],[1099,480],[500,803],[600,350]]) {
    h.wc.emit('before-mouse-event',event,{type:'mouseMove',x,y});
    h.wc.emit('before-mouse-event',event,{type:'mouseWheel',x,y,deltaY:40});
    assert.equal(v.box,fixed,'an edge hover or scroll must not trigger setBounds');
  }
  h.wc.emit('before-mouse-event',event,{type:'mouseDown',x:10,y:2,button:'left'});
  h.wc.emit('did-start-navigation',{isMainFrame:true,url:'https://example.test/next'});
  assert.equal(v.box,fixed);
  assert.equal(h.win.full,true);
  h.manager.toggleFull();
  assert.equal(h.win.full,false);
  assert.deepEqual(v.box,normal);
  assert.deepEqual(h.emitted.filter(e=>e.evt==='fullscreen').map(e=>e.on),[true,false]);
});

test('fullscreen ignores collapsed shell geometry, tracks window resizes and restores the current page rect',()=>{
  const h=harness(), v=h.views[0];
  h.manager.toggleFull();
  h.manager.handle({cmd:'sync',cur:1,web:[1],modal:false,show:true,rect:{x:0,y:0,w:0,h:0}});
  assert.equal(v.visible,true);
  assert.deepEqual(v.box,{x:0,y:36,width:1100,height:804});
  h.win.getContentBounds=()=>({width:1400,height:960});
  h.win.emit('resize');
  assert.deepEqual(v.box,{x:0,y:36,width:1400,height:924});
  h.sync(1);
  assert.deepEqual(v.box,{x:0,y:36,width:1400,height:924});
  h.win.emit('leave-full-screen');
  assert.deepEqual(v.box,{x:12,y:92,width:1050,height:740});
  assert.deepEqual(h.emitted.filter(e=>e.evt==='fullscreen').map(e=>e.on),[true,false]);
});

test('F11 and Escape work from either focus target and switching tabs releases fullscreen',()=>{
  const h=harness(), v=h.views[0];
  const key=(target,key,isAutoRepeat=false)=>{
    let consumed=false;
    target.emit('before-input-event',{preventDefault(){consumed=true;}},{type:'keyDown',key,isAutoRepeat});
    assert.equal(consumed,true);
  };
  key(h.wc,'F11');
  key(h.wc,'F11',true);
  assert.equal(h.win.full,true);
  key(h.wc,'Escape');
  assert.equal(h.win.full,false);
  key(h.win.webContents,'F11');
  assert.equal(h.win.full,true);
  key(h.win.webContents,'Escape');
  assert.equal(h.win.full,false);
  h.manager.toggleFull();
  h.sync(0);
  assert.equal(h.win.full,false);
  assert.equal(v.visible,false);
});

test('SoundCloud assets and streams load in the foreground and background, subject to normal filtering',()=>{
  const h=harness();
  const script='https://a-v2.sndcdn.com/assets/app.js';
  const stream='https://cf-hls-media.sndcdn.com/audio/part.m4s';
  h.wc.emit('did-navigate',{},'https://soundcloud.com/',200);
  for(const [url,type] of [[script,'script'],['https://style.sndcdn.com/app.css','stylesheet'],
      ['https://i1.sndcdn.com/art.jpg','image'],[stream,'xhr'],['https://api-v2.soundcloud.com/me/likes','xhr']]){
    const r=h.request(url,type);
    assert.deepEqual(r,[]);
    h.decide();
    assert.deepEqual(r,[false]);
  }
  const blocked=h.request(script,'script');
  h.decide(2);
  assert.deepEqual(blocked,[true]);
  assert.deepEqual(h.request(script,'ping'),[true]);
  h.wc.audible=true;
  h.sync(0);
  const next=h.request(stream);
  h.decide();
  assert.deepEqual(next,[false]);
});

test('Spotify player requests pass through Shield and its telemetry stays blocked',()=>{
  const h=harness();
  h.wc.emit('did-navigate',{},'https://open.spotify.com/',200);
  for(const [url,type] of [['https://open.spotifycdn.com/player.js','script'],
      ['https://p.scdn.co/mp3-preview/local','media'],['https://gew4-spclient.spotify.com/connect','xhr']]){
    const r=h.request(url,type);
    assert.deepEqual(r,[]);
    h.decide();
    assert.deepEqual(r,[false]);
  }
  assert.deepEqual(h.request('https://sentry.io/log','xhr'),[true]);
  const blocked=h.request('https://open.spotifycdn.com/player.js','script');
  h.decide(2);
  assert.deepEqual(blocked,[true]);
});

test('YouTube controls, fonts and sign-in assets load while its telemetry stays blocked',()=>{
  const site='https://www.youtube.com/';
  for (const [address,kind] of [
    ['https://fonts.gstatic.com/s/i/youtube_outline_experimental/search/v17/24px.svg','xhr'],
    ['https://fonts.googleapis.com/css2?family=Roboto','stylesheet'],
    ['https://www.gstatic.com/youtube/img/icons/web/logo.svg','image'],
    ['https://www.google.com/js/th/asset-id.js','script'],
    ['https://accounts.google.com/ServiceLogin','subdocument'],
  ]) assert.equal(privacyBlock(new URL(address),site,kind),null,address);
  assert.equal(privacyBlock(new URL(site+'api/stats/qoe'),site,'xhr'),'tracker');
  assert.equal(privacyBlock(new URL(site+'youtubei/v1/log_event'),site,'xhr'),'tracker');
});

function youtubeFixture(t) {
  const vm=require('node:vm');
  const {wc,sync}=harness();
  t.mock.timers.enable({apis:['setTimeout']});
  const page={text:'',media:[],selectors:['ytd-app'],online:true,worker:true};
  const probes=[],retries=[];
  const open=(url='https://www.youtube.com/',status=200)=>{
    wc.url=url;
    wc.emit('did-start-navigation',{isMainFrame:true,url});
    wc.emit('did-navigate',{},url,status);
    wc.emit('dom-ready');
  };
  const tick=async(ms=750)=>{
    t.mock.timers.tick(ms);
    await new Promise(setImmediate);
  };
  wc.reloadIgnoringCache=()=>retries.push(wc.url);
  wc.insertCSS=async()=>'style';
  wc.executeJavaScriptInIsolatedWorld=async(world,[script])=>{
    probes.push(world);
    return vm.runInNewContext(script.code,{
      navigator:{onLine:page.online,userActivation:{hasBeenActive:page.clicked},
        serviceWorker:{controller:page.worker}},
      document:{hidden:page.hidden,readyState:'complete',body:{innerText:page.text},
        querySelector:s=>s.split(',').some(key=>page.selectors.includes(key)),
        querySelectorAll:s=>s==='video,audio' ? page.media : []},
    });
  };
  return {wc,sync,page,probes,retries,open,tick,finish:()=>wc.emit('did-finish-load')};
}

test('YouTube pages are never reloaded behind the user’s back',()=>{
  const {wc}=harness();
  let retries=0;
  wc.reloadIgnoringCache=()=>retries++;
  wc.insertCSS=async()=>'style';
  const url='https://www.youtube.com/';
  wc.url=url;
  wc.emit('did-start-navigation',{isMainFrame:true,url});
  wc.emit('did-navigate',{},url,200);
  wc.emit('dom-ready');
  wc.emit('did-finish-load');
  assert.equal(retries,0);
});

test('YouTube checks skip healthy, interactive and paused pages and ignore transient stalls',async t=>{
  const {wc,open,finish,tick,probes,retries,page}=youtubeFixture(t);
  for (const [url,status] of [['https://www.youtube.com.example/'],['https://www.youtube.com/account'],
    ['https://www.youtube.com/',503]]) {
    open(url,status);finish();
    await tick();await tick();
  }
  wc.audible=true;
  open();finish();await tick();await tick();
  wc.audible=false;
  assert.deepEqual(probes,[]);
  const initial={...page,clicked:false,hidden:false};
  for (const change of [
    {text:'Home'}, {selectors:[]}, {clicked:true}, {hidden:true}, {online:false},
    {selectors:['ytd-app','input:focus']}, {selectors:['ytd-app','[role=dialog]']},
    {selectors:['ytd-app','a#thumbnail[href]']}, {media:[{paused:false,currentTime:0}]},
    {media:[{paused:true,currentTime:0,currentSrc:'blob:https://www.youtube.com/fixture'}]},
    {media:[{paused:true,currentTime:0,readyState:2}]},
    {text:'YouTube\nHow to connect to the internet\n8 months ago'},
    {text:'Du bist offline',worker:false}, {text:'Du bist offline',online:false},
  ]) {
    Object.assign(page,initial,change);
    open('https://www.youtube.com/watch?v=fixture');finish();
    await tick();await tick();
    assert.deepEqual(retries,[],JSON.stringify(change));
  }
  for (const text of ['A late video title','Du bist offline']) {
    Object.assign(page,initial);
    open();finish();await tick();
    page.text=text;
    await tick();
    assert.deepEqual(retries,[]);
  }
});

test('SoundCloud pages are never reloaded behind the user’s back',()=>{
  const h=harness(), {wc}=h;
  let retries=0;
  wc.getTitle=()=>'SoundCloud - Listen to music';
  wc.reloadIgnoringCache=()=>retries++;
  const url='https://soundcloud.com/';
  wc.url=url;
  wc.emit('did-start-navigation',{isMainFrame:true,url});
  wc.emit('did-navigate',{},url,200);
  wc.emit('did-finish-load');
  assert.equal(retries,0);
});

test('background playback keeps streaming while the shield still filters it',()=>{
  const h=harness();
  const audio='https://rr1.googlevideo.com/videoplayback?mime=audio';
  const initial=h.request(audio);
  h.decide();
  assert.deepEqual(initial,[false]);
  h.wc.audible=true;
  h.sync(0);
  assert.equal(h.wc.throttled,false);
  const next=h.request(audio+'&part=2','xhr','POST');
  h.decide();
  assert.deepEqual(next,[false]);
  const rule=h.request(audio);
  h.decide(1);
  assert.deepEqual(rule,[true]);
  assert.deepEqual(h.request('https://www.youtube.com/api/stats/qoe','xhr'),[true]);
  h.wc.audible=false;
  h.wc.emit('media-paused');
  assert.equal(h.wc.throttled,true);
  h.sync(1);
  assert.equal(h.wc.muted,false);
});

test('a navigation drops a pending stream decision and a blocked stream stays blocked',()=>{
  const h=harness(),url='https://www.youtube.com/audio.m4a';
  const r=h.request(url,'media');h.decide();assert.deepEqual(r,[false]);
  const pending=h.request(url,'media');
  h.wc.emit('did-start-navigation',{isMainFrame:true,url:'https://www.youtube.com/other'});
  h.decide();
  assert.deepEqual(pending,[true]);
  const denied=h.request(url,'media');h.decide(2);assert.deepEqual(denied,[true]);
});

test('tab shortcuts work from Home and sites, including reverse cycling and reopen',()=>{
  const h=harness();
  function key(target,key,options={}) {
    let consumed=false;
    const count=h.emitted.length;
    target.emit('before-input-event',{preventDefault(){consumed=true;}},
      {type:'keyDown',key,control:true,...options});
    const shortcut=h.emitted.slice(count).find(e=>e.evt==='shortcut');
    return [consumed,shortcut?.action];
  }
  for (const target of [h.win.webContents,h.wc]) {
    h.sync(target===h.wc?1:0);
    for (const [k,action] of [['t','new_tab'],['w','close_tab'],['l','focus_address'],['Tab','next_tab']])
      assert.deepEqual(key(target,k),[true,action]);
    assert.deepEqual(key(target,'Tab',{shift:true}),[true,'previous_tab']);
    assert.deepEqual(key(target,'T',{shift:true}),[true,'restore_tab']);
    assert.deepEqual(key(target,'w',{isAutoRepeat:true}),[true,undefined]);
    for (const extra of [{alt:true},{isComposing:true},{meta:true},{type:'keyUp'}])
      assert.deepEqual(key(target,'t',extra),[false,undefined]);
  }
  h.manager.toggleFull();
  assert.deepEqual(key(h.wc,'l'),[true,'focus_address']);
  assert.equal(h.win.full,false);
  h.manager.close();
  h.shield.close();
});

test('many tab switches and fullscreen transitions never leave a second view active',()=>{
  const h=harness(), web=Array.from({length:32},(_,i)=>i+1);
  for (const tab of web.slice(1)) h.manager.handle({cmd:'load',tab,url:'https://example.test/'+tab});
  const show=cur=>h.manager.handle({cmd:'sync',cur,web,show:!!cur,home:!cur,modal:false,
    rect:{x:12,y:92,w:1050,h:740}});
  for (let i=0;i<1000;i++) {
    const current=(i*17)%33;
    show(current);
    assert.equal(h.views.filter(v=>v.visible&&!v.webContents.dead).length,current?1:0);
    if (current) {
      assert.ok(h.views[current-1].visible);
      if (i%10===0) h.manager.toggleFull();
    }
  }
  h.manager.close();
  h.shield.close();
  assert.ok(h.views.every(v=>v.webContents.dead));
});

test('only a currently floating picture may restart silenced background playback',async()=>{
  const h=harness(), {wc}=h;
  const audio='https://rr1.googlevideo.com/videoplayback?mime=audio';
  const r=h.request(audio);h.decide();assert.deepEqual(r,[false]);
  h.sync(0);
  const tick=()=>new Promise(resolve=>setImmediate(resolve));
  wc.executeJavaScriptInIsolatedWorld=async()=>false;
  wc.emit('media-started-playing');
  await tick();
  assert.equal(wc.muted,true);
  wc.executeJavaScriptInIsolatedWorld=async()=>true;
  wc.emit('media-started-playing'); wc.emit('media-paused');
  await tick();
  assert.equal(wc.muted,true);
  wc.emit('media-started-playing');
  await tick();
  assert.equal(wc.muted,false);
  const next=h.request(audio+'&part=2');h.decide();assert.deepEqual(next,[false]);
  h.manager.close();h.shield.close();
});
