'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const fs=require('node:fs');
const {EventEmitter}=require('node:events');
const {setTimeout:wait}=require('node:timers/promises');
const {mediaProbe,mediaCommand}=require('../tools/chromium/app/player-probe.cjs');
const {nowPlaying}=require('../tools/chromium/app/now-playing.cjs');
const {playerBounds}=require('../tools/chromium/app/player-window.cjs');
const {playerPage}=require('../tools/chromium/prepare.cjs');
const {playback}=require('../tools/chromium/app/playback.cjs');

const element=(options={})=>({
  isConnected:true, readyState:4, duration:90, currentTime:23, paused:false,
  ended:false, muted:false, volume:.86, playbackRate:1,
  pause(){this.paused=true;},async play(){this.paused=false;}, ...options
});
function site(hostname,media=[],nodes={}) {
  const scope=vm.createContext({
    Event, performance, location:{hostname},
    document:{
      title:'Daybreak - YouTube', images:[],
      querySelector:s=>nodes[s],querySelectorAll:s=>s==='audio,video'?media:[]
    },
    navigator:{mediaSession:{metadata:null,playbackState:'none'}},
  });
  const read=()=>vm.runInContext(mediaProbe,scope);
  const control=(name,value,version)=>vm.runInContext(mediaCommand(name,value,version),scope);
  return {scope,read,control};
}

test('the player cannot turn page text, numeric input or an unknown command into script',()=>{
  for (const arg of [NaN,-.01,Infinity,1.1,'0);alert(1)','1',null,{}]) {
    assert.equal(mediaCommand('volume',arg,1),null);
    assert.equal(mediaCommand('seek',arg,1),null);
  }
  for (const name of [undefined,'toString','load','new_tab','pause()','__proto__']) {
    assert.equal(mediaCommand(name,0,1),null);
  }
  assert.equal(mediaCommand('play',0,-1),null);
  assert.equal(mediaCommand('pause',0,1.1),null);
  assert.ok(mediaCommand('volume',0,1));
  assert.ok(mediaCommand('seek',1,1));
  const html=playerPage(fs.readFileSync(require.resolve('../ui/prism.html'),'utf8'));
  assert.doesNotMatch(html,/<script\b|<iframe\b|src="https?:|@import/);
  assert.match(html,/@font-face/);
  assert.match(html,/<span id="fill" aria-hidden="true"><\/span>/);
  assert.doesNotMatch(html,/@keyframes ripple|corner-shape:\s*squircle|#ff947e/);
});

test('YouTube-style media controls target the playing element and reject its stale version',()=>{
  const video=element(), preview=element({muted:true});
  const media=[preview,video];
  const known={clicks:0,click(){this.clicks++;},getAttribute(){},getClientRects(){return [1];}};
  const h=site('www.youtube.com',media,{'.ytp-next-button':known});
  const s=h.read();
  assert.equal(s.title,'Daybreak');
  assert.equal(s.next,true);
  assert.equal(s.previous,false);
  h.control('next',0,s.version);
  assert.equal(known.clicks,1);
  h.control('volume',.4,s.version);
  h.control('seek',.5,s.version);
  h.control('pause',0,s.version);
  assert.equal(video.paused,true);
  assert.equal(video.volume,.4);
  assert.equal(preview.volume,.86);
  assert.equal(video.currentTime,45);
  h.control('play',0,s.version);
  assert.equal(video.paused,false);
  video.isConnected=false;
  const replacement=element();
  media.splice(1,1,replacement);
  assert.equal(h.control('pause',0,s.version),null);
  assert.equal(replacement.paused,false);
  assert.notEqual(h.read().version,s.version);
});

test('Home keeps time and volume when a SoundCloud queue hands off to detached native playback',()=>{
  const hits=[];
  const button={click(){hits.push('play')},classList:{contains:()=>true},getAttribute(){},getClientRects(){return [1]}};
  const h=site('soundcloud.com',[],{'.playControl':button,'.playbackSoundBadge__titleLink [aria-hidden=true]':{textContent:'Regular'}});
  const state={path:'/band/first',position:35,duration:140,adjustable:true,muted:false,volume:.38};
  h.scope.__prismCloudBar={nativeStatus:()=>state,nativeControl(action,value){hits.push([action,value]);return true}};
  const first=h.read();
  assert.deepEqual([first.title,first.position,first.duration,first.volume,first.adjustable,first.playing],
    ['Regular',35,140,.38,true,true]);
  h.control('seek',.6,first.version);
  h.control('mute',0,first.version);
  h.control('volume',.4,first.version);
  assert.deepEqual(hits,[['seek',.6],['mute',0],['volume',.4]]);
  state.path='/band/second';
  state.muted=true;
  const second=h.read();
  assert.equal(second.muted,true);
  assert.notEqual(first.version,second.version);
  assert.equal(h.control('volume',.1,first.version),null);
  assert.equal(hits.length,3);
});

test('Spotify-style player reads the displayed track and uses only available controls',()=>{
  const toggle={clicks:0,click(){this.clicks++;},getAttribute(){},getClientRects(){return [1];}};
  const slider=(max,valueAsNumber)=>({min:'0',max,valueAsNumber,events:[],dispatchEvent(e){this.events.push(e.type);}});
  const progress=slider('120000',30000),volume=slider('1',.6);
  const nodes={
    '[data-testid="control-button-playpause"]':toggle,
    '[data-testid="context-item-info-title"]':{textContent:'Nova'},
    '[data-testid="context-item-info-artist"]':{textContent:'Wave'},
    '[data-testid="playback-progressbar"] input[type=range]':progress,
    '[data-testid="volume-bar"] input[type=range]':volume,
    '[data-testid="playback-duration"]':{textContent:'2:00'},
  };
  const h=site('open.spotify.com',[],nodes);
  h.scope.navigator.mediaSession.playbackState='playing';
  const s=h.read();
  assert.deepEqual([s.title,s.artist,s.position,s.duration,s.controllable,s.adjustable],['Nova','Wave',30,120,true,true]);
  h.control('pause',0,s.version);
  assert.equal(toggle.clicks,1);
  h.control('seek',.5,s.version);
  assert.equal(progress.valueAsNumber,60000);
  assert.deepEqual(progress.events,['input','change']);
  h.control('volume',.2,s.version);
  assert.equal(volume.valueAsNumber,.2);
  h.control('mute',0,s.version);
  assert.equal(volume.valueAsNumber,0);
  h.control('mute',0,s.version);
  assert.equal(volume.valueAsNumber,.2);
  const third=site('open.spotify.com.example.com',[],nodes);
  assert.equal(third.read().controllable,false);
  third.control('pause',0,0);
  assert.equal(toggle.clicks,1);
});

test('a Spotify preview has a working transport even when the audio is detached',()=>{
  const toggle={state:'Pause',getAttribute(){return this.state;},getClientRects(){return [1];},
    click(){this.state=this.state==='Pause'?'Play':'Pause';}};
  const h=site('open.spotify.com',[],{
    'button[data-testid="play-pause-button"]':toggle,
    '[data-testid="entity-title"]':{textContent:'Ocean'},
    '[data-testid="subtitle"]':{textContent:'Delta'}
  });
  const s=h.read();
  assert.deepEqual([s.title,s.artist,s.controllable,s.playing],['Ocean','Delta',true,true]);
  h.control('pause',0,s.version);
  assert.equal(h.read().playing,false);
  h.control('play',0,s.version);
  assert.equal(h.read().playing,true);
});

test('muted autoplay and an empty page do not create a transport',()=>{
  const h=site('news.test',[element({muted:true})]);
  assert.equal(h.read().element,false);
  assert.equal(h.read().playing,false);
});

test('only readable image data becomes artwork and unavailable cover art is harmless',()=>{
  const h=site('radio.test',[element({videoWidth:300,videoHeight:200})]);
  h.scope.navigator.mediaSession.metadata={title:'A'.repeat(220),artist:'Band',artwork:[{src:'https://remote.test/art'}]};
  h.scope.document.createElement=()=>({getContext(){return {drawImage(){throw Error('tainted');}};}});
  const s=h.read();
  assert.equal(s.title.length,180);
  assert.equal(s.art,'');
  assert.equal(JSON.stringify(s).includes('remote.test'),false);
  assert.equal(h.read().art,undefined);
  h.control('pause',0,s.version);
  assert.equal(h.read().art,undefined);
  h.control('play',0,s.version);
  assert.equal(h.read().art,'');
});

test('compact bounds stay in the page and a short Home permits deliberate expansion',()=>{
  const state={items:[{id:1},{id:2}],selected:1};
  const page={rect:{x:12,y:90,w:1000,h:700},home:true};
  const card=playerBounds(page,state);
  assert.equal(playerBounds({...page,home:false},state),null);
  assert.equal(playerBounds({rect:page.rect},{...state,selected:null}),null);
  assert.equal(card.x+card.width,994);
  assert.equal(card.y+card.height,772);
  assert.equal(card.expanded,true);
  const small={rect:{x:6,y:50,w:348,h:424},home:true,horizontal:true};
  assert.equal(playerBounds(small,state).width,110);
  assert.equal(playerBounds(small,state,1).expanded,true);
  const expanded=playerBounds(small,state,1);
  assert.equal(expanded.height,98);
  assert.equal(card.height,112);
  const many=playerBounds(small,{items:Array.from({length:18}),selected:null});
  assert.equal((many.width+6)%58,0,'Scroll by whole shortcut buttons');
  assert.ok(expanded.x+expanded.width<=small.rect.x+small.rect.w-52);
  assert.ok(expanded.y+expanded.height<=small.rect.y+small.rect.h-10);
  assert.equal(playerBounds(page,{...state,selected:null}).width,110);
  assert.equal(playerBounds({...page,blocked:true},state),null);
  assert.equal(playerBounds(page,{items:[],selected:null}),null);
  assert.equal(playerBounds({...page,rect:{w:0,h:0}},state),null);
});

function tab(id) {
  const wc=Object.assign(new EventEmitter(),{
    isDestroyed:()=>false, isCurrentlyAudible:()=>true, getTitle:()=>'Music',
    isAudioMuted:()=>false,setAudioMuted(){},setBackgroundThrottling(){}
  });
  return {tab:id,wc,generation:1,url:'https://player.test/',playback:playback(wc)};
}
async function until(fn) {
  for (let i=0;i<60;i++) {if (fn())return;await wait(15);}
  assert.fail('Timed out waiting for the media watcher');
}
test('only Home reads playing tabs and a paused source cannot flash on return',async()=>{
  const a=tab(1), paints=[];
  let playing=true, reads=0;
  const h=nowPlaying({online:()=>true,emit(){},render:v=>paints.push(v),
    evaluate:async()=>{
      reads++;
      return {title:'Alpha',element:true,playing,version:1,controllable:true};
    }
  });
  h.watch(a);
  a.wc.emit('media-started-playing');
  await wait(150);
  assert.equal(reads,0);
  assert.equal(paints.length,0);
  h.setHome(true);
  await until(()=>paints.at(-1)?.items.length===1);
  const id=paints.at(-1).selected;
  h.setHome(false);
  assert.equal(paints.at(-1).items.length,0);
  await h.control({action:'pause',id});
  playing=false;
  a.wc.emit('media-paused');
  await wait(120);
  assert.equal(reads,1);
  h.setHome(true);
  await until(()=>reads===2);
  assert.equal(paints.filter(p=>p.items.length).length,1);
  h.forget(a);
});
test('on Home, two simultaneous sources start as icons and only playing sources count',async()=>{
  const a=tab(1),b=tab(2),paints=[];
  const h=nowPlaying({online:()=>true,emit(){},render:v=>paints.push(v),
    evaluate:async wc=>({title:'Track '+wc.id,element:true,playing:!wc.paused,version:1,controllable:true})
  });
  for (const t of [a,b]) {h.watch(t);t.wc.emit('media-started-playing');}
  h.setHome(true);
  await until(()=>paints.length);
  assert.equal(paints[0].items.length,2);
  assert.equal(paints[0].selected,null);
  const last=paints[0].items[1].id;
  b.wc.paused=true;b.wc.emit('media-paused');
  await until(()=>paints.at(-1).items.length===1);
  assert.notEqual(paints.at(-1).selected,last);
  a.wc.paused=true;a.wc.emit('media-paused');
  await until(()=>!paints.at(-1).items.length);
  assert.equal(paints.at(-1).selected,null);
});
test('a late read from a previous Home visit cannot repopulate the player',async()=>{
  const a=tab(1),paints=[];
  let finish,reads=0;
  const h=nowPlaying({online:()=>true,emit(){},render:v=>paints.push(v),evaluate:async()=>{
    if (++reads===1) return new Promise(ok=>{finish=ok;});
    return {element:true,playing:false,ended:true,version:1};
  }});
  h.watch(a);a.wc.emit('media-started-playing');
  h.setHome(true);
  await until(()=>finish);
  h.setHome(false);h.setHome(true);
  finish({title:'Stale',element:true,playing:true,version:1});
  await until(()=>reads===2);
  assert.ok(paints.every(p=>!p.items.length));
  h.forget(a);
});
test('new sessions collapse, only the selected source responds and a closed source is retired',async()=>{
  let model;
  const commands=[], events=[];
  const h=nowPlaying({online:()=>true,render:v=>{model=v;},emit:e=>events.push(e),
    evaluate:async(wc,code)=>{
      if(code!==mediaProbe){commands.push(wc);return true;}
      return {title:'One',duration:81,position:30,playing:true,version:1,controllable:true,element:true};
    }
  });
  const a=tab(1),b=tab(2);
  h.setHome(true);
  h.watch(a);h.watch(b);
  assert.equal(model,undefined);
  a.wc.emit('media-started-playing');
  await until(()=>model?.items.length===1);
  assert.equal(model.selected,model.items[0].id);
  b.wc.emit('media-started-playing');
  await until(()=>model.items.length===2);
  assert.equal(model.selected,null);
  const id=model.items[1].id;
  await h.control({action:'expand',id});
  await h.control({action:'pause',id:model.items[0].id});
  assert.equal(commands.length,0);
  await h.control({action:'pause',id});
  assert.deepEqual(commands,[b.wc]);
  await h.control({action:'open',id});
  assert.deepEqual(events,[{evt:'selectSource',tab:2}]);
  await h.control({action:'collapse',id});
  assert.equal(model.selected,null);
  h.forget(b);
  await h.control({action:'pause',id});
  assert.equal(commands.length,1);
  h.forget(a);
  assert.equal(model.items.length,0);
});
test('a returning source keeps its tile and rejects commands from the previous player',async()=>{
  const a=tab(1);
  let model;
  const h=nowPlaying({online:()=>true,render:v=>{model=v;},emit(){},
    evaluate:async()=>({playing:true,version:1,element:true,controllable:true})
  });
  h.setHome(true);
  h.watch(a);
  a.wc.emit('media-started-playing');
  await until(()=>model?.items.length);
  const old=model.items[0];
  h.forget(a);
  a.wc.emit('media-started-playing');
  await until(()=>model.items.length);
  assert.ok(Number.isInteger(old.tile));
  assert.equal(model.items[0].tile,old.tile);
  assert.notEqual(model.selected,old.id);
  await h.control({action:'collapse',id:old.id});
  assert.equal(model.selected,model.items[0].id);
  h.forget(a);
});
test('turning up a playing background source restores the tab audio after silence',async()=>{
  const a=tab(1);
  let muted=false,model;
  a.wc.isCurrentlyAudible=()=>false;
  a.wc.isAudioMuted=()=>muted;
  a.wc.setAudioMuted=value=>{muted=value;};
  const h=nowPlaying({online:()=>true,render:v=>{model=v;},emit(){},
    evaluate:async(_wc,code)=>code===mediaProbe ? {
      title:'Local',playing:true,version:1,element:true,adjustable:true,muted:true,volume:.5
    } : true
  });
  h.setHome(true);
  h.watch(a);
  a.playback.select(true);
  a.wc.emit('media-started-playing');
  await until(()=>model?.selected);
  for (const [action,value] of [['mute'],['volume',.4]]) {
    a.playback.select(false);
    assert.equal(muted,true);
    await h.control({action:'volume',value:0,id:model.selected});
    assert.equal(muted,true);
    await h.control({action,value,id:model.selected});
    assert.equal(muted,false);
    assert.equal(a.playback.playing,true);
    a.playback.select(true);
  }
  h.forget(a);
});
test('a late probe cannot revive a previous document or closed tab',async()=>{
  let resolveProbe, renders=0;
  const h=nowPlaying({online:()=>true,render:()=>renders++,emit(){},evaluate:()=>new Promise(ok=>{resolveProbe=ok;})});
  const a=tab(1);
  h.setHome(true);
  h.watch(a);a.wc.emit('media-started-playing');
  await until(()=>!!resolveProbe);
  a.generation++;
  h.forget(a);
  resolveProbe({title:'Stale',playing:true,element:true});
  await wait(50);
  assert.equal(renders,0);
});

async function homeFixture(t) {
  t.mock.timers.enable({apis:['Date','setTimeout'],now:100000});
  const tick=async ms=>{t.mock.timers.tick(ms);await new Promise(setImmediate);};
  const a=tab(1);
  let muted=false,model;
  const audio=element({
    currentSrc:'https://player.test/first.mp3',
    pause(){this.paused=true;a.wc.emit('media-paused');},
    async play(){this.paused=false;a.wc.emit('media-started-playing');}
  });
  a.wc.isCurrentlyAudible=()=>!audio.paused;
  a.wc.isAudioMuted=()=>muted;
  a.wc.setAudioMuted=value=>{muted=value;};
  const page=site('player.test',[audio]);
  const hub=nowPlaying({online:()=>true,render:v=>{model=v;},emit(){},
    evaluate:async(_,code)=>vm.runInContext(code,page.scope)});
  t.after(()=>{hub.forget(a);a.wc.emit('destroyed');});
  hub.watch(a);
  a.playback.select(true);
  a.playback.remember({kind:'media',method:'GET',url:new URL(audio.currentSrc)});
  a.wc.emit('media-started-playing');
  a.playback.select(false);
  hub.setHome(true);
  await tick(1);
  const id=model.selected;
  assert.ok(id);
  const command=async action=>{await hub.control({id,action});await tick(1);};
  return {a,hub,audio,tick,command,item:()=>model.items[0]};
}

test('Home Pause keeps one frozen source briefly and Resume restores specifically its audio',async t=>{
  const {a,audio,tick,command,item}=await homeFixture(t);
  await command('pause');
  assert.ok(audio.paused && item().paused && a.wc.isAudioMuted());
  await tick(8000);
  assert.equal(item().position,23);
  await command('play');
  assert.ok(!audio.paused && !item().paused && !a.wc.isAudioMuted());
  await tick(2000);
  assert.equal(item().paused,false);
  audio.pause();
  await tick(100);
  assert.equal(item(),undefined,'site pause did not originate on Home');
});

test('manual Home Pause expires after nine seconds and ignores late Resume',async t=>{
  const {audio,tick,command,item}=await homeFixture(t);
  await command('pause');
  await tick(8998);
  assert.equal(item().paused,true);
  await tick(2);
  assert.equal(item(),undefined);
  await command('play');
  assert.equal(audio.paused,true);
});

test('a paused card never survives leaving Home',async t=>{
  const {hub,tick,command,item}=await homeFixture(t);
  await command('pause');
  hub.setHome(false);
  hub.setHome(true);
  await tick(1);
  assert.equal(item(),undefined);
});

test('reusing a paused media element for a new file invalidates the old Resume',async t=>{
  const {audio,command,item}=await homeFixture(t);
  await command('pause');
  audio.currentSrc='https://player.test/next.mp3';
  await command('play');
  assert.equal(audio.paused,true);
  assert.equal(item(),undefined);
});

test('ended media cannot use the manual pause grace period',async t=>{
  const {audio,tick,command,item}=await homeFixture(t);
  await command('pause');
  audio.ended=true;
  await tick(1000);
  assert.equal(item(),undefined);
});
