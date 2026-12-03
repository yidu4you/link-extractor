const $ = id => document.getElementById(id);
let state = { tasks: [] }, selected = new Set(), noticeTimer, importingDlc = false, addingUrl = false, resetPending = false, removePending = false;
const labels = { pending: '대기', queued: '대기열', retry_wait: '자동 재시도 대기', resolving: '주소 추출 중', ready: '주소 준비됨', downloading: '다운로드 중', completed: '완료', paused: '일시정지', failed: '실패 · 오류 보기', unsupported: '미지원 호스트' };
function bytes(n) { if (!n) return '0 B'; const units = ['B','KiB','MiB','GiB','TiB']; const i = Math.min(Math.floor(Math.log(n) / Math.log(1024)), 4); return `${(n / 1024 ** i).toFixed(i ? 1 : 0)} ${units[i]}`; }
function notice(message) { $('notice').textContent = message; $('notice').classList.add('show'); clearTimeout(noticeTimer); noticeTimer = setTimeout(() => $('notice').classList.remove('show'), 7000); }
async function call(method, ...args) { const result = await window.downloader.call(method, ...args); if (!result.ok) throw new Error(result.error); return result.value; }
function action(id, fn) { $(id).addEventListener('click', () => Promise.resolve().then(fn).catch(e => notice(e.message))); }
function cell(row, text, className) { const td = document.createElement('td'); if (className) td.className = className; td.textContent = text; row.append(td); return td; }
function selectionInfo() {
  const eligible = state.tasks;
  $('selected-count').textContent = `${eligible.filter(t => selected.has(t.id)).length}개 선택`;
  $('select-all').checked = eligible.length > 0 && eligible.every(t => selected.has(t.id));
  $('select-all').indeterminate = eligible.some(t => selected.has(t.id)) && !$('select-all').checked;
  availability();
}
function availability() {
  const resetBusy = resetPending || removePending || state.resetting;
  const adding = importingDlc || addingUrl;
  $('reset').disabled = resetBusy || adding;
  $('import').disabled = $('import-txt').disabled = $('empty-import').disabled = adding || resetBusy;
  for (const id of ['url-input', 'url-add', 'url-download']) $(id).disabled = adding || resetBusy;
  for (const id of ['start', 'extract', 'clear', 'directory', 'concurrency', 'retry-limit', 'retry-delay']) $(id).disabled = resetBusy;
  $('resume').disabled = resetBusy || !state.tasks.some(t => selected.has(t.id) && ['paused','failed'].includes(t.state) && t.resumeAvailable);
  $('remove').disabled = resetBusy || adding || !state.tasks.some(t => selected.has(t.id));
}
function render(next) {
  state = next;
  const ids = new Set(state.tasks.map(t => t.id)); selected = new Set([...selected].filter(id => ids.has(id)));
  $('total').replaceChildren(document.createTextNode(`${state.tasks.length} `), Object.assign(document.createElement('small'), { textContent: '개' }));
  $('nav-count').textContent = state.tasks.length;
  $('running').textContent = `${state.tasks.filter(t => t.state === 'downloading').length} 개`;
  $('done').textContent = `${state.tasks.filter(t => t.state === 'completed').length} 개`;
  $('speed').textContent = `${bytes(state.tasks.reduce((sum,t) => sum + (t.speed || 0), 0))}/s`;
  $('directory-value').textContent = state.directory;
  $('directory').title = state.directory;
  if (document.activeElement !== $('concurrency')) $('concurrency').value = state.concurrency;
  if (document.activeElement !== $('retry-limit')) $('retry-limit').value = state.retryLimit;
  if (document.activeElement !== $('retry-delay')) $('retry-delay').value = state.retryDelaySeconds;
  $('empty').hidden = state.tasks.length > 0;
  const waitingRetries = state.tasks.filter(t => t.state === 'retry_wait').length;
  const waitingDownloads = state.tasks.filter(t => t.state === 'queued' && t.mode === 'download').length;
  const waitingExtracts = state.tasks.filter(t => t.state === 'queued' && t.mode === 'extract').length;
  const available = state.tasks.filter(t => ['pending','ready','paused'].includes(t.state)).length;
  $('queue-status').textContent = state.resetting ? (state.mutation === 'directory' ? '저장 위치 변경 중 · 부분 파일 복사 중…' : state.mutation === 'remove' ? '선택 항목 삭제 중…' : '목록 초기화 중…')
    : state.active || waitingDownloads || waitingExtracts || waitingRetries ? `${state.active}개 실행 중 · 다운로드 대기 ${waitingDownloads}개 · 주소 추출 대기 ${waitingExtracts}개 · 자동 재시도 대기 ${waitingRetries}개`
    : available ? `${available}개 대기 · 선택 후 다운로드 버튼을 눌러 시작하세요`
    : `${state.tasks.length}개 파일 · 실행 중인 작업 없음`;
  const fragment = document.createDocumentFragment();
  for (const t of state.tasks) {
    const row = document.createElement('tr');
    const checkCell = cell(row, '', 'check'); const check = document.createElement('input'); check.type = 'checkbox'; check.checked = selected.has(t.id); check.disabled = !!state.resetting; check.setAttribute('aria-label', `${t.filename} 선택`);
    check.addEventListener('change', () => { if (check.checked) selected.add(t.id); else selected.delete(t.id); selectionInfo(); }); checkCell.append(check);
    const name = cell(row, ''); const icon = document.createElement('span'); icon.className = 'file-icon'; icon.textContent = '↧'; name.append(icon);
    const filename = document.createElement('div'); filename.className = 'filename'; filename.textContent = t.filename; filename.title = t.filename; name.append(filename);
    const host = document.createElement('div'); host.className = 'host'; host.textContent = new URL(t.url).hostname; name.append(host);
    const location = document.createElement('div'); location.className = 'save-location'; location.textContent = `저장: ${t.target || t.destinationDirectory || state.directory}`; location.title = location.textContent; name.append(location);
    const resumeText = t.resumeAvailable && ['paused','failed'].includes(t.state) ? `이어받기 가능 · ${bytes(t.bytes)} 저장됨` : t.state === 'downloading' && t.resumeFrom ? `${bytes(t.resumeFrom)} 지점부터 이어받는 중` : t.resumeNote || '';
    if (resumeText) { const info = document.createElement('div'); info.className = 'resume-info'; info.textContent = resumeText; name.append(info); }
    if (t.error) { const error = document.createElement('div'); error.className = 'error'; error.textContent = `${t.stage ? t.stage + ': ' : ''}${t.error}`; error.title = t.error; name.append(error); }
    cell(row, t.total || t.size ? bytes(t.total || t.size) : '확인 전');
    const progress = cell(row, ''); const pct = t.state === 'completed' ? 100 : Math.min(100, Math.floor((t.bytes || 0) / (t.total || t.size || Infinity) * 100));
    const text = document.createElement('div'); text.className = 'progress-text';
    const percent = document.createElement('span'); percent.textContent = `${pct}%`; const speed = document.createElement('span'); speed.textContent = t.speed ? `${bytes(t.speed)}/s` : bytes(t.bytes || 0); text.append(percent, speed); progress.append(text);
    const bar = document.createElement('div'); bar.className = 'bar'; const fill = document.createElement('span'); fill.style.width = `${pct}%`; bar.append(fill); progress.append(bar);
    const status = cell(row, ''); const badge = document.createElement(t.error ? 'button' : 'span'); badge.className = `badge ${t.state}`; badge.textContent = t.state === 'queued' ? (t.mode === 'download' ? '다운로드 대기' : '주소 추출 대기') : labels[t.state] || t.state; badge.title = t.error || t.stage || '';
    if (t.error) badge.addEventListener('click', () => call('show-error', t.id).catch(e => notice(e.message)));
    status.append(badge);
    if (t.state === 'retry_wait') {
      const info = document.createElement('span'); info.className = 'retry-status'; info.dataset.retryAt = t.nextRetryAt; info.dataset.retryCount = (t.retryCount || 0) + 1; status.append(info);
    } else if (t.retryCount) {
      const info = document.createElement('span'); info.className = 'retry-status'; info.textContent = '자동 재시도 ' + t.retryCount + '회 실행'; status.append(info);
    }
    const link = cell(row, ''); const open = document.createElement('button'); open.className = 'original'; open.textContent = '↗'; open.title = '브라우저에서 원본 페이지 열기'; open.addEventListener('click', () => call('open-original', t.id).catch(e => notice(e.message))); link.append(open);
    fragment.append(row);
  }
  $('files').replaceChildren(fragment); updateRetryCountdowns(); selectionInfo(); availability();
}
function updateRetryCountdowns() {
  for (const info of document.querySelectorAll('[data-retry-at]')) info.textContent = Math.max(0, Math.ceil((Number(info.dataset.retryAt) - Date.now()) / 1000)) + '초 후 · ' + info.dataset.retryCount + '/' + state.retryLimit + '회';
}
setInterval(updateRetryCountdowns, 1000);
async function importDlc() {
  importingDlc = true; availability(); $('import').textContent = 'DLC 복호화 중…';
  try { const result = await call('import-dlc'); if (!result.canceled) { const next = await call('state'); for (const t of next.tasks) if (t.state === 'pending') selected.add(t.id); render(next); notice(`${result.added}개 파일을 가져왔습니다.`); } }
  finally { importingDlc = false; availability(); $('import').textContent = '＋ DLC 가져오기'; }
}
async function importTxt() {
  if (importingDlc || addingUrl || resetPending || removePending || state.resetting) return;
  importingDlc = true; availability(); $('import-txt').textContent = 'TXT 읽는 중…';
  try {
    const result = await call('import-txt');
    if (!result.canceled) {
      for (const id of result.ids) selected.add(id);
      render(result.state);
      const skipped = ['중복 ' + result.duplicates + '개', '미지원 ' + result.unsupported + '개', '잘못된 URL ' + result.invalid + '개'];
      notice(result.added + '개 추가 · ' + skipped.join(' · ') + ' 제외. 선택한 항목을 다운로드할 수 있습니다.');
    }
  } finally { importingDlc = false; availability(); $('import-txt').textContent = 'TXT 가져오기'; }
}
async function resetQueue() {
  resetPending = true; availability();
  try {
    const result = await call('reset');
    if (!result.canceled) { selected.clear(); render(result.state); notice('이전 DLC 목록과 다운로드 기록을 초기화했습니다.'); }
  } finally { resetPending = false; availability(); }
}
async function removeSelected() {
  const ids = [...selected].filter(id => state.tasks.some(t => t.id === id));
  if (!ids.length) throw new Error('삭제할 항목을 선택해 주세요.');
  removePending = true; availability();
  try {
    const result = await call('remove', ids);
    if (!result.canceled) {
      render(result.state);
      notice(result.failures.length ? `${result.removed}개 삭제, ${result.failures.length}개는 부분 파일 삭제에 실패해 목록에 남겼습니다.` : `${result.removed}개 항목 삭제 · 완료 파일 보존 · 부분 파일 ${result.deletedPartials}개 삭제`);
    }
  } finally { removePending = false; availability(); }
}
function fitUrlInput() { const box = $('url-input'); box.style.height = ''; box.style.height = Math.min(box.scrollHeight + 2, 110) + 'px'; }
$('url-input').addEventListener('input', fitUrlInput);
// Enter adds like the old single-line field; Shift+Enter keeps a manual line break.
$('url-input').addEventListener('keydown', event => { if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); $('url-form').requestSubmit(); } });
async function addUrl(startDownload) {
  if (addingUrl || importingDlc || resetPending || state.resetting) return;
  addingUrl = true; availability();
  try {
    const result = await call('add-url', $('url-input').value, startDownload);
    if (result.multiple) {
      for (const id of result.ids) selected.add(id);
      render(result.state); $('url-input').value = ''; fitUrlInput();
      const skipped = ['중복 ' + result.duplicates + '개', '미지원 ' + result.unsupported + '개', '잘못된 URL ' + result.invalid + '개'];
      notice(result.added + '개 추가 · ' + skipped.join(' · ') + ' 제외.' + (startDownload ? ' 다운로드 대기열에 등록했습니다.' : ' 선택한 항목을 다운로드할 수 있습니다.'));
      return;
    }
    const task = result.state.tasks.find(t => t.id === result.id);
    if (task?.state !== 'completed') selected.add(result.id);
    render(result.state); $('url-input').value = ''; fitUrlInput();
    notice(task?.state === 'completed' ? '이미 다운로드가 완료된 파일입니다.' : startDownload ? '파일을 다운로드 대기열에 등록했습니다.' : result.added ? '파일을 목록에 추가했습니다. 선택 후 다운로드를 누르세요.' : '이미 목록에 있는 파일입니다.');
  } finally { addingUrl = false; availability(); $('url-input').focus(); }
}
function chosen() { const ids = [...selected].filter(id => state.tasks.some(t => t.id === id && !['completed','unsupported'].includes(t.state))); if (!ids.length) throw new Error('처리할 파일을 선택해 주세요.'); return ids; }
action('import-txt', importTxt);
action('import', importDlc); action('empty-import', importDlc);
$('url-form').addEventListener('submit', event => { event.preventDefault(); addUrl(false).catch(e => notice(e.message)); });
action('url-download', () => addUrl(true));
action('directory', () => call('choose-directory'));
action('start', () => call('start', chosen(), 'download'));
action('extract', () => call('start', chosen(), 'extract'));
action('pause', () => call('pause'));
action('resume', () => call('resume', chosen()));
action('export', () => call('export-links'));
action('clear', () => call('clear-completed'));
action('remove', removeSelected);
action('reset', resetQueue);
action('open-folder', () => call('open-directory'));
action('licenses', () => call('open-licenses'));
action('diagnostics', () => call('export-diagnostics'));
$('concurrency').addEventListener('change', async () => { try { await call('concurrency', Number($('concurrency').value)); } catch (e) { notice(e.message); $('concurrency').value = state.concurrency; } });
for (const id of ['retry-limit', 'retry-delay']) $(id).addEventListener('change', async () => {
  try { render(await call('retry-settings', Number($('retry-limit').value), Number($('retry-delay').value))); }
  catch (e) { notice(e.message); $('retry-limit').value = state.retryLimit; $('retry-delay').value = state.retryDelaySeconds; }
});
$('select-all').addEventListener('change', () => { for (const t of state.tasks) { if ($('select-all').checked) selected.add(t.id); else selected.delete(t.id); } render(state); });
window.downloader.onState(render); window.downloader.onError(notice);
window.appReady = call('state').then(next => { for (const t of next.tasks) if (!['completed','unsupported'].includes(t.state)) selected.add(t.id); render(next); if (next.warning) notice(next.warning); }).catch(e => { notice(e.message); throw e; });
