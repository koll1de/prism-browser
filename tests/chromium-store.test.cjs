'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { storeId, fetchCrx } = require('../tools/chromium/app/store.cjs');

const id = 'abcdefghijklmnopabcdefghijklmnop';
const version = '154.0.8019.12';
const listing = 'https://chromewebstore.google.com/detail/';
const blob = 'https://clients2.googleusercontent.com/crx/blobs/example/file.crx?token=sample';
const bytes = Buffer.from('437232340300000000000000504b0304', 'hex');
const redirect = location => new Response('moved', { status: 302, headers: { location } });
const get = (fetch, signal) => fetchCrx(id, { fetch, signal, version });

test('accepts a lowercase ID or an official listing and strips URL metadata', () => {
  for (const input of [id, listing + id, listing + 'some-title/' + id + '/?hl=en#reviews',
    listing + '読み上げ/' + id, listing + 'two%20words/' + id, listing + id + '?utm_source=fake']) {
    assert.equal(storeId(input), id);
  }
});

test('rejects ambiguous listings, credentials, lookalikes and malformed IDs', () => {
  for (const input of [null, 7, [id], id + ' ', id + '\n', id.toUpperCase(), id.slice(1), 'q'.repeat(32),
    listing.replace('https:', 'http:') + id, listing.replace('://', '://user:pass@') + id,
    listing.replace('://', '://@') + id, listing.replace('.com/', '.com.example/') + id,
    listing.replace('.com/', '.com:8080/') + id, listing + '?id=' + id, listing + 'a/b/' + id,
    listing + 'a%2fb/' + id, listing + '../detail/' + id, listing + 'x/%2e%2e/' + id,
    listing + 'foo\\' + id, listing + 'name/' + id + '/more', listing + 'name/' + id.toUpperCase()]) {
    assert.equal(storeId(input), null, String(input));
  }
});

test('only requests the selected ID from the update service and follows a checked HTTPS redirect', async () => {
  const calls = [];
  const controller = new AbortController();
  const link = listing + 'some-title/' + id + '?hl=de&token=private#reviews';
  const first = redirect(blob);
  const result = await fetchCrx(storeId(link), {
    version, signal: controller.signal,
    fetch: async (target, options) => {
      calls.push(target);
      assert.equal(options.signal, controller.signal);
      assert.equal(options.method, 'GET');
      assert.equal(options.redirect, 'manual');
      assert.equal(options.credentials, 'omit');
      assert.equal(options.referrer, '');
      assert.equal(options.referrerPolicy, 'no-referrer');
      assert.equal(options.cache, 'no-store');
      assert.deepEqual(options.headers, { 'Accept-Encoding': 'identity' });
      return calls.length === 1 ? first : new Response(bytes, { headers: { 'Content-Length': bytes.length } });
    }
  });
  assert.equal(first.bodyUsed, true);
  assert.equal(calls.length, 2);
  const update = new URL(calls[0]);
  assert.equal(update.origin + update.pathname, 'https://clients2.google.com/service/update2/crx');
  assert.deepEqual(Object.fromEntries(update.searchParams), {
    response: 'redirect', prod: 'chromiumcrx', prodversion: version, acceptformat: 'crx3',
    os: { win32: 'win', darwin: 'mac', linux: 'linux' }[process.platform],
    arch: process.arch === 'ia32' ? 'x86' : process.arch, x: 'id=' + id + '&installsource=ondemand&uc'
  });
  assert.equal(calls[1], blob);
  assert.ok(Buffer.isBuffer(result));
  assert.deepEqual(result, bytes);
});

test('no request is made for invalid parameters or an aborted operation', async () => {
  let calls = 0;
  const fetch = async () => { calls++; };
  await assert.rejects(fetchCrx(id + '&uc', { fetch, version }), /ID/);
  await assert.rejects(fetchCrx(id, { fetch, version: version + '&tracking' }), /version/);
  await assert.rejects(get(fetch, AbortSignal.abort()), { name: 'AbortError' });
  assert.equal(calls, 0);
});

test('never follows redirects outside approved hosts, paths and ports, or a redirect loop', async () => {
  for (const target of ['http://clients2.googleusercontent.com/crx/blobs/x', 'https://example.test/x',
    blob.replace('.com/', '.com.evil.test/'), blob.replace('.com/', '.com:8080/'),
    blob.replace('://', '://user:pass@'), blob.replace('/crx/blobs/', '/other/'),
    'https://accounts.google.com/', 'https://clients2.google.com/other', 'file:///local.crx',
    'data:text/plain,not-an-extension', '//example.test/crx/blobs/x']) {
    let calls = 0;
    await assert.rejects(get(async () => { calls++; return redirect(target); }), /redirect/);
    assert.equal(calls, 1, target);
  }
  let calls = 0;
  await assert.rejects(get(async () => { calls++; return redirect(blob); }), /redirect/);
  assert.equal(calls, 4);
});

test('rejects empty, partial, transformed, corrupt and wrong-format responses', async () => {
  const crx2 = Buffer.from(bytes);
  crx2.writeUInt32LE(2, 4);
  for (const response of [
    new Response(null, { status: 204 }), new Response(bytes, { status: 206 }),
    new Response(bytes, { headers: { 'Content-Range': 'bytes 0-15/30' } }),
    new Response(bytes, { headers: { 'Content-Encoding': 'gzip' } }),
    new Response(bytes, { headers: { 'Content-Length': '12x' } }),
    new Response(bytes, { headers: { 'Content-Length': bytes.length + 1 } }),
    new Response(bytes, { headers: { 'Content-Length': bytes.length - 1 } }),
    new Response('<html>error</html>'), new Response(crx2), new Response(bytes.subarray(0, 7))
  ]) await assert.rejects(get(async () => response), /extension|CRX3/);
});

test('bounds both declared and streamed sizes, even without Content-Length', async () => {
  const limit = 64 * 1024 * 1024;
  const response = new Response(bytes, { headers: { 'Content-Length': limit + 1 } });
  await assert.rejects(get(async () => response), /64 MiB/);
  assert.equal(response.bodyUsed, true);
  const large = new Uint8Array(limit);
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.enqueue(large);
      controller.close();
    }
  });
  await assert.rejects(get(async () => new Response(stream)), /64 MiB/);
});

test('combines chunks and stops if cancelled before a redirect', async () => {
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.subarray(0, 2));
      controller.enqueue(bytes.subarray(2));
      controller.close();
    }
  });
  assert.deepEqual(await get(async () => new Response(stream)), bytes);
  const controller = new AbortController();
  let calls = 0;
  await assert.rejects(get(async () => { calls++; controller.abort(); return redirect(blob); },
    controller.signal), { name: 'AbortError' });
  assert.equal(calls, 1);
});
