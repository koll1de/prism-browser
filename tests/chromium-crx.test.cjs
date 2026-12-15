'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const {crc32,deflateRawSync} = require('node:zlib');
const modulePath = require.resolve('../tools/chromium/app/crx.cjs');
const production = require(modulePath);
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
function keys(type) {
  const {publicKey,privateKey} = crypto.generateKeyPairSync(type,
    type === 'rsa' ? {modulusLength:2048} : {namedCurve:'prime256v1'});
  const der = publicKey.export({format:'der',type:'spki'});
  const hash = digest(der);
  return {type:type==='rsa'?2:3,der,privateKey,hash,
    id:hash.slice(0,32).replace(/./g,c => String.fromCharCode(97+parseInt(c,16)))};
}
const store=keys('ec'), dev=keys('rsa'), alternate=keys('ec');
// Compile a separate fixture verifier bound to a locally generated public
// key. No override or fallback for fixture keys exists in the shipped module.
const pin='61f7f2a6bfcf74cd0bc1fe2497cc9b04254c658f79f2145392867ea8366367cf';
const source=fs.readFileSync(modulePath,'utf8');
assert.ok(source.includes(pin));
const fake={exports:{}};
vm.compileFunction(source.replace(pin,store.hash),['require','module'])(require,fake);
const {unpackCrx}=fake.exports;

const u32=n=>{const b=Buffer.alloc(4);b.writeUInt32LE(n);return b;};
function varint(value) {
  const out=[];
  while (value>=128) {out.push(128+(value&127));value>>>=7;}
  return Buffer.from([...out,value]);
}
const field=(key,data)=>Buffer.concat([varint(key*8+2),varint(data.length),data]);
function sign(zip, declared=dev, proofs=[declared,store], extra=Buffer.alloc(0)) {
  const signed=field(1,Buffer.from(declared.hash.slice(0,32),'hex'));
  const bytes=Buffer.concat([Buffer.from('CRX3 SignedData\0'),u32(signed.length),signed,zip]);
  const keys=proofs.map(k=>field(k.type,Buffer.concat([
    field(1,k.der),field(2,crypto.sign('sha256',bytes,k.privateKey))])));
  const header=Buffer.concat([...keys,extra,field(10000,signed)]);
  return Buffer.concat([Buffer.from('Cr24'),u32(3),u32(header.length),header,zip]);
}
const manifest={manifest_version:3,name:'Offline fixture',version:'1.0'};
const main={name:'manifest.json',value:JSON.stringify(manifest)};
function archive(items) {
  const local=[], central=[];
  let offset=0;
  for (const item of items) {
    const name=Buffer.from(item.name), localName=Buffer.from(item.localName||item.name);
    const body=Buffer.from(item.value||''), data=item.deflate?deflateRawSync(body):body;
    const l=Buffer.alloc(30), c=Buffer.alloc(46), desc=item.descriptor;
    l.writeUInt32LE(0x04034b50);l.writeUInt16LE(20,4);
    l.writeUInt16LE(0x800|(desc?8:0)|(item.flags||0),6);
    l.writeUInt16LE(item.deflate?8:0,8);
    const info=Buffer.concat([u32(item.crc??crc32(body)),u32(data.length),u32(item.size??body.length)]);
    if (!desc) info.copy(l,14);
    l.writeUInt16LE(localName.length,26);
    c.writeUInt32LE(0x02014b50);c.writeUInt16LE(0x314,4);
    l.copy(c,6,4,14);info.copy(c,16);c.writeUInt16LE(name.length,28);
    c.writeUInt32LE(item.attr||0,38);c.writeUInt32LE(item.offset??offset,42);
    const chunk=Buffer.concat([l,localName,data,...(desc?[u32(0x08074b50),info]:[])]);
    local.push(chunk);central.push(c,name);offset+=chunk.length;
  }
  const index=Buffer.concat(central), end=Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);end.writeUInt16LE(items.length,8);end.writeUInt16LE(items.length,10);
  end.writeUInt32LE(index.length,12);end.writeUInt32LE(offset,16);
  return Buffer.concat([...local,index,end]);
}
function staging(t) {
  const tmp=fs.realpathSync.native(os.tmpdir());
  const dir=fs.mkdtempSync(path.join(tmp,'prism-crx-test-'));
  t.after(()=>{
    assert.equal(path.dirname(fs.realpathSync.native(dir)),tmp);
    assert.match(path.basename(dir),/^prism-crx-test-[A-Za-z0-9]{6}$/);
    fs.rmSync(dir,{recursive:true});
  });
  return path.join(dir,'staged');
}

test('only the production Web Store publisher proof is trusted at runtime',t=>{
  const output=staging(t), zip=archive([main]);
  assert.throws(()=>production.unpackCrx(sign(zip),dev.id,output),/publisher/);
  assert.throws(()=>unpackCrx(sign(zip,dev,[dev]),dev.id,output),/publisher/);
  assert.throws(()=>unpackCrx(sign(zip,dev,[store]),dev.id,output),/developer/);
  assert.throws(()=>unpackCrx(sign(zip,dev,[alternate,store]),dev.id,output),/developer/);
  assert.throws(()=>unpackCrx(sign(zip),alternate.id,output),/does not match/);
  assert.throws(()=>unpackCrx(sign(zip),'invalid',output),/Invalid extension ID/);
  assert.equal(fs.existsSync(output),false);
});

test('signed RSA and EC fixtures retain their verified extension ID and content',t=>{
  const out=staging(t);
  for (const key of [dev,alternate]) {
    const dir=out+key.type, value='Local content';
    const file=sign(archive([main,{name:'pages/',attr:0x41ed0010},
      {name:'pages/language/é.txt',value,deflate:true,descriptor:true}]),key);
    const result=unpackCrx(file,key.id,dir);
    const text=fs.readFileSync(path.join(dir,'manifest.json'),'utf8');
    assert.equal(result.id,key.id);
    assert.deepEqual(result.manifest,{...manifest,key:key.der.toString('base64')});
    assert.deepEqual(JSON.parse(text),result.manifest);
    assert.equal(result.sha256,digest(file));
    assert.equal(result.files,2);
    assert.equal(result.bytes,Buffer.byteLength(text+value));
    assert.equal(fs.readFileSync(path.join(dir,'pages/language/é.txt'),'utf8'),value);
    assert.throws(()=>unpackCrx(file,key.id,dir),/exist/i);
    assert.equal(fs.readFileSync(path.join(dir,'manifest.json'),'utf8'),text);
  }
});

test('rejects altered signatures, ambiguous headers, unsupported formats and mismatched keys',t=>{
  const dir=staging(t), zip=archive([main]), file=sign(zip);
  for(const off of [0,4,8,12,350,file.length-5]){
    const changed=Buffer.from(file);changed[off]^=1;
    assert.throws(()=>unpackCrx(changed,dev.id,dir));
  }
  for(const extra of [field(10000,Buffer.from('duplicate')),Buffer.from([0x80,0x80,0x80,0x80,0x80]),
    field(4,Buffer.from('504b0506','hex')),field(4,Buffer.from('504b0606','hex'))]){
    assert.throws(()=>unpackCrx(sign(zip,dev,[dev,store],extra),dev.id,dir));
  }
  for(const bad of [Buffer.alloc(0),zip,file.subarray(0,80),
    sign(archive([{...main,value:JSON.stringify({...manifest,key:store.der.toString('base64')})}])),
    sign(archive([{name:'nested/manifest.json',value:main.value}]))]){
    assert.throws(()=>unpackCrx(bad,dev.id,dir));
  }
  assert.equal(fs.existsSync(dir),false);
});

test('signed archives cannot create special files, aliases, traversal paths or symlinks',t=>{
  const dir=staging(t);
  const badNames=['../outer','/absolute','inside/../../escape','a/./b','a//b','A:\\temp',
    '\\\\host\\x','file.txt:ads','nul.txt','dir/COM1','LPT².log','sample.asar/x','trailing.','trailing ',
    'file\0.txt','file\u202e.txt','MANIFEST.JSON','manifest.json/child'];
  const bad=[...badNames.map(name=>({name})), {name:'x',localName:'../outer'},
    {name:'link',attr:0xa1ff0000},{name:'link',attr:0x400},{name:'pipe',attr:0x11a40000},
    {name:'duplicate',offset:0},{name:'encrypted',flags:1}];
  for (const item of bad){
    assert.throws(()=>unpackCrx(sign(archive([main,item])),dev.id,dir),item.name);
    assert.deepEqual(fs.readdirSync(path.dirname(dir)),[]);
  }
});

test('bounded decompression and CRC errors discard incomplete output',t=>{
  const dir=staging(t);
  for(const invalid of [{size:200*1024*1024,deflate:true},{size:1,deflate:true,value:'more than one byte'},
    {deflate:true,value:Buffer.alloc(3*1024*1024)},{value:'invalid',crc:1}]){
    const pkg=sign(archive([main,{name:'a/b/first.txt',value:'ok'},{name:'a/b/last.txt',...invalid}]));
    assert.throws(()=>unpackCrx(pkg,dev.id,dir));
    assert.deepEqual(fs.readdirSync(path.dirname(dir)),[]);
  }
});
