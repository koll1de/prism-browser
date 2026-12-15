'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const {rescueSource,tiktokRescue}=require('../tools/chromium/app/tiktok-rescue.cjs');

const id='7717007269157686531', file='https://v16-webapp-prime.tiktok.com/video/a';
test('direct playback uses only the file of the post that failed',()=>{
  assert.equal(rescueSource({id,video:{playAddr:file}},id),file);
  assert.equal(rescueSource({id,video:{playAddr:'',PlayAddrStruct:{UrlList:[file]}}},id),file);
  assert.equal(rescueSource({id:'7717007269157686532',video:{playAddr:file}},id),null);
  assert.equal(rescueSource({id,video:{}},id),null);
  assert.equal(rescueSource(null,id),null);
  for (const playAddr of ['http://v16.tiktok.com/a','file:///c:/a','https://tiktok.com.evil.test/a',
    'https://v.tiktok.com:8443/a','https://user@v.tiktok.com/a']) {
    assert.equal(rescueSource({id,video:{playAddr}},id),null);
  }
});

test('direct playback never starts outside TikTok',()=>{
  for (const url of ['http://www.tiktok.com','https://www.tiktok.com.invalid/','https://www.tiktok.com:8443']) {
    const env={location:new URL(url)};
    vm.runInNewContext(tiktokRescue,env);
    assert.equal(env.__prismRescue,undefined);
  }
});
