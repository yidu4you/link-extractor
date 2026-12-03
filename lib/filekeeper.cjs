const crypto = require('node:crypto');
const { resolveFilekeeper } = require('./links.cjs');
const { freshFetch } = require('./http-transport.cjs');

function isSocketFailure(error) {
  const seen = new Set();
  for (let e = error; e && !seen.has(e); e = e.cause) {
    seen.add(e);
    if (/UND_ERR_SOCKET|ECONNRESET|EPIPE|ERR_CONNECTION_(?:RESET|CLOSED)|ERR_EMPTY_RESPONSE/.test(String(e.code || '') + ' ' + String(e.message || ''))) return true;
  }
  return false;
}
// Chromium forbids a Referer in fetch's ordinary headers. Apply controlled
// headers only in this private session, for the exact URLs requested by this job.
function createChromiumFetch(isolated) {
  const overrides = new Map();
  const keyFor = value => { const u = new URL(value); u.hash = ''; return u.href; };
  isolated.webRequest.onBeforeSendHeaders({ urls: ['<all_urls>'] }, (details, callback) => {
    const extra = overrides.get(keyFor(details.url));
    if (!extra) return callback({ requestHeaders: details.requestHeaders });
    const original = Object.fromEntries(Object.entries(details.requestHeaders).filter(([name]) => !Object.hasOwn(extra, name.toLowerCase())));
    callback({ requestHeaders: { ...original, ...extra } });
  });
  const nativeFetch = (target, init = {}) => {
    const key = keyFor(target), headers = new Headers(init.headers), extra = {};
    for (const name of ['referer', 'user-agent', 'accept-encoding']) {
      if (headers.has(name)) { extra[name] = headers.get(name); headers.delete(name); }
    }
    if (!extra['accept-encoding']) extra['accept-encoding'] = 'identity';
    overrides.set(key, extra);
    return isolated.fetch(key, { ...init, headers: Object.fromEntries(headers), credentials: 'include' });
  };
  nativeFetch.dispose = () => { isolated.webRequest.onBeforeSendHeaders(null); overrides.clear(); };
  return nativeFetch;
}
function createFilekeeperResolver({ session, fetchImpl = freshFetch, wait } = {}) {
  const available = [];
  return async (url, options = {}) => {
    options.signal?.throwIfAborted();
    const isolated = available.pop() || session.fromPartition('filekeeper-' + crypto.randomUUID());
    const userAgent = isolated.getUserAgent().replace(/\s(?:Electron|DLCDownloader|dlc-downloader)\/\S+/gi, '');
    isolated.setUserAgent(userAgent);
    const nativeFetch = createChromiumFetch(isolated);
    let disposed = false;
    const dispose = async () => {
      if (disposed) return; disposed = true;
      try { nativeFetch.dispose(); await isolated.clearStorageData(); await isolated.clearCache(); available.push(isolated); } catch { /* Do not reuse an uncleared session. */ }
    };
    const transport = async (target, init = {}) => {
      try { return await fetchImpl(target, init); }
      catch (error) {
        // Retry only a failed GET/HEAD connection before a response exists.
        // Body interruptions always return to the manager for a fresh URL + Range resume.
        if (init.signal?.aborted || !['GET', 'HEAD'].includes(init.method || 'GET') || !isSocketFailure(error)) throw error;
        try { return await nativeFetch(target, init); }
        catch (fallbackError) { throw new Error('Filekeeper의 두 연결 경로에서 오류가 발생했습니다.', { cause: new AggregateError([error, fallbackError], '연결 전환 실패') }); }
      }
    };
    try {
      const result = await resolveFilekeeper(url, { ...options, ...(wait ? { wait } : {}), fetchImpl: transport, userAgent, withContext: true });
      return { ...result, dispose };
    } catch (error) { await dispose(); throw error; }
  };
}
module.exports = { createFilekeeperResolver, createChromiumFetch, isSocketFailure };
