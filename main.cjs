const { app, BrowserWindow, session, ipcMain, dialog, shell, clipboard } = require('electron');
const fs = require('node:fs/promises');
const path = require('node:path');
const { decryptDlc, webUrl, filekeeperUrlToFile, sharedUrlToFile, fileIdentity, hostType, resolveFilekeeper } = require('./lib/links.cjs');
const { createDatanodesResolver } = require('./lib/datanodes.cjs');
const { DownloadManager } = require('./lib/downloads.cjs');

const smoke = process.argv.includes('--smoke-test');
const smokeDirectory = path.join(process.cwd(), 'test-output');
if (smoke) app.setPath('userData', path.join(smokeDirectory, 'profile'));
let win, manager, closing = false, importing = false;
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
  const resolveDatanodes = createDatanodesResolver({ BrowserWindow, session, parent: () => win });
  manager.resolver = (url, options) => hostType(url) === 'datanodes' ? resolveDatanodes(url, options) : resolveFilekeeper(url, options);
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
    const file = sharedUrlToFile(value);
    const added = manager.add([file]);
    const task = manager.tasks.find(t => fileIdentity(t.url) === fileIdentity(file.url));
    if (startDownload && task.state !== 'completed') manager.start([task.id], 'download');
    return { added, id: task.id, state: manager.snapshot() };
  });
  handle('import-dlc', async () => {
    if (importing) throw new Error('다른 DLC 파일을 읽고 있습니다.');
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
    if (importing) throw new Error('DLC 가져오기가 끝난 뒤 저장 폴더를 변경해 주세요.');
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
    if (importing) throw new Error('DLC 가져오기가 끝난 뒤 항목을 삭제해 주세요.');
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
    if (importing) throw new Error('DLC 가져오기가 끝난 뒤 목록을 초기화해 주세요.');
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
    const report = { version: app.getVersion(), platform: process.platform, arch: process.arch, runtime: { electron: process.versions.electron, node: process.versions.node }, generatedAt: new Date().toISOString(), concurrency: manager.concurrency, active: manager.active.size, tasks: manager.tasks.map(({ filename, url, size, state, mode, stage, error, failedAt, bytes, total }) => ({ filename, host: webUrl(url).hostname, size, state, mode, stage, error, failedAt, bytes, total })) };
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
      await fs.writeFile(path.join(smokeDirectory, 'app.png'), (await win.webContents.capturePage()).toPNG());
      const urlAdded = await win.webContents.executeJavaScript(`(async () => {
        document.getElementById('url-input').value = 'https://filekeeper.net/abc123def456/Example.zip';
        await addUrl(false);
        const duplicate = await window.downloader.call('add-url', 'https://www.filekeeper.net/abc123def456', false);
        const invalid = await window.downloader.call('add-url', 'https://filekeeper.net/download', false);
        return { rows: document.getElementById('files').children.length, duplicate: duplicate.value.added, invalidRejected: !invalid.ok };
      })()`);
      if (urlAdded.rows !== 1 || urlAdded.duplicate !== 0 || !urlAdded.invalidRejected) throw new Error('Standalone URL input validation or deduplication failed');
      const datanodesAdded = await win.webContents.executeJavaScript(`(async () => {
        document.getElementById('url-input').value = 'https://datanodes.to/abc123def456'; await addUrl(false);
        const duplicate = await window.downloader.call('add-url', 'https://www.datanodes.to/abc123def456/Example.zip', false);
        return { rows: document.getElementById('files').children.length, duplicate: duplicate.value.added };
      })()`);
      if (datanodesAdded.rows !== 2 || datanodesAdded.duplicate !== 0) throw new Error('Datanodes URL input or host-specific deduplication failed');
      await manager.reset();
      const originalResolver = manager.resolver, originalFetch = manager.fetchImpl, originalDirectory = manager.directory;
      try {
        manager.directory = path.join(smokeDirectory, 'url-downloads');
        manager.resolver = async () => 'https://edge01.fetchio.cc/d/smoke/Single-file.zip';
        manager.fetchImpl = async () => new Response('test', { headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': '4' } });
        await win.webContents.executeJavaScript(`(async () => { document.getElementById('url-input').value = 'https://filekeeper.net/def123abc456'; await addUrl(true); })()`);
        const started = Date.now();
        while (manager.active.size && Date.now() - started < 5000) await new Promise(resolve => setTimeout(resolve, 20));
        if (manager.tasks[0]?.state !== 'completed' || manager.tasks[0]?.filename !== 'Single-file.zip') throw new Error('Standalone URL immediate download failed');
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
        // Exercise real Electron download capture and session.fetch with an isolated local fixture.
        const fixtureSessions = [];
        class FixtureBrowser extends BrowserWindow {
          constructor(options) { super({ ...options, show: false }); }
          async loadURL(url) {
            await super.loadURL(url);
            await this.webContents.executeJavaScript(`document.querySelector('a').click()`);
          }
        }
        manager.resolver = createDatanodesResolver({ BrowserWindow: FixtureBrowser, session: { fromPartition: partition => {
          const isolated = session.fromPartition(partition); fixtureSessions.push(isolated);
          isolated.protocol.handle('https', request => request.url.includes('/d/smoke')
            ? new Response('test', { headers: { 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment; filename="Datanodes-smoke.bin"', 'Content-Length': '4' } })
            : new Response('<a href="https://s1.datanodes.to/d/smoke">Download</a>', { headers: { 'Content-Type': 'text/html' } }));
          return isolated;
        } } });
        manager.fetchImpl = async () => { throw new Error('Datanodes must reuse its authenticated session'); };
        await win.webContents.executeJavaScript(`(async () => { document.getElementById('url-input').value = 'https://datanodes.to/abc123def456'; await addUrl(true); })()`);
        const captured = Date.now();
        while (manager.active.size && Date.now() - captured < 10000) await new Promise(resolve => setTimeout(resolve, 20));
        if (manager.tasks[0]?.state !== 'completed' || manager.tasks[0]?.filename !== 'Datanodes-smoke.bin' || await fs.readFile(manager.tasks[0].target, 'utf8') !== 'test') throw new Error('Datanodes native capture/download failed: ' + manager.tasks[0]?.error);
        for (const isolated of fixtureSessions) isolated.protocol.unhandle('https');
        await manager.reset();
      } finally { manager.resolver = originalResolver; manager.fetchImpl = originalFetch; manager.directory = originalDirectory; }
      const samples = Array.from({ length: 7 }, (_, i) => ({ url: `https://filekeeper.net/smoke${i}/example.part${i + 1}.zip`, filename: `Example Archive.part${String(i + 1).padStart(2, '0')}.zip`, size: 2147483648 }));
      manager.add(samples);
      manager.tasks[0].state = 'completed'; manager.tasks[0].bytes = samples[0].size;
      manager.tasks[1].state = 'paused'; manager.tasks[1].bytes = 825000000;
      manager.tasks[2].state = 'failed'; manager.tasks[2].error = '테스트 서버 연결이 종료되었습니다. 다시 시도해 주세요.';
      await win.webContents.executeJavaScript(`window.downloader.call('state').then(result => { render(result.value); document.getElementById('select-all').click(); })`);
      const checked = await win.webContents.executeJavaScript(`document.getElementById('selected-count').textContent`);
      if (checked !== '7개 선택') throw new Error('Queue selection rendering failed');
      await fs.writeFile(path.join(smokeDirectory, 'queue.png'), (await win.webContents.capturePage()).toPNG());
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
      console.log('SMOKE_OK: standalone URLs, Datanodes native capture/session download, partial-file resume UI/IPC, queue selection, removal and reset');
      await manager.shutdown(); closing = true; win.destroy(); app.exit(0);
    } catch (e) { console.error(e); app.exit(1); }
  }
}).catch(e => { console.error(e); app.exit(1); });
app.on('window-all-closed', () => app.quit());
