'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');

// Drive the shipped player with synthetic IPC updates. Only the local DOM
// and clock are simulated, so the real click and slider handlers run.
const script=new vm.Script(fs.readFileSync(require.resolve('../tools/chromium/app/player-preload.cjs'),'utf8'));
function panel() {
  const nodes=new Map(),commands=[];
  let paint,now=0;
  function node() {
    const markup=new Map(),attrs={},classes=new Set();
    return {
      dataset:{},children:[],classes,style:{setProperty(){}},
      classList:{toggle:(k,on)=>on?classes.add(k):classes.delete(k)},
      setAttribute(k,v){attrs[k]=v;},getAttribute(k){return attrs[k];},removeAttribute(k){delete attrs[k];},
      append(child){this.children.push(child);child.remove=()=>this.children.splice(this.children.indexOf(child),1);},
      prepend(child){this.append(child);},get valueAsNumber(){return Number(this.value);},
      querySelector(key) {
        const id=key.match(/^\[data-id="(\d+)"\]$/)?.[1];
        if (id) return this.children.find(b=>String(b.dataset.id)===id);
        if (!markup.has(key)) markup.set(key,node());
        return markup.get(key);
      }
    };
  }
  const $=id=>{if(!nodes.has(id))nodes.set(id,node());return nodes.get(id);};
  $('tile').content={firstElementChild:{cloneNode:node}};
  const body=node();
  const ipcRenderer={on:(_,cb)=>{paint=cb;},send:(_,msg)=>commands.push(msg)};
  script.runInNewContext({
    require:()=>({ipcRenderer}),process:{isMainFrame:true},location:{href:'prism-ui://player/'},
    window:{addEventListener:(_,cb)=>cb()},performance:{now:()=>now},
    document:{body,activeElement:body,getElementById:$,createElement:node,addEventListener(){}},
    setInterval:()=>1,clearInterval(){}
  });
  return {$,commands,advance:ms=>{now+=ms;},show:(items,selected)=>paint(null,{items,selected,motion:true})};
}

const item=(id,changes={})=>({id,title:'Song '+id,host:'youtube.com',tile:id-1,
  position:60,duration:120,rate:1,volume:1,adjustable:true,controllable:true,...changes});

test('ten-second skips are precise even for long recordings and rapid successive clicks',()=>{
  for (const hours of [1,2,4,6,12]) {
    const {$,commands,show}=panel();
    const duration=hours*3600,position=duration/2;
    show([item(1,{duration,position})],1);
    for (const [direction,delta] of [['next',10],['next',20],['previous',10],['previous',0]]) {
      $(direction).onclick();
      const {action,value}=commands.at(-1);
      assert.equal(action,'seek');
      assert.ok(Math.abs(value*duration-position-delta)<1e-8);
    }
  }
});

test('skip clamps at each end and gives real track controls priority',()=>{
  const {$,commands,show}=panel();
  show([item(1,{position:2})],1);
  $('previous').onclick();
  assert.equal(commands.at(-1).value,0);
  show([item(2,{position:115})],2);
  $('next').onclick();
  assert.equal(commands.at(-1).value,1);
  show([item(3,{next:true,previous:true})],3);
  $('next').onclick();
  $('previous').onclick();
  assert.deepEqual(commands.slice(-2).map(c=>c.action),['next','previous']);
});

test('paused cards present Resume and do not advance the playback clock',()=>{
  const {$,commands,show,advance}=panel();
  show([item(1,{paused:true})],1);
  assert.equal($('play').title,'Resume');
  assert.equal($('play').querySelector('use').getAttribute('href'),'#play-icon');
  advance(5000);
  $('next').onclick();
  assert.equal(commands.at(-1).value*120,70);
  $('play').onclick();
  assert.equal(commands.at(-1).action,'play');
  show([item(1)],1);
  assert.equal($('play').title,'Pause');
});

test('the source strip numbers duplicate services and removes labels once distinct',()=>{
  const {$,show,commands}=panel();
  const first=item(1),second=item(2,{host:'music.youtube.com',paused:true}),third=item(3,{host:'soundcloud.com'});
  show([first,second,third],null);
  const buttons=$('sources').children;
  const marks=()=>buttons.map(b=>b.querySelector('.cover').dataset.number);
  assert.deepEqual(marks(),['1','2',undefined]);
  assert.ok(buttons[1].querySelector('.cover').classes.has('paused'));
  buttons[1].onclick();
  assert.equal(commands.at(-1).id,2);
  show([first,third],null);
  assert.deepEqual(marks(),[undefined,undefined]);
});
