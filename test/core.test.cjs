const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { once } = require('node:events');
const { decryptDlc, parseDlcXml, resolveFilekeeper, filekeeperUrlToFile, sharedUrlToFile, supports, fileIdentity } = require('../lib/links.cjs');
const { DownloadManager, safeName } = require('../lib/downloads.cjs');
const { describeError } = require('../lib/errors.cjs');
const b64 = s => Buffer.from(s).toString('base64');

test('Datanodes URLs are rejected and imported DLC entries remain unsupported', async t => {
  assert.equal(supports('https://datanodes.to/abc123def456'), false);
  assert.throws(() => sharedUrlToFile('https://datanodes.to/abc123def456'), /Filekeeper/);
  const f = await fixture(t), stateFile = path.join(f.dir, 'queue.json');
  const part = path.join(f.dir, 'saved.bin.part'); await fs.writeFile(part, 'ab');
  const tasks = ['pending', 'queued', 'resolving', 'downloading', 'paused', 'failed', 'ready', 'unsupported', 'completed'].map((state, i) => ({
    id: String(i), url: 'https://datanodes.to/abc123def456', filename: 'saved.bin', state,
    target: part.slice(0, -5), bytes: 2, directUrl: 'https://s1.datanodes.to/expired', stage: 'old auth hint'
  }));
  await fs.writeFile(stateFile, JSON.stringify({ tasks }));
  let calls = 0;
  const manager = new DownloadManager({ retryLimit: 0, directory: f.dir, stateFile, resolver: async () => { calls++; throw Error('Must not resolve'); } });
  try {
    await manager.load();
    assert.ok(manager.tasks.slice(0, -1).every(task => task.state === 'unsupported' && !task.directUrl && !task.stage));
    assert.equal(manager.tasks.at(-1).state, 'completed');
    manager.add([{ url: 'https://datanodes.to/def123abc456', filename: 'other.bin' }]);
    assert.equal(manager.tasks.at(-1).state, 'unsupported');
    manager.start(manager.tasks.map(task => task.id));
    assert.equal(calls, 0); assert.equal(manager.active.size, 0);
    assert.equal(await fs.readFile(part, 'utf8'), 'ab');
    await manager.save();
    assert.ok(!String(await fs.readFile(stateFile)).includes('https://s1.datanodes.to/expired'));
  } finally { await manager.shutdown(); }
});

test('Resolver metadata feeds normal queue download and fresh-session resume without persisting functions', async t => {
  const f = await fixture(t), stateFile = path.join(f.dir, 'queue.json'); let resolved = 0;
  const manager = new DownloadManager({ retryLimit: 0, directory: f.dir, stateFile, fetchImpl: async () => { throw Error('Wrong fetch'); }, resolver: async () => ({ url: 'https://edge01.fetchio.cc/d/fresh' + ++resolved, filename: 'real.bin', fetchImpl: async (_url, options) => {
    if (resolved === 1) return new Response('ab', { headers: { 'Content-Length': '4' } });
    assert.equal(options.headers.Range, 'bytes=2-');
    return new Response('cd', { status: 206, headers: { 'Content-Length': '2', 'Content-Range': 'bytes 2-3/4' } });
  } }) });
  try {
    manager.add([sharedUrlToFile('https://filekeeper.net/abc123def456')]); const task = manager.tasks[0];
    manager.start([task.id]); await settle(manager, () => manager.active.size === 0);
    assert.equal(task.state, 'failed'); assert.equal(task.filename, 'real.bin'); assert.equal(task.bytes, 2);
    await manager.resume([task.id]); await settle(manager, () => manager.active.size === 0);
    assert.equal(task.state, 'completed'); assert.equal(resolved, 2); assert.equal(await fs.readFile(task.target, 'utf8'), 'abcd');
    await manager.save(); assert.ok(!JSON.stringify(manager.snapshot()).includes('fetchImpl')); assert.ok(!String(await fs.readFile(stateFile)).includes('Cookie'));
  } finally { await manager.shutdown(); }
});

test('Folder changes persist and resume copied partials in the chosen directory after reload', async t => {
  const f = await fixture(t), a = path.join(f.dir, 'a'), b = path.join(f.dir, 'b'), stateFile = path.join(f.dir, 'queue.json');
  const original = new DownloadManager({ retryLimit: 0, directory: a, stateFile });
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
    restored = new DownloadManager({ retryLimit: 0, directory: path.join(f.dir, 'default'), stateFile, resolver: async () => f.base + '/file' });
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
  const f = await fixture(t), manager = new DownloadManager({ retryLimit: 0, directory: f.dir });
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
  const manager = new DownloadManager({ retryLimit: 0, directory: f.dir, stateFile, resolver: async () => f.base + '/file' });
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
  const f = await fixture(t), manager = new DownloadManager({ retryLimit: 0, directory: f.dir });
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
  let manager = new DownloadManager({ retryLimit: 0, directory: f.dir, stateFile, resolver: async () => f.base + '/file' });
  manager.configure({ concurrency: 2 });
  manager.add([0,1,2].map(i => ({ url: `https://filekeeper.net/code${i}/test.bin`, filename: 'test.bin', size: f.data.length })));
  await fs.writeFile(path.join(f.dir, 'test.bin'), 'existing');
  manager.start(manager.tasks.map(t => t.id));
  // Wait for bytes that actually reached disk, not just bytes counted in memory.
  for (const deadline = Date.now() + 7000; ; await new Promise(r => setTimeout(r, 15))) {
    const sizes = await Promise.all(manager.tasks.filter(t => t.target).map(t => fs.stat(t.target + '.part').then(s => s.size, () => 0)));
    if (sizes.some(n => n > 20000)) break;
    if (Date.now() > deadline) throw new Error('No partial data reached disk');
  }
  await manager.shutdown();
  const partial = manager.tasks.filter(t => t.target); assert.ok(partial.length >= 1);
  manager = new DownloadManager({ retryLimit: 0, directory: f.dir, stateFile, resolver: async () => f.base + '/file' });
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
  const manager = new DownloadManager({ retryLimit: 0, directory: f.dir, resolver: async () => f.base + '/html' });
  manager.add([{ url: 'https://filekeeper.net/abc/test', filename: '..\\CON.txt', size: 100 }]);
  manager.start(manager.tasks.map(t => t.id), 'extract'); await settle(manager, () => manager.tasks[0].state === 'ready');
  assert.equal(manager.tasks[0].target, '');
  manager.start(manager.tasks.map(t => t.id)); await settle(manager, () => manager.tasks[0].state === 'failed');
  assert.match(manager.tasks[0].error, /안내 페이지/);
  assert.equal(safeName('../../CON.txt'), 'file_CON.txt');
  await manager.shutdown();
});
test('Filekeeper concurrency is limited to six', () => {
  const manager = new DownloadManager({ retryLimit: 0, directory: '.' });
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
  const manager = new DownloadManager({ retryLimit: 0, directory: '.' });
  const file = { url: 'https://filekeeper.net/abc123def456/archive.rar', filename: 'archive.rar', size: 100 };
  assert.equal(manager.add([file]), 1);
  assert.equal(manager.add([filekeeperUrlToFile('https://www.filekeeper.net/abc123def456')]), 0);
  assert.equal(manager.tasks.length, 1); assert.equal(manager.tasks[0].size, 100);
  await manager.shutdown();
});
test('A standalone short link downloads with the server filename and discovered size', async t => {
  const f = await fixture(t);
  const manager = new DownloadManager({ retryLimit: 0, directory: f.dir, resolver: async () => f.base + '/My%20Archive.rar' });
  manager.add([filekeeperUrlToFile('https://filekeeper.net/abc123def456')]);
  try {
    manager.start(manager.tasks.map(t => t.id));
    await settle(manager, () => manager.active.size === 0);
    const file = manager.tasks[0];
    assert.equal(file.state, 'completed'); assert.equal(file.filename, 'My Archive.rar');
    assert.equal(file.total, f.data.length); assert.deepEqual(await fs.readFile(file.target), f.data);
  } finally { await manager.shutdown(); }
});
test('Server ignoring Range preserves the partial file and stops without restarting', async t => {
  const f = await fixture(t);
  const manager = new DownloadManager({ retryLimit: 0, directory: f.dir, resolver: async () => f.base + '/file', fetchImpl: (url, options) => fetch(url, { ...options, headers: {} }) });
  manager.add([{ url: 'https://filekeeper.net/restart/test', filename: 'restart.bin', size: f.data.length }]);
  const task = manager.tasks[0]; await manager.allocate(task);
  await fs.writeFile(task.target + '.part', f.data.subarray(0, 1000));
  manager.start([task.id]); await settle(manager, () => ['completed','failed'].includes(task.state));
  assert.equal(task.state, 'failed'); assert.match(task.error, /부분 파일은 보존/);
  assert.deepEqual(await fs.readFile(task.target + '.part'), f.data.subarray(0, 1000));
  await assert.rejects(fs.access(task.target));
  await manager.shutdown();
});
test('A completed partial file is finalized after a validated 416 response', async t => {
  const f = await fixture(t);
  const manager = new DownloadManager({ retryLimit: 0, directory: f.dir, resolver: async () => 'https://example.test/file', fetchImpl: async () => new Response(null, { status: 416, headers: { 'content-range': `bytes */${f.data.length}` } }) });
  manager.add([{ url: 'https://filekeeper.net/complete/test', filename: 'complete.bin', size: f.data.length }]);
  const task = manager.tasks[0]; await manager.allocate(task); await fs.writeFile(task.target + '.part', f.data);
  manager.start([task.id]); await settle(manager, () => ['completed','failed'].includes(task.state));
  assert.equal(task.state, 'completed'); assert.deepEqual(await fs.readFile(task.target), f.data);
  await manager.shutdown();
});
test('Standalone URL completion can recover using the previously discovered total size', async t => {
  const f = await fixture(t);
  const manager = new DownloadManager({ retryLimit: 0, directory: f.dir, resolver: async () => 'https://example.test/file.rar', fetchImpl: async () => new Response(null, { status: 416, headers: { 'content-range': `bytes */${f.data.length}` } }) });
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
  const manager = new DownloadManager({ retryLimit: 0, directory: '.', resolver: async (_url, { onStage }) => { onStage('직접 다운로드 주소 발급'); throw new TypeError('fetch failed', { cause }); } });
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
  const manager = new DownloadManager({ retryLimit: 0, directory: destination, resolver: async () => { requested = true; return f.base + '/file'; } });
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
  const manager = new DownloadManager({ retryLimit: 0, directory: f.dir, stateFile, resolver: async () => f.base + '/file' });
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
  const restored = new DownloadManager({ retryLimit: 0, directory: 'unused', stateFile });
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
    const manager = new DownloadManager({ retryLimit: 0, directory: f.dir, resolver: async () => { resolving++; await gate; return f.base + '/file'; } });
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
  const manager = new DownloadManager({ retryLimit: 0, directory: f.dir, resolver: async () => f.base + '/file' });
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
  const manager = new DownloadManager({ retryLimit: 0, directory: f.dir, resolver: async () => f.base + '/file' });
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
  const manager = new DownloadManager({ retryLimit: 0, directory: f.dir, resolver: async url => {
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
  const manager = new DownloadManager({ retryLimit: 0, directory: f.dir, stateFile: path.join(f.dir, 'queue.json'), resolver: async () => `${f.base}/file?token=${++resolutions}` });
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
  const original = new DownloadManager({ retryLimit: 0, directory: f.dir, stateFile });
  original.add([{ url: 'https://filekeeper.net/resume-load/test', filename: 'restored.bin', size: 4 }]);
  const file = original.tasks[0]; await original.allocate(file);
  await fs.writeFile(file.target + '.part', 'ab'); file.bytes = 999; file.state = 'downloading'; file.etag = '"v1"';
  await original.save();
  const manager = new DownloadManager({ retryLimit: 0, directory: f.dir, stateFile, resolver: async () => 'https://edge01.fetchio.cc/d/new-token/restored.bin', fetchImpl: async (_url, options) => {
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
  const manager = new DownloadManager({ retryLimit: 0, directory: f.dir, resolver: async () => 'https://edge01.fetchio.cc/d/test/file.bin', fetchImpl: async (_url, options) => {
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
    const manager = new DownloadManager({ retryLimit: 0, directory: f.dir, resolver: async () => 'https://edge01.fetchio.cc/d/test/file.bin', fetchImpl: async () => new Response('cd', { status: 206, headers: { 'Content-Length': '2', 'Content-Range': changed ? 'bytes 2-3/4' : 'bytes 1-2/4', ETag: changed ? '"v2"' : '"v1"' } }) });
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
  const manager = new DownloadManager({ retryLimit: 0, directory: f.dir, stateFile, resolver: async () => f.base + '/file' });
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


test('Automatic retry keeps its slot so the queue completes in order and resumes with a fresh URL', async t => {
  const f = await fixture(t, { dropFirst: true }); let resolved = 0; const resolvedOrder = [];
  const manager = new DownloadManager({ directory: f.dir, retryLimit: 2, retryDelaySeconds: 1, resolver: async url => { resolved++; resolvedOrder.push(url.split('/')[3]); return f.base + '/file'; } });
  manager.configure({ concurrency: 1 });
  manager.add(['first', 'next'].map(name => ({ url: 'https://filekeeper.net/' + name + '/file', filename: name + '.bin', size: f.data.length })));
  try {
    const [first, next] = manager.tasks; manager.start(manager.tasks.map(t => t.id));
    await settle(manager, () => first.bytes > 0); f.disconnect();
    await settle(manager, () => first.state === 'retry_wait');
    const due = first.nextRetryAt;
    assert.equal(first.retryCount, 0); assert.ok(first.bytes > 0); assert.ok(first.resumeAvailable);
    // The waiting retry holds the only slot: the next file must not start meanwhile.
    assert.equal(manager.active.size, 0); assert.equal(next.state, 'queued');
    await settle(manager, () => first.state === 'completed');
    assert.ok(Date.now() >= due); assert.equal(first.retryCount, 1);
    assert.notEqual(next.state, 'completed');
    await settle(manager, () => next.state === 'completed');
    assert.deepEqual(resolvedOrder, ['first', 'first', 'next']); assert.equal(resolved, 3);
    assert.ok(f.ranges.some(n => n > 0)); assert.deepEqual(await fs.readFile(first.target), f.data);
  } finally { await manager.shutdown(); }
});

test('Automatic retry backs off exponentially and pausing a waiting retry frees its slot', async t => {
  const f = await fixture(t); let attempts = 0;
  const manager = new DownloadManager({ directory: f.dir, retryLimit: 3, retryDelaySeconds: 1, resolver: async url => {
    if (url.includes('/other/')) return f.base + '/file';
    attempts++; throw Object.assign(new Error('reset'), { code: 'ECONNRESET' });
  } });
  manager.configure({ concurrency: 1 });
  manager.add(['flaky', 'other'].map(name => ({ url: 'https://filekeeper.net/' + name + '/file', filename: name + '.bin' })));
  try {
    const [flaky, other] = manager.tasks; manager.start(manager.tasks.map(t => t.id));
    await settle(manager, () => flaky.state === 'retry_wait');
    let wait = flaky.nextRetryAt - Date.now(); assert.ok(wait > 500 && wait <= 1000, 'first delay ~1s: ' + wait);
    await settle(manager, () => flaky.state === 'retry_wait' && flaky.retryCount === 1);
    wait = flaky.nextRetryAt - Date.now(); assert.ok(wait > 1500 && wait <= 2000, 'second delay ~2s: ' + wait);
    assert.equal(other.state, 'queued');
    manager.pause([flaky.id]);
    await settle(manager, () => other.state === 'completed');
    assert.equal(flaky.state, 'paused'); assert.equal(attempts, 2);
  } finally { await manager.shutdown(); }
});

test('A download received in full completes even if the connection drops after the last byte', async t => {
  const f = await fixture(t); const data = Buffer.from('complete-data');
  const manager = new DownloadManager({ directory: f.dir, retryLimit: 0, resolver: async () => 'https://example.test/full.bin', fetchImpl: async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(data)); setTimeout(() => controller.error(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })), 20); }
  }), { headers: { 'Content-Length': String(data.length) } }) });
  manager.add([{ url: 'https://filekeeper.net/fullclose/full.bin', filename: 'full.bin', size: data.length }]);
  try {
    const task = manager.tasks[0]; manager.start([task.id]);
    await settle(manager, () => !manager.active.size && ['completed','failed'].includes(task.state));
    assert.equal(task.state, 'completed', task.error); assert.deepEqual(await fs.readFile(task.target), data);
    await assert.rejects(fs.stat(task.target + '.part'), { code: 'ENOENT' });
  } finally { await manager.shutdown(); }
});

test('A 416 answer to a resume request completes an already full partial file', async t => {
  const f = await fixture(t);
  for (const headers of [{}, { 'content-range': 'bytes */4' }]) {
    const target = path.join(f.dir, 'full416-' + Object.keys(headers).length + '.bin');
    await fs.writeFile(target + '.part', 'abcd');
    const manager = new DownloadManager({ directory: f.dir, retryLimit: 0, resolver: async () => 'https://example.test/full.bin', fetchImpl: async (_url, options) => {
      assert.equal(options.headers.Range, 'bytes=4-'); return new Response(null, { status: 416, headers });
    } });
    // Size unknown (short link) or 0: the server's 416 is the only signal that nothing is left.
    manager.tasks.push({ id: 'x', url: 'https://filekeeper.net/full416abcde/x.bin', filename: path.basename(target), state: 'failed', mode: 'download', target, size: 0, bytes: 4, error: '', retryCount: 0, destinationDirectory: f.dir });
    try {
      manager.start(['x']); await settle(manager, () => !manager.active.size && ['completed','failed'].includes(manager.tasks[0].state));
      assert.equal(manager.tasks[0].state, 'completed', manager.tasks[0].error); assert.equal(await fs.readFile(target, 'utf8'), 'abcd');
    } finally { await manager.shutdown(); }
  }
  const target = path.join(f.dir, 'shrunk.bin'); await fs.writeFile(target + '.part', 'abcd');
  const manager = new DownloadManager({ directory: f.dir, retryLimit: 0, resolver: async () => 'https://example.test/full.bin', fetchImpl: async () => new Response(null, { status: 416, headers: { 'content-range': 'bytes */3' } }) });
  manager.tasks.push({ id: 'y', url: 'https://filekeeper.net/shrunk12345a/x.bin', filename: 'shrunk.bin', state: 'failed', mode: 'download', target, size: 0, bytes: 4, error: '', retryCount: 0, destinationDirectory: f.dir });
  try {
    manager.start(['y']); await settle(manager, () => !manager.active.size && manager.tasks[0].state === 'failed');
    assert.match(manager.tasks[0].error, /416/);
  } finally { await manager.shutdown(); }
});

test('A DLC size that is slightly too small does not abort a download the server sends in full', async t => {
  const f = await fixture(t); const data = Buffer.from('0123456789');
  const manager = new DownloadManager({ directory: f.dir, retryLimit: 0, resolver: async () => 'https://example.test/x.bin', fetchImpl: async () => new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array(data)); c.close(); } })) });
  manager.add([{ url: 'https://filekeeper.net/dlcsmall123/x.bin', filename: 'x.bin', size: 8 }]);
  try {
    const task = manager.tasks[0]; manager.start([task.id]);
    await settle(manager, () => !manager.active.size && ['completed','failed'].includes(task.state));
    assert.equal(task.state, 'completed', task.error); assert.deepEqual(await fs.readFile(task.target), data);
  } finally { await manager.shutdown(); }
});

test('A busy .part after finalizing does not fail a finished download', async t => {
  const f = await fixture(t), fsPromises = require('node:fs').promises, originalUnlink = fsPromises.unlink;
  fsPromises.unlink = async file => { if (String(file).endsWith('busy.bin.part')) throw Object.assign(new Error('resource busy or locked'), { code: 'EBUSY' }); return originalUnlink(file); };
  t.after(() => { fsPromises.unlink = originalUnlink; });
  const manager = new DownloadManager({ directory: f.dir, retryLimit: 0, resolver: async () => f.base + '/file' });
  manager.unlinkAttempts = 2;
  manager.add([{ url: 'https://filekeeper.net/busypart/busy.bin', filename: 'busy.bin', size: f.data.length }]);
  try {
    const task = manager.tasks[0]; manager.start([task.id]);
    await settle(manager, () => !manager.active.size && ['completed','failed'].includes(task.state));
    assert.equal(task.state, 'completed', task.error); assert.deepEqual(await fs.readFile(task.target), f.data);
    assert.equal(task.leftoverPart, task.target + '.part'); assert.match(task.resumeNote, /\.part/);
  } finally { fsPromises.unlink = originalUnlink; await manager.shutdown(); }
});

test('Retrying a task that was already received in full completes without a new request', async t => {
  const f = await fixture(t);
  for (const layout of ['linked', 'part-only', 'target-only']) {
    const target = path.join(f.dir, layout + '.bin');
    await fs.writeFile(target + '.part', f.data);
    if (layout !== 'part-only') await fs.link(target + '.part', target);
    if (layout === 'target-only') await fs.unlink(target + '.part');
    let requests = 0;
    const manager = new DownloadManager({ directory: f.dir, retryLimit: 0, resolver: async () => f.base + '/file', fetchImpl: async () => { requests++; throw new Error('must not download again'); } });
    manager.tasks.push({ id: layout, url: 'https://filekeeper.net/' + layout + 'aaaa/x.bin', filename: layout + '.bin', state: 'failed', mode: 'download', target, size: f.data.length, total: f.data.length, bytes: f.data.length, error: '', retryCount: 0, destinationDirectory: f.dir });
    try {
      const task = manager.tasks[0]; manager.start([task.id]);
      await settle(manager, () => !manager.active.size && ['completed','failed'].includes(task.state));
      assert.equal(task.state, 'completed', layout + ': ' + task.error); assert.equal(requests, 0, layout);
      assert.deepEqual(await fs.readFile(target), f.data); await assert.rejects(fs.stat(target + '.part'), { code: 'ENOENT' });
    } finally { await manager.shutdown(); }
  }
});

test('A different file already at the target name is still never overwritten', async t => {
  const f = await fixture(t), target = path.join(f.dir, 'other.bin');
  await fs.writeFile(target, 'someone else'); await fs.writeFile(target + '.part', '');
  const manager = new DownloadManager({ directory: f.dir, retryLimit: 0, resolver: async () => f.base + '/file' });
  manager.tasks.push({ id: 'o', url: 'https://filekeeper.net/otherfile123/x.bin', filename: 'other.bin', state: 'failed', mode: 'download', target, size: f.data.length, bytes: 0, error: '', retryCount: 0, destinationDirectory: f.dir });
  try {
    manager.start(['o']); await settle(manager, () => !manager.active.size && manager.tasks[0].state === 'failed');
    assert.match(manager.tasks[0].error, /같은 이름/); assert.equal(await fs.readFile(target, 'utf8'), 'someone else');
  } finally { await manager.shutdown(); }
});

test('Automatic retry stops after its limit and a manual download starts a new allowance', async t => {
  const f = await fixture(t); let attempts = 0;
  const manager = new DownloadManager({ directory: f.dir, retryLimit: 2, retryDelaySeconds: 1, resolver: async () => { attempts++; throw Object.assign(new Error('reset'), { code: 'ECONNRESET' }); } });
  manager.add([{ url: 'https://filekeeper.net/retrylimit/file', filename: 'limit.bin' }]);
  try {
    const task = manager.tasks[0]; manager.start([task.id]);
    await settle(manager, () => task.state === 'failed' && manager.active.size === 0);
    assert.equal(attempts, 3); assert.equal(task.retryCount, 2); assert.equal(manager.retryTimers.size, 0); assert.equal(task.nextRetryAt, 0);
    manager.start([task.id]); await settle(manager, () => task.state === 'retry_wait');
    assert.equal(task.retryCount, 0); assert.equal(attempts, 4);
  } finally { await manager.shutdown(); }
});

test('Pause, removal, reset, shutdown and disabling retries cancel pending automatic downloads', async t => {
  const f = await fixture(t), cases = [];
  for (const action of ['pause', 'remove', 'reset', 'shutdown', 'disable']) {
    let attempts = 0;
    const manager = new DownloadManager({ directory: f.dir, retryDelaySeconds: 1, resolver: async () => { attempts++; throw Object.assign(new Error('reset'), { code: 'ECONNRESET' }); } });
    t.after(() => manager.shutdown());
    manager.add([{ url: 'https://filekeeper.net/cancel/file', filename: action + '.bin' }]);
    const task = manager.tasks[0]; manager.start([task.id]); await settle(manager, () => task.state === 'retry_wait');
    if (action === 'pause') manager.pause([task.id]);
    else if (action === 'remove') await manager.remove([task.id]);
    else if (action === 'disable') manager.configure({ retryLimit: 0 });
    else await manager[action]();
    assert.equal(manager.retryTimers.size, 0); assert.equal(task.nextRetryAt, 0);
    cases.push(() => { assert.equal(attempts, 1); assert.notEqual(task.state, 'retry_wait'); });
  }
  await new Promise(resolve => setTimeout(resolve, 1100)); cases.forEach(check => check());
});

test('Retry settings persist but a pending retry restores paused after reload', async t => {
  const f = await fixture(t), stateFile = path.join(f.dir, 'retry-settings.json');
  const manager = new DownloadManager({ directory: f.dir, stateFile, resolver: async () => { throw Object.assign(new Error('reset'), { code: 'ECONNRESET' }); } });
  let restored;
  try {
    assert.equal(manager.retryLimit, 3); assert.equal(manager.retryDelaySeconds, 30);
    for (const options of [{ retryLimit: -1 }, { retryLimit: 11 }, { retryLimit: 1.5 }, { retryDelaySeconds: 0 }, { retryDelaySeconds: 3601 }]) assert.throws(() => manager.configure(options));
    manager.configure({ retryLimit: 4, retryDelaySeconds: 60 });
    manager.add([{ url: 'https://filekeeper.net/settings/file', filename: 'settings.bin' }]);
    manager.start(manager.tasks.map(t => t.id)); await settle(manager, () => manager.tasks[0].state === 'retry_wait');
    await manager.save();
    restored = new DownloadManager({ directory: f.dir, stateFile }); await restored.load();
    assert.equal(restored.retryLimit, 4); assert.equal(restored.retryDelaySeconds, 60);
    assert.equal(restored.tasks[0].state, 'paused'); assert.equal(restored.tasks[0].nextRetryAt, 0); assert.equal(restored.retryTimers.size, 0);
  } finally { await manager.shutdown(); await restored?.shutdown(); }
});

test('Permanent errors and extraction-only requests do not automatically retry', async t => {
  const { isRetryable } = require('../lib/errors.cjs');
  for (const code of ['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'UND_ERR_SOCKET']) assert.equal(isRetryable(new Error('fetch failed', { cause: Object.assign(new Error(code), { code }) })), true);
  for (const status of [408, 429, 500, 503]) assert.equal(isRetryable(new Error('파일 다운로드 오류 (' + status + ').')), true);
  const f = await fixture(t);
  for (const [error, mode] of [[Object.assign(new Error('disk full'), { code: 'ENOSPC' }), 'download'], [new Error('CAPTCHA가 필요합니다.'), 'download'], [new Error('서버 파일의 검증 정보 또는 크기가 변경되어 이어받기를 중단했습니다.'), 'download'], [new Error('파일 다운로드 오류 (404).'), 'download'], [Object.assign(new Error('reset'), { code: 'ECONNRESET' }), 'extract']]) {
    const manager = new DownloadManager({ directory: f.dir, resolver: async () => { throw error; } });
    try {
      manager.add([{ url: 'https://filekeeper.net/permanent/file', filename: 'permanent.bin' }]);
      manager.start(manager.tasks.map(t => t.id), mode); await settle(manager, () => manager.active.size === 0);
      assert.equal(manager.tasks[0].state, 'failed'); assert.equal(manager.retryTimers.size, 0);
    } finally { await manager.shutdown(); }
  }
});


test('Automatic retry never overwrites a partial when the server refuses Range', async t => {
  const f = await fixture(t); let attempts = 0;
  const manager = new DownloadManager({ directory: f.dir, retryDelaySeconds: 1, resolver: async () => 'https://edge01.fetchio.cc/d/fresh-' + ++attempts,
    fetchImpl: async (_url, options) => {
      if (attempts === 1) return new Response('ab', { headers: { 'Content-Length': '4', ETag: '"same"' } });
      assert.equal(options.headers.Range, 'bytes=2-'); assert.equal(options.headers['If-Range'], '"same"');
      return new Response('abcd', { headers: { 'Content-Length': '4', ETag: '"same"' } });
    } });
  try {
    manager.add([{ url: 'https://filekeeper.net/keep-partial/file', filename: 'keep.bin' }]); const task = manager.tasks[0];
    manager.start([task.id]); await settle(manager, () => task.state === 'failed' && manager.active.size === 0);
    assert.equal(attempts, 2); assert.equal(task.retryCount, 1); assert.equal(task.bytes, 2);
    assert.equal(await fs.readFile(task.target + '.part', 'utf8'), 'ab');
    assert.match(task.error, /처음부터 다시 받지 않습니다/); assert.equal(manager.retryTimers.size, 0);
    await assert.rejects(fs.access(task.target));
  } finally { await manager.shutdown(); }
});

test('A partial removed while waiting never causes a fresh automatic download', async t => {
  const f = await fixture(t); let resolutions = 0;
  const manager = new DownloadManager({ directory: f.dir, retryDelaySeconds: 1, resolver: async () => { resolutions++; return 'https://edge01.fetchio.cc/d/fresh'; }, fetchImpl: async () => new Response('ab', { headers: { 'Content-Length': '4' } }) });
  try {
    manager.add([{ url: 'https://filekeeper.net/missing-wait/file', filename: 'missing-wait.bin' }]); const task = manager.tasks[0];
    manager.start([task.id]); await settle(manager, () => task.state === 'retry_wait');
    await fs.unlink(task.target + '.part');
    await settle(manager, () => task.state === 'failed' && manager.active.size === 0);
    assert.equal(resolutions, 1); assert.equal(manager.retryTimers.size, 0); assert.ok(task.partialMissing);
    await assert.rejects(fs.access(task.target + '.part')); await assert.rejects(fs.access(task.target));
  } finally { await manager.shutdown(); }
});

test('Removing another row does not lose a retry that becomes due during the removal', async t => {
  const f = await fixture(t); let attempts = 0;
  const manager = new DownloadManager({ directory: f.dir, retryDelaySeconds: 1, resolver: async () => { attempts++; if (attempts === 1) throw Object.assign(new Error('reset'), { code: 'ECONNRESET' }); return f.base + '/file'; } });
  try {
    manager.add(['retry', 'remove'].map(name => ({ url: 'https://filekeeper.net/' + name + '/file', filename: name + '.bin' })));
    const task = manager.tasks[0]; manager.start([task.id]); await settle(manager, () => task.state === 'retry_wait');
    const save = manager.save.bind(manager);
    manager.save = async () => { await new Promise(resolve => setTimeout(resolve, 1200)); await save(); };
    await manager.remove([manager.tasks[1].id]); manager.save = save;
    await settle(manager, () => task.state === 'completed'); assert.equal(attempts, 2);
  } finally { await manager.shutdown(); }
});

test('Pausing at the moment a transfer completes preserves its completed state and file', async t => {
  const f = await fixture(t);
  const manager = new DownloadManager({ directory: f.dir, resolver: async () => f.base + '/file' });
  let paused = false;
  manager.on('change', state => {
    if (!paused && state.tasks[0]?.state === 'completed') { paused = true; manager.pause(manager.tasks.map(t => t.id)); }
  });
  try {
    manager.add([{ url: 'https://filekeeper.net/finish-pause/file', filename: 'finish-pause.bin' }]);
    manager.start(manager.tasks.map(t => t.id)); await settle(manager, () => manager.active.size === 0);
    assert.ok(paused); assert.equal(manager.tasks[0].state, 'completed');
    assert.deepEqual(await fs.readFile(manager.tasks[0].target), f.data);
  } finally { await manager.shutdown(); }
});

test('TXT URL lists accept line breaks, whitespace, adjacent schemes, wrappers and duplicate variants', () => {
  const { parseUrlList } = require('../lib/url-list.cjs');
  const parsed = parseUrlList('파일 목록\r\nhttps://filekeeper.net/abc123def456/one.zip\r\nhttps://filekeeper.net/def123abc456https://filekeeper.net/ghi123abc456\tHTTP://WWW.FILEKEEPER.NET/abc123def456/renamed.zip\n<https://filekeeper.net/jkl123abc456>');
  assert.equal(parsed.files.length, 4); assert.equal(parsed.duplicates, 1); assert.equal(parsed.found, 5);
  assert.equal(parsed.files[0].filename, 'one.zip'); assert.equal(parsed.files[1].inferFilename, true);
  assert.equal(parsed.invalid, 0); assert.equal(parsed.unsupported, 0);
  assert.ok(parsed.files.every(f => f.url.startsWith('https://filekeeper.net/')));
});

test('TXT importer excludes malformed, credentialed, folder and unsupported host URLs without enabling Datanodes', () => {
  const { parseUrlList } = require('../lib/url-list.cjs');
  const result = parseUrlList('https://datanodes.to/abc123def456 https://filekeeper.net.evil.example/abc123def456 https://user:pass@filekeeper.net/abc123def456 https://filekeeper.net/download https://filekeeper.net/abc123def456/folder https://filekeeper.net:8443/abc123def456 https://filekeeper.net/abc123def456/bad%ZZ.zip https://');
  assert.equal(result.files.length, 0); assert.equal(result.unsupported, 2); assert.equal(result.invalid, 6);
  assert.equal(parseUrlList('일반 설명만 있는 파일').found, 0);
  assert.throws(() => parseUrlList(null));
  assert.throws(() => parseUrlList('https://filekeeper.net/abc123def456\n'.repeat(10001)), /10,000/);
  assert.throws(() => parseUrlList('a'.repeat(16 * 1024 * 1024 + 1)), /16 MB/);
});

test('TXT decoding supports UTF-8 BOM and UTF-16 LE/BE BOM and rejects binary or broken text', () => {
  const { decodeUrlText } = require('../lib/url-list.cjs');
  const text = 'https://filekeeper.net/abc123def456/한글.zip';
  const le = Buffer.from(text, 'utf16le'), be = Buffer.from(le); be.swap16();
  for (const buffer of [Buffer.from(text), Buffer.concat([Buffer.from([0xef,0xbb,0xbf]), Buffer.from(text)]), Buffer.concat([Buffer.from([0xff,0xfe]), le]), Buffer.concat([Buffer.from([0xfe,0xff]), be])]) assert.equal(decodeUrlText(buffer), text);
  assert.throws(() => decodeUrlText(Buffer.from([0xc3, 0x28])), /UTF-8/);
  assert.throws(() => decodeUrlText(Buffer.from([0x00, 0x61])), /UTF-8/);
});

test('Multiple TXT files deduplicate with each other and existing DLC entries before joining the normal queue', async t => {
  const { readUrlListFiles } = require('../lib/url-list.cjs');
  const f = await fixture(t), a = path.join(f.dir, 'a.txt'), b = path.join(f.dir, 'b.txt');
  await fs.writeFile(a, 'https://filekeeper.net/abc123def456/one.zip\nhttps://filekeeper.net/def123abc456/two.zip');
  await fs.writeFile(b, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('https://filekeeper.net/abc123def456/renamed.ziphttps://filekeeper.net/ghi123abc456/three.zip', 'utf16le')]));
  const result = await readUrlListFiles([a, b]); assert.equal(result.files.length, 3); assert.equal(result.duplicates, 1);
  const manager = new DownloadManager({ directory: f.dir, resolver: async () => f.base + '/file' });
  try {
    manager.add([{ url: 'https://filekeeper.net/abc123def456/old.zip', filename: 'old.zip' }]);
    assert.equal(manager.add(result.files), 2); assert.equal(manager.tasks.length, 3);
    manager.start(manager.tasks.map(task => task.id)); await settle(manager, () => manager.active.size === 0);
    assert.ok(manager.tasks.every(task => task.state === 'completed'));
    for (const task of manager.tasks) assert.deepEqual(await fs.readFile(task.target), f.data);
    await fs.writeFile(b, Buffer.from([0xff,0xfe,0x01]));
    await assert.rejects(readUrlListFiles([a,b]), /UTF-8/);
    await assert.rejects(readUrlListFiles([path.join(f.dir, 'missing.txt')]), { code: 'ENOENT' });
  } finally { await manager.shutdown(); }
});

function ffFixture({ autoCapture = true, foreign = false, captcha = false, fetchImpl, timeoutMs = 1000 } = {}) {
  const { EventEmitter } = require('node:events');
  const { createFuckingFastResolver } = require('../lib/fuckingfast.cjs');
  const windows = [], sessions = [];
  class Browser extends EventEmitter {
    constructor(options) {
      super(); this.options=options; windows.push(this); this.webContents=new EventEmitter();
      this.webContents.getUserAgent=()=> 'Mozilla/5.0 Chrome/145 Electron/45.5.0 DLCDownloader/0.0.2';
      this.webContents.setUserAgent=ua=>{this.ua=ua;};
      this.webContents.setWindowOpenHandler=handler=>{this.popup=handler;};
      this.webContents.executeJavaScript=async script=>{
        if(script.includes('.click()')) {
          this.clicks=(this.clicks||0)+1;
          if(autoCapture)this.options.webPreferences.session.emit('will-download',{preventDefault(){this.prevented=true;}},{getURL:()=>foreign?'https://evil.example/file':'https://dl.fuckingfast.co/d/token'+windows.length,getFilename:()=> 'Server.bin'},this.webContents);
        } else return {button:true,captcha};
      };
    }
    async loadURL(url){this.url=url;}
    isDestroyed(){return !!this.destroyed;}
    destroy(){this.destroyed=true;this.emit('closed');}
  }
  const session={fromPartition:key=>{
    const s=new EventEmitter();s.key=key;s.setPermissionRequestHandler=fn=>{s.permission=fn;};s.setPermissionCheckHandler=fn=>{s.check=fn;};
    s.clearStorageData=async()=>{s.cleaned=(s.cleaned||0)+1;};s.clearCache=async()=>{};sessions.push(s);return s;
  }};
  return {windows,sessions,resolve:createFuckingFastResolver({BrowserWindow:Browser,session,fetchImpl,timeoutMs,pollMs:5})};
}

test('FuckingFast shared URLs preserve fragment filenames and deduplicate across TXT and DLC variants',()=>{
  const { parseUrlList }=require('../lib/url-list.cjs');
  const file=sharedUrlToFile('fuckingfast.co/abc123def456#A%20B.zip');
  assert.equal(file.filename,'A B.zip');assert.equal(file.inferFilename,false);assert.equal(file.url,'https://fuckingfast.co/abc123def456');
  assert.ok(supports(file.url));assert.equal(fileIdentity(file.url),fileIdentity('http://www.fuckingfast.co/abc123def456#Other.zip'));
  assert.notEqual(fileIdentity(file.url),fileIdentity('https://filekeeper.net/abc123def456'));
  assert.ok(sharedUrlToFile(file.url).inferFilename);
  assert.equal(sharedUrlToFile(file.url+'#FuckingFast_abc123def456').inferFilename,false);
  const parsed=parseUrlList(file.url+'#One.zip'+file.url+'#Two.zip https://filekeeper.net/abc123def456/Other.zip');
  assert.equal(parsed.files.length,2);assert.equal(parsed.duplicates,1);
  for(const url of ['https://fuckingfast.co/speedtest','https://fuckingfast.co/abc123def456/extra','https://fuckingfast.co.evil.example/abc123def456','https://user@fuckingfast.co/abc123def456','https://fuckingfast.co/abc123def456#bad%ZZ'])assert.throws(()=>sharedUrlToFile(url));
});

test('FuckingFast resolves in an invisible sandbox, denies popups, cleans sessions and preserves Range headers',async()=>{
  let request;
  const f=ffFixture({fetchImpl:async(url,options)=>{request={url,options};return new Response('cd',{status:206,headers:{'Content-Range':'bytes 2-3/4'}});}});
  const result=await f.resolve('https://fuckingfast.co/abc123def456#File.zip');
  assert.equal(f.windows[0].options.show,false);assert.equal(f.windows[0].options.webPreferences.sandbox,true);assert.equal(f.windows[0].options.webPreferences.nodeIntegration,false);
  assert.equal(f.windows[0].popup().action,'deny');assert.ok(!f.windows[0].ua.includes('Electron'));assert.ok(!f.windows[0].ua.includes('DLCDownloader'));
  assert.ok(f.windows[0].destroyed);assert.equal(f.sessions[0].cleaned,1);assert.equal(result.filename,'Server.bin');
  const controller=new AbortController();
  await result.fetchImpl(result.url,{signal:controller.signal,headers:{Range:'bytes=2-','If-Range':'"v1"'}});
  assert.equal(request.options.headers.Range,'bytes=2-');assert.equal(request.options.headers['If-Range'],'"v1"');assert.equal(request.options.signal,controller.signal);
  assert.equal(request.options.headers.Referer,'https://fuckingfast.co/abc123def456');
  await f.resolve('https://fuckingfast.co/def123abc456');assert.equal(f.sessions.length,1);assert.equal(f.sessions[0].cleaned,2);
});

test('FuckingFast rejects foreign download origins and unsafe redirected file servers',async()=>{
  const { isFuckingFastServer }=require('../lib/fuckingfast.cjs');
  assert.ok(isFuckingFastServer('https://dl.fuckingfast.co/d/token'));
  for(const url of ['http://dl.fuckingfast.co/file','https://fuckingfast.co.evil.example/file','https://evilfuckingfast.co/file','https://user@dl.fuckingfast.co/file','https://dl.fuckingfast.co:8443/file'])assert.equal(isFuckingFastServer(url),false);
  await assert.rejects(ffFixture({foreign:true}).resolve('https://fuckingfast.co/abc123def456'),/파일 서버/);
  const f=ffFixture({fetchImpl:async()=>new Response(null,{status:302,headers:{location:'https://evil.example/file'}})});
  const result=await f.resolve('https://fuckingfast.co/abc123def456');await assert.rejects(result.fetchImpl(result.url),/파일 서버/);
});

test('FuckingFast cancellation and timeout close hidden windows and remove download listeners',async()=>{
  const f=ffFixture({autoCapture:false}),controller=new AbortController();
  const pending=f.resolve('https://fuckingfast.co/abc123def456',{signal:controller.signal});
  const rejection=assert.rejects(pending,/abort/i);await new Promise(resolve=>setImmediate(resolve));controller.abort();await rejection;
  assert.ok(f.windows[0].destroyed);assert.equal(f.sessions[0].listenerCount('will-download'),0);
  const timed=ffFixture({autoCapture:false,timeoutMs:20});await assert.rejects(timed.resolve('https://fuckingfast.co/abc123def456'),{code:'ETIMEDOUT'});assert.ok(timed.windows[0].destroyed);
});

test('FuckingFast CAPTCHA detection stops without showing a window or solving the challenge',async()=>{
  const f=ffFixture({captcha:true});await assert.rejects(f.resolve('https://fuckingfast.co/abc123def456'),/CAPTCHA/);
  assert.equal(f.windows[0].options.show,false);assert.equal(f.windows[0].clicks,undefined);assert.ok(f.windows[0].destroyed);
});

test('FuckingFast automatic retry obtains a fresh address and appends only the missing bytes to the same partial',async t=>{
  const f=await fixture(t);let requests=0;
  const native=ffFixture({fetchImpl:async(_url,options)=>{
    if(++requests===1)return new Response('ab',{headers:{'Content-Length':'4',ETag:'"same"'}});
    assert.equal(options.headers.Range,'bytes=2-');assert.equal(options.headers['If-Range'],'"same"');
    return new Response('cd',{status:206,headers:{'Content-Length':'2','Content-Range':'bytes 2-3/4',ETag:'"same"'}});
  }});
  const manager=new DownloadManager({directory:f.dir,retryDelaySeconds:1,resolver:native.resolve});
  try{
    manager.add([sharedUrlToFile('https://fuckingfast.co/abc123def456#Resume.bin')]);const task=manager.tasks[0];manager.start([task.id]);
    await settle(manager,()=>task.state==='retry_wait');const target=task.target;assert.equal(await fs.readFile(target+'.part','utf8'),'ab');
    await settle(manager,()=>task.state==='completed');assert.equal(task.target,target);assert.equal(await fs.readFile(target,'utf8'),'abcd');
    assert.equal(native.windows.length,2);assert.ok(native.windows.every(w=>w.destroyed));assert.equal(task.retryCount,1);
  }finally{await manager.shutdown();}
});

test('Previously unsupported FuckingFast DLC entries become pending after reload',async t=>{
  const f=await fixture(t),stateFile=path.join(f.dir,'ff-queue.json');
  await fs.writeFile(stateFile,JSON.stringify({tasks:[{id:'old-ff',url:'https://fuckingfast.co/abc123def456',filename:'old.bin',state:'unsupported'}]}));
  const manager=new DownloadManager({directory:f.dir,stateFile});try{await manager.load();assert.equal(manager.tasks[0].state,'pending');}finally{await manager.shutdown();}
});


test('Fresh Filekeeper HTTP transport preserves redirects, cookies, form bodies and response streaming',async t=>{
  const {freshFetch}=require('../lib/http-transport.cjs');let sockets=new Set(),form;
  const server=http.createServer((req,res)=>{
    sockets.add(req.socket);
    if(req.url==='/redirect'){res.writeHead(302,{Location:'/data','Set-Cookie':['one=1; Path=/','two=2; Path=/']});res.end();return;}
    if(req.method==='POST'){req.on('data',b=>form=(form||'')+b);req.on('end',()=>res.end('posted'));return;}
    res.writeHead(200,{'Content-Type':'application/octet-stream','Content-Length':'4'});res.end('data');
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>new Promise(r=>server.close(r)));
  const base='http://127.0.0.1:'+server.address().port;
  const redirect=await freshFetch(base+'/redirect');assert.equal(redirect.status,302);assert.equal(redirect.headers.get('location'),'/data');assert.equal(redirect.headers.getSetCookie().length,2);await redirect.body.cancel();
  assert.equal(await(await freshFetch(base+'/data')).text(),'data');
  assert.equal(await(await freshFetch(base+'/form',{method:'POST',body:new URLSearchParams({op:'download2',id:'abc'})})).text(),'posted');
  assert.equal(form,'op=download2&id=abc');assert.equal(sockets.size,3);
});

test('Filekeeper download context preserves Referer, User-Agent, Range and If-Range without leaking cookies to CDN',async()=>{
  const records=[];
  const result=await resolveFilekeeper('https://filekeeper.net/abc123def456/File.bin',{withContext:true,userAgent:'Browser-UA',wait:async()=>{},fetchImpl:async(url,options)=>{
    records.push({url,options});
    if(url.endsWith('/File.bin'))return new Response(null,{status:302,headers:{Location:'/download','Set-Cookie':'file_code=abc; Path=/'}});
    if(options.method==='POST')return new Response(null,{status:302,headers:{Location:'https://edge01.fetchio.cc/data'}});
    if(url.endsWith('/download'))return new Response('<div id="download-countdown" data-countdown="0" data-code="abc"></div>');
    return new Response('cd',{status:206,headers:{'Content-Range':'bytes 2-3/4'}});
  }});
  assert.equal(records[0].options.headers.Cookie,undefined);
  const signal=new AbortController().signal;
  await result.fetchImpl(result.url,{signal,headers:{Range:'bytes=2-','If-Range':'"same"'}});
  const request=records.at(-1);assert.equal(request.options.headers.Referer,'https://filekeeper.net/download');assert.equal(request.options.headers['User-Agent'],'Browser-UA');
  assert.equal(request.options.headers.Range,'bytes=2-');assert.equal(request.options.headers['If-Range'],'"same"');assert.equal(request.options.signal,signal);assert.equal(request.options.headers.Cookie,undefined);
  await result.fetchImpl('https://filekeeper.net/data');assert.match(records.at(-1).options.headers.Cookie,/file_code=abc/);
  await assert.rejects(result.fetchImpl('https://fetchio.cc.evil.example/file'),/지원하지 않는/);
});

function filekeeperSession(fallback=async()=>{throw Error('Unexpected fallback');}){
  const sessions=[];
  return {sessions,fromPartition:()=>{
    const session={webRequest:{onBeforeSendHeaders(){}},getUserAgent:()=> 'Mozilla/5.0 Browser-UA Electron/45.5.0 DLCDownloader/0.0.3',setUserAgent(){},fetch:fallback,clearStorageData:async()=>{session.cleaned=true;},clearCache:async()=>{}};
    sessions.push(session);return session;
  }};
}

test('Filekeeper changes GET transport on socket failure, preserves abort/headers and never replays POST',async()=>{
  const {createFilekeeperResolver}=require('../lib/filekeeper.cjs');let fallback=0;
  const sessions=filekeeperSession(async(_url,options)=>{
    fallback++;assert.equal(options.redirect,'manual');
    return new Response('<div id="download-countdown" data-countdown="0" data-code="abc"></div>');
  });
  const resolver=createFilekeeperResolver({session:sessions,wait:async()=>{},fetchImpl:async()=>{throw Object.assign(new Error('reset'),{code:'ECONNRESET'});}});
  await assert.rejects(resolver('https://filekeeper.net/abc123def456/File.bin'),{code:'ECONNRESET'});
  assert.equal(fallback,1);assert.ok(sessions.sessions[0].cleaned);
  const controller=new AbortController();controller.abort();await assert.rejects(resolver('https://filekeeper.net/abc123def456/File.bin',{signal:controller.signal}),/abort/i);
  assert.equal(fallback,1);
});

async function filekeeperServer(t,{hold=false,ignoreRange=false}={}){
  const {freshFetch}=require('../lib/http-transport.cjs');const {createFilekeeperResolver}=require('../lib/filekeeper.cjs');
  const f=await fixture(t);let issued=0,attempts=0;const ranges=[];let pending;
  const server=http.createServer((req,res)=>{
    if(req.url.startsWith('/abc123def456')){res.writeHead(302,{Location:'https://filekeeper.net/download','Set-Cookie':'file_code=abc; Path=/'});res.end();return;}
    if(req.url==='/download'){
      if(!req.headers.cookie?.includes('file_code=abc')){res.writeHead(403);res.end();return;}
      if(req.method==='POST'){issued++;res.writeHead(302,{Location:'https://edge01.fetchio.cc/data?token='+issued});res.end();}
      else res.end('<div id="download-countdown" data-countdown="0" data-code="abc"></div>');return;
    }
    if(req.headers.referer!=='https://filekeeper.net/download'||!req.headers['user-agent']?.includes('Browser-UA')){req.socket.destroy();return;}
    assert.equal(req.headers.cookie,undefined);ranges.push(req.headers.range||'');attempts++;
    if(attempts===1){res.writeHead(200,{'Content-Type':'application/octet-stream','Content-Length':'4',ETag:'"same"'});res.write('AB');pending=res;if(!hold)setTimeout(()=>res.destroy(),70);return;}
    if(ignoreRange){res.writeHead(200,{'Content-Type':'application/octet-stream','Content-Length':'4',ETag:'"same"'});res.end('ABCD');return;}
    assert.equal(req.headers.range,'bytes=2-');assert.equal(req.headers['if-range'],'"same"');
    res.writeHead(206,{'Content-Type':'application/octet-stream','Content-Length':'2','Content-Range':'bytes 2-3/4',ETag:'"same"'});res.end('CD');
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');t.after(async()=>{server.closeAllConnections();await new Promise(r=>server.close(r));});
  const base='http://127.0.0.1:'+server.address().port;
  const sessions=filekeeperSession();
  const resolver=createFilekeeperResolver({session:sessions,wait:async()=>{},fetchImpl:(url,options)=>{const u=new URL(url);return freshFetch(base+u.pathname+u.search,options);}});
  return {...f,resolver,ranges,issued:()=>issued,base,sessions};
}

test('Filekeeper reproduces bare-fetch socket rejection and automatically resumes the same partial with fresh context',async t=>{
  const f=await filekeeperServer(t);
  await assert.rejects(fetch(f.base+'/data'),e=>/UND_ERR_SOCKET|ECONNRESET/.test(String(e.cause?.code)));
  const manager=new DownloadManager({directory:f.dir,resolver:f.resolver,retryDelaySeconds:1});
  try{
    manager.add([filekeeperUrlToFile('https://filekeeper.net/abc123def456/File.bin')]);const task=manager.tasks[0];manager.start([task.id]);
    await settle(manager,()=>task.state==='retry_wait');const target=task.target;assert.equal(await fs.readFile(target+'.part','utf8'),'AB');
    await settle(manager,()=>task.state==='completed');assert.equal(task.target,target);assert.equal(await fs.readFile(target,'utf8'),'ABCD');
    assert.equal(f.issued(),2);assert.deepEqual(f.ranges,['','bytes=2-']);assert.equal(task.retryCount,1);assert.ok(f.sessions.sessions.every(s=>s.cleaned));
  }finally{await manager.shutdown();}
});

test('Filekeeper pause and app reload preserve partial path and validator through the new transport',async t=>{
  const f=await filekeeperServer(t,{hold:true}),stateFile=path.join(f.dir,'fk-state.json');
  let manager=new DownloadManager({directory:f.dir,stateFile,resolver:f.resolver});
  try{
    manager.add([filekeeperUrlToFile('https://filekeeper.net/abc123def456/File.bin')]);const id=manager.tasks[0].id;manager.start([id]);
    await settle(manager,()=>manager.tasks[0].bytes===2);const target=manager.tasks[0].target;await manager.shutdown();
    assert.equal(await fs.readFile(target+'.part','utf8'),'AB');
    manager=new DownloadManager({directory:f.dir,stateFile,resolver:f.resolver});await manager.load();assert.equal(manager.tasks[0].target,target);assert.equal(manager.tasks[0].etag,'"same"');
    await manager.resume([id]);await settle(manager,()=>manager.tasks[0].state==='completed');assert.equal(await fs.readFile(target,'utf8'),'ABCD');assert.equal(f.ranges.at(-1),'bytes=2-');
  }finally{await manager.shutdown();}
});

test('Filekeeper new transport never overwrites a partial when its resume response is a full file',async t=>{
  const f=await filekeeperServer(t,{ignoreRange:true});const manager=new DownloadManager({directory:f.dir,resolver:f.resolver,retryDelaySeconds:1});
  try{
    manager.add([filekeeperUrlToFile('https://filekeeper.net/abc123def456/File.bin')]);const task=manager.tasks[0];manager.start([task.id]);
    await settle(manager,()=>task.state==='failed'&&manager.active.size===0);assert.equal(task.retryCount,1);assert.match(task.error,/처음부터 다시 받지 않습니다/);
    assert.equal(await fs.readFile(task.target+'.part','utf8'),'AB');await assert.rejects(fs.access(task.target));
  }finally{await manager.shutdown();}
});


test('Chromium Filekeeper fallback applies controlled headers only to requested URLs in its private session',async()=>{
  const {createChromiumFetch}=require('../lib/filekeeper.cjs');let hook,seen,cleared=false;
  const isolated={webRequest:{onBeforeSendHeaders:(filter,callback)=>{if(filter===null){cleared=true;hook=null;}else hook=callback;}},fetch:async(url,options)=>{
    assert.equal(options.headers.referer,undefined);assert.equal(options.headers['accept-encoding'],undefined);assert.equal(options.headers.range,'bytes=2-');
    hook({url,requestHeaders:{'User-Agent':'default',Range:'bytes=2-'}},result=>seen=result.requestHeaders);
    return new Response('CD',{status:206});
  }};
  const transport=createChromiumFetch(isolated);
  await transport('https://edge01.fetchio.cc/data',{headers:{Referer:'https://filekeeper.net/download','User-Agent':'Browser-UA','Accept-Encoding':'identity',Range:'bytes=2-'}});
  assert.equal(seen.referer,'https://filekeeper.net/download');assert.equal(seen['user-agent'],'Browser-UA');assert.equal(seen['accept-encoding'],'identity');
  let unrelated;hook({url:'https://unrelated.example/file',requestHeaders:{Original:'kept'}},result=>unrelated=result.requestHeaders);assert.deepEqual(unrelated,{Original:'kept'});
  transport.dispose();assert.ok(cleared);
});

test('Fresh Filekeeper response backpressure stops network buffering for a slow destination and cancel closes it',async t=>{
  const {freshFetch}=require('../lib/http-transport.cjs');let produced=0;const limit=32*1024*1024,chunk=Buffer.alloc(65536,1);
  const server=http.createServer((_req,res)=>{
    res.writeHead(200,{'Content-Length':String(limit),'Content-Type':'application/octet-stream'});
    const send=()=>{while(!res.destroyed&&produced<limit){produced+=chunk.length;if(!res.write(chunk)){res.once('drain',send);return;}}if(!res.destroyed)res.end();};send();
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));});
  const response=await freshFetch('http://127.0.0.1:'+server.address().port);
  await new Promise(resolve=>setTimeout(resolve,70));assert.ok(produced<limit,'A paused consumer must not buffer the full file');
  await response.body.cancel();
});

test('Fresh Filekeeper page connection timeout remains eligible for automatic retry',async t=>{
  const {freshFetch}=require('../lib/http-transport.cjs');const {isRetryable}=require('../lib/errors.cjs');
  const server=http.createServer(()=>{});server.listen(0,'127.0.0.1');await once(server,'listening');t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));});
  await assert.rejects(freshFetch('http://127.0.0.1:'+server.address().port,{signal:AbortSignal.timeout(30)}),error=>error.code==='ETIMEDOUT'&&isRetryable(error));
});


test('Filekeeper session cookies honor host-only, parent-domain, path and expired scope for CDN downloads',async()=>{
  const seen=[];
  const context=await resolveFilekeeper('https://filekeeper.net/abc123def456/File.bin',{withContext:true,wait:async()=>{},fetchImpl:async(url,options)=>{
    if(url.endsWith('/File.bin')){
      const h=new Headers({Location:'/download'});
      for(const cookie of ['host=private; Path=/; Secure','parent=shared; Domain=.filekeeper.net; Path=/; Secure','scoped=page; Path=/download; Secure','expired=gone; Max-Age=0; Path=/','foreign=bad; Domain=fetchio.cc; Path=/'])h.append('Set-Cookie',cookie);
      return new Response(null,{status:302,headers:h});
    }
    if(options.method==='POST')return new Response(null,{status:302,headers:{Location:'https://fs1.filekeeper.net/data'}});
    if(url.endsWith('/download'))return new Response('<div id="download-countdown" data-countdown="0" data-code="abc"></div>');
    seen.push(options.headers.Cookie||'');return new Response('file');
  }});
  await context.fetchImpl(context.url);assert.equal(seen.at(-1),'parent=shared');
  await context.fetchImpl('https://filekeeper.net/data');assert.match(seen.at(-1),/host=private/);assert.match(seen.at(-1),/parent=shared/);assert.ok(!/scoped|expired/.test(seen.at(-1)));
  await context.fetchImpl('https://edge01.fetchio.cc/data');assert.equal(seen.at(-1),'');
});
