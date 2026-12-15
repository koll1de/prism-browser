'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const vm=require('node:vm');
const {listenForVideo}=require('../tools/chromium/app/video-target.cjs');
const {setImmediate:next}=require('node:timers/promises');
const {capabilities,videoItems,installVideoMenu,saveOptions}=require('../tools/chromium/app/video-menu.cjs');
const {command}=require('../tools/chromium/app/policy.cjs');
const {videoDestination}=require('../tools/chromium/app/downloads.cjs');

const direct='https://media.example/movie.webm?key=private';
const state={id:1,src:direct,loop:true,controls:false,pip:false,canPip:true,frame:true,download:true};
const params={mediaType:'video',srcURL:direct,mediaFlags:{canSave:true},x:50,y:60};
const options=(s,p=params,preview=false)=>videoItems(s,capabilities(s,p,preview),preview,()=>{});

test('native menu has the video groups, checked states and PiP exit',()=>{
  const items=options(state);
  assert.deepEqual(items.map(i=>i.id||'-'),[
    'loop','controls','-','open','saveFrame','save','copyFrame','copy','pip','-','block','inspect'
  ]);
  assert.equal(items[0].checked,true);
  assert.equal(items[1].checked,false);
  assert.ok(items.every(i=>i.type==='separator'||i.enabled));
  const pip=options({...state,pip:true,canPip:false}).find(i=>i.id==='pip');
  assert.match(pip.label,/Exit/);
  assert.ok(pip.enabled);
});

test('streamed media has frame actions but no made-up address, download or open commands',()=>{
  for (const src of ['', 'blob:https://example.test/123', 'data:video/mp4,abc', 'javascript:1',
    'https://name:password@other.example/video', 'file:///ignored','prism-ui://shell/preview/1.webm']) {
    const list=options({...state,src},{mediaType:'none'});
    for (const item of list.filter(i=>['open','save','copy'].includes(i.id))) assert.equal(item.enabled,false);
    for (const item of list.filter(i=>['copyFrame','saveFrame'].includes(i.id))) assert.equal(item.enabled,true);
  }
  assert.equal(capabilities({...state,src:'https://example.test/list.m3u8'},{mediaType:'none'}).save,false);
  assert.equal(capabilities(state,{...params,srcURL:'https://other.example/'}).url,null);
  assert.equal(capabilities({...state,live:true},params).loop,false);
  assert.equal(capabilities({...state,live:true},params).save,false);
});

test('respect media restrictions, and keep Inspect and the picker out of the trusted preview',()=>{
  const flags={canLoop:false,canToggleControls:false,canSave:false,canShowPictureInPicture:false,inError:true};
  const items=options(state,{...params,mediaFlags:flags});
  for (const id of ['loop','controls','saveFrame','save','copyFrame','pip']) {
    assert.equal(items.find(i=>i.id===id).enabled,false);
  }
  const overlay=capabilities({...state,frame:false,canPip:false,download:false},{mediaType:'none'});
  assert.equal(overlay.frame,false); assert.equal(overlay.save,false); assert.equal(overlay.pip,false);
  const local=options(state,params,true);
  assert.ok(!local.some(i=>i.id==='inspect'||i.id==='block'));
  assert.ok(!local.find(i=>i.id==='open').enabled);
});

test('only a native save dialog can choose a local destination, with a matching file type',()=>{
  assert.equal(command({cmd:'reserve_video',tab:1,id:12,directory:'D:\\media'}),null);
  const dir='D:\\Media folder';
  assert.deepEqual(videoDestination(dir+'\\Clip.mp4',false),{name:'Clip.mp4',directory:dir});
  assert.equal(saveOptions(direct,dir).defaultPath,dir+'\\movie.webm');
  assert.equal(saveOptions(null,dir).defaultPath,dir+'\\Video frame.png');
  for(const path of ['setup.exe','watch?id=5','watch?name=audio.mp4']) {
    const options=saveOptions('https://site.test/'+path,dir);
    assert.equal(options.defaultPath,dir+'\\Video');
    assert.deepEqual(options.filters[0].extensions,['*']);
    assert.match(options.filters[0].name,/extension added/);
  }
  for (const name of ['CON','nul','com9','lpt0','setup.exe','bad.mp4.exe','bad.','test ']) {
    assert.equal(videoDestination(dir+'\\'+name,false,true),null);
  }
  assert.equal(videoDestination(dir+'\\Movie',true,true),null);
  assert.equal(videoDestination(dir+'\\Movie',false),null);
  assert.equal(saveOptions('https://site.test/CON.mp4',dir).defaultPath,dir+'\\Video.mp4');
  for(const name of ['C:\\a.exe','relative.mp4','D:\\a.png','D:\\..\\b.mp4','D:\\NUL.mp4',
    'D:\\a:stream.mp4','D:\\b\u202emp4.mp4','\\\\network\\file.mp4']) {
    assert.equal(videoDestination(name,false),null);
  }
  assert.equal(videoDestination('D:\\clip.mp4',true),null);
});

function mockMenu(extra={}) {
  let menu, active=true, value={...state};
  const calls=[];
  const frame={url:'https://example.test/',isDestroyed:()=>false};
  frame.top=frame;
  const wc=Object.assign(new EventEmitter(),{
    isDestroyed:()=>false,mainFrame:frame,downloadURL:url=>calls.push({name:'downloadURL',url}),
    async executeJavaScriptInIsolatedWorld(world,[{code}],gesture) {
      assert.equal(world,1001);
      const name=/__prismVideoTarget\?\.\("(\w+)"/.exec(code)?.[1];
      calls.push({name,gesture});
      return name==='take'?value:true;
    }
  });
  const control=installVideoMenu({wc,win:{isDestroyed:()=>false},active:()=>active,view:{getBounds:()=>({x:12,y:14})},
    Menu:{buildFromTemplate:items=>menu={items,popup(opts){this.options=opts;},closePopup(){this.closed=true;}}},
    open:url=>calls.push({name:'open',url}),clipboard:{writeText:url=>calls.push({name:'copy',url})},
    notify:message=>calls.push({name:'notice',message}),...extra});
  return {control,calls,frame,setActive:a=>active=a,setState:s=>value=s,
    async show(){menu=null;wc.emit('context-menu',{preventDefault(){}},{...params,frame});await next();return menu;},
    navigate:()=>wc.emit('did-start-navigation',{isMainFrame:true})};
}

test('clicks use the current originating video and navigation closes stale menus',async()=>{
  const m=mockMenu();
  const menu=await m.show();
  assert.equal(menu.options.x,62);assert.equal(menu.options.y,74);
  const invoke=id=>menu.items.find(i=>i.id===id).click();
  invoke('pip');await next();
  assert.ok(m.calls.find(call=>call.name==='pip'&&call.gesture));
  invoke('copy');await next();
  assert.equal(m.calls.find(call=>call.name==='copy').url,direct);
  m.navigate();assert.ok(menu.closed);
  invoke('open');await next();
  assert.ok(!m.calls.some(call=>call.name==='open'));
  m.setActive(false);
  assert.equal(await m.show(),null);
});

test('invalid, detached or replaced targets cannot receive a menu command',async()=>{
  const m=mockMenu();
  m.setState(null);assert.equal(await m.show(),null);
  m.setState({...state,id:'malformed'});assert.equal(await m.show(),null);
  m.setState(state);const menu=await m.show();
  m.frame.detached=true;
  menu.items.find(i=>i.id==='copy').click();await next();
  assert.ok(!m.calls.some(call=>call.name==='copy'));
  assert.equal(await m.show(),null);
});

test('only a confirmed save outlives menu cancellation, and never its original document',async()=>{
  let save;
  const m=mockMenu({app:{getPath:()=> 'D:\\Media'},
    dialog:{showSaveDialog:async()=>({canceled:false,filePath:'D:\\Media\\Movie.webm'})},
    saveAs:async args=>{save=args;return true;}});
  const menu=await m.show();
  menu.items.find(i=>i.id==='save').click();
  await next();
  m.setActive(false);
  m.control.cancel();
  assert.equal(save.current(),true);
  assert.equal(await save.prepare(),true);
  save.start();
  assert.equal(m.calls.find(call=>call.name==='downloadURL').url,direct);
  m.navigate();
  assert.equal(save.current(),false);
  assert.equal(await save.prepare(),false);
});

test('a change of tab while choosing a path cannot authorize a hidden tab to save',async()=>{
  let confirm,queued=false;
  const m=mockMenu({app:{getPath:()=> 'D:\\Media'},
    dialog:{showSaveDialog:()=>new Promise(resolve=>{confirm=resolve;})},
    saveAs:async()=>{queued=true;return true;}});
  (await m.show()).items.find(i=>i.id==='save').click();
  await next();
  m.setActive(false);
  m.control.cancel();
  confirm({canceled:false,filePath:'D:\\Media\\Movie.webm'});
  await next();
  assert.equal(queued,false);
});

function documentFixture(preview=false) {
  const listeners={};
  const window={addEventListener:(type,fn)=>{listeners[type]=fn;}};
  const document={pictureInPictureEnabled:true,elementsFromPoint:()=>[overlay],
    querySelectorAll:()=>[first,second]};
  class Element {
    closest(){return null;}
    getRootNode(){return document;}
  }
  class Video extends Element {
    constructor(y) {
      super();this.y=y;this.currentSrc=direct;this.isConnected=true;
      this.loop=false;this.controls=true;this.videoWidth=640;this.readyState=4;
    }
    getAttribute(){return this.currentSrc;}
    getBoundingClientRect(){return {top:this.y,bottom:this.y+80,left:10,right:100};}
    getClientRects(){return [this.getBoundingClientRect()];}
    checkVisibility(){return true;}
  }
  const first=new Video(0),second=new Video(100),overlay=new Element();
  const env={window,document,performance,Element,HTMLVideoElement:Video,
    getComputedStyle:()=>({pointerEvents:'none'})};
  vm.runInNewContext('('+listenForVideo.toString()+')('+preview+')',env);
  const right=(target=overlay,values={})=>{
    let consumed=false;
    listeners.contextmenu({button:2,clientX:45,clientY:120,composedPath:()=>[target],isTrusted:true,
      stopImmediatePropagation(){consumed=true;},...values});
    return consumed;
  };
  return {first,second,right,do:env.__prismVideoTarget,overlay};
}

test('a pointer-transparent player targets just the clicked picture, once, and rejects a replaced source',async()=>{
  const h=documentFixture();
  assert.ok(h.right());
  const state=await h.do('take');
  assert.equal(await h.do('take'),null);
  assert.ok(await h.do('loop',state.id));
  assert.equal(h.first.loop,false);
  assert.equal(h.second.loop,true);
  h.second.currentSrc='https://media.example/next.mp4';
  assert.equal(await h.do('controls',state.id),null);
  assert.equal(h.second.controls,true);
});

test('leave site menus, modal dialogs, synthetic events and wallpapers alone',async()=>{
  const h=documentFixture();
  assert.equal(h.right(h.first,{shiftKey:true}),false);
  assert.equal(h.right(h.first,{isTrusted:false}),false);
  assert.equal(h.right(h.overlay,{clientX:300}),false);
  h.overlay.closest=selector=>selector.startsWith('dialog')?{querySelectorAll:()=>[]}:null;
  assert.equal(h.right(),false);
  assert.equal(await h.do('take'),null);
  const home=documentFixture(true);
  home.first.id='wallpaper';
  assert.equal(home.right(home.first),false);
  home.first.id='tikTokVideo';
  assert.ok(home.right(home.first));
});
