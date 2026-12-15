'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {runInNewContext}=require('node:vm');
const {publicTrack,widgetRequest,status}=require('../tools/chromium/app/soundcloud-player.cjs');
const {soundCloudPageControls,playTarget,retryNestedOffline}=require('../tools/chromium/app/soundcloud-page.cjs');
const {installShield}=require('../tools/chromium/app/shield.cjs');
const {privacyBlock}=require('../tools/chromium/app/privacy.cjs');
const {playback}=require('../tools/chromium/app/playback.cjs');
const {command}=require('../tools/chromium/app/policy.cjs');

const site='https://soundcloud.com';
const embed='https://w.soundcloud.com/player/';
const license='https://license.media-streaming.soundcloud.cloud/playback/widevine';
const path='/an-artist/a_track-2';
const song=site+path;
const click={type:'mouseDown',button:'left',x:24,y:12};

test('a public track handoff carries only the artist and track slug',()=>{
  assert.equal(publicTrack(song+'/?si=attribution#t=1:00'),path);
  assert.equal(publicTrack('https://www.soundcloud.com'+path),path);
  for(const s of [null,site,site+'/an-artist',site+'/you/likes',site+'/settings/profile',
    site+'/an-artist/followers',site+'/an-artist/sets',site+'/an-artist/sets/mix',
    song+'/s-private',song+'?secret_token=private',song+'?s%65cret=q',song+'?auth=x',
    song+'?Code=secret',song+'%2Fs-private',site+'/auth/../artist/song',
    'https://x@soundcloud.com'+path,'https://soundcloud.com.example'+path,site+':4040'+path,
    'http://soundcloud.com'+path,'file:///artist/track',song+'\nstop',embed+'?url='+song]){
    assert.equal(publicTrack(s),null,s);
  }
});

test('the widget only loads its own track, SDK, media and license requests',()=>{
  const accepted=(kind,method,url)=>!!widgetRequest(path,kind,method,url);
  assert.ok(accepted('Document','GET',embed+'?url='+encodeURIComponent(song)));
  assert.ok(accepted('Script','GET',embed+'api.js'));
  assert.ok(accepted('Script','GET','https://widget.sndcdn.com/app.js'));
  assert.ok(accepted('Fetch','GET','https://api-widget.soundcloud.com/resolve'));
  assert.ok(accepted('Media','GET','https://playback.media-streaming.soundcloud.cloud/audio.m4s'));
  for(const [kind,method,url] of [
    ['Document','GET',embed+'?url='+song+'-other'],['Document','GET',song],['Document','GET',embed],
    ['Image','GET','http://i1.sndcdn.com/art.jpg'],['Script','GET','https://i1.sndcdn.com/app.js'],
    ['XmlHttpRequest','POST','https://api-widget.soundcloud.com/resolve'],
    ['Fetch','POST','https://playback.media-streaming.soundcloud.cloud/audio.m4s'],
    ['Script','GET',embed+'api.js?extra'],['Document','GET','https://example.net/'],
    ['Websocket','GET',embed],['Fetch','GET','file:///C:/test']
  ]) assert.equal(accepted(kind,method,url),false,url);
});

test('the widget accepts only the exact HTTPS license endpoint',()=>{
  for(const m of ['OPTIONS','POST']) assert.ok(widgetRequest(path,'XmlHttpRequest',m,license));
  for(const url of [license+'/other',license.replace('https','http'),license.replace('widevine','beacon'),
    license.replace('.cloud/', '.cloud.evil.test/'),license.replace('.cloud/', '.cloud:4000/'),
    license.replace('https://','https://test@')]) assert.equal(widgetRequest(path,'Fetch','POST',url),null);
  for(const method of ['PUT','DELETE']) assert.equal(widgetRequest(path,'Fetch',method,license),null);
});

function fixtureShield(src) {
  let owner={tab:123,url:src,generation:1}, hook;
  const messages=[],results=[],id=Symbol();
  const shield=installShield({session:{webRequest:{onBeforeRequest(fn){hook=fn;}}},
    getSource:k=>k===id||k===1?owner:null,online:()=>true,emit:()=>{},send:m=>{messages.push(m);return true;}});
  function reply(block=null,sameSite){shield.decision({id:messages.at(-1).id,block,sameSite})}
  const record=answer=>results.push(answer.cancel);
  const remote=(address,type='xhr',method='GET')=>hook({url:address,method,resourceType:type,webContentsId:1},record);
  const widget=(key=id)=>shield.playerRequest(key,widgetRequest(path,'Fetch','POST',license),record);
  return {shield,reply,remote,widget,messages,results,release(){owner=null}};
}

test('the widget is subject to live ownership, offline state and all Rust filter decisions',()=>{
  const h=fixtureShield(embed);
  h.widget(1);
  assert.deepEqual(h.results,[true]);
  assert.equal(h.messages.length,0);
  h.widget();
  assert.equal(h.messages[0].source,embed);
  assert.deepEqual(Object.keys(h.messages[0]).sort(),['cmd','id','kind','source','url']);
  h.reply();
  for(const block of [0,1,2]){h.widget();h.reply(block)}
  h.widget();h.release();h.reply();
  h.shield.close();h.widget();
  assert.deepEqual(h.results,[true,false,true,true,true,true,true]);
});

test('a site’s API on a sibling host goes through the filter lists like any other request',()=>{
  const h=fixtureShield('https://app.example.co.uk/account');
  h.remote('https://api.example.co.uk/view');
  assert.equal(h.messages.at(-1).sibling,undefined);
  h.reply(null);
  h.remote('https://api.example.co.uk/view');h.reply(2);
  assert.deepEqual(h.results,[false,true]);
  h.shield.close();
});

test('CDN, media and embed requests are left to the lists and known trackers stay blocked',()=>{
  const verdict=(url,kind='script')=>privacyBlock(new URL(url),'https://app.example.com/',kind);
  for(const [url,kind] of [['https://cdn.jsdelivr.net/npm/example@1/app.js','script'],
    ['https://cdnjs.cloudflare.com/ajax/libs/example/2/app.css','stylesheet'],
    ['https://upload.wikimedia.org/icon.png','image'],['https://eu-1.example.net/media/song.m4a','media'],
    [license,'xhr']]) assert.equal(verdict(url,kind),null,url);
  for(const url of ['https://www.google-analytics.com/analytics.js','https://static.hotjar.com/c/hotjar.js',
    'https://browser.sentry.io/api/1/envelope/']) assert.equal(verdict(url),'tracker',url);
  assert.equal(verdict('https://app.example.com/log','ping'),'tracker');
});

test('a quiet SoundCloud song keeps playing in the background and a long pause silences the tab',t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  let url=site+'/you/likes', muted=false;
  const wc=Object.assign(new EventEmitter(),{getURL:()=>url,isDestroyed:()=>false,isAudioMuted:()=>muted,
    setAudioMuted:on=>{muted=on},isCurrentlyAudible:()=>false});
  const gate=playback(wc);
  gate.select(true);
  gate.soundCloudPlaying();
  wc.emit('media-started-playing');
  gate.select(false);
  assert.ok(gate.playing && !muted);
  gate.resume();
  wc.emit('audio-state-changed',{}, {audible:false});
  t.mock.timers.tick(90000);
  assert.ok(gate.playing && !muted);
  wc.emit('media-paused');
  t.mock.timers.tick(9000);
  wc.emit('media-started-playing');
  t.mock.timers.tick(30000);
  assert.ok(gate.playing && !muted);
  wc.emit('media-paused');
  t.mock.timers.tick(16000);
  assert.ok(!gate.playing && muted);
  gate.select(true);
  gate.reset();
  url='https://example.net/';
  wc.emit('media-started-playing');
  gate.select(false);
  assert.ok(!gate.playing);
  wc.emit('destroyed');
});

test('the toolbar can request only the selected SoundCloud song by tab number',()=>{
  const msg={cmd:'soundcloud_download',tab:42};
  assert.deepEqual(command({...msg,url:song,filename:'test.wav',script:'noop'}),msg);
  for (const tab of [0,-1,'42',1.2,null,undefined]) assert.ok(!command({...msg,tab}));
});

function page({enabled=false,notice=false,href=song,hitForm=false}={}) {
  const events=[];
  const notices=notice?[{}]:[];
  const row={querySelector:()=>({href})};
  const button={
    isConnected:true,
    closest:sel=>sel.startsWith('form')?(hitForm?{}:null):sel.startsWith('.playButton')?button:
      sel.startsWith('.sound,')?row:null,
    matches:sel=>sel.startsWith('.sc-button-disabled')&&!enabled,
  };
  const waveform={closest:sel=>sel.includes('.waveform')?waveform:null,matches:()=>false};
  const doc={location:new URL(site+'/stream'),activeElement:button,
    elementFromPoint:(x,y)=>x===12&&y===6?button:x===40&&y===6?waveform:null,
    querySelectorAll:sel=>sel.startsWith('.drmLicenseError')?notices:[],
    querySelector:sel=>sel==='.playControl.playing'?{click:()=>events.push('stop skip')}:
      sel==='.playControls__play,.playControl'?{matches:()=>true,click:()=>events.push('pause site player')}:
      sel.includes('sliderWrapper')?{getAttribute:k=>k==='aria-valuenow'?'25':'100'}:null};
  const context={document:doc,location:doc.location,URL};
  let muted=false;
  const wc=Object.assign(new EventEmitter(),{getURL:()=>doc.location.href,getZoomFactor:()=>2,
    isDestroyed:()=>false,isCurrentlyAudible:()=>false,isAudioMuted:()=>muted,
    setAudioMuted(on){muted=on;events.push(on?'mute tab':'unmute tab')}});
  const tab={wc,generation:1,url:wc.getURL()};
  let active=true;
  const controller=soundCloudPageControls({tab,active:()=>active,place:()=>events.push('placed'),
    player:{forget:()=>events.push('forget')},wake:()=>events.push('wake'),
    evaluate:async(_,code)=>runInNewContext(code,context),
    output:{open:(_tab,url,level,changed)=>{
      events.push(['open',url,level]);
      return {track:publicTrack(url),info:{playing:true},
        started(){changed('playing')},close(){events.push('closed');changed('closed')},
        control(action){events.push(action)}};
    }}});
  return {controller,tab,events,context,notices,hide(){active=false}};
}

test('clicking the failed track stops auto-skip and hands off exactly once',async()=>{
  const h=page({notice:true,href:song+'?si=discard#t=1'});
  assert.deepEqual(h.events,[]);
  await h.controller.press(click);
  assert.deepEqual(h.events,['stop skip','forget',['open',song,.25],'placed']);
  h.tab.protectedAudio.started();
  await h.controller.press(click);
  assert.deepEqual(h.events.slice(-2),['wake','pause']);
  // The site starting its own audio never closes the song the user chose.
  h.tab.wc.emit('audio-state-changed',{audible:true});
  assert.ok(h.tab.protectedAudio);
  assert.equal(h.events.at(-1),'mute tab');
  h.tab.wc.emit('destroyed');
  assert.deepEqual(h.events.slice(-3),['unmute tab','closed','forget']);
});

test('a later DRM notice follows the clicked row, never a preexisting alert',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const h=page({enabled:true,notice:true});
  await h.controller.press({type:'keyDown',key:'Enter'});
  assert.deepEqual(h.events,[]);
  h.notices.push({});
  t.mock.timers.tick(130);
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(h.events,['stop skip','forget',['open',song,.25],'placed']);
  h.tab.wc.emit('destroyed');
  assert.equal(h.tab.protectedAudio,null);
});

test('a sign-in prompt cannot replace the original Play target during a trusted click',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const h=page({notice:true});
  const handlers={};
  Object.assign(h.context,{performance,setTimeout,MutationObserver:class {observe(){}}});
  Object.assign(h.context.document,{body:{},addEventListener:(name,fn)=>{handlers[name]=fn;}});
  h.tab.wc.emit('dom-ready');
  const down={button:0,clientX:12,clientY:6};
  handlers.pointerdown({...down,isTrusted:true});
  assert.deepEqual(h.events,[]);
  h.context.document.elementFromPoint=()=>null;
  await h.controller.press(click);
  assert.equal(h.tab.protectedAudio?.track,path);
  h.controller.stop();
  handlers.pointerdown({...down,isTrusted:false});
  await h.controller.press(click);
  assert.equal(h.tab.protectedAudio,null);
});

test('automatic skips are silenced and paused however late, and an intentional play takes over',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const turn=()=>new Promise(resolve=>setImmediate(resolve));
  const h=page({notice:true});
  await h.controller.press(click);
  const count=name=>h.events.filter(e=>e===name).length;
  // SoundCloud can skip through other protected songs for a long time
  // before one plays. Each start is muted at once and then paused.
  for (const wait of [300,60000,600000]) {
    t.mock.timers.tick(wait);
    h.tab.wc.emit('media-started-playing');
    assert.equal(h.events.at(-1),'mute tab');
    t.mock.timers.tick(260);
    await turn();
    assert.equal(h.events.at(-1),'pause site player');
    h.tab.wc.emit('media-paused');
    assert.equal(h.events.at(-1),'unmute tab');
    assert.ok(h.tab.protectedAudio);
  }
  assert.equal(count('pause site player'),3);
  // A pause that is already under way is not pressed a second time.
  h.tab.wc.emit('media-started-playing');
  h.tab.wc.emit('media-paused');
  t.mock.timers.tick(700);
  await turn();
  assert.equal(count('pause site player'),3);
  // An ordinary click on the page does not hand playback back to the site.
  await h.controller.press({...click,x:0});
  h.tab.wc.emit('media-started-playing');
  assert.ok(h.tab.protectedAudio);
  t.mock.timers.tick(260);
  await turn();
  h.tab.wc.emit('media-paused');
  // Clicking another song's waveform does.
  await h.controller.press({...click,x:80});
  h.tab.wc.emit('media-started-playing');
  assert.equal(h.tab.protectedAudio,null);
  assert.deepEqual(h.events.slice(-2),['closed','forget']);
});

test('a site player that will not pause stays muted until the protected song closes',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const turn=()=>new Promise(resolve=>setImmediate(resolve));
  const h=page({notice:true});
  await h.controller.press(click);
  h.tab.wc.emit('media-started-playing');
  for (let i=0;i<8;i++) {t.mock.timers.tick(450);await turn();}
  assert.equal(h.events.filter(e=>e==='pause site player').length,3);
  assert.equal(h.tab.wc.isAudioMuted(),true);
  h.tab.protectedAudio.close();
  assert.equal(h.tab.wc.isAudioMuted(),false);
});

test('only the matching protected warning closes after confirmed progress',async()=>{
  const h=page({notice:true});
  const dismissed=[];
  const warning=name=>({isConnected:true,matches:()=>true,querySelector:selector=>
    selector==='.gritter-close'?{click:()=>dismissed.push(name)}:null});
  h.notices[0]=warning('first');
  await h.controller.press(click);
  assert.deepEqual(dismissed,[]);
  h.notices.push(warning('unrelated'));
  h.tab.protectedAudio.started();
  assert.deepEqual(dismissed,['first']);
  h.controller.stop();
});

test('ordinary songs, hidden tabs, stale documents and unrelated gestures cannot launch a player',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for(const mode of ['ordinary','hidden','navigated','closed']){
    const h=page({enabled:true});
    await h.controller.press(click);
    if(mode!=='ordinary')h.notices.push({});
    if(mode==='hidden')h.hide();
    if(mode==='navigated')h.tab.generation++;
    if(mode==='closed')h.controller.stop();
    t.mock.timers.tick(150);
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(h.events,[],mode);
    h.controller.cancel();
  }
  for(const href of [song+'/s-private',site+'/you/likes','https://user@soundcloud.com'+path,song+'?secret_token=private']){
    const h=page({notice:true,href});
    await h.controller.press(click);
    assert.deepEqual(h.events,[]);
  }
  const h=page({notice:true});
  for(const input of [{...click,button:'right'},{...click,x:0},{type:'keyDown',key:' ',isAutoRepeat:true},
    {type:'keyDown',key:'Enter',control:true},{type:'keyDown',key:'a'}])await h.controller.press(input);
  assert.deepEqual(h.events,[]);
  const form=page({hitForm:true,notice:true});
  assert.equal(runInNewContext('('+playTarget.toString()+')(null)',form.context),null);
});

test('a nested offline document can retry once without changing the enclosing session',()=>{
  let reloads=0;
  const doc={title:'SoundCloud - Listen to music',readyState:'complete',
    location:new URL(site+'/n/discover'),body:{innerText:'Not available while you’re offline'},
    defaultView:{location:{reload(){reloads++}}}};
  const frame={contentDocument:doc};
  const context={navigator:{onLine:false},location:new URL(song),document:{querySelectorAll:()=>[frame]}};
  const run=()=>runInNewContext('('+retryNestedOffline.toString()+')()',context);
  assert.equal(run(),false);
  context.navigator.onLine=true;
  doc.location=new URL('https://unrelated.test/n/');
  assert.equal(run(),false);
  doc.location=new URL(site+'/n/');
  assert.equal(run(),true);
  assert.equal(run(),false);
  assert.equal(reloads,1);
});

test('Home clamps position and remembers the chosen level during mute',()=>{
  const sample={playing:true,position:144,duration:108,title:'A'.repeat(280),artist:'Artist',volume:0,lastVolume:.3};
  const value=status(sample);
  assert.equal(value.position,108);
  assert.equal(value.title.length,180);
  assert.equal(value.volume,.3);
  assert.equal(value.muted,true);
  assert.ok(value.previous && value.next);
  for(const change of [{volume:1.1},{volume:NaN},{duration:Infinity},{position:-1},{artist:{}},{playing:'false'}])
    assert.equal(status({...sample,...change}),null);
});

// Run the embedded page without a browser or any network. Control the
// SoundCloud callbacks independently of the WebView2 sampling timer.
function widgetClock() {
  const html=require('node:fs').readFileSync(require.resolve('../tools/chromium/soundcloud/Widget.html'),'utf8');
  const source=html.match(/<script nonce="@nonce@">([\s\S]+?)<\/script>/)[1].replace('@volume@','0.3');
  const listeners={},samples=[],calls=[],controls={volume:{},close:{}};
  const widget={
    bind(name,fn){listeners[name]=fn},
    play(){calls.push('play')}, pause(){calls.push('pause')},
    getDuration(fn){fn(108000)},getCurrentSound(fn){fn(null)},
    setVolume(level){calls.push(level)},seekTo(ms){calls.push(ms)},
    getPosition(fn){samples.push(fn)},
  };
  const names=['READY','PLAY','PAUSE','FINISH','ERROR','PLAY_PROGRESS','SEEK'];
  const Widget=Object.assign(()=>widget,{Events:Object.fromEntries(names.map(k=>[k,k]))});
  let now=0;
  const api=runInNewContext(source+'\n;({snapshot,transport})',{
    document:{getElementById:name=>controls[name]},SC:{Widget},performance:{now:()=>now},
  });
  return {listeners,samples,calls,controls,...api,tick(ms){now+=ms;return api.snapshot()}};
}

test('Home recovers a quiet widget clock without inventing time or overwriting a seek',()=>{
  const {listeners:events,samples,tick}=widgetClock();
  events.READY();
  events.PLAY();
  events.PLAY_PROGRESS({currentPosition:1000});
  assert.equal(tick(700).position,1);
  assert.equal(samples.length,0);
  assert.equal(tick(400).position,1);
  assert.equal(tick(400).position,1);
  assert.equal(samples.length,1);
  samples.shift()(2300);
  assert.equal(tick(10).position,2.3);
  tick(900);
  events.SEEK({currentPosition:65000});
  samples.shift()(3400);
  assert.equal(tick(10).position,65);
  tick(1000);
  samples.shift()(NaN);
  assert.equal(tick(1000).position,65);
  events.PAUSE();
  samples.shift()(68000);
  assert.equal(tick(2000).position,65);
  assert.equal(samples.length,0);
  events.PLAY();
  events.FINISH();
  const done=tick(2000);
  assert.ok(done.closed && done.finished);
  assert.equal(samples.length,0);
});

test('the widget uses the tab level, restores mute and closes on request',()=>{
  const {listeners:events,transport,controls,calls,snapshot}=widgetClock();
  events.READY();
  assert.deepEqual(calls,[30,'play']);
  transport('volume',.42);
  transport('mute');
  assert.equal(snapshot().volume,0);
  transport('mute');
  assert.equal(snapshot().volume,.42);
  transport('seek',.5);
  controls.close.onclick();
  assert.equal(snapshot().closed,true);
  assert.equal(!!snapshot().finished,false);
  assert.deepEqual(calls,[30,'play',42,0,42,54000,'pause']);
});

test('the site player pauses through its media element when the page has one, and skipped warnings close',()=>{
  const {pauseNative,dismissSkipped}=require('../tools/chromium/app/soundcloud-page.cjs');
  const log=[];
  const media={paused:false,pause(){this.paused=true;log.push('media')}};
  const hidden={style:{display:'none'},querySelector:()=>({click:()=>log.push('hidden')})};
  const shown={style:{},querySelector:()=>({click:()=>log.push('closed')})};
  const context={document:{
    querySelectorAll:sel=>sel==='audio,video'?[media]:[hidden,shown],
    querySelector:()=>({matches:()=>true,click:()=>log.push('button')})},
    __prismCloudBar:{active:()=>true}};
  context.globalThis=context;
  assert.equal(runInNewContext('('+pauseNative+')()',context),'media');
  // Nothing left playing in the page: only then is the button pressed.
  assert.equal(runInNewContext('('+pauseNative+')()',context),'button');
  assert.equal(runInNewContext('('+dismissSkipped+')()',context),1);
  context.__prismCloudClick={};
  assert.equal(runInNewContext('('+dismissSkipped+')()',context),0);
  assert.deepEqual(log,['media','button','closed']);
});
