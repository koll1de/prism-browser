'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const {timingFor,tiktokSync}=require('../tools/chromium/app/tiktok-sync.cjs');
const {mediaProbe,mediaCommand}=require('../tools/chromium/app/player-probe.cjs');

const main='https://v1.tiktok.com/video';
const fast='https://media.tiktokcdn-eu.com/fast';
const post=(duration=19,seconds=9.691375)=>({
  video:{duration,playAddr:main},
  music:{original:true,preciseDuration:{preciseVideoDuration:seconds}},
});
test('a stretched TikTok edit needs two consistent clocks and an actual media source',()=>{
  assert.deepEqual(timingFor(post(),19.425146),{seconds:9.691375,choices:[main]});
  assert.equal(timingFor(post(),9.691375),null);
  assert.equal(timingFor(post(25),19.425146),null);
  assert.equal(timingFor(post(8,4),Infinity),null);
  assert.equal(timingFor(post(8,4),8.35),null);
  const clip=post(8,4);
  clip.music={duration:4,original:false,preciseDuration:{preciseDuration:4}};
  assert.equal(timingFor(clip,8),null);
  clip.music.original=true;
  assert.equal(timingFor(clip,8).seconds,4);
  delete clip.music.preciseDuration;
  assert.equal(timingFor(clip,8),null);
  assert.equal(timingFor(null,8),null);
});

test('choose a real high-frame-rate track before the default rendition',()=>{
  const clip=post(8,4);
  clip.video.bitrateInfo=[
    {BitrateFPS:30,PlayAddr:{UrlList:[main]}},
    {BitrateFPS:60,PlayAddr:{UrlList:[fast,fast]}},
    {BitrateFPS:120,PlayAddr:{UrlList:['http://test.invalid/']}},
  ];
  assert.deepEqual(timingFor(clip,8).choices,[fast,main]);
  clip.video.bitrateInfo[1].BitrateFPS=30;
  assert.equal(timingFor(clip,8,new Set([fast])).choices[0],fast);
  assert.equal(timingFor(clip,8,new Set(['https://outside.example/'])).choices[0],main);
  assert.equal(timingFor(clip,4),null);
});

test('a page cannot supply off-site URLs or activate the clock off TikTok',()=>{
  for (const address of ['http://v.tiktok.com/video','file:///c:/private','blob:https://v.tiktok.com/x',
      'https://tiktok.com.evil.test/','https://v.tiktok.com:8001/','https://user@v.tiktok.com/',undefined]) {
    const clip=post(8,4);
    clip.video.playAddr=address;
    assert.equal(timingFor(clip,8),null);
  }
  for(const url of ['http://www.tiktok.com','https://www.tiktok.com.invalid/','https://www.tiktok.com:8443']) {
    const env={location:new URL(url)};
    vm.runInNewContext(tiktokSync,env);
    assert.equal(env.__prismPicture,undefined);
  }
});

test('the Home player seeks on the audible timeline and drops stale corrections',()=>{
  const video={currentTime:1,duration:8,readyState:4,isConnected:true,volume:1,playbackRate:1};
  const page=vm.createContext({
    location:{hostname:'www.tiktok.com'},performance,navigator:{},__prismPicture:{current:{
      video,seconds:4,caption:'Dance',creator:'@artist'}},
    document:{title:'(99+)TikTok - Make Your Day',querySelectorAll:()=>[video]},
  });
  const result=vm.runInContext(mediaProbe,page);
  assert.equal(result.title,'Dance');
  assert.equal(result.artist,'@artist');
  assert.equal(result.duration,4);
  vm.runInContext(mediaCommand('seek',.5,result.version),page);
  assert.equal(video.currentTime,2);
  assert.equal(video.playbackRate,1);
  page.__prismPicture.current.video={};
  const ordinary=vm.runInContext(mediaProbe,page);
  assert.equal(ordinary.title,'TikTok');
  assert.equal(ordinary.duration,8);
});

// Run the actual isolated-world script with a deterministic clock. The site
// advances audio independently of the muted decoder, including on hidden tabs.
async function correctionFixture() {
  const root={pictureInPictureElement:null};
  const timers=new Map();
  let now=0;
  class Video extends EventTarget {
    constructor(paused) {
      super();
      Object.assign(this,{paused,style:{},duration:60,playbackRate:1,readyState:4,
        videoWidth:500,currentSrc:main,isConnected:true,time:0,seeks:0,loop:true});
    }
    after() {}
    closest() {return null;}
    getBoundingClientRect() {return {width:500,height:600,top:0,left:0,bottom:600,right:500};}
    getRootNode() {return root;}
    get currentTime(){return this.time;}
    set currentTime(t){this.seeks++;this.time=t;}
    play(){this.paused=false;return Promise.resolve();}
    pause(){this.paused=true;}
  }
  const video=new Video(false),picture=new Video(true);
  const host={style:{},isConnected:true,setAttribute(){},attachShadow:()=>({append(){}})};
  const id='1234567890123',item={...post(60,30),id};
  const state={textContent:JSON.stringify({ItemModule:{[id]:item}})};
  const document=Object.assign(new EventTarget(),{
    hidden:false,getElementById:name=>name==='SIGI_STATE'?state:null,
    querySelectorAll:()=>[video],createElement:tag=>tag==='video'?picture:host,
  });
  const env={document,URL,AbortController,HTMLVideoElement:Video,addEventListener(){},
    location:new URL('https://www.tiktok.com/@demo/video/'+id),
    innerWidth:900, innerHeight:720, getComputedStyle:()=>({}),
    ResizeObserver:class {observe(){} disconnect(){}},
    performance:{now:()=>now,getEntriesByType:()=>[]},
    setTimeout(fn,ms){timers.set(fn,now+ms);return fn;},
    clearTimeout(fn){timers.delete(fn);},
  };
  function advance(ms) {
    const until=now+ms;
    while (now<until) {
      const next=Math.min(until,...timers.values());
      for (const track of [video,picture]) {
        if (!track.paused) track.time+=(next-now)*track.playbackRate/1000;
      }
      now=next;
      for (const [fn,time] of timers) if (time<=now) {timers.delete(fn);fn();}
    }
  }
  function visibility(hidden) {
    document.hidden=hidden;
    document.dispatchEvent(new Event('visibilitychange'));
  }
  vm.runInNewContext(tiktokSync,env);
  advance(30);
  await Promise.resolve();
  assert.equal(env.__prismPicture.current.picture,picture);
  assert.equal(picture.playbackRate,2);
  return {video,picture,root,visibility,advance};
}

test('hidden corrected posts keep sound and loop without seeking the paused decoder',async()=>{
  const {video,picture,visibility,advance}=await correctionFixture();
  visibility(true);
  const seeks=picture.seeks;
  advance(10000);
  assert.equal(video.paused,false);
  assert.ok(Math.abs(video.currentTime-10.03)<.001);
  assert.equal(video.playbackRate,1);
  assert.equal(picture.paused,true);
  assert.equal(picture.seeks,seeks);
  advance(22000);
  assert.equal(video.seeks,1);
  assert.ok(Math.abs(video.currentTime-2.03)<.02);
  assert.equal(picture.seeks,seeks);
  visibility(false);
  assert.equal(picture.paused,false);
  assert.equal(picture.seeks,seeks+1);
  assert.ok(Math.abs(picture.currentTime-2*video.currentTime)<.1);
});

test('floating corrected pictures stay active in the background and park on PiP exit',async()=>{
  const {video,picture,root,visibility,advance}=await correctionFixture();
  visibility(true);
  advance(3000);
  root.pictureInPictureElement=picture;
  picture.dispatchEvent(new Event('enterpictureinpicture'));
  assert.equal(picture.paused,false);
  assert.ok(Math.abs(picture.currentTime-2*video.currentTime)<.1);
  root.pictureInPictureElement=null;
  picture.dispatchEvent(new Event('leavepictureinpicture'));
  const seeks=picture.seeks;
  advance(8000);
  assert.equal(picture.paused,true);
  assert.equal(video.paused,false);
  assert.equal(picture.seeks,seeks);
});
