const { app, BrowserWindow, session, ipcMain, dialog, shell, clipboard } = require('electron');
const fs = require('node:fs/promises');
const path = require('node:path');
const { decryptDlc, webUrl, filekeeperUrlToFile, sharedUrlToFile, fileIdentity, hostType } = require('./lib/links.cjs');
const { readUrlListFiles, parseUrlList } = require('./lib/url-list.cjs');
const { createChromiumFetch, createFilekeeperResolver } = require('./lib/filekeeper.cjs');
const { createFuckingFastResolver } = require('./lib/fuckingfast.cjs');
const { DownloadManager } = require('./lib/downloads.cjs');

const smoke = process.argv.includes('--smoke-test');
const smokeDirectory = path.join(process.cwd(), 'test-output');
if (smoke) app.setPath('userData', path.join(smokeDirectory, 'profile'));
let win, manager, closing = false, importing = false;
async function captureSmoke() {
  for (let attempt = 0; attempt < 2; attempt++) {
    await win.webContents.executeJavaScript('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    try { return (await win.webContents.capturePage()).toPNG(); }
    catch (error) {
      if (attempt || !String(error.message || error).includes('UnknownVizError')) throw error;
      win.webContents.invalidate();
    }
  }
}
const localPage = path.join(__dirname, 'ui', 'index.html');
function trusted(event) {
  if (event.sender !== win?.webContents || event.senderFrame !== win?.webContents.mainFrame) throw new Error('요청 출처를 확인할 수 없습니다.');
}
function handle(name, fn) {
  ipcMain.handle(name, async (event, ...args) => {
    trusted(event);
    try { return { ok: true, value: await fn(...args) }; }
    catch (e) { return { ok: false, error: e.message }; }
  });
}
app.whenReady().then(async () => {
  manager = new DownloadManager({ directory: path.join(app.getPath('downloads'), 'DLC Downloader'), stateFile: path.join(app.getPath('userData'), 'queue.json') });
  const resolveFilekeeper = createFilekeeperResolver({ session });
  const resolveFuckingFast = createFuckingFastResolver({ BrowserWindow, session });
  manager.resolver = (url, options) => hostType(url) === 'fuckingfast' ? resolveFuckingFast(url, options) : resolveFilekeeper(url, options);
  await manager.load();
  win = new BrowserWindow({ width: 1260, height: 840, minWidth: 960, minHeight: 650, title: 'DLC Downloader', icon: path.join(__dirname, 'assets', 'icon.png'), backgroundColor: '#f4f6fa', show: !smoke, webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true } });
  win.removeMenu();
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', e => e.preventDefault());
  win.webContents.session.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  manager.on('change', state => { if (!win.isDestroyed()) win.webContents.send('queue-state', state); });
  manager.on('storage-error', message => { if (!win.isDestroyed()) win.webContents.send('app-error', `목록 저장 오류: ${message}`); });
  handle('state', () => manager.snapshot());
  handle('add-url', (value, startDownload = false) => {
    if (typeof startDownload !== 'boolean') throw new Error('올바르지 않은 다운로드 요청입니다.');
    manager.assertNotResetting();
    const text = typeof value === 'string' ? value.trim() : '';
    // Several links (or pasted TXT contents) go through the same parser as TXT import.
    if ((text.match(/https?:\/\//gi) || []).length > 1 || /[\r\n]/.test(text)) {
      const parsed = parseUrlList(text);
      if (!parsed.files.length) throw new Error('붙여넣은 내용에서 지원하는 Filekeeper 또는 FuckingFast 공유 URL을 찾지 못했습니다. 미지원 ' + parsed.unsupported + '개, 잘못된 URL ' + parsed.invalid + '개.');
      const added = manager.add(parsed.files);
      const identities = new Set(parsed.files.map(file => fileIdentity(file.url)));
      const ids = manager.tasks.filter(task => identities.has(fileIdentity(task.url)) && !['completed','unsupported'].includes(task.state)).map(task => task.id);
      if (startDownload && ids.length) manager.start(ids, 'download');
      return { multiple: true, added, ids, duplicates: parsed.duplicates + parsed.files.length - added, unsupported: parsed.unsupported, invalid: parsed.invalid, state: manager.snapshot() };
    }
    const file = sharedUrlToFile(value);
    const added = manager.add([file]);
    const task = manager.tasks.find(t => fileIdentity(t.url) === fileIdentity(file.url));
    if (startDownload && task.state !== 'completed') manager.start([task.id], 'download');
    return { added, id: task.id, state: manager.snapshot() };
  });
  handle('import-txt', async () => {
    if (importing) throw new Error('다른 파일을 읽고 있습니다.');
    manager.assertNotResetting(); importing = true;
    try {
      const choice = await dialog.showOpenDialog(win, { title: 'URL 목록 TXT 가져오기', filters: [{ name: 'URL 목록 텍스트', extensions: ['txt'] }], properties: ['openFile', 'multiSelections'] });
      if (choice.canceled) return { added: 0, canceled: true };
      const parsed = await readUrlListFiles(choice.filePaths);
      if (!parsed.files.length) throw new Error('TXT에서 지원하는 Filekeeper 또는 FuckingFast 공유 URL을 찾지 못했습니다. 미지원 ' + parsed.unsupported + '개, 잘못된 URL ' + parsed.invalid + '개.');
      const added = manager.add(parsed.files);
      const identities = new Set(parsed.files.map(file => fileIdentity(file.url)));
      const ids = manager.tasks.filter(task => identities.has(fileIdentity(task.url)) && !['completed','unsupported'].includes(task.state)).map(task => task.id);
      return { added, ids, duplicates: parsed.duplicates + parsed.files.length - added, unsupported: parsed.unsupported, invalid: parsed.invalid, state: manager.snapshot() };
    } finally { importing = false; }
  });
  handle('import-dlc', async () => {
    if (importing) throw new Error('다른 파일을 읽고 있습니다.');
    manager.assertNotResetting();
    importing = true;
    try {
      const choice = await dialog.showOpenDialog(win, { title: 'DLC 파일 가져오기', filters: [{ name: 'Download Link Container', extensions: ['dlc'] }], properties: ['openFile', 'multiSelections'] });
      if (choice.canceled) return { added: 0, canceled: true };
      let added = 0;
      for (const file of choice.filePaths) {
        if ((await fs.stat(file)).size > 16 * 1024 * 1024) throw new Error('DLC 파일은 16 MB 이하여야 합니다.');
        added += manager.add(await decryptDlc(await fs.readFile(file, 'utf8')));
      }
      return { added };
    } finally { importing = false; }
  });
  handle('choose-directory', async () => {
    if (importing) throw new Error('파일 가져오기가 끝난 뒤 저장 폴더를 변경해 주세요.');
    manager.assertNotResetting();
    if (manager.active.size || manager.tasks.some(t => t.state === 'queued')) throw new Error('다운로드를 일시정지한 뒤 저장 폴더를 변경해 주세요.');
    const result = await dialog.showOpenDialog(win, { title: '다운로드 저장 폴더', properties: ['openDirectory', 'createDirectory'] });
    if (!result.canceled) {
      let applyToExisting = true;
      if (manager.tasks.some(t => t.target && t.state !== 'completed')) {
        const choice = await dialog.showMessageBox(win, {
          type: 'question', title: '저장 위치 변경', message: '기존 미완료 항목도 새 폴더에서 이어받을까요?',
          detail: `새 폴더: ${result.filePaths[0]}\n\n미완료 항목에도 적용하면 부분 파일을 새 폴더로 복사합니다. 기존 파일은 보존하며, 크기에 따라 시간이 걸릴 수 있습니다.\n새 다운로드만 선택하면 기존 부분 파일의 저장 위치는 유지합니다.`,
          buttons: ['취소', '새 다운로드만', '미완료 항목에도 적용'], defaultId: 2, cancelId: 0, noLink: true
        });
        if (choice.response === 0) return manager.snapshot();
        applyToExisting = choice.response === 2;
      }
      await manager.changeDirectory(result.filePaths[0], applyToExisting);
    }
    return manager.snapshot();
  });
  handle('retry-settings', (retryLimit, retryDelaySeconds) => {
    manager.configure({ retryLimit, retryDelaySeconds }); return manager.snapshot();
  });
  handle('concurrency', count => { manager.configure({ concurrency: count }); });
  handle('start', (ids, mode) => {
    if (!Array.isArray(ids) || !ids.every(id => typeof id === 'string') || !['download','extract'].includes(mode)) throw new Error('올바르지 않은 작업 요청입니다.');
    manager.start(ids, mode);
  });
  handle('pause', () => manager.pause(manager.tasks.map(t => t.id)));
  handle('resume', async ids => {
    if (!Array.isArray(ids) || !ids.every(id => typeof id === 'string')) throw new Error('올바르지 않은 이어받기 요청입니다.');
    await manager.resume(ids);
  });
  handle('clear-completed', () => manager.clearCompleted());
  handle('remove', async ids => {
    if (!Array.isArray(ids) || !ids.every(id => typeof id === 'string')) throw new Error('올바르지 않은 삭제 요청입니다.');
    if (importing) throw new Error('파일 가져오기가 끝난 뒤 항목을 삭제해 주세요.');
    manager.assertNotResetting();
    const selected = manager.tasks.filter(t => ids.includes(t.id));
    if (!selected.length) throw new Error('삭제할 항목을 선택해 주세요.');
    const complete = selected.filter(t => t.state === 'completed').length;
    const result = await dialog.showMessageBox(win, {
      type: 'warning', title: '선택 항목 삭제', message: `${selected.length}개 항목을 삭제할까요?`,
      detail: `완료 항목 ${complete}개: 목록에서만 삭제하고 파일은 남깁니다.\n미완료 항목 ${selected.length - complete}개: 작업을 중지하고 부분 파일(.part)도 삭제합니다.\n삭제한 부분 파일은 복구할 수 없습니다.`,
      buttons: ['취소', '선택 삭제'], defaultId: 0, cancelId: 0, noLink: true
    });
    if (result.response !== 1) return { canceled: true };
    const removed = await manager.remove(ids);
    return { canceled: false, ...removed, state: manager.snapshot() };
  });
  handle('reset', async () => {
    if (importing) throw new Error('파일 가져오기가 끝난 뒤 목록을 초기화해 주세요.');
    manager.assertNotResetting();
    const result = await dialog.showMessageBox(win, {
      type: 'question', title: '목록 초기화', message: '이전 DLC 목록과 다운로드 기록을 비울까요?',
      detail: '진행 중인 작업을 중지하고 목록·진행 상태·추출 주소를 비웁니다.\n다운로드한 파일과 .part 파일, 저장 위치·동시 개수 설정은 유지됩니다.',
      buttons: ['취소', '초기화'], defaultId: 0, cancelId: 0, noLink: true
    });
    if (result.response !== 1) return { canceled: true };
    await manager.reset();
    return { canceled: false, state: manager.snapshot() };
  });
  handle('show-error', async id => {
    const task = manager.tasks.find(t => t.id === id);
    if (!task?.error) return;
    const detail = `앱 버전: ${app.getVersion()}\n파일: ${task.filename}\n호스트: ${webUrl(task.url).hostname}\n실패 단계: ${task.stage || '알 수 없음'}\n오류: ${task.error}\n기록 시각: ${task.failedAt || ''}`;
    const result = await dialog.showMessageBox(win, { type: 'error', title: '다운로드 실패 원인', message: task.stage || '다운로드 실패', detail, buttons: ['닫기', '오류 복사'], defaultId: 0, cancelId: 0 });
    if (result.response === 1) clipboard.writeText(detail);
  });
  handle('export-diagnostics', async () => {
    const result = await dialog.showSaveDialog(win, { title: '진단 정보 저장', defaultPath: 'DLC-diagnostics.json', filters: [{ name: '진단 JSON', extensions: ['json'] }] });
    if (result.canceled) return;
    const report = { version: app.getVersion(), platform: process.platform, arch: process.arch, runtime: { electron: process.versions.electron, node: process.versions.node }, generatedAt: new Date().toISOString(), concurrency: manager.concurrency, retryLimit: manager.retryLimit, retryDelaySeconds: manager.retryDelaySeconds, active: manager.active.size, tasks: manager.tasks.map(({ filename, url, size, state, mode, stage, error, failedAt, bytes, total, retryCount, nextRetryAt }) => ({ filename, host: webUrl(url).hostname, size, state, mode, stage, error, failedAt, bytes, total, retryCount, nextRetryAt })) };
    await fs.writeFile(result.filePath, JSON.stringify(report, null, 2), 'utf8');
  });
  handle('open-original', async id => {
    const task = manager.tasks.find(t => t.id === id);
    if (!task) return;
    const url = webUrl(task.url);
    await shell.openExternal(url.href);
  });
  handle('open-directory', async () => {
    await fs.mkdir(manager.directory, { recursive: true });
    const error = await shell.openPath(manager.directory); if (error) throw new Error(error);
  });
  handle('open-licenses', async () => {
    const directory = app.isPackaged ? path.join(process.resourcesPath, 'licenses') : __dirname;
    const error = await shell.openPath(directory); if (error) throw new Error(error);
  });
  handle('export-links', async () => {
    const files = manager.tasks.filter(t => t.directUrl);
    if (!files.length) throw new Error('먼저 직접 주소를 추출해 주세요.');
    const result = await dialog.showSaveDialog(win, { title: '직접 주소 내보내기', defaultPath: 'direct-links.txt', filters: [{ name: '텍스트 목록', extensions: ['txt'] }, { name: '파일 정보 JSON', extensions: ['json'] }] });
    if (result.canceled) return;
    await fs.writeFile(result.filePath, result.filePath.toLowerCase().endsWith('.json') ? JSON.stringify(files.map(({ filename, size, url, directUrl, resolvedAt }) => ({ filename, size, url, directUrl, resolvedAt })), null, 2) : files.map(t => t.directUrl).join('\r\n'), 'utf8');
  });
  win.on('close', event => {
    if (closing) return;
    event.preventDefault(); closing = true;
    manager.shutdown().catch(() => {}).finally(() => { win.destroy(); app.quit(); });
  });
  await win.loadFile(localPage);
  if (smoke) {
    try {
      await win.webContents.executeJavaScript('window.appReady');
      const text = await win.webContents.executeJavaScript('document.body.innerText');
      if (!text.includes('DLC Downloader') || !text.includes('DLC 가져오기')) throw new Error('UI did not initialize');
      await fs.mkdir(smokeDirectory, { recursive: true });
      await fs.writeFile(path.join(smokeDirectory, 'app.png'), await captureSmoke());
      const urlAdded = await win.webContents.executeJavaScript(`(async () => {
        document.getElementById('url-input').value = 'https://filekeeper.net/abc123def456/Example.zip';
        await addUrl(false);
        const duplicate = await window.downloader.call('add-url', 'https://www.filekeeper.net/abc123def456', false);
        const invalid = await window.downloader.call('add-url', 'https://filekeeper.net/download', false);
        return { rows: document.getElementById('files').children.length, duplicate: duplicate.value.added, invalidRejected: !invalid.ok };
      })()`);
      if (urlAdded.rows !== 1 || urlAdded.duplicate !== 0 || !urlAdded.invalidRejected) throw new Error('Standalone URL input validation or deduplication failed');
      const rejectedHost = await win.webContents.executeJavaScript(`window.downloader.call('add-url', 'https://datanodes.to/abc123def456', true)`);
      if (rejectedHost.ok || manager.tasks.length !== 1) throw new Error('Unsupported host was accepted');
      const pasted = await win.webContents.executeJavaScript(`(async () => {
        document.getElementById('url-input').value = 'https://filekeeper.net/paste1abc234/a.zip\\nhttps://fuckingfast.co/paste2abc345#b.zip https://datanodes.to/abc123def456';
        await addUrl(false);
        return { count: state.tasks.length, notice: document.getElementById('notice').textContent, cleared: document.getElementById('url-input').value === '' };
      })()`);
      if (pasted.count !== 3 || !pasted.cleared || !pasted.notice.includes('2개 추가') || !pasted.notice.includes('미지원 1개')) throw new Error('Multi-URL paste failed: ' + JSON.stringify(pasted));
      await manager.reset();
      const originalOpenDialog = dialog.showOpenDialog;
      try {
        const txtPath = path.join(smokeDirectory, 'url-list.txt');
        await fs.writeFile(txtPath, 'https://filekeeper.net/txt123abc456/one.zip\nhttps://filekeeper.net/txt456abc123https://filekeeper.net/txt123abc456/duplicate.zip https://datanodes.to/abc123def456 https://filekeeper.net/download');
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [txtPath] });
        const imported = await win.webContents.executeJavaScript(`(async () => { await importTxt(); return { count: state.tasks.length, selected: selected.size, notice: document.getElementById('notice').textContent }; })()`);
        if (imported.count !== 2 || imported.selected !== 2 || !imported.notice.includes('중복 1개') || !imported.notice.includes('미지원 1개') || !imported.notice.includes('잘못된 URL 1개')) throw new Error('TXT import IPC/selection/report failed');
        const duplicateTxt = await win.webContents.executeJavaScript(`window.downloader.call('import-txt')`);
        if (!duplicateTxt.ok || duplicateTxt.value.added !== 0 || duplicateTxt.value.duplicates !== 3) throw new Error('TXT import duplicated existing queue entries');
        dialog.showOpenDialog = async () => ({ canceled: true, filePaths: [] });
        const canceledTxt = await win.webContents.executeJavaScript(`window.downloader.call('import-txt')`);
        if (!canceledTxt.value.canceled || manager.tasks.length !== 2) throw new Error('TXT cancel mutated queue');
        const invalidPath = path.join(smokeDirectory, 'invalid-list.txt'); await fs.writeFile(invalidPath, Buffer.from([0xc3,0x28]));
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [txtPath, invalidPath] });
        const invalidTxt = await win.webContents.executeJavaScript(`window.downloader.call('import-txt')`);
        if (invalidTxt.ok || manager.tasks.length !== 2) throw new Error('Broken TXT import mutated the queue');
        await manager.reset();
      } finally { dialog.showOpenDialog = originalOpenDialog; }
      const originalResolver = manager.resolver, originalFetch = manager.fetchImpl, originalDirectory = manager.directory;
      try {
        manager.directory = path.join(smokeDirectory, 'url-downloads');
        manager.resolver = async () => 'https://edge01.fetchio.cc/d/smoke/Single-file.zip';
        manager.fetchImpl = async () => new Response('test', { headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': '4' } });
        await win.webContents.executeJavaScript(`(async () => { document.getElementById('url-input').value = 'https://filekeeper.net/def123abc456'; await addUrl(true); })()`);
        const started = Date.now();
        while (manager.active.size && Date.now() - started < 5000) await new Promise(resolve => setTimeout(resolve, 20));
        if (manager.tasks[0]?.state !== 'completed' || manager.tasks[0]?.filename !== 'Single-file.zip') throw new Error('Standalone URL immediate download failed: ' + JSON.stringify(manager.tasks[0]));
        await manager.reset();
        manager.add([filekeeperUrlToFile('https://filekeeper.net/abc456def123/Resume.zip')]);
        const partial = manager.tasks[0];
        await manager.allocate(partial); await fs.writeFile(partial.target + '.part', 'te');
        partial.total = 4; partial.bytes = 2; partial.state = 'paused'; partial.resumeAvailable = true;
        manager.fetchImpl = async (_url, options) => {
          if (options.headers.Range !== 'bytes=2-') throw new Error('Resume range did not use saved bytes');
          return new Response('st', { status: 206, headers: { 'Content-Length': '2', 'Content-Range': 'bytes 2-3/4' } });
        };
        await win.webContents.executeJavaScript(`(async () => {
          const result = await window.downloader.call('state');
          for (const task of result.value.tasks) selected.add(task.id);
          render(result.value);
          if (document.getElementById('resume').disabled || !document.body.textContent.includes('이어받기 가능')) throw new Error('Resume UI did not recognize partial file');
          await call('resume', chosen());
        })()`);
        const resumed = Date.now();
        while (manager.active.size && Date.now() - resumed < 5000) await new Promise(resolve => setTimeout(resolve, 20));
        if (partial.state !== 'completed' || await fs.readFile(partial.target, 'utf8') !== 'test') throw new Error('Resume IPC did not complete partial file');
        await manager.reset();
      } finally { manager.resolver = originalResolver; manager.fetchImpl = originalFetch; manager.directory = originalDirectory; }
      const http = require('node:http');
      const nativeServer = http.createServer((request, response) => {
        if (request.headers.range !== 'bytes=2-' || request.headers['if-range'] !== '"same"' || request.headers.referer !== 'https://filekeeper.net/download' || request.headers['accept-encoding'] !== 'identity') {
          response.writeHead(400); response.end('Missing request context'); return;
        }
        response.writeHead(206, { 'Content-Type':'application/octet-stream', 'Content-Disposition':'attachment; filename="probe.bin"', 'Content-Length':'2', 'Content-Range':'bytes 2-3/4', 'Set-Cookie':['one=1; Path=/','two=2; Path=/'] }); response.end('CD');
      });
      await new Promise(resolve => nativeServer.listen(0,'127.0.0.1',resolve));
      const nativeSession = session.fromPartition('filekeeper-smoke-' + Date.now());
      let unexpectedDownloads = 0;
      nativeSession.on('will-download', event => { event.preventDefault(); unexpectedDownloads++; });
      const nativeFetch = createChromiumFetch(nativeSession);
      try {
        const response = await nativeFetch('http://127.0.0.1:' + nativeServer.address().port, { headers: { Range:'bytes=2-', 'If-Range':'"same"', Referer:'https://filekeeper.net/download', 'Accept-Encoding':'identity' } });
        if (response.status !== 206 || await response.text() !== 'CD' || response.headers.getSetCookie().length !== 2 || unexpectedDownloads) throw new Error('Filekeeper native Range/context streaming failed');
      } finally {
        nativeFetch.dispose(); nativeServer.closeAllConnections(); await new Promise(resolve => nativeServer.close(resolve)); await nativeSession.clearStorageData(); await nativeSession.clearCache();
      }
      const savedFfResolver = manager.resolver;
      const ffSessions = [];
      try {
        const fixtureSession = { fromPartition: key => {
          const isolated = session.fromPartition(key); ffSessions.push(isolated);
          isolated.protocol.handle('https', request => request.url.startsWith('https://dl.fuckingfast.co/')
            ? new Response('test', { headers: { 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment; filename="FuckingFast.bin"', 'Content-Length': '4' } })
            : new Response('<a hx-post="/f/abc123def456/go" onclick="location.href=\'https://dl.fuckingfast.co/d/smoke\'">DOWNLOAD</a>', { headers: { 'Content-Type': 'text/html' } }));
          return isolated;
        }};
        manager.resolver = createFuckingFastResolver({ BrowserWindow, session: fixtureSession, fetchImpl: async (_url, options) => {
          if (options.headers.Referer !== 'https://fuckingfast.co/abc123def456') throw new Error('FuckingFast download lost original referer');
          return new Response('test', { headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': '4' } });
        }});
        await win.webContents.executeJavaScript(`(async () => { document.getElementById('url-input').value='https://fuckingfast.co/abc123def456'; await addUrl(true); })()`);
        const ffStarted=Date.now();while(manager.active.size && Date.now()-ffStarted<8000)await new Promise(resolve=>setTimeout(resolve,20));
        if(manager.tasks[0]?.state!=='completed' || manager.tasks[0]?.filename!=='FuckingFast.bin' || await fs.readFile(manager.tasks[0].target,'utf8')!=='test')throw new Error('FuckingFast native hidden download integration failed: '+manager.tasks[0]?.error);
        await manager.reset();
      } finally { manager.resolver=savedFfResolver; for(const isolated of ffSessions)isolated.protocol.unhandle('https'); }
      const retrySettings = await win.webContents.executeJavaScript(`window.downloader.call('retry-settings', 2, 15).then(result => { if (result.ok) render(result.value); return result; })`);
      if (!retrySettings.ok || manager.retryLimit !== 2 || manager.retryDelaySeconds !== 15) throw new Error('Retry settings IPC failed');
      const invalidRetry = await win.webContents.executeJavaScript(`window.downloader.call('retry-settings', 11, 0)`);
      if (invalidRetry.ok || manager.retryLimit !== 2) throw new Error('Invalid retry settings were accepted');
      manager.configure({ retryLimit: 3, retryDelaySeconds: 30 });
      const samples = Array.from({ length: 7 }, (_, i) => ({ url: `https://filekeeper.net/smoke${i}/example.part${i + 1}.zip`, filename: `Example Archive.part${String(i + 1).padStart(2, '0')}.zip`, size: 2147483648 }));
      manager.add(samples);
      manager.tasks[0].state = 'completed'; manager.tasks[0].bytes = samples[0].size;
      manager.tasks[1].state = 'paused'; manager.tasks[1].bytes = 825000000;
      manager.tasks[3].state = 'retry_wait'; manager.tasks[3].nextRetryAt = Date.now() + 30000; manager.tasks[3].retryCount = 1;
      manager.tasks[2].state = 'failed'; manager.tasks[2].error = '테스트 서버 연결이 종료되었습니다. 다시 시도해 주세요.';
      await win.webContents.executeJavaScript(`window.downloader.call('state').then(result => { render(result.value); document.getElementById('select-all').click(); })`);
      const checked = await win.webContents.executeJavaScript(`document.getElementById('selected-count').textContent`);
      if (!await win.webContents.executeJavaScript(`document.body.textContent.includes('자동 재시도 대기') && document.querySelector('[data-retry-at]').textContent.includes('2/3회')`)) throw new Error('Retry countdown UI did not render');
      if (checked !== '7개 선택') throw new Error('Queue selection rendering failed');
      await win.webContents.executeJavaScript('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      await fs.writeFile(path.join(smokeDirectory, 'queue.png'), await captureSmoke());
      const originalSize = win.getContentSize();
      for (const size of [originalSize, [960, 650]]) {
        win.setContentSize(...size);
        const layout = await win.webContents.executeJavaScript(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => {
          const queue = document.querySelector('.queue').getBoundingClientRect(), table = document.querySelector('.table-wrap').getBoundingClientRect(), footer = document.querySelector('footer').getBoundingClientRect();
          document.getElementById('notice').classList.remove('show');
          resolve({ top: queue.top, tableHeight: table.height, bottom: footer.bottom, height: innerHeight, overflow: document.documentElement.scrollWidth > innerWidth });
        })))`);
        if (layout.top > 310 || layout.tableHeight < 200 || layout.bottom > layout.height || layout.overflow) throw new Error('Compact layout leaves too little room: ' + JSON.stringify(layout));
        await fs.writeFile(path.join(smokeDirectory, size[0] === 960 ? 'compact-small.png' : 'compact.png'), await captureSmoke());
      }
      win.setContentSize(...originalSize);
      const originalDialog = dialog.showMessageBox;
      try {
        dialog.showMessageBox = async () => ({ response: 0 });
        const canceled = await win.webContents.executeJavaScript(`window.downloader.call('reset')`);
        if (!canceled.ok || !canceled.value.canceled || manager.tasks.length !== 7) throw new Error('Reset cancellation changed queue');
        dialog.showMessageBox = async () => ({ response: 1 });
        const cleared = await win.webContents.executeJavaScript(`window.downloader.call('reset').then(result => { if (!result.ok) throw new Error(result.error); render(result.value.state); return document.getElementById('files').children.length; })`);
        if (cleared !== 0 || manager.tasks.length !== 0 || !await win.webContents.executeJavaScript(`document.getElementById('reset').textContent.includes('초기화')`)) throw new Error('Reset did not clear the queue UI');
        manager.add(samples.slice(0, 2)); manager.tasks[0].state = 'completed';
        await win.webContents.executeJavaScript(`window.downloader.call('state').then(result => { render(result.value); document.getElementById('select-all').click(); if (document.getElementById('remove').disabled || document.querySelector('#files input').disabled) throw new Error('Completed row cannot be selected for removal'); })`);
        dialog.showMessageBox = async () => ({ response: 0 });
        const kept = await win.webContents.executeJavaScript(`window.downloader.call('remove', [...selected])`);
        if (!kept.ok || !kept.value.canceled || manager.tasks.length !== 2) throw new Error('Remove cancellation changed queue');
        dialog.showMessageBox = async () => ({ response: 1 });
        const removed = await win.webContents.executeJavaScript(`window.downloader.call('remove', [...selected]).then(result => { if (result.ok) render(result.value.state); return result; })`);
        if (!removed.ok || removed.value.removed !== 2 || removed.value.preservedCompleted !== 1 || manager.tasks.length) throw new Error('Selected removal IPC failed');
      } finally { dialog.showMessageBox = originalDialog; }
      console.log('SMOKE_OK: Filekeeper native Range/context streaming, FuckingFast hidden native download/session cleanup, TXT import/encodings/deduplication/cancellation, compact default/small layouts, standalone URLs, unsupported host rejection, retry settings/countdown, partial-file resume UI/IPC, queue selection, removal and reset');
      await manager.shutdown(); closing = true; win.destroy(); app.exit(0);
    } catch (e) { console.error(e); app.exit(1); }
  }
}).catch(e => { console.error(e); app.exit(1); });
app.on('window-all-closed', () => app.quit());
