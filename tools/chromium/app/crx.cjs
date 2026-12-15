'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {crc32, inflateRawSync} = require('node:zlib');

const MiB = 1024 * 1024;
const MAX_CRX_BYTES = 64 * MiB;
const MAX_UNPACKED = 160 * MiB;
// Chromium components/crx_file/crx_verifier.cc, kPublisherKeyHash. Never
// accept the Chromium test key or take a replacement pin from a request.
const STORE_SPKI_SHA256 = '61f7f2a6bfcf74cd0bc1fe2497cc9b04254c658f79f2145392867ea8366367cf';
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const utf8 = new TextDecoder('utf-8', {fatal:true,ignoreBOM:true});

function check(ok, reason = 'Invalid Chrome extension package.') {
  if (!ok) throw new Error(reason);
}

// The CRX3 protobuf messages use only length-delimited fields. Refuse
// truncation, duplicate singular fields and oversized/overlong varints.
function fields(bytes, allowed, repeated = []) {
  const result = new Map();
  let pos = 0, count = 0;
  function number() {
    let value = 0;
    for (let i=0; i<5; i++) {
      check(pos < bytes.length);
      const b = bytes[pos++];
      value += (b & 127) * 128**i;
      if (b < 128) {
        check((i === 0 || b !== 0) && value <= 0xffffffff);
        return value;
      }
    }
    throw new Error('Invalid Chrome extension header.');
  }
  while (pos < bytes.length) {
    const tag = number(), field = tag >>> 3, size = number();
    check(++count <= 12 && (tag & 7) === 2 && allowed.includes(field) && size <= bytes.length-pos);
    const data = bytes.subarray(pos,pos+size);
    pos += size;
    if (repeated.includes(field)) {
      if (!result.has(field)) result.set(field,[]);
      result.get(field).push(data);
    } else {
      check(!result.has(field));
      result.set(field,data);
    }
  }
  return result;
}

function verify(packageBytes, expectedId) {
  check(typeof expectedId === 'string' && /^[a-p]{32}$/.test(expectedId), 'Invalid extension ID.');
  check(packageBytes.length >= 34 && packageBytes.readUInt32LE(0) === 0x34327243 &&
    packageBytes.readUInt32LE(4) === 3, 'Expected a signed CRX3 extension.');
  const size = packageBytes.readUInt32LE(8), offset = 12+size;
  check(size <= 8*MiB && offset <= packageBytes.length-22);
  const raw = packageBytes.subarray(12,offset);
  for (const token of ['504b0506','504b0607','504b0606']) check(!raw.includes(Buffer.from(token,'hex')));
  const header = fields(raw,[2,3,4,10000],[2,3]);
  const signed = header.get(10000);
  check(signed && signed.length <= 1024);
  const id = fields(signed,[1]).get(1);
  check(id?.length === 16);
  const idHex = id.toString('hex');
  check(idHex.replace(/./g,c => String.fromCharCode(97+parseInt(c,16))) === expectedId,
    'Extension ID does not match the requested item.');
  const archive = packageBytes.subarray(offset);
  const length = Buffer.alloc(4);
  length.writeUInt32LE(signed.length);
  let publisher = false, developer = null;
  for (const type of [2,3]) {
    for (const proof of header.get(type) || []) {
      check(proof.length <= 4096);
      const pair = fields(proof,[1,2]), der = pair.get(1), sig = pair.get(2);
      check(der?.length && sig?.length);
      const key = crypto.createPublicKey({key:der,format:'der',type:'spki'});
      check(key.export({format:'der',type:'spki'}).equals(der));
      check(type === 2 ? key.asymmetricKeyType === 'rsa' &&
        key.asymmetricKeyDetails.modulusLength >= 1024 && key.asymmetricKeyDetails.modulusLength <= 8192 :
        key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails.namedCurve === 'prime256v1');
      const verifier = crypto.createVerify('sha256');
      verifier.update('CRX3 SignedData\0').update(length).update(signed).update(archive);
      check(verifier.verify(key,sig), 'The extension signature is invalid.');
      const hash = sha256(der);
      if (hash === STORE_SPKI_SHA256) publisher = true;
      else if (hash.startsWith(idHex)) developer = der.toString('base64');
    }
  }
  check(developer, 'Missing the matching extension developer signature.');
  check(publisher, 'Missing the Chrome Web Store publisher signature.');
  return {archive,developer};
}

function components(name) {
  const parts = name.split('/');
  check(name.length <= 512 && parts.length <= 32, 'Extension path too long.');
  for (const part of parts) {
    check(part && part.length <= 240 && !/[\\:*?"<>|\p{Cc}\p{Cf}]/u.test(part) &&
      !/[. ]$/.test(part) && !/\.asar$/i.test(part) &&
      !/^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i.test(part),
      'Unsafe extension path.');
  }
  return parts;
}

// Parse only single-disk store/deflate archives. Extraction uses the validated
// paths below, never the OS archive handler or commands from the package.
function entries(data) {
  const end = data.length-22;
  check(end >= 0 && data.readUInt32LE(end) === 0x06054b50 && data.readUInt16LE(end+20) === 0 &&
    data.readUInt32LE(end+4) === 0, 'Unsupported ZIP archive.');
  const count = data.readUInt16LE(end+10), start = data.readUInt32LE(end+16);
  check(count > 0 && count <= 8192 && data.readUInt16LE(end+8) === count &&
    start + data.readUInt32LE(end+12) === end, 'Invalid extension ZIP directory.');
  const names = new Map(), list = [];
  let p = start, total = 0;
  for (let i=0; i<count; i++) {
    check(p+46 <= end && data.readUInt32LE(p) === 0x02014b50);
    const flags = data.readUInt16LE(p+8), method = data.readUInt16LE(p+10);
    const crc = data.readUInt32LE(p+16), packed = data.readUInt32LE(p+20), size = data.readUInt32LE(p+24);
    const length = data.readUInt16LE(p+28), extra = data.readUInt16LE(p+30), comment = data.readUInt16LE(p+32);
    const attr = data.readUInt32LE(p+38), local = data.readUInt32LE(p+42);
    const next = p+46+length+extra+comment;
    check(data.readUInt16LE(p+34) === 0 && length > 0 && length <= 2048 && next <= end);
    check((flags & ~0x80e) === 0 && (method === 8 || (method === 0 && packed === size)),
      'Unsupported or encrypted extension ZIP.');
    total += size;
    check(size <= 64*MiB && total <= MAX_UNPACKED && size <= MiB+packed*300,
      'Extension exceeds safe extraction limits.');
    const raw = data.subarray(p+46,p+46+length), name = utf8.decode(raw);
    const dir = name.endsWith('/'), type = attr >>> 28;
    check((type === 0 || type === (dir ? 4 : 8)) && !(attr & 0x400) &&
      (dir ? size === 0 : !(attr & 0x10)), 'Invalid extension entry type or link.');
    const parts = components(dir ? name.slice(0,-1) : name);
    // Detect case/normalization aliases and file-as-directory conflicts before
    // writing anything, including implicit parents absent from the directory.
    let relative = '';
    for (const [index,part] of parts.entries()) {
      relative += (index ? '/' : '') + part;
      const key = relative.normalize('NFC').toUpperCase(), prior = names.get(key);
      const leaf = index+1 === parts.length, folder = !leaf || dir;
      check(!prior || (prior.path === relative && prior.dir && folder && (!leaf || !prior.explicit)),
        'Conflicting extension paths.');
      if (!prior || leaf) names.set(key,{path:relative,dir:folder,explicit:leaf});
      check(names.size <= 12000, 'Too many extension paths.');
    }
    list.push({local,flags,method,crc,packed,size,raw,name,dir,parts});
    p = next;
  }
  check(p === end);
  list.sort((a,b)=>a.local-b.local);
  p = 0;
  for (const e of list) {
    check(p === e.local && p+30 <= start && data.readUInt32LE(p) === 0x04034b50);
    check(e.flags === data.readUInt16LE(p+6) && e.method === data.readUInt16LE(p+8));
    const n = data.readUInt16LE(p+26), begin = p+30+n+data.readUInt16LE(p+28);
    check(begin+e.packed <= start && data.subarray(p+30,p+30+n).equals(e.raw));
    const matches = off => data.readUInt32LE(off) === e.crc && data.readUInt32LE(off+4) === e.packed &&
      data.readUInt32LE(off+8) === e.size;
    check(matches(p+14) || ((e.flags & 8) && data.subarray(p+14,p+26).every(b=>b===0)));
    p = begin+e.packed;
    e.stream = data.subarray(begin,p);
    if (e.flags & 8) {
      if (p+16 <= start && data.readUInt32LE(p) === 0x08074b50 && matches(p+4)) p+=4;
      check(p+12 <= start && matches(p));
      p+=12;
    }
  }
  check(p === start);
  return list;
}

function unpack(e) {
  let bytes = e.stream;
  if (e.method === 8) {
    const output = inflateRawSync(bytes,{maxOutputLength:Math.max(1,e.size),info:true});
    check(output.engine.bytesWritten === bytes.length);
    bytes = output.buffer;
  }
  check(bytes.length === e.size && crc32(bytes) === e.crc, 'Corrupt extension ZIP data.');
  return bytes;
}

// The parent directory must be trusted, canonical and already present. The
// destination must be new. No file is loaded or executed by this function.
function unpackCrx(buffer, expectedId, destination) {
  check(Buffer.isBuffer(buffer) && buffer.length <= MAX_CRX_BYTES, 'Invalid or oversized CRX package.');
  check(typeof destination === 'string' && path.isAbsolute(destination) &&
    path.normalize(destination) === destination && path.dirname(destination) !== destination);
  components(path.basename(destination));
  const parent = path.dirname(destination);
  check(fs.lstatSync(parent).isDirectory() && path.relative(parent,fs.realpathSync.native(parent)) === '',
    'Invalid extension staging directory.');
  const file = Buffer.from(buffer);
  const {archive,developer} = verify(file,expectedId);
  const items = entries(archive);
  const main = items.find(e => e.name === 'manifest.json');
  check(main && main.size <= MiB, 'Missing or oversized extension manifest.');
  const manifest = JSON.parse(utf8.decode(unpack(main)).replace(/^\uFEFF/,''));
  check(manifest && [2,3].includes(manifest.manifest_version) && typeof manifest.name === 'string' &&
    manifest.name.trim() && typeof manifest.version === 'string' && manifest.version,
    'Invalid extension manifest.');
  check(!Object.hasOwn(manifest,'key') || (typeof manifest.key === 'string' &&
    manifest.key.replace(/\s/g,'') === developer), 'The extension manifest key does not match its signature.');
  // Electron loads unpacked directories. Bind the unpacked extension to the
  // verified Store ID instead of the transient staging path.
  manifest.key = developer;
  const dirs = new Set(), written = [];
  let bytes = 0;
  fs.mkdirSync(destination,{mode:0o700});
  dirs.add(destination);
  try {
    for (const e of items) {
      const content = e === main ? Buffer.from(JSON.stringify(manifest)) : unpack(e);
      let folder = destination;
      for (const part of e.dir ? e.parts : e.parts.slice(0,-1)) {
        folder = path.join(folder,part);
        if (!dirs.has(folder)) {
          fs.mkdirSync(folder,{mode:0o700});
          dirs.add(folder);
        }
        check(fs.lstatSync(folder).isDirectory(),'Extension folder was replaced.');
      }
      if (e.dir) continue;
      const output = path.join(folder,e.parts.at(-1));
      const fd = fs.openSync(output,'wx',0o600);
      written.push(output);
      try {fs.writeFileSync(fd,content);} finally {fs.closeSync(fd);}
      bytes += content.length;
    }
    return {id:expectedId, manifest, sha256:sha256(file), files:written.length, bytes};
  } catch (error) {
    // Never recursively delete a path supplied by a package or caller.
    for (const name of written.reverse()) {try {fs.unlinkSync(name);} catch {}}
    for (const name of [...dirs].reverse()) {try {fs.rmdirSync(name);} catch {}}
    throw error;
  }
}

module.exports = {MAX_CRX_BYTES,unpackCrx};
