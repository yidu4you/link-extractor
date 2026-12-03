const crypto = require('node:crypto');
const { webUrl, hostType } = require('./links.cjs');

function isFuckingFastServer(value) {
  try {
    const url = webUrl(value);
    return url.protocol === 'https:' && !url.port && (url.hostname === 'fuckingfast.co' || url.hostname.endsWith('.fuckingfast.co'));
  } catch { return false; }
}
function createFuckingFastResolver({ BrowserWindow, session, fetchImpl = fetch, timeoutMs = 60000, pollMs = 1500 }) {
  const available = [];
  return async function resolveFuckingFast(value, { signal, onStage = () => {} } = {}) {
    if (hostType(value) !== 'fuckingfast') throw new Error('FuckingFast 원본 공유 URL이 필요합니다.');
    const original = webUrl(value);
    const code = original.pathname.match(/^\/([A-Za-z0-9]{12})\/?$/)?.[1];
    if (!code || original.port) throw new Error('FuckingFast 파일 코드가 있는 공유 URL이 필요합니다.');
    original.protocol = 'https:'; original.hostname = 'fuckingfast.co'; original.hash = '';
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
      const isolated = available.pop() || session.fromPartition('fuckingfast-' + crypto.randomUUID());
      let browser, settled = false, poll, timer, clicks = 0;
      const onAbort = () => finish(signal.reason || new DOMException('Aborted', 'AbortError'));
      const finish = async (error, result) => {
        if (settled) return; settled = true;
        clearTimeout(timer); clearTimeout(poll); signal?.removeEventListener('abort', onAbort);
        if (browser && !browser.isDestroyed()) browser.destroy();
        isolated.removeListener('will-download', onDownload);
        try { await isolated.clearStorageData(); await isolated.clearCache(); available.push(isolated); } catch { /* Do not reuse a session whose cleanup failed. */ }
        if (error) reject(error); else resolve(result);
      };
      // Keep Range/If-Range and cancellation intact while restricting redirected file servers.
      const downloadFetch = async (target, options = {}) => {
        for (let redirects = 0; redirects < 6; redirects++) {
          if (!isFuckingFastServer(target)) throw new Error('지원하지 않는 FuckingFast 파일 서버 주소입니다.');
          const response = await fetchImpl(target, { ...options, redirect: 'manual', headers: { ...options.headers, Referer: original.href } });
          if (response.status >= 300 && response.status < 400 && response.headers.get('location')) {
            await response.body?.cancel(); target = new URL(response.headers.get('location'), target).href;
          } else return response;
        }
        throw new Error('FuckingFast 파일 서버 리다이렉트가 너무 많습니다.');
      };
      const onDownload = (event, item, contents) => {
        event.preventDefault();
        if (settled || contents !== browser?.webContents) return;
        const direct = item.getURL();
        if (!isFuckingFastServer(direct)) return void finish(new Error('지원하지 않는 FuckingFast 파일 서버 주소입니다.'));
        onStage('FuckingFast 다운로드 주소 확인');
        void finish(null, { url: direct, filename: item.getFilename(), fetchImpl: downloadFetch });
      };
      const tick = async () => {
        if (settled) return;
        try {
          const state = await browser.webContents.executeJavaScript("(() => { const a = document.querySelector('a[hx-post=\"/f/" + code + "/go\"]'); const c = document.querySelector('.cf-turnstile'); return { button: !!a, captcha: !!c && c.getBoundingClientRect().height > 20 }; })()");
          if (settled) return;
          if (state.captcha) return void finish(new Error('FuckingFast 페이지에 CAPTCHA가 필요해 자동 다운로드를 중단했습니다.'));
          if (state.button && clicks < 4) {
            onStage('FuckingFast 다운로드 주소 요청'); clicks++;
            await browser.webContents.executeJavaScript("document.querySelector('a[hx-post=\"/f/" + code + "/go\"]').click()");
          }
          if (!settled) poll = setTimeout(tick, pollMs);
        } catch (error) { if (!settled) void finish(error); }
      };
      try {
        isolated.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
        isolated.setPermissionCheckHandler(() => false);
        browser = new BrowserWindow({ show: false, skipTaskbar: true, focusable: false, width: 1000, height: 750, webPreferences: { session: isolated, nodeIntegration: false, contextIsolation: true, sandbox: true, backgroundThrottling: false, devTools: false, disableDialogs: true } });
        browser.webContents.setUserAgent(browser.webContents.getUserAgent().replace(/\s(?:Electron|DLCDownloader|dlc-downloader)\/\S+/gi, ''));
        browser.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
        browser.webContents.on('will-navigate', (event, target) => { if (!isFuckingFastServer(target)) event.preventDefault(); });
        browser.webContents.on('will-redirect', (event, target, _inPlace, mainFrame) => { if (mainFrame && !isFuckingFastServer(target)) event.preventDefault(); });
        browser.webContents.on('render-process-gone', () => void finish(new Error('FuckingFast 페이지 처리가 종료되었습니다.')));
        browser.on('closed', () => { if (!settled) void finish(new Error('FuckingFast 주소 추출이 취소되었습니다.')); });
        isolated.on('will-download', onDownload);
        signal?.addEventListener('abort', onAbort, { once: true });
        timer = setTimeout(() => void finish(Object.assign(new Error('FuckingFast 다운로드 주소 응답 시간이 초과되었습니다.'), { code: 'ETIMEDOUT' })), timeoutMs);
        onStage('FuckingFast 파일 페이지 연결');
        browser.loadURL(original.href).then(tick).catch(error => { if (!settled) void finish(error); });
      } catch (error) { void finish(error); }
    });
  };
}
module.exports = { createFuckingFastResolver, isFuckingFastServer };
