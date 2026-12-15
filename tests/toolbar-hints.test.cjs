'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const shell = fs.readFileSync(require.resolve('../ui/prism.html'), 'utf8');
const source = shell.slice(shell.indexOf("const hint=$('#hint')"), shell.indexOf("document.addEventListener('pointerover',e=>", shell.indexOf('function queueHint(')));
const script = new vm.Script(source, {filename:'prism.html'});
function box(left,top,width,height) {
  return {left,top,width,height,right:left+width,bottom:top+height};
}

function harness(header, contentWidth=170) {
  const classes = new Set();
  const hint = {
    hidden:true, style:{}, classList:{add:k=>classes.add(k), remove:k=>classes.delete(k)},
    get offsetWidth() { return Math.min(contentWidth,parseFloat(this.style.maxWidth)||410); },
    get offsetHeight() { return classes.has('shellHint') ? 34 : 40; },
  };
  const elements = {'#hint':hint, '#chrome':{getBoundingClientRect:()=>header}, '#context':{hidden:true}};
  const scope = vm.createContext({
    $:s=>elements[s], innerWidth:header.width, innerHeight:800,
    performance:{now:()=>1}, clearTimeout(){}, setTimeout(fn){fn()},
  });
  script.runInContext(scope);
  return (button, {native=true, id='chrome', region=header, keyboard=false}={}) => {
    elements['#page .nativeHole'] = native;
    const el = {
      isConnected:true, dataset:{tip:'Toolbar control'}, getClientRects:()=>[button],
      getBoundingClientRect:()=>button, getAttribute:()=>null, hasAttribute:()=>true,
      closest:()=>({id,getBoundingClientRect:()=>region}),
      matches:q=>q===(keyboard?':focus-visible':':hover'),
    };
    scope.queueHint(el, keyboard?null:{x:button.left+5,y:button.top+5});
    assert.equal(hint.hidden,false);
    return box(parseFloat(hint.style.left),parseFloat(hint.style.top),hint.offsetWidth,hint.offsetHeight);
  };
}
function inside(label, box) {
  assert.ok(label.top>=box.top && label.bottom<=box.bottom && label.left>=box.left && label.right<=box.right,
    JSON.stringify({label,box}));
}

test('one-row toolbar hints sit beside the control and above the native page', () => {
  const header = box(0,0,880,54), show=harness(header,560);
  for (const x of [14,161,430,713,841]) {
    const button=box(x,10,34,34);
    const label=show(button,{keyboard:x===430});
    inside(label,header);
    assert.ok(label.right<button.left || label.left>button.right);
  }
});

test('two-row toolbar labels flip above navigation, below tabs and reset on Home', () => {
  const header=box(0,0,360,93), show=harness(header,400);
  const nav=box(320,52,32,32), tab=box(6,5,120,40);
  const above=show(nav), below=show(tab,{keyboard:true});
  inside(above,header);
  inside(below,header);
  assert.ok(above.bottom<nav.top && below.top>tab.bottom);
  const home=show(nav,{native:false});
  assert.equal(home.top,nav.bottom+8);
  assert.equal(home.height,40);
});

test('expanded sidebar and dock labels stay in their own areas, compact labels use the toolbar', () => {
  const header=box(0,0,1200,54), show=harness(header,350);
  for (const [id,region] of [['sidebar',box(0,54,236,746)],['downloads',box(850,60,340,730)]]) {
    inside(show(box(region.left+20,730,34,34),{id,region}),region);
  }
  inside(show(box(20,718,34,34),{id:'sidebar',region:box(0,54,72,746)}),header);
});
