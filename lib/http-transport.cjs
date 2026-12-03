const http = require('node:http');
const https = require('node:https');
const { Readable } = require('node:stream');
const zlib = require('node:zlib');

// A fresh socket avoids reusing a connection already closed by the hosting server.
// Readable.toWeb preserves backpressure, so slow disks/NAS do not buffer entire files.
function freshFetch(value, options = {}) {
  return new Promise((resolve, reject) => {
    try {
      options.signal?.throwIfAborted();
      const url = new URL(value);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('지원하지 않는 HTTP 주소입니다.');
      const headers = new Headers(options.headers);
      if (!headers.has('accept-encoding')) headers.set('accept-encoding', 'identity');
      const request = (url.protocol === 'https:' ? https : http).request(url, {
        method: options.method || 'GET', headers: Object.fromEntries(headers), agent: false, signal: options.signal
      }, incoming => {
        const responseHeaders = new Headers();
        for (let i = 0; i < incoming.rawHeaders.length; i += 2) responseHeaders.append(incoming.rawHeaders[i], incoming.rawHeaders[i + 1]);
        let body = incoming;
        const encoding = responseHeaders.get('content-encoding')?.toLowerCase();
        const decompress = encoding === 'gzip' ? zlib.createGunzip() : encoding === 'br' ? zlib.createBrotliDecompress() : encoding === 'deflate' ? zlib.createInflate() : null;
        if (decompress) {
          incoming.on('error', error => decompress.destroy(error));
          decompress.on('close', () => incoming.destroy());
          body = incoming.pipe(decompress);
        }
        if (options.method === 'HEAD' || [204, 205, 304].includes(incoming.statusCode)) {
          incoming.resume(); resolve(new Response(null, { status: incoming.statusCode, headers: responseHeaders }));
        } else resolve(new Response(Readable.toWeb(body, { strategy: { highWaterMark: 256 * 1024, size: chunk => chunk.byteLength } }), { status: incoming.statusCode, headers: responseHeaders }));
      });
      request.on('error', error => {
        if (options.signal?.aborted && options.signal.reason?.name === 'TimeoutError') reject(Object.assign(new Error('Filekeeper 연결 시간이 초과되었습니다.', { cause: error }), { code: 'ETIMEDOUT' }));
        else reject(error);
      });
      request.end(options.body == null ? undefined : options.body instanceof URLSearchParams ? options.body.toString() : options.body);
    } catch (error) { reject(error); }
  });
}
module.exports = { freshFetch };
