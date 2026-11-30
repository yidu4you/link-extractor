const crypto = require('node:crypto');
const { webUrl, hostType, sharedUrlToFile } = require('./links.cjs');

function isDatanodesServer(value) {
  try {
    const u = webUrl(value);
    return u.protocol === 'https:' && !u.port && (u.hostname === 'datanodes.to' || u.hostname.endsWith('.datanodes.to'));
  } catch { return false; }
}
// The website owns its countdown and CAPTCHA in a sandboxed, unprivileged window.
function createDatanodesResolver({ BrowserWindow, session, parent = () => undefined }) {
  let tail = Promise.resolve();
  const available = [];
  return async function resolveDatanodes(url, { signal, onStage = () => {} } = {}) {
    if (hostType(url) !== 'datanodes') throw new Error('Datanodes 원본 공유 URL이 필요합니다.');
    const original = sharedUrlToFile(url).url;
    const previous = tail;
    let release;
    const ticket = new Promise(resolve => { release = resolve; });
    tail = previous.then(() => ticket);
    try {
      onStage('Datanodes 인증 창 대기');
      await new Promise((resolve, reject) => {
        const abort = () => reject(signal.reason || new Error('작업을 중지했습니다.'));
        if (signal?.aborted) return abort();
        signal?.addEventListener('abort', abort, { once: true });
        previous.then(() => { signal?.removeEventListener('abort', abort); resolve(); });
      });
      signal?.throwIfAborted();
      onStage('Datanodes 창에서 인증 후 다운로드를 눌러 주세요');
      return await new Promise((resolve, reject) => {
        const isolated = available.pop() || session.fromPartition(`datanodes-${crypto.randomUUID()}`);
        let disposed = false;
        const dispose = async () => {
          if (disposed) return;
          disposed = true;
          await Promise.allSettled([isolated.clearStorageData?.(), isolated.clearCache?.()]);
          available.push(isolated);
        };
        const browser = new BrowserWindow({ width: 1050, height: 820, parent: parent(), title: 'Datanodes · 인증 후 다운로드를 눌러 주세요', autoHideMenuBar: true, webPreferences: { session: isolated, nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true } });
        let finished = false;
        const done = (error, result) => {
          if (finished) return;
          finished = true;
          clearTimeout(timer);
          signal?.removeEventListener('abort', abort);
          isolated.removeListener('will-download', capture);
          if (!browser.isDestroyed()) browser.destroy();
          if (error) { dispose(); reject(error); } else resolve(result);
        };
        const abort = () => done(signal.reason || new Error('작업을 중지했습니다.'));
        const capture = (event, item, source) => {
          event.preventDefault();
          if (source !== browser.webContents) return;
          const direct = item.getURL();
          if (!isDatanodesServer(direct)) {
            let origin = ''; try { origin = webUrl(direct).origin; } catch {}
            done(new Error(`지원하지 않는 Datanodes 파일 서버 주소입니다 (${origin}).`)); return;
          }
          const filename = item.getFilename();
          onStage('Datanodes 직접 다운로드 주소 확인');
          done(null, { url: direct, filename, dispose, fetchImpl: (target, options = {}) => isolated.fetch(target, { ...options, credentials: 'include', headers: { ...options.headers, Referer: 'https://datanodes.to/download' } }) });
        };
        const timer = setTimeout(() => done(new Error('Datanodes 인증 대기 시간이 지났습니다. 다시 시도해 주세요.')), 10 * 60 * 1000);
        signal?.addEventListener('abort', abort, { once: true });
        isolated.on('will-download', capture);
        isolated.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
        isolated.setPermissionCheckHandler(() => false);
        browser.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
        browser.webContents.on('will-navigate', (event, target) => { if (!isDatanodesServer(target)) event.preventDefault(); });
        browser.webContents.on('will-redirect', (event, target, _inPlace, mainFrame) => { if (mainFrame && !isDatanodesServer(target)) event.preventDefault(); });
        browser.webContents.on('will-attach-webview', event => event.preventDefault());
        browser.webContents.on('render-process-gone', () => done(new Error('Datanodes 인증 창이 종료되었습니다. 다시 시도해 주세요.')));
        browser.on('page-title-updated', event => event.preventDefault());
        browser.on('closed', () => done(new Error('Datanodes 창을 닫았습니다. 재시도하면 인증 창이 다시 열립니다.')));
        browser.loadURL(original).catch(error => done(new Error(`Datanodes 페이지를 열지 못했습니다 (${error.code || '연결 오류'}).`)));
      });
    } finally { release(); }
  };
}
module.exports = { createDatanodesResolver, isDatanodesServer };
