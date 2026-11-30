const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { once, EventEmitter } = require('node:events');
const { decryptDlc, parseDlcXml, resolveFilekeeper, filekeeperUrlToFile, sharedUrlToFile, supports, fileIdentity } = require('../lib/links.cjs');
const { createDatanodesResolver, isDatanodesServer } = require('../lib/datanodes.cjs');
const { DownloadManager, safeName } = require('../lib/downloads.cjs');
const { describeError } = require('../lib/errors.cjs');
const b64 = s => Buffer.from(s).toString('base64');

function datanodesBrowser() {
  const windows = [], sessions = [];
  class Browser extends EventEmitter {
    constructor(options) { super(); this.options = options; this.webContents = new EventEmitter(); this.webContents.setWindowOpenHandler = fn => { this.popup = fn; }; windows.push(this); }
    loadURL(url) { this.url = url; return Promise.resolve(); }
    isDestroyed() { return !!this.destroyed; }
    destroy() { this.destroyed = true; this.emit('closed'); }
  }
  const session = { fromPartition: partition => {
    const s = new EventEmitter(); s.partition = partition;
    s.setPermissionRequestHandler = fn => { s.permission = fn; }; s.setPermissionCheckHandler = fn => { s.checkPermission = fn; };
    s.fetch = async (url, options) => { s.request = { url, options }; return new Response('ok'); };
    sessions.push(s); return s;
  } };
  const resolve = createDatanodesResolver({ BrowserWindow: Browser, session });
  const capture = (index, url = 'https://s1.datanodes.to/d/token/test.bin') => {
    let prevented = false;
    sessions[index].emit('will-download', { preventDefault() { prevented = true; } }, { getURL: () => url, getFilename: () => 'named.bin' }, windows[index].webContents);
    assert.ok(prevented);
  };
  return { windows, sessions, resolve, capture };
}

test('Datanodes shared URLs and DLC deduplicate within the host while Filekeeper stays distinct', () => {
  const short = sharedUrlToFile('datanodes.to/abc123def456');
  assert.equal(short.url, 'https://datanodes.to/abc123def456'); assert.ok(short.inferFilename); assert.ok(supports(short.url));
  assert.equal(fileIdentity(short.url), fileIdentity('http://www.datanodes.to/abc123def456/named.bin'));
  assert.notEqual(fileIdentity(short.url), fileIdentity('https://filekeeper.net/abc123def456'));
  assert.equal(sharedUrlToFile('https://datanodes.to/abc123def456/a%20b.zip').filename, 'a b.zip');
  for (const url of ['https://datanodes.to/download', 'https://datanodes.to/abc123def456/folder', 'https://datanodes.to.evil.example/abc123def456', 'https://user@datanodes.to/abc123def456']) assert.throws(() => sharedUrlToFile(url));
  assert.ok(isDatanodesServer('https://s1.datanodes.to/d/file'));
  for (const url of ['http://s1.datanodes.to/d/file', 'https://datanodes.to.evil.example/d/file', 'https://evildatanodes.to/d/file', 'https://user@s1.datanodes.to/file']) assert.ok(!isDatanodesServer(url));
});

test('Datanodes captures a user-triggered file in an isolated window and reuses session fetch', async () => {
  const f = datanodesBrowser(), pending = f.resolve('https://datanodes.to/abc123def456');
  await new Promise(resolve => setImmediate(resolve));
  const b = f.windows[0]; assert.equal(b.options.webPreferences.nodeIntegration, false); assert.equal(b.options.webPreferences.sandbox, true);
  assert.equal(b.options.webPreferences.preload, undefined); assert.equal(b.popup().action, 'deny'); assert.equal(f.sessions[0].checkPermission(), false);
  let denied = false; b.webContents.emit('will-navigate', { preventDefault() { denied = true; } }, 'https://ads.example/'); assert.ok(denied);
  f.capture(0); const result = await pending;
  assert.equal(result.filename, 'named.bin'); assert.ok(b.destroyed); assert.equal(f.sessions[0].listenerCount('will-download'), 0);
  await result.fetchImpl(result.url, { headers: { Range: 'bytes=2-' } });
  assert.equal(f.sessions[0].request.options.headers.Range, 'bytes=2-'); assert.equal(f.sessions[0].request.options.headers.Referer, 'https://datanodes.to/download');
  await result.dispose();
  const reused = f.resolve('https://datanodes.to/abc123def457'); await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.sessions.length, 1);
  f.sessions[0].emit('will-download', { preventDefault() {} }, { getURL: () => 'https://s1.datanodes.to/d/next', getFilename: () => 'next.bin' }, f.windows[1].webContents);
  await (await reused).dispose();
});

test('Existing unsupported Datanodes DLC entries become selectable after reload', async t => {
  const f = await fixture(t), stateFile = path.join(f.dir, 'queue.json');
  await fs.writeFile(stateFile, JSON.stringify({ tasks: [{ id: 'old', url: 'https://datanodes.to/abc123def456', filename: 'old.bin', state: 'unsupported' }] }));
  const manager = new DownloadManager({ directory: f.dir, stateFile });
  try { await manager.load(); assert.equal(manager.tasks[0].state, 'pending'); }
  finally { await manager.shutdown(); }
});

test('Datanodes authentication windows serialize and queued cancellation does not block later work', async () => {
  const f = datanodesBrowser(), controller = new AbortController();
  const first = f.resolve('https://datanodes.to/abc123def456');
  const second = f.resolve('https://datanodes.to/abc123def457', { signal: controller.signal });
  const rejected = assert.rejects(second, /abort/i);
  const third = f.resolve('https://datanodes.to/abc123def458');
  await new Promise(resolve => setImmediate(resolve)); assert.equal(f.windows.length, 1);
  controller.abort(); await rejected; f.capture(0); await first;
  await new Promise(resolve => setImmediate(resolve)); assert.equal(f.windows.length, 2);
  f.capture(1); await third;
});

test('Datanodes active cancellation, close and unrelated server downloads fail cleanly', async () => {
  for (const mode of ['abort', 'close', 'foreign']) {
    const f = datanodesBrowser(), controller = new AbortController();
    const pending = f.resolve('https://datanodes.to/abc123def456', { signal: controller.signal });
    const rejected = assert.rejects(pending);
    await new Promise(resolve => setImmediate(resolve));
    if (mode === 'abort') controller.abort();
    else if (mode === 'close') f.windows[0].destroy();
    else f.capture(0, 'https://ads.example/file.exe');
    await rejected; assert.ok(f.windows[0].destroyed); assert.equal(f.sessions[0].listenerCount('will-download'), 0);
  }
});

test('Datanodes resolver metadata feeds normal queue download and fresh-session resume without persisting functions', async t => {
  const f = await fixture(t), stateFile = path.join(f.dir, 'queue.json'); let resolved = 0;
  const manager = new DownloadManager({ directory: f.dir, stateFile, fetchImpl: async () => { throw Error('Wrong fetch'); }, resolver: async () => ({ url: 'https://s1.datanodes.to/d/fresh' + ++resolved, filename: 'real.bin', fetchImpl: async (_url, options) => {
    if (resolved === 1) return new Response('ab', { headers: { 'Content-Length': '4' } });
    assert.equal(options.headers.Range, 'bytes=2-');
    return new Response('cd', { status: 206, headers: { 'Content-Length': '2', 'Content-Range': 'bytes 2-3/4' } });
  } }) });
  try {
    manager.add([sharedUrlToFile('https://datanodes.to/abc123def456')]); const task = manager.tasks[0];
    manager.start([task.id]); await settle(manager, () => manager.active.size === 0);
    assert.equal(task.state, 'failed'); assert.equal(task.filename, 'real.bin'); assert.equal(task.bytes, 2);
    await manager.resume([task.id]); await settle(manager, () => manager.active.size === 0);
    assert.equal(task.state, 'completed'); assert.equal(resolved, 2); assert.equal(await fs.readFile(task.target, 'utf8'), 'abcd');
    await manager.save(); assert.ok(!JSON.stringify(manager.snapshot()).includes('fetchImpl')); assert.ok(!String(await fs.readFile(stateFile)).includes('Cookie'));
  } finally { await manager.shutdown(); }
});

test('Folder changes persist and resume copied partials in the chosen directory after reload', async t => {
  const f = await fixture(t), a = path.join(f.dir, 'a'), b = path.join(f.dir, 'b'), stateFile = path.join(f.dir, 'queue.json');
  const original = new DownloadManager({ directory: a, stateFile });
  let restored;
  try {
    original.add([{ url: 'https://filekeeper.net/migrate/file', filename: 'file.bin', size: f.data.length }]);
    const task = original.tasks[0]; await original.allocate(task);
    const oldPart = task.target + '.part';
    await fs.writeFile(oldPart, f.data.subarray(0, 32768)); task.bytes = 32768; task.state = 'paused';
    await original.changeDirectory(b, false);
    assert.equal(original.tasks[0].target, task.target);
    original.add([{ url: 'https://filekeeper.net/new/file', filename: 'new.bin' }]);
    assert.equal(original.tasks[1].destinationDirectory, b);
    await fs.writeFile(path.join(b, 'file.bin'), 'existing');
    await original.changeDirectory(b, true);
    assert.equal(path.basename(original.tasks[0].target), 'file (2).bin');
    restored = new DownloadManager({ directory: path.join(f.dir, 'default'), stateFile, resolver: async () => f.base + '/file' });
    await restored.load();
    assert.equal(restored.directory, b);
    assert.equal(restored.tasks[0].destinationDirectory, b);
    await restored.resume([task.id]); await settle(restored, () => restored.active.size === 0);
    assert.equal(restored.tasks[0].state, 'completed');
    assert.deepEqual(await fs.readFile(restored.tasks[0].target), f.data);
    assert.equal(f.ranges[0], 32768);
    assert.deepEqual(await fs.readFile(oldPart), f.data.subarray(0, 32768));
    assert.equal(await fs.readFile(path.join(b, 'file.bin'), 'utf8'), 'existing');
  } finally { await original.shutdown(); if (restored) await restored.shutdown(); }
});

test('Missing partial never resumes to a default path', async t => {
  const f = await fixture(t), manager = new DownloadManager({ directory: f.dir });
  try {
    manager.add([{ url: 'https://filekeeper.net/missing/file', filename: 'missing.bin' }]);
    const task = manager.tasks[0]; await manager.allocate(task); task.bytes = 100; task.state = 'paused';
    await fs.unlink(task.target + '.part');
    await assert.rejects(manager.resume([task.id]), /부분 파일을 찾지/);
    assert.equal(manager.active.size, 0);
    await assert.rejects(fs.stat(task.target + '.part'), { code: 'ENOENT' });
  } finally { await manager.shutdown(); }
});

test('Removal keeps completed files, deletes active partials and queued rows, and continues remaining queue', async t => {
  const f = await fixture(t), stateFile = path.join(f.dir, 'queue.json');
  const manager = new DownloadManager({ directory: f.dir, stateFile, resolver: async () => f.base + '/file' });
  try {
    manager.configure({ concurrency: 1 });
    manager.add([0,1,2,3].map(i => ({ url: `https://filekeeper.net/remove${i}/file`, filename: `remove${i}.bin`, size: f.data.length })));
    const [done, active, queued, remaining] = manager.tasks;
    done.target = path.join(f.dir, done.filename); done.state = 'completed'; await fs.writeFile(done.target, 'keep');
    manager.start([active.id, queued.id, remaining.id]); await settle(manager, () => active.bytes > 16384);
    const partial = active.target + '.part';
    const result = await manager.remove([done.id, active.id, queued.id]);
    assert.equal(result.removed, 3); assert.equal(result.deletedPartials, 1); assert.equal(result.preservedCompleted, 1); assert.deepEqual(result.failures, []);
    assert.equal(await fs.readFile(done.target, 'utf8'), 'keep');
    await assert.rejects(fs.stat(partial), { code: 'ENOENT' });
    await settle(manager, () => manager.active.size === 0);
    assert.equal(manager.tasks.length, 1); assert.equal(remaining.state, 'completed');
    await manager.save(); assert.equal(JSON.parse(await fs.readFile(stateFile)).tasks.length, 1);
  } finally { await manager.shutdown(); }
});

test('Failed partial deletion retains the row for retry without deleting directories', async t => {
  const f = await fixture(t), manager = new DownloadManager({ directory: f.dir });
  try {
    manager.add([{ url: 'https://filekeeper.net/deletefail/file', filename: 'locked.bin' }]);
    const task = manager.tasks[0]; task.target = path.join(f.dir, 'locked.bin'); await fs.mkdir(task.target + '.part');
    const result = await manager.remove([task.id]);
    assert.equal(result.removed, 0); assert.equal(result.failures.length, 1); assert.equal(manager.tasks[0].state, 'failed');
    assert.ok((await fs.stat(task.target + '.part')).isDirectory());
  } finally { await manager.shutdown(); }
});
const xml = `<dlc><content><package name="${b64('Test')}"><file><url>${b64('https://filekeeper.net/abc/test.bin')}</url><filename>${b64('test.bin')}</filename><size>${b64('262144')}</size></file></package></content></dlc>`;
function encrypt(input, key, iv) { const c = crypto.createCipheriv('aes-128-cbc', key, iv); c.setAutoPadding(false); return Buffer.concat([c.update(input), c.final()]); }
test('DLC decrypts through key exchange and parses XML without executing entities', async () => {
  const key = crypto.randomBytes(16); const data = Buffer.from(b64(xml));
  const padded = Buffer.alloc(Math.ceil(data.length / 16) * 16); data.copy(padded);
  const content = encrypt(padded, key, key).toString('base64') + 'A'.repeat(88);
  const rc = encrypt(key, Buffer.from('cb99b5cbc24db398'), Buffer.from('9bc24cb995cb8db3')).toString('base64');
  const files = await decryptDlc(content, { fetchImpl: async url => { assert.equal(new URL(url).searchParams.get('data'), 'A'.repeat(88)); return new Response(`<rc>${rc}</rc>`); } });
  assert.equal(files[0].size, 262144); assert.equal(files[0].filename, 'test.bin');
  assert.throws(() => parseDlcXml('<!DOCTYPE x [<!ENTITY y SYSTEM "file:///x">]><x/>'));
});
test('Filekeeper resolver preserves redirect cookies and follows advertised countdown and form', async () => {
  let count = 0, waited;
  const fetchImpl = async (url, options) => {
    count++;
    if (count === 1) return new Response(null, { status: 302, headers: { location: '/download', 'set-cookie': 'file_code=abc; Path=/; Secure' } });
    assert.match(options.headers.Cookie, /file_code=abc/);
    if (count === 2) return new Response('<div id="download-countdown" data-countdown="5" data-code="abc" data-has-captcha="false" data-has-password="false"></div>');
    assert.equal(options.method, 'POST'); assert.equal(options.body.get('op'), 'download2'); assert.equal(options.body.get('id'), 'abc');
    return new Response(null, { status: 302, headers: { location: 'https://fs2.filekeeper.net:8443/d/token/test.bin' } });
  };
  assert.match(await resolveFilekeeper('https://filekeeper.net/abc/test.bin', { fetchImpl, wait: async ms => { waited = ms; } }), /fs2\.filekeeper/);
  assert.equal(waited, 5000); assert.equal(count, 3);
});
test('Resolver stops at CAPTCHA and rejects foreign redirects', async () => {
  await assert.rejects(resolveFilekeeper('https://filekeeper.net/abc', { fetchImpl: async () => new Response('<div id="download-countdown" data-has-captcha="true"></div>') }), /CAPTCHA/);
  await assert.rejects(resolveFilekeeper('https://filekeeper.net/abc', { fetchImpl: async () => new Response(null, { status: 302, headers: { location: 'https://elsewhere.example/download' } }) }), /예상하지/);
});
test('Filekeeper accepts its fetchio CDN and rejects lookalike servers and insecure URLs', async () => {
  async function resolve(location) {
    return resolveFilekeeper('https://filekeeper.net/abc/test.bin', { wait: async () => {}, fetchImpl: async (_url, options) => {
      if (options.method === 'POST') return new Response(null, { status: 302, headers: { location } });
      return new Response('<div id="download-countdown" data-countdown="0" data-code="abc"></div>');
    } });
  }
  const cdn = 'https://edge01.fetchio.cc/d/test-token/archive.part01.rar';
  assert.equal(await resolve(cdn), cdn);
  await assert.rejects(resolve('https://fetchio.cc.evil.example/d/test'), /지원하지 않는 파일 서버/);
  await assert.rejects(resolve('https://evilfetchio.cc/d/test'), /지원하지 않는 파일 서버/);
  await assert.rejects(resolve('http://edge01.fetchio.cc/d/test'), /지원하지 않는 파일 서버/);
  await assert.rejects(resolve('https://unrecognized.example/d/private-token'), error => {
    assert.match(error.message, /https:\/\/unrecognized.example/);
    assert.ok(!error.message.includes('private-token'));
    return true;
  });
});
async function settle(manager, predicate, timeout = 7000) {
  const started = Date.now();
  while (!predicate()) { if (Date.now() - started > timeout) throw new Error(`Timed out: ${JSON.stringify(manager.snapshot())}`); await new Promise(r => setTimeout(r, 15)); }
}
async function fixture(t, { size = 262144, delay = 6, dropFirst = false } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dlc-app-test-'));
  const data = crypto.randomBytes(size); let active = 0, peak = 0, dropped = false, interrupted; const ranges = [];
  const server = http.createServer((req, res) => {
    active++; peak = Math.max(peak, active);
    let counted = true;
    const release = () => { if (counted) { counted = false; active--; } };
    res.once('finish', release); res.once('close', release);
    const start = Number(req.headers.range?.match(/bytes=(\d+)-/)?.[1] || 0); ranges.push(start);
    if (req.url === '/html') { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('not a file'); return; }
    res.writeHead(start ? 206 : 200, { 'Content-Type': 'application/octet-stream', 'Content-Length': data.length - start, ...(start ? { 'Content-Range': `bytes ${start}-${data.length - 1}/${data.length}` } : {}), ETag: '"fixture-v1"' });
    if (dropFirst && !dropped && start === 0) {
      dropped = true; interrupted = res; res.write(data.subarray(0, 32768)); return;
    }
    let offset = start;
    const send = () => {
      if (res.destroyed) return;
      const end = Math.min(offset + 8192, data.length), chunk = data.subarray(offset, end);
      offset = end;
      // End on the final byte: a Content-Length client need not wait for a later close event.
      if (offset >= data.length) { res.end(chunk); return; }
      res.write(chunk); setTimeout(send, delay);
    }; send();
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); await fs.rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); });
  return { dir, data, base: `http://127.0.0.1:${server.address().port}`, ranges, peak: () => peak, disconnect: () => interrupted?.destroy() };
}
test('Queue enforces concurrency, pauses, resumes after reload, and preserves existing files', async t => {
  const f = await fixture(t); const stateFile = path.join(f.dir, 'queue.json');
  let manager = new DownloadManager({ directory: f.dir, stateFile, resolver: async () => f.base + '/file' });
  manager.configure({ concurrency: 2 });
  manager.add([0,1,2].map(i => ({ url: `https://filekeeper.net/code${i}/test.bin`, filename: 'test.bin', size: f.data.length })));
  await fs.writeFile(path.join(f.dir, 'test.bin'), 'existing');
  manager.start(manager.tasks.map(t => t.id));
  await settle(manager, () => manager.tasks.some(t => t.bytes > 20000));
  await manager.shutdown();
  const partial = manager.tasks.filter(t => t.target); assert.ok(partial.length >= 1);
  manager = new DownloadManager({ directory: f.dir, stateFile, resolver: async () => f.base + '/file' });
  await manager.load(); manager.start(manager.tasks.map(t => t.id));
  await settle(manager, () => manager.tasks.every(t => t.state === 'completed'));
  assert.ok(f.peak() <= 2); assert.ok(f.ranges.some(n => n > 0));
  for (const task of manager.tasks) assert.deepEqual(await fs.readFile(task.target), f.data);
  assert.equal(await fs.readFile(path.join(f.dir, 'test.bin'), 'utf8'), 'existing');
  assert.equal(new Set(manager.tasks.map(t => t.target)).size, 3);
  await manager.shutdown();
});
test('HTML responses fail without creating a completed file; extraction does not download', async t => {
  const f = await fixture(t);
  const manager = new DownloadManager({ directory: f.dir, resolver: async () => f.base + '/html' });
  manager.add([{ url: 'https://filekeeper.net/abc/test', filename: '..\\CON.txt', size: 100 }]);
  manager.start(manager.tasks.map(t => t.id), 'extract'); await settle(manager, () => manager.tasks[0].state === 'ready');
  assert.equal(manager.tasks[0].target, '');
  manager.start(manager.tasks.map(t => t.id)); await settle(manager, () => manager.tasks[0].state === 'failed');
  assert.match(manager.tasks[0].error, /안내 페이지/);
  assert.equal(safeName('../../CON.txt'), 'file_CON.txt');
  await manager.shutdown();
});
test('Filekeeper concurrency is limited to six', () => {
  const manager = new DownloadManager({ directory: '.' });
  assert.equal(manager.concurrency, 6);
  assert.throws(() => manager.configure({ concurrency: 7 }), /1~6/);
  assert.throws(() => manager.configure({ concurrency: 0 }), /1~6/);
});
test('Standalone Filekeeper input accepts shared links and rejects pages without a file code', () => {
  const file = filekeeperUrlToFile(' filekeeper.net/abc123def456/My%20Archive.rar#fragment ');
  assert.equal(file.url, 'https://filekeeper.net/abc123def456/My%20Archive.rar');
  assert.equal(file.filename, 'My Archive.rar'); assert.equal(file.size, 0);
  const short = filekeeperUrlToFile('http://www.filekeeper.net/abc123def456');
  assert.equal(short.url, 'https://filekeeper.net/abc123def456'); assert.equal(short.inferFilename, true);
  for (const bad of ['https://filekeeper.net/download', 'https://filekeeper.net/folder/abc123def456', 'https://filekeeper.net/abc123def456/folder', 'https://filekeeper.net.evil.example/abc123def456', 'https://user:password@filekeeper.net/abc123def456', 'file:///abc123def456', 'https://filekeeper.net/abc123def456\nhttps://filekeeper.net/def123abc456']) assert.throws(() => filekeeperUrlToFile(bad));
});
test('Standalone and DLC variants of the same file are not queued twice', async () => {
  const manager = new DownloadManager({ directory: '.' });
  const file = { url: 'https://filekeeper.net/abc123def456/archive.rar', filename: 'archive.rar', size: 100 };
  assert.equal(manager.add([file]), 1);
  assert.equal(manager.add([filekeeperUrlToFile('https://www.filekeeper.net/abc123def456')]), 0);
  assert.equal(manager.tasks.length, 1); assert.equal(manager.tasks[0].size, 100);
  await manager.shutdown();
});
test('A standalone short link downloads with the server filename and discovered size', async t => {
  const f = await fixture(t);
  const manager = new DownloadManager({ directory: f.dir, resolver: async () => f.base + '/My%20Archive.rar' });
  manager.add([filekeeperUrlToFile('https://filekeeper.net/abc123def456')]);
  try {
    manager.start(manager.tasks.map(t => t.id));
    await settle(manager, () => manager.active.size === 0);
    const file = manager.tasks[0];
    assert.equal(file.state, 'completed'); assert.equal(file.filename, 'My Archive.rar');
    assert.equal(file.total, f.data.length); assert.deepEqual(await fs.readFile(file.target), f.data);
  } finally { await manager.shutdown(); }
});
test('Server ignoring Range restarts the partial file instead of appending', async t => {
  const f = await fixture(t);
  const manager = new DownloadManager({ directory: f.dir, resolver: async () => f.base + '/file', fetchImpl: (url, options) => fetch(url, { ...options, headers: {} }) });
  manager.add([{ url: 'https://filekeeper.net/restart/test', filename: 'restart.bin', size: f.data.length }]);
  const task = manager.tasks[0]; await manager.allocate(task);
  await fs.writeFile(task.target + '.part', f.data.subarray(0, 1000));
  manager.start([task.id]); await settle(manager, () => ['completed','failed'].includes(task.state));
  assert.equal(task.state, 'completed'); assert.deepEqual(await fs.readFile(task.target), f.data);
  await manager.shutdown();
});
test('A completed partial file is finalized after a validated 416 response', async t => {
  const f = await fixture(t);
  const manager = new DownloadManager({ directory: f.dir, resolver: async () => 'https://example.test/file', fetchImpl: async () => new Response(null, { status: 416, headers: { 'content-range': `bytes */${f.data.length}` } }) });
  manager.add([{ url: 'https://filekeeper.net/complete/test', filename: 'complete.bin', size: f.data.length }]);
  const task = manager.tasks[0]; await manager.allocate(task); await fs.writeFile(task.target + '.part', f.data);
  manager.start([task.id]); await settle(manager, () => ['completed','failed'].includes(task.state));
  assert.equal(task.state, 'completed'); assert.deepEqual(await fs.readFile(task.target), f.data);
  await manager.shutdown();
});
test('Standalone URL completion can recover using the previously discovered total size', async t => {
  const f = await fixture(t);
  const manager = new DownloadManager({ directory: f.dir, resolver: async () => 'https://example.test/file.rar', fetchImpl: async () => new Response(null, { status: 416, headers: { 'content-range': `bytes */${f.data.length}` } }) });
  manager.add([filekeeperUrlToFile('https://filekeeper.net/abc123def456/file.rar')]);
  const file = manager.tasks[0]; file.total = f.data.length;
  await manager.allocate(file); await fs.writeFile(file.target + '.part', f.data);
  try {
    manager.start([file.id]); await settle(manager, () => manager.active.size === 0);
    assert.equal(file.state, 'completed'); assert.deepEqual(await fs.readFile(file.target), f.data);
  } finally { await manager.shutdown(); }
});
test('Nested network error codes survive the user-facing error message', () => {
  const cause = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
  assert.match(describeError(new TypeError('fetch failed', { cause })), /ECONNRESET/);
  assert.match(describeError(new TypeError('fetch failed', { cause })), /서버 연결이 중단/);
  const aggregate = new AggregateError([Object.assign(new Error('connection timeout'), { code: 'ETIMEDOUT' })], '');
  assert.match(describeError(new TypeError('fetch failed', { cause: aggregate })), /ETIMEDOUT/);
});
test('Failed task records the precise resolver stage and network cause', async () => {
  const cause = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
  const manager = new DownloadManager({ directory: '.', resolver: async (_url, { onStage }) => { onStage('직접 다운로드 주소 발급'); throw new TypeError('fetch failed', { cause }); } });
  manager.add([{ url: 'https://filekeeper.net/failed/test', filename: 'test.bin', size: 1 }]);
  manager.start(manager.tasks.map(t => t.id), 'extract');
  await settle(manager, () => manager.tasks[0].state === 'failed');
  assert.equal(manager.tasks[0].stage, '직접 다운로드 주소 발급');
  assert.match(manager.tasks[0].error, /ECONNRESET/);
  assert.ok(manager.tasks[0].failedAt);
  await manager.shutdown();
});
test('Unusable destination fails before making a network request', async t => {
  const f = await fixture(t); const destination = path.join(f.dir, 'not-a-folder');
  await fs.writeFile(destination, 'existing file'); let requested = false;
  const manager = new DownloadManager({ directory: destination, resolver: async () => { requested = true; return f.base + '/file'; } });
  manager.add([{ url: 'https://filekeeper.net/path/test', filename: 'test.bin', size: f.data.length }]);
  manager.start(manager.tasks.map(t => t.id));
  await settle(manager, () => manager.tasks[0].state === 'failed');
  assert.equal(requested, false); assert.equal(manager.tasks[0].stage, '저장 폴더 쓰기 확인');
  assert.match(manager.tasks[0].error, /EEXIST|ENOTDIR/);
  assert.equal(await fs.readFile(destination, 'utf8'), 'existing file');
  await manager.shutdown();
});
test('Permission and disk space errors are distinguished from network errors', () => {
  assert.match(describeError(Object.assign(new Error('open denied'), { code: 'EACCES' })), /접근할 권한/);
  assert.match(describeError(Object.assign(new Error('disk full'), { code: 'ENOSPC' })), /공간 또는 할당량/);
});
test('Reset stops active and queued work, persists an empty history, and preserves files and settings', async t => {
  const f = await fixture(t); const stateFile = path.join(f.dir, 'queue.json');
  const manager = new DownloadManager({ directory: f.dir, stateFile, resolver: async () => f.base + '/file' });
  manager.configure({ concurrency: 1 });
  manager.add([0,1,2].map(i => ({ url: `https://filekeeper.net/reset${i}/test.bin`, filename: `reset${i}.bin`, size: f.data.length })));
  const [completed, downloading, queued] = manager.tasks;
  completed.state = 'completed'; completed.target = path.join(f.dir, 'completed.bin');
  await fs.writeFile(completed.target, 'keep completed file');
  manager.start([downloading.id, queued.id]);
  await settle(manager, () => downloading.bytes > 16384);
  const part = downloading.target + '.part';
  const reset = manager.reset();
  assert.throws(() => manager.start([queued.id]), /목록 초기화/);
  assert.throws(() => manager.add([{ url: 'https://filekeeper.net/new/test', filename: 'test' }]), /목록 초기화/);
  await reset;
  assert.equal(manager.active.size, 0); assert.deepEqual(manager.tasks, []);
  assert.equal(await fs.readFile(completed.target, 'utf8'), 'keep completed file');
  const partialData = await fs.readFile(part);
  assert.ok(partialData.length > 0); assert.deepEqual(partialData, f.data.subarray(0, partialData.length));
  assert.equal(f.ranges.length, 1); assert.equal(queued.target, '');
  const restored = new DownloadManager({ directory: 'unused', stateFile });
  await restored.load(); assert.deepEqual(restored.tasks, []);
  assert.equal(restored.directory, f.dir); assert.equal(restored.concurrency, 1);
  // The same DLC can be imported again after its previous history has been reset.
  assert.equal(restored.add([{ url: downloading.url, filename: downloading.filename, size: downloading.size }]), 1);
  await manager.shutdown(); await restored.shutdown();
});
for (const firstMode of ['extract', 'download']) {
  const secondMode = firstMode === 'extract' ? 'download' : 'extract';
  test(`All 15 selected files download across six slots when ${firstMode} then ${secondMode} requests overlap`, async t => {
    const f = await fixture(t); let release; let resolving = 0;
    const gate = new Promise(resolve => { release = resolve; });
    const manager = new DownloadManager({ directory: f.dir, resolver: async () => { resolving++; await gate; return f.base + '/file'; } });
    let peakSlots = 0;
    manager.on('change', () => { peakSlots = Math.max(peakSlots, manager.active.size); });
    try {
      manager.add(Array.from({ length: 15 }, (_, i) => ({ url: `https://filekeeper.net/batch${i}/test.bin`, filename: `batch${i}.bin`, size: f.data.length })));
      const ids = manager.tasks.map(t => t.id);
      manager.start(ids, firstMode);
      await settle(manager, () => resolving === 6);
      manager.start(ids, secondMode);
      release();
      await settle(manager, () => manager.active.size === 0);
      assert.deepEqual(manager.tasks.map(t => t.state), Array(15).fill('completed'));
      assert.equal(f.ranges.length, 15); assert.equal(peakSlots, 6); assert.ok(f.peak() <= 6);
    } finally { release(); await manager.shutdown(); }
  });
}
test('Download requested at extraction completion is not lost before the slot is released', async t => {
  const f = await fixture(t);
  const manager = new DownloadManager({ directory: f.dir, resolver: async () => f.base + '/file' });
  manager.add([{ url: 'https://filekeeper.net/ready-race/test', filename: 'race.bin', size: f.data.length }]);
  let requested = false;
  manager.on('change', () => {
    if (!requested && manager.tasks[0]?.state === 'ready') {
      requested = true;
      manager.start([manager.tasks[0].id], 'download');
    }
  });
  try {
    manager.start(manager.tasks.map(t => t.id), 'extract');
    await settle(manager, () => manager.active.size === 0);
    assert.equal(manager.tasks[0].state, 'completed');
    assert.equal(manager.restartDownloads.size, 0);
  } finally { await manager.shutdown(); }
});
test('Immediate resume after pause is queued until the previous request has stopped', async t => {
  const f = await fixture(t);
  const manager = new DownloadManager({ directory: f.dir, resolver: async () => f.base + '/file' });
  manager.add([{ url: 'https://filekeeper.net/pause-race/test', filename: 'resume.bin', size: f.data.length }]);
  const task = manager.tasks[0];
  try {
    manager.start([task.id]); await settle(manager, () => task.bytes > 16384);
    manager.pause([task.id]); manager.start([task.id]);
    await settle(manager, () => manager.active.size === 0);
    assert.equal(task.state, 'completed');
    assert.deepEqual(await fs.readFile(task.target), f.data);
  } finally { await manager.shutdown(); }
});
test('A failed file releases its slot and the rest of a 21-file queue completes automatically', async t => {
  const f = await fixture(t);
  const manager = new DownloadManager({ directory: f.dir, resolver: async url => {
    if (url.includes('/broken/')) throw new Error('Test file unavailable');
    return f.base + '/file';
  } });
  let peakSlots = 0;
  manager.on('change', () => { peakSlots = Math.max(peakSlots, manager.active.size); });
  try {
    manager.add(Array.from({ length: 21 }, (_, i) => ({ url: `https://filekeeper.net/${i === 0 ? 'broken' : i}/test`, filename: `queue${i}.bin`, size: f.data.length })));
    manager.start(manager.tasks.map(t => t.id));
    await settle(manager, () => manager.active.size === 0);
    assert.equal(manager.tasks[0].state, 'failed');
    assert.equal(manager.tasks.filter(t => t.state === 'completed').length, 20);
    assert.equal(manager.tasks.filter(t => t.state === 'queued').length, 0);
    assert.equal(peakSlots, 6); assert.ok(f.peak() <= 6);
  } finally { await manager.shutdown(); }
});
test('A dropped connection resumes only missing bytes after obtaining a fresh direct URL', async t => {
  const f = await fixture(t, { dropFirst: true }); let resolutions = 0;
  const manager = new DownloadManager({ directory: f.dir, stateFile: path.join(f.dir, 'queue.json'), resolver: async () => `${f.base}/file?token=${++resolutions}` });
  manager.add([{ url: 'https://filekeeper.net/resume-drop/test', filename: 'dropped.bin', size: f.data.length }]);
  const task = manager.tasks[0];
  try {
    manager.start([task.id]);
    // Disconnect after the client has consumed the prefix, independent of CI scheduling.
    await settle(manager, () => task.bytes === 32768); f.disconnect();
    await settle(manager, () => manager.active.size === 0);
    assert.equal(task.state, 'failed'); assert.equal(task.resumeAvailable, true);
    const saved = (await fs.stat(task.target + '.part')).size; assert.equal(saved, 32768);
    await manager.resume([task.id]); await settle(manager, () => manager.active.size === 0);
    assert.equal(task.state, 'completed'); assert.equal(resolutions, 2);
    assert.deepEqual(f.ranges, [0, saved]); assert.equal(task.resumeFrom, saved);
    assert.deepEqual(await fs.readFile(task.target), f.data);
  } finally { await manager.shutdown(); }
});
test('Reload restores partial size from disk and uses a strong validator when resuming', async t => {
  const f = await fixture(t); const stateFile = path.join(f.dir, 'queue.json');
  const original = new DownloadManager({ directory: f.dir, stateFile });
  original.add([{ url: 'https://filekeeper.net/resume-load/test', filename: 'restored.bin', size: 4 }]);
  const file = original.tasks[0]; await original.allocate(file);
  await fs.writeFile(file.target + '.part', 'ab'); file.bytes = 999; file.state = 'downloading'; file.etag = '"v1"';
  await original.save();
  const manager = new DownloadManager({ directory: f.dir, stateFile, resolver: async () => 'https://edge01.fetchio.cc/d/new-token/restored.bin', fetchImpl: async (_url, options) => {
    assert.equal(options.headers.Range, 'bytes=2-'); assert.equal(options.headers['If-Range'], '"v1"');
    assert.equal(options.headers['Accept-Encoding'], 'identity');
    return new Response('cd', { status: 206, headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': '2', 'Content-Range': 'bytes 2-3/4' } });
  } });
  try {
    await manager.load(); const restored = manager.tasks[0];
    assert.equal(restored.bytes, 2); assert.equal(restored.resumeAvailable, true); assert.equal(restored.state, 'paused');
    await manager.resume([restored.id]); await settle(manager, () => manager.active.size === 0);
    assert.equal(restored.state, 'completed'); assert.equal(restored.etag, '"v1"');
    assert.equal(await fs.readFile(restored.target, 'utf8'), 'abcd');
  } finally { await original.shutdown(); await manager.shutdown(); }
});
test('Weak ETags use Last-Modified instead of an invalid If-Range tag', async t => {
  const f = await fixture(t); const modified = 'Mon, 30 Nov 2026 00:00:00 GMT';
  const manager = new DownloadManager({ directory: f.dir, resolver: async () => 'https://edge01.fetchio.cc/d/test/file.bin', fetchImpl: async (_url, options) => {
    assert.equal(options.headers['If-Range'], modified);
    return new Response('cd', { status: 206, headers: { 'Content-Length': '2', 'Content-Range': 'bytes 2-3/4', 'Last-Modified': modified } });
  } });
  manager.add([{ url: 'https://filekeeper.net/weak-tag/test', filename: 'weak.bin', size: 4 }]);
  const file = manager.tasks[0]; await manager.allocate(file); await fs.writeFile(file.target + '.part', 'ab');
  file.etag = 'W/"v1"'; file.lastModified = modified; file.state = 'paused';
  try {
    await manager.resume([file.id]); await settle(manager, () => manager.active.size === 0);
    assert.equal(file.state, 'completed'); assert.equal(await fs.readFile(file.target, 'utf8'), 'abcd');
  } finally { await manager.shutdown(); }
});
test('Changed validators or invalid response ranges never append to an existing partial', async t => {
  const f = await fixture(t);
  for (const changed of [true, false]) {
    const manager = new DownloadManager({ directory: f.dir, resolver: async () => 'https://edge01.fetchio.cc/d/test/file.bin', fetchImpl: async () => new Response('cd', { status: 206, headers: { 'Content-Length': '2', 'Content-Range': changed ? 'bytes 2-3/4' : 'bytes 1-2/4', ETag: changed ? '"v2"' : '"v1"' } }) });
    manager.add([{ url: 'https://filekeeper.net/invalid-range/test', filename: `invalid-${changed}.bin`, size: 4 }]);
    const file = manager.tasks[0]; await manager.allocate(file); await fs.writeFile(file.target + '.part', 'ab');
    file.etag = '"v1"'; file.state = 'paused';
    try {
      await manager.resume([file.id]); await settle(manager, () => manager.active.size === 0);
      assert.equal(file.state, 'failed'); assert.equal(file.resumeAvailable, true);
      assert.equal(await fs.readFile(file.target + '.part', 'utf8'), 'ab');
    } finally { await manager.shutdown(); }
  }
});
test('Continuous transfer progress still checkpoints resume metadata on disk', async t => {
  const f = await fixture(t, { size: 1048576, delay: 35 }); const stateFile = path.join(f.dir, 'queue.json');
  const manager = new DownloadManager({ directory: f.dir, stateFile, resolver: async () => f.base + '/file' });
  manager.add([{ url: 'https://filekeeper.net/checkpoint/test', filename: 'checkpoint.bin', size: f.data.length }]);
  try {
    manager.start(manager.tasks.map(t => t.id));
    await settle(manager, () => manager.tasks[0].bytes > 16384);
    let saved; const deadline = Date.now() + 2500;
    do {
      await new Promise(resolve => setTimeout(resolve, 50));
      saved = JSON.parse(await fs.readFile(stateFile, 'utf8')).tasks[0];
    } while (!saved.bytes && Date.now() < deadline);
    assert.equal(manager.tasks[0].state, 'downloading'); assert.ok(saved.bytes > 0);
    assert.equal(saved.etag, '"fixture-v1"'); assert.equal(saved.total, f.data.length);
  } finally { await manager.shutdown(); }
});
