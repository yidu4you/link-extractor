const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { Transform, Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { resolveFilekeeper, supports, fileIdentity } = require('./links.cjs');
const { describeError, isRetryable } = require('./errors.cjs');

function safeName(name) {
  let clean = path.win32.basename(String(name)).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/g, '').slice(0, 160);
  if (!clean || /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(clean)) clean = `file_${clean || 'download'}`;
  return clean;
}
async function checkWritableDirectory(directory) {
  await fsp.mkdir(directory, { recursive: true });
  const probe = path.join(directory, `.dlc-write-check-${crypto.randomUUID()}.tmp`);
  let handle;
  try {
    handle = await fsp.open(probe, 'wx');
    await handle.write(Buffer.from([0]));
  } finally {
    if (handle) { await handle.close(); await fsp.unlink(probe); }
  }
}
async function reserveTarget(directory, filename) {
  await fsp.mkdir(directory, { recursive: true });
  const parsed = path.parse(safeName(filename));
  for (let suffix = 0; suffix < 10000; suffix++) {
    const target = path.join(directory, `${parsed.name}${suffix ? ` (${suffix + 1})` : ''}${parsed.ext}`);
    try { await fsp.access(target); continue; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    try {
      const handle = await fsp.open(target + '.part', 'wx'); await handle.close(); return target;
    } catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  throw new Error('저장할 파일 이름을 지정하지 못했습니다.');
}
const statOrNull = file => fsp.stat(file).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
const sameFile = (a, b) => !!(a && b && a.ino && a.ino === b.ino && a.dev === b.dev);
// Windows security scanners briefly hold a freshly written file open; wait instead of failing a finished download.
async function unlinkPatiently(file, attempts = 8) {
  for (let i = 0; ; i++) {
    try { await fsp.unlink(file); return true; }
    catch (error) {
      if (error.code === 'ENOENT') return true;
      if (!['EBUSY', 'EPERM', 'EACCES'].includes(error.code) || i >= attempts - 1) return false;
      await new Promise(resolve => setTimeout(resolve, Math.min(2000, 250 * 2 ** i)));
    }
  }
}
class DownloadManager extends EventEmitter {
  constructor({ directory, stateFile, resolver = resolveFilekeeper, fetchImpl = fetch, retryLimit = 3, retryDelaySeconds = 30 }) {
    super(); this.directory = path.resolve(directory); this.stateFile = stateFile;
    this.resolver = resolver; this.fetchImpl = fetchImpl;
    this.tasks = []; this.active = new Map(); this.restartDownloads = new Set(); this.concurrency = 6; this.resetting = false;
    this.retryLimit = retryLimit; this.retryDelaySeconds = retryDelaySeconds; this.retryTimers = new Map(); this.stopping = false;
    this.persistTimer = null; this.lastNotify = 0; this.unlinkAttempts = 8;
  }
  async load() {
    if (!this.stateFile) return;
    try {
      const data = JSON.parse(await fsp.readFile(this.stateFile, 'utf8'));
      if (typeof data.directory === 'string') this.directory = path.resolve(data.directory);
      this.concurrency = Math.max(1, Math.min(6, Number(data.concurrency) || 6));
      if (Number.isInteger(data.retryLimit) && data.retryLimit >= 0 && data.retryLimit <= 10) this.retryLimit = data.retryLimit;
      if (Number.isInteger(data.retryDelaySeconds) && data.retryDelaySeconds >= 1 && data.retryDelaySeconds <= 3600) this.retryDelaySeconds = data.retryDelaySeconds;
      this.tasks = (data.tasks || []).map(({ retryReady, ...t }) => ({ ...t, speed: 0, nextRetryAt: 0, retryCount: Math.max(0, Math.min(10, Number(t.retryCount) || 0)), state: ['queued','resolving','downloading','retry_wait'].includes(t.state) ? 'paused' : t.state }));
      for (const task of this.tasks) {
        if (!supports(task.url)) {
          task.directUrl = ''; task.resolvedAt = ''; task.stage = ''; task.error = '';
          if (task.state !== 'completed') task.state = 'unsupported';
        } else if (task.state === 'unsupported') task.state = 'pending';
        task.destinationDirectory = task.target ? path.dirname(path.resolve(task.target)) : path.resolve(task.destinationDirectory || this.directory);
        if (task.state === 'completed' && task.leftoverPart === task.target + '.part') {
          const [done, left] = await Promise.all([statOrNull(task.target), statOrNull(task.leftoverPart)]).catch(() => []);
          if (!left || (done && (sameFile(done, left) || done.size === left.size) && await unlinkPatiently(task.leftoverPart, 2))) { delete task.leftoverPart; task.resumeNote = ''; }
          continue;
        }
        try { await this.refreshPartial(task); }
        catch (error) { task.state = 'failed'; task.error = describeError(error); }
      }
    } catch (e) { if (e.code !== 'ENOENT') this.loadWarning = '저장된 목록을 읽지 못했습니다. 새 목록으로 시작합니다.'; }
  }
  snapshot() { return { directory: this.directory, concurrency: this.concurrency, retryLimit: this.retryLimit, retryDelaySeconds: this.retryDelaySeconds, tasks: this.tasks.map(t => ({ ...t })), active: this.active.size, resetting: this.resetting, mutation: this.mutation || '', warning: this.loadWarning || '' }; }
  assertNotResetting() { if (this.resetting) throw new Error('목록 초기화가 끝난 뒤 다시 시도해 주세요.'); }
  notify(force = true) {
    if (force || Date.now() - this.lastNotify > 200) { this.lastNotify = Date.now(); this.emit('change', this.snapshot()); }
    // Checkpoint even while progress notifications continue arriving.
    if (!this.persistTimer) this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      this.save().catch(e => this.emit('storage-error', e.message));
    }, 1000);
  }
  async save() {
    clearTimeout(this.persistTimer);
    this.persistTimer = null;
    if (!this.stateFile) return;
    await fsp.mkdir(path.dirname(this.stateFile), { recursive: true });
    // Serialize writes to avoid two overlapping atomic renames.
    this.saving = (this.saving || Promise.resolve()).catch(() => {}).then(async () => {
      const data = JSON.stringify({ directory: this.directory, concurrency: this.concurrency, retryLimit: this.retryLimit, retryDelaySeconds: this.retryDelaySeconds, tasks: this.tasks.map(({ speed, retryReady, ...t }) => t) }, null, 2);
      await fsp.writeFile(this.stateFile + '.tmp', data);
      await fsp.rename(this.stateFile + '.tmp', this.stateFile);
    });
    return this.saving;
  }
  add(files) {
    this.assertNotResetting();
    const known = new Set(this.tasks.map(t => fileIdentity(t.url))); let added = 0;
    for (const file of files) {
      const identity = fileIdentity(file.url);
      if (known.has(identity)) continue;
      known.add(identity);
      this.tasks.push({ id: crypto.randomUUID(), ...file, filename: safeName(file.filename), state: supports(file.url) ? 'pending' : 'unsupported', bytes: 0, speed: 0, error: '', directUrl: '', target: '', retryCount: 0, nextRetryAt: 0, destinationDirectory: this.directory });
      added++;
    }
    this.notify(); return added;
  }
  configure({ directory, concurrency, retryLimit, retryDelaySeconds }) {
    this.assertNotResetting();
    if (retryLimit !== undefined && (!Number.isInteger(retryLimit) || retryLimit < 0 || retryLimit > 10)) throw new Error('자동 재시도 횟수는 0~10회로 설정해 주세요.');
    if (retryDelaySeconds !== undefined && (!Number.isInteger(retryDelaySeconds) || retryDelaySeconds < 1 || retryDelaySeconds > 3600)) throw new Error('재시도 간격은 1~3600초로 설정해 주세요.');
    if (directory && directory !== this.directory) {
      if (this.active.size || this.tasks.some(t => ['queued','retry_wait'].includes(t.state))) throw new Error('저장 폴더는 작업을 일시정지한 뒤 변경해 주세요.');
      this.directory = path.resolve(directory);
      for (const task of this.tasks) if (!task.target && task.state !== 'completed') task.destinationDirectory = this.directory;
      // Existing partial downloads retain their assigned original destination.
    }
    if (concurrency !== undefined) {
      if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 6) throw new Error('동시 다운로드는 1~6개로 설정해 주세요.');
      this.concurrency = concurrency;
    }
    if (retryDelaySeconds !== undefined) this.retryDelaySeconds = retryDelaySeconds;
    if (retryLimit !== undefined) {
      this.retryLimit = retryLimit;
      for (const task of this.tasks) if (task.state === 'retry_wait' && (task.retryCount || 0) >= retryLimit) {
        this.cancelRetry(task); task.state = 'failed';
      }
    }
    this.notify(); this.pump();
  }
  cancelRetry(task) {
    clearTimeout(this.retryTimers.get(task.id)); this.retryTimers.delete(task.id); task.nextRetryAt = 0;
  }
  scheduleRetry(task, error) {
    if (this.stopping || task.state !== 'failed' || task.mode !== 'download' || task.partialMissing || !isRetryable(error) || (task.retryCount || 0) >= this.retryLimit) return;
    // Back off exponentially (base, 2x, 4x ...) so a host that keeps dropping connections is not hammered.
    const delayMs = Math.min(3600, this.retryDelaySeconds * 2 ** (task.retryCount || 0)) * 1000;
    task.state = 'retry_wait'; task.nextRetryAt = Date.now() + delayMs;
    const timer = setTimeout(() => {
      this.retryTimers.delete(task.id);
      if (this.stopping || !this.tasks.includes(task) || task.state !== 'retry_wait') return;
      task.nextRetryAt = 0; task.retryCount = (task.retryCount || 0) + 1; task.state = 'queued'; task.retryReady = true;
      this.notify(); this.pump();
    }, delayMs);
    this.retryTimers.set(task.id, timer);
  }
  async changeDirectory(directory, applyToExisting) {
    this.assertNotResetting();
    if (this.active.size || this.tasks.some(t => ['queued','retry_wait'].includes(t.state))) throw new Error('다운로드를 일시정지한 뒤 저장 폴더를 변경해 주세요.');
    const nextDirectory = path.resolve(directory), previousDirectory = this.directory, previousTasks = this.tasks;
    const created = [];
    this.resetting = true; this.mutation = 'directory'; this.notify();
    try {
      await checkWritableDirectory(nextDirectory);
      const nextTasks = [];
      for (const task of this.tasks) {
        const next = { ...task };
        if (task.state !== 'completed' && (!task.target || applyToExisting)) {
          next.destinationDirectory = nextDirectory;
          if (task.target && path.resolve(path.dirname(task.target)) !== nextDirectory) {
            const source = task.target + '.part';
            const stat = await fsp.stat(source).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
            if (!stat && (task.bytes > 0 || task.partialMissing)) throw new Error(`부분 파일을 찾지 못했습니다: ${source}. 기존 목록과 저장 위치는 유지합니다.`);
            if (stat && !stat.isFile()) throw new Error('부분 다운로드 경로가 파일이 아닙니다.');
            next.target = await reserveTarget(nextDirectory, path.basename(task.target));
            created.push(next.target + '.part');
            if (stat) {
              await fsp.copyFile(source, next.target + '.part');
              const [copied, original] = await Promise.all([fsp.stat(next.target + '.part'), fsp.stat(source)]);
              if (copied.size !== stat.size || original.size !== stat.size || original.mtimeMs !== stat.mtimeMs) throw new Error('부분 파일이 복사 중 변경되었습니다. 기존 파일과 목록은 유지합니다.');
              next.bytes = copied.size; next.resumeAvailable = copied.size > 0;
            } else { next.bytes = 0; next.resumeAvailable = false; }
          }
        } else if (task.target) next.destinationDirectory = path.dirname(path.resolve(task.target));
        nextTasks.push(next);
      }
      this.directory = nextDirectory; this.tasks = nextTasks;
      await this.save();
    } catch (error) {
      this.directory = previousDirectory; this.tasks = previousTasks;
      // Only remove reservations/copies created by this operation; original partials stay intact.
      for (const filename of created) await fsp.unlink(filename).catch(() => {});
      throw error;
    } finally { this.resetting = false; this.mutation = ''; this.notify(); this.pump(); }
  }
  start(ids, mode = 'download') {
    this.assertNotResetting();
    const wanted = new Set(ids);
    for (const t of this.tasks) {
      if (!wanted.has(t.id) || ['completed','unsupported'].includes(t.state)) continue;
      const active = this.active.get(t.id);
      if (active) {
        if (mode === 'download') {
          // Promote extraction still in progress instead of dropping the download request.
          t.mode = 'download';
          if (t.state === 'ready' || active.signal.aborted) this.restartDownloads.add(t.id);
        }
        continue;
      }
      // An extraction request must not turn a waiting download into extraction-only work.
      if (['queued','retry_wait'].includes(t.state) && t.mode === 'download' && mode === 'extract') continue;
      this.cancelRetry(t); t.retryCount = 0; delete t.retryReady;
      t.state = 'queued'; t.mode = mode; t.error = '';
    }
    this.notify(); this.pump();
  }
  pause(ids) {
    const wanted = new Set(ids);
    for (const t of this.tasks) {
      if (!wanted.has(t.id)) continue;
      this.cancelRetry(t);
      this.restartDownloads.delete(t.id);
      delete t.retryReady;
      if (['queued','resolving','downloading','retry_wait'].includes(t.state) || (this.active.has(t.id) && t.state !== 'completed')) { t.state = 'paused'; t.speed = 0; t.resumeAvailable = !!(t.target && t.bytes > 0); this.active.get(t.id)?.abort(); }
    }
    // A paused retry_wait task releases the slot it was holding.
    this.notify(); this.pump();
  }
  async refreshPartial(task) {
    task.resumeAvailable = false;
    if (!task.target || task.state === 'completed') return;
    try {
      const stat = await fsp.stat(task.target + '.part');
      if (!stat.isFile()) throw new Error('부분 다운로드 경로가 파일이 아닙니다.');
      task.bytes = stat.size; task.resumeAvailable = stat.size > 0; task.partialMissing = false;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      task.partialMissing = !!task.partialMissing || task.bytes > 0;
      task.bytes = 0;
    }
  }
  async resume(ids) {
    this.assertNotResetting();
    const selected = this.tasks.filter(t => ids.includes(t.id) && !['completed','unsupported'].includes(t.state));
    for (const task of selected) if (!this.active.has(task.id)) await this.refreshPartial(task);
    const missing = selected.find(t => t.partialMissing);
    if (missing) throw new Error(`원래 부분 파일을 찾지 못해 이어받기를 중단했습니다: ${missing.target}.part. 기본 폴더에 새 파일을 만들지 않습니다.`);
    if (!selected.some(t => ['paused','failed'].includes(t.state) && t.resumeAvailable)) throw new Error('저장된 부분 파일이 있는 일시정지·실패 항목을 선택해 주세요.');
    this.start(selected.map(t => t.id), 'download');
  }
  clearCompleted() { this.assertNotResetting(); this.tasks = this.tasks.filter(t => t.state !== 'completed'); this.notify(); }
  async remove(ids) {
    this.assertNotResetting();
    const wanted = new Set(ids), previous = this.tasks;
    const removing = previous.filter(t => wanted.has(t.id));
    if (!removing.length) return { removed: 0, deletedPartials: 0, preservedCompleted: 0, failures: [] };
    this.resetting = true; this.mutation = 'remove';
    try {
      this.pause(removing.map(t => t.id));
      while (removing.some(t => this.active.has(t.id))) await new Promise(resolve => setTimeout(resolve, 30));
      const removed = new Set(), failures = []; let deletedPartials = 0, preservedCompleted = 0;
      for (const task of removing) {
        try {
          if (task.state === 'completed') preservedCompleted++;
          else if (task.target) {
            try { await fsp.unlink(task.target + '.part'); deletedPartials++; }
            catch (error) { if (error.code !== 'ENOENT') throw error; }
            task.bytes = 0; task.resumeAvailable = false; task.partialMissing = false;
          }
          removed.add(task.id);
        } catch (error) {
          task.state = 'failed'; task.stage = '부분 파일 삭제'; task.error = describeError(error);
          failures.push({ filename: task.filename, error: task.error });
        }
      }
      this.tasks = previous.filter(t => !removed.has(t.id));
      try { await this.save(); } catch (error) { this.tasks = previous; throw error; }
      return { removed: removed.size, deletedPartials, preservedCompleted, failures };
    } finally { this.resetting = false; this.mutation = ''; this.notify(); this.pump(); }
  }
  async reset() {
    this.assertNotResetting();
    this.resetting = true;
    try {
      this.pause(this.tasks.map(t => t.id));
      while (this.active.size) await new Promise(r => setTimeout(r, 30));
      const previous = this.tasks;
      this.tasks = [];
      try { await this.save(); }
      catch (error) { this.tasks = previous; throw error; }
      this.loadWarning = '';
    } finally {
      this.resetting = false;
      this.notify();
    }
  }
  pump() {
    if (this.resetting || this.stopping) return;
    // A task waiting for an automatic retry keeps its slot, so later files do not
    // start in the meantime and the queue completes in order. When the retry fires
    // that task is taken before any other queued file.
    const busy = () => this.active.size + this.tasks.filter(t => t.state === 'retry_wait').length;
    while (busy() < this.concurrency) {
      const t = this.tasks.find(t => t.state === 'queued' && t.retryReady && !this.active.has(t.id))
        || this.tasks.find(t => t.state === 'queued' && !this.active.has(t.id));
      if (!t) break;
      delete t.retryReady;
      const controller = new AbortController(); this.active.set(t.id, controller);
      let failure;
      this.run(t, controller.signal).catch(async e => {
        // Last line of defence: a file received in full counts as completed whatever failed afterwards.
        if (!controller.signal.aborted && t.mode === 'download' && await this.finishedOnDisk(t)) {
          t.state = 'completed'; t.error = ''; t.failedAt = ''; t.resumeAvailable = false; t.stage = '다운로드 완료'; return;
        }
        failure = e;
        t.state = controller.signal.aborted ? 'paused' : 'failed';
        t.error = controller.signal.aborted ? '' : describeError(e);
        t.failedAt = controller.signal.aborted ? '' : new Date().toISOString();
      }).finally(async () => {
        if (t.state !== 'completed') {
          try { await this.refreshPartial(t); }
          catch (error) { failure = error; t.resumeAvailable = false; if (!t.error) { t.state = 'failed'; t.error = describeError(error); } }
        }
        t.speed = 0; this.active.delete(t.id);
        if (this.restartDownloads.delete(t.id) && !this.resetting && t.state !== 'completed') {
          t.state = 'queued'; t.mode = 'download'; t.error = ''; t.retryCount = 0;
        } else if (failure && !controller.signal.aborted) this.scheduleRetry(t, failure);
        this.notify(); this.pump();
      });
    }
  }
  async run(t, signal) {
    t.state = 'resolving'; t.error = ''; t.failedAt = ''; t.resumeNote = '';
    if (t.mode !== 'extract') {
      if (t.target) {
        await this.refreshPartial(t);
        if (t.partialMissing) throw new Error('기존 부분 파일을 찾지 못했습니다. 원래 저장 위치를 확인해 주세요. 처음부터 다시 받지 않습니다.');
      }
      t.stage = '저장 폴더 쓰기 확인'; this.notify();
      await checkWritableDirectory(t.target ? path.dirname(t.target) : t.destinationDirectory || this.directory);
      signal.throwIfAborted();
    }
    t.stage = '파일 페이지 연결'; this.notify();
    const resolved = await this.resolver(t.url, { signal, onStage: stage => { t.stage = stage; this.notify(); } });
    try {
      t.directUrl = typeof resolved === 'string' ? resolved : resolved.url;
      if (t.inferFilename && !t.target && resolved.filename) t.filename = safeName(resolved.filename);
      if (t.inferFilename && !t.target && !resolved.filename) {
        try {
          const filename = decodeURIComponent(new URL(t.directUrl).pathname.split('/').filter(Boolean).pop() || '');
          if (/\.[A-Za-z0-9]{1,10}$/.test(filename)) t.filename = safeName(filename);
        } catch { /* Retain the file-code name if the server does not expose a usable filename. */ }
      }
      t.resolvedAt = new Date().toISOString(); signal.throwIfAborted();
      if (t.mode === 'extract') { t.state = 'ready'; this.notify(); return; }
      await this.download(t, signal, resolved.fetchImpl);
      t.state = 'completed'; t.resumeAvailable = false; t.stage = '다운로드 완료'; this.notify();
    } finally { await resolved.dispose?.(); }
  }
  async finishedOnDisk(t) {
    const expected = t.size || t.total || 0;
    if (!t.target || !expected) return false;
    try {
      const part = t.target + '.part';
      const [finished, partial] = await Promise.all([statOrNull(t.target), statOrNull(part)]);
      if (finished?.isFile() && finished.size === expected && (!partial || sameFile(finished, partial) || partial.size === expected)) {
        if (partial) await this.cleanupPart(t, part);
      } else if (!finished && partial?.isFile() && partial.size === expected) await this.finalize(part, t.target, t);
      else return false;
      t.bytes = t.total = expected; return true;
    } catch { return false; }
  }
  async allocate(t) {
    if (t.target) { t.destinationDirectory = path.dirname(path.resolve(t.target)); return; }
    t.stage = '저장 파일 생성'; this.notify();
    t.destinationDirectory = path.resolve(t.destinationDirectory || this.directory);
    t.target = await reserveTarget(t.destinationDirectory, t.filename);
    await this.save();
  }
  async download(t, signal, fetchImpl = this.fetchImpl) {
    await this.allocate(t); signal.throwIfAborted();
    const part = t.target + '.part', expected = t.size || t.total || 0;
    const [finished, partial] = await Promise.all([statOrNull(t.target), statOrNull(part)]);
    if (finished) {
      // The target name was reserved for this task, so a finished file of the expected size is
      // this task's own result (an earlier attempt finalized it, then failed while cleaning up).
      const ours = finished.isFile() && (sameFile(finished, partial) || (expected > 0 && finished.size === expected && (!partial || partial.size === expected)));
      if (!ours) throw new Error('같은 이름의 완성 파일이 이미 있습니다. 덮어쓰지 않습니다.');
      t.bytes = t.total = finished.size;
      if (partial) await this.cleanupPart(t, part);
      return;
    }
    if (partial && expected > 0 && partial.size === expected) {
      // Every byte was already received; only the rename step is missing. No new request is needed.
      t.bytes = t.total = expected; t.stage = '받은 파일 마무리'; this.notify();
      await this.finalize(part, t.target, t); return;
    }
    let offset = (await fsp.stat(part).catch(e => { if (e.code === 'ENOENT') return { size: 0 }; throw e; })).size;
    if (!offset && (t.bytes > 0 || t.partialMissing)) throw new Error('기존 부분 파일을 찾지 못했습니다. 처음부터 다시 받지 않습니다.');
    t.bytes = offset;
    const transfer = new AbortController();
    const combined = AbortSignal.any([signal, transfer.signal]);
    let timer;
    const touch = () => { clearTimeout(timer); timer = setTimeout(() => transfer.abort(new Error('60초 동안 데이터가 수신되지 않았습니다. 재시도해 주세요.')), 60000); };
    touch();
    let response, finalizing = false, streaming = false;
    try {
      t.stage = offset ? '파일 서버 연결 · 이어받기' : '파일 서버 연결'; this.notify();
      const previousTotal = t.size || t.total || 0;
      const strongTag = /^"[^"\r\n]*"$/.test(t.etag || '') ? t.etag : '';
      const modified = t.lastModified && Number.isFinite(Date.parse(t.lastModified)) ? t.lastModified : '';
      const validator = strongTag || modified;
      response = await fetchImpl(t.directUrl, { headers: { 'Accept-Encoding': 'identity', ...(offset ? { Range: `bytes=${offset}-`, ...(validator ? { 'If-Range': validator } : {}) } : {}) }, signal: combined });
      // A complete .part can survive a crash between the last write and finalization.
      // 416 on a resume means the server has nothing after our offset: the file was already received in full.
      const reportedSize = Number(response.headers.get('content-range')?.match(/^bytes \*\/(\d+)$/)?.[1] || 0);
      const knownSize = t.size || t.total || 0;
      if (response.status === 416 && offset > 0 && (reportedSize ? reportedSize === offset : !knownSize || knownSize === offset)) {
        t.bytes = offset; t.total = offset;
        signal.throwIfAborted();
        finalizing = true; await this.finalize(part, t.target, t); return;
      }
      if (!response.ok || ![200,206].includes(response.status)) throw new Error(`파일 다운로드 오류 (${response.status}). 재시도하면 주소를 새로 발급합니다.`);
      if (/text\/html|application\/(?:json|xml)/i.test(response.headers.get('content-type') || '')) throw new Error('서버가 파일 대신 안내 페이지를 반환했습니다.');
      const encoding = response.headers.get('content-encoding');
      if (encoding && encoding.toLowerCase() !== 'identity') throw new Error('서버가 압축 전송을 반환해 저장 지점을 검증할 수 없습니다. 부분 파일은 보존했습니다.');
      let total = Number(response.headers.get('content-length')) || 0;
      const responseTag = response.headers.get('etag') || '';
      const responseModified = response.headers.get('last-modified') || '';
      if (response.status === 206) {
        const range = response.headers.get('content-range')?.match(/^bytes (\d+)-(\d+)\/(\d+)$/);
        if (!range || Number(range[1]) !== offset || Number(range[2]) < offset || Number(range[2]) >= Number(range[3]) || (total && total !== Number(range[2]) - offset + 1)) throw new Error('서버의 이어받기 범위가 올바르지 않습니다. 부분 파일은 보존했습니다.');
        total = Number(range[3]);
        if (offset && ((strongTag && responseTag && responseTag !== strongTag) || (!strongTag && modified && responseModified && responseModified !== modified) || (previousTotal && total !== previousTotal))) throw new Error('서버 파일의 검증 정보 또는 크기가 변경되어 이어받기를 중단했습니다. 부분 파일은 보존했습니다.');
        t.resumeFrom = offset;
      } else {
        if (offset) throw new Error('서버가 이어받기 요청을 허용하지 않거나 파일이 변경되었습니다. 부분 파일은 보존했으며 처음부터 다시 받지 않습니다.');
        offset = 0; t.bytes = 0; t.resumeFrom = 0;
      }
      if (t.size && total && t.size !== total) throw new Error('DLC 크기와 서버 파일 크기가 다릅니다. 다운로드를 중단했습니다.');
      t.total = total || t.size;
      t.etag = responseTag || (response.status === 206 ? t.etag || '' : '');
      t.lastModified = responseModified || (response.status === 206 ? t.lastModified || '' : '');
      t.state = 'downloading'; t.resumeAvailable = false; t.stage = t.resumeFrom ? '파일 데이터 이어받기' : '파일 데이터 수신'; this.notify();
      // Persist validators before data transfer so a crash does not lose resume metadata.
      await this.save(); signal.throwIfAborted();
      let last = Date.now(), lastBytes = t.bytes;
      const meter = new Transform({ transform: (chunk, enc, done) => {
        touch(); t.bytes += chunk.length;
        const now = Date.now();
        if (now - last >= 400) { t.speed = (t.bytes - lastBytes) * 1000 / (now - last); last = now; lastBytes = t.bytes; this.notify(false); }
        // Only a size the server itself announced is a hard limit; a DLC size can be slightly off.
        if (total && t.bytes > total) { done(new Error('예상 파일 크기를 초과했습니다.')); return; }
        done(null, chunk);
      } });
      streaming = true;
      await pipeline(Readable.fromWeb(response.body), meter, fs.createWriteStream(part, { flags: 'r+', start: offset }), { signal: combined });
      streaming = false;
      if (t.total && t.bytes < t.total) throw new Error('다운로드가 완료되기 전에 연결이 끊어졌습니다. 이어받기를 시도해 주세요.');
      if (!total) t.total = t.bytes;
      signal.throwIfAborted();
      finalizing = true; await this.finalize(part, t.target, t);
    } catch (error) {
      // A connection closed after the last byte is not a failed download: trust the bytes on disk.
      if (streaming && !finalizing && !signal.aborted && t.total) {
        const written = await statOrNull(part).catch(() => null);
        if (written?.size === t.total) {
          t.bytes = t.total;
          await this.finalize(part, t.target, t); return;
        }
      }
      if (transfer.signal.aborted && !signal.aborted) throw transfer.signal.reason;
      throw error;
    } finally { clearTimeout(timer); if (response?.body && !response.body.locked) await response.body.cancel().catch(() => {}); }
  }
  async finalize(part, target, t) {
    // Both paths fail on collision. exFAT/FAT volumes need an exclusive copy.
    try { await fsp.link(part, target); }
    catch (e) {
      const [linked, source] = e.code === 'EEXIST' ? await Promise.all([statOrNull(target), statOrNull(part)]) : [];
      if (e.code === 'EEXIST' && sameFile(linked, source)) { /* An earlier attempt already linked it. */ }
      else if (!['EPERM','ENOTSUP','EXDEV','EOPNOTSUPP','UNKNOWN'].includes(e.code)) throw e;
      else {
        try { await fsp.copyFile(part, target, fs.constants.COPYFILE_EXCL); }
        catch (copyError) {
          if (copyError.code !== 'EEXIST') await fsp.unlink(target).catch(() => {});
          throw copyError;
        }
      }
    }
    // The finished file now exists; a busy .part must not turn a complete download into a failure.
    if (t) await this.cleanupPart(t, part);
    else await fsp.unlink(part);
  }
  async cleanupPart(t, part) {
    if (await unlinkPatiently(part, this.unlinkAttempts)) { delete t.leftoverPart; return; }
    t.leftoverPart = part;
    t.resumeNote = '다운로드는 완료됐지만 다른 프로그램(백신 등)이 사용 중이라 .part 파일을 지우지 못했습니다. 나중에 자동으로 다시 정리합니다.';
    const retry = setTimeout(async () => {
      if (t.state === 'completed' && t.leftoverPart === part && await unlinkPatiently(part, 4)) { delete t.leftoverPart; t.resumeNote = ''; this.notify(); }
    }, 60000);
    retry.unref?.();
  }
  async shutdown() {
    this.stopping = true;
    this.pause(this.tasks.map(t => t.id));
    while (this.active.size) await new Promise(r => setTimeout(r, 30));
    await this.save();
  }
}
module.exports = { DownloadManager, safeName };
