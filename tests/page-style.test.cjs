'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {pageStyle,PAGE_RADIUS}=require('../tools/chromium/app/page-style.cjs');
const {command}=require('../tools/chromium/app/policy.cjs');

test('only known website scrollbar styles enter the layout',()=>{
  const shape={cmd:'sync',cur:1,show:true,modal:false,web:[1],rect:{x:1,y:1,w:600,h:400}};
  for(const [scrollbar,expected] of [['prism','prism'],['slim','slim'],['system','system'],['invalid','prism'],[null,'prism']])
    assert.equal(command({...shape,scrollbar}).scrollbar,expected);
});

test('native page clip tracks fullscreen and scrollbars follow navigations and quick changes',async()=>{
  const radii=[],sheets=[],removed=[];
  const wc=Object.assign(new EventEmitter(),{
    getURL:()=>'https://example.test/',isDestroyed:()=>false,
    insertCSS:(css,options)=>new Promise(resolve=>sheets.push({css,options,resolve})),
    async removeInsertedCSS(id){removed.push(id);},
  });
  const update=pageStyle({webContents:wc,setBorderRadius:r=>radii.push(r)});
  update(false);update(false);update(true);update(false);
  assert.deepEqual(radii,[PAGE_RADIUS,0,PAGE_RADIUS]);
  assert.equal(sheets.length,0);
  wc.emit('dom-ready');
  update(false,'slim');
  assert.match(sheets[0].css,/width:12px/);
  assert.match(sheets[1].css,/width:7px/);
  assert.match(sheets[1].css,/forced-colors:none/);
  assert.equal(sheets[1].options.cssOrigin,'user');
  sheets[1].resolve('slim');sheets[0].resolve('old');
  await new Promise(setImmediate);
  assert.deepEqual(removed,['old']);
  update(false,'system');
  assert.deepEqual(removed,['old','slim']);
  wc.emit('did-navigate');wc.emit('dom-ready');
  assert.equal(sheets.length,2);
  update(false,'prism');
  wc.emit('did-navigate');wc.emit('dom-ready');
  assert.equal(sheets.length,4);
  sheets[2].resolve('previous');sheets[3].resolve('new');
  await new Promise(setImmediate);
  assert.deepEqual(removed,['old','slim','previous']);
});
