const crypto = require('node:crypto');
// DLC container flow references MIT-licensed dlc-decrypter; see THIRD_PARTY_NOTICES.txt.
const { XMLParser, XMLValidator } = require('fast-xml-parser');

const UA = 'Mozilla/5.0 DLCDownloader/' + require('../package.json').version;
function webUrl(value) {
  const u = new URL(value);
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) throw new Error('지원하지 않는 URL입니다.');
  return u;
}
async function readText(response, max = 5 * 1024 * 1024) {
  let size = 0; const parts = [];
  if (!response.body) return '';
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > max) throw new Error('서버 응답이 너무 큽니다.');
    parts.push(Buffer.from(chunk));
  }
  return Buffer.concat(parts).toString('utf8');
}
function decryptRaw(data, key, iv) {
  const d = crypto.createDecipheriv('aes-128-cbc', key, iv);
  d.setAutoPadding(false);
  return Buffer.concat([d.update(data), d.final()]);
}
const unbase64 = text => Buffer.from(String(text || ''), 'base64').toString('utf8');
function parseDlcXml(xml) {
  if (/<!DOCTYPE|<!ENTITY/i.test(xml) || XMLValidator.validate(xml) !== true) throw new Error('올바른 DLC XML이 아닙니다.');
  const parsed = new XMLParser({ ignoreAttributes: false, parseTagValue: false, parseAttributeValue: false, processEntities: false }).parse(xml);
  const rawPackages = parsed.dlc?.content?.package;
  if (!rawPackages) throw new Error('DLC에 파일 패키지가 없습니다.');
  const packages = Array.isArray(rawPackages) ? rawPackages : [rawPackages];
  const files = [];
  for (const pkg of packages) {
    const entries = pkg.file ? (Array.isArray(pkg.file) ? pkg.file : [pkg.file]) : [];
    for (const entry of entries) {
      const url = unbase64(entry.url).trim();
      webUrl(url);
      const sizeText = unbase64(entry.size).trim();
      const size = /^\d+$/.test(sizeText) ? Number(sizeText) : 0;
      files.push({ url, filename: unbase64(entry.filename).trim() || decodeURIComponent(new URL(url).pathname.split('/').pop()) || 'download', size: Number.isSafeInteger(size) ? size : 0, package: unbase64(pkg['@_name']) });
      if (files.length > 10000) throw new Error('한 번에 최대 10,000개 파일을 가져올 수 있습니다.');
    }
  }
  if (!files.length) throw new Error('DLC에 다운로드 링크가 없습니다.');
  return files;
}
async function decryptDlc(text, { fetchImpl = fetch, signal } = {}) {
  const source = text.replace(/\s/g, '');
  if (source.length <= 88 || source.length > 16 * 1024 * 1024 || !/^[A-Za-z0-9+/=]+$/.test(source)) throw new Error('DLC 파일 형식 또는 크기를 확인해 주세요.');
  const endpoint = new URL('https://service.jdownloader.org/dlcrypt/service.php');
  endpoint.search = new URLSearchParams({ srcType: 'dlc', destType: 'pylo', data: source.slice(-88) }).toString();
  const response = await fetchImpl(endpoint, { signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30000)]) : AbortSignal.timeout(30000), headers: { 'User-Agent': UA } });
  if (!response.ok) throw new Error(`DLC 키 서비스 오류 (${response.status})`);
  const rc = (await readText(response, 65536)).match(/<rc>([^<]+)<\/rc>/)?.[1];
  if (!rc) throw new Error('DLC 키 서비스에서 복호화 키를 받지 못했습니다.');
  let xml;
  try {
    const key = decryptRaw(Buffer.from(rc, 'base64'), Buffer.from('cb99b5cbc24db398'), Buffer.from('9bc24cb995cb8db3'));
    const body = decryptRaw(Buffer.from(source.slice(0, -88), 'base64'), key, key).toString('ascii').replace(/\0/g, '').trim();
    xml = unbase64(body);
  } catch { throw new Error('DLC 복호화에 실패했습니다. 파일 또는 키 서비스 응답을 확인해 주세요.'); }
  return parseDlcXml(xml);
}
function hostType(value) {
  try {
    const host = webUrl(value).hostname.replace(/^www\./i, '').toLowerCase();
    return host === 'filekeeper.net' ? 'filekeeper' : host === 'fuckingfast.co' ? 'fuckingfast' : '';
  } catch { return ''; }
}
function supports(url) { return !!hostType(url); }
function sharedUrlToFile(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 8192 || /[\r\n]/.test(value.trim())) throw new Error('Filekeeper 또는 FuckingFast 파일 공유 URL 하나를 입력해 주세요.');
  let url;
  try {
    const text = value.trim();
    url = webUrl(/^(?:www\.)?(?:filekeeper\.net|fuckingfast\.co)\//i.test(text) ? `https://${text}` : text);
  } catch { throw new Error('올바른 Filekeeper 또는 FuckingFast URL을 입력해 주세요.'); }
  const host = hostType(url.href);
  if (!host || url.port) throw new Error('Filekeeper 또는 FuckingFast의 파일별 공유 URL을 입력해 주세요.');
  if (host === 'fuckingfast') {
    const match = url.pathname.match(/^\/([A-Za-z0-9]{12})\/?$/);
    if (!match) throw new Error('파일 코드가 있는 FuckingFast 원본 공유 URL이 필요합니다.');
    const hasFilename = url.hash.length > 1;
    let filename;
    try { filename = hasFilename ? decodeURIComponent(url.hash.slice(1)) : 'FuckingFast_' + match[1]; }
    catch { throw new Error('URL의 파일명 인코딩을 확인해 주세요.'); }
    url.protocol = 'https:'; url.hostname = 'fuckingfast.co'; url.hash = '';
    return { url: url.href, filename, size: 0, package: '', source: 'url', inferFilename: !hasFilename };
  }
  const match = url.pathname.match(/^\/([A-Za-z0-9]{12})(?:\/([^/]+))?\/?$/);
  if (!match || match[2] === 'folder') throw new Error('파일 코드가 있는 원본 공유 URL이 필요합니다. /download 또는 폴더 주소는 추가할 수 없습니다.');
  let filename;
  try { filename = match[2] ? decodeURIComponent(match[2]) : `Filekeeper_${match[1]}`; }
  catch { throw new Error('URL의 파일명 인코딩을 확인해 주세요.'); }
  url.protocol = 'https:'; url.hostname = 'filekeeper.net'; url.hash = '';
  return { url: url.href, filename, size: 0, package: '', source: 'url', inferFilename: !match[2] };
}
function filekeeperUrlToFile(value) {
  const file = sharedUrlToFile(value);
  if (hostType(file.url) !== 'filekeeper') throw new Error('filekeeper.net의 파일별 공유 URL을 입력해 주세요.');
  return file;
}
function fileIdentity(value) {
  try {
    const url = webUrl(value);
    const code = supports(url.href) && url.pathname.match(/^\/([A-Za-z0-9]{12})(?:\/|$)/)?.[1];
    if (code) return `${hostType(url.href)}:${code}`;
  } catch { /* Keep unrelated host URLs unchanged for existing DLC entries. */ }
  return value;
}
function htmlValue(text) { return text.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>'); }
async function resolveFilekeeper(url, { signal, fetchImpl = fetch, userAgent = UA, withContext = false, onStage = () => {}, wait = (ms, s) => require('node:timers/promises').setTimeout(ms, undefined, { signal: s }) } = {}) {
  if (hostType(url) !== 'filekeeper') throw new Error('Filekeeper 원본 공유 URL이 필요합니다.');
  const origin = webUrl(url).origin;
  const cookies = new Map();
  function rememberCookies(response, source) {
    const u = webUrl(source);
    for (const raw of response.headers.getSetCookie()) {
      const [pair, ...parts] = raw.split(';'), at = pair.indexOf('=');
      if (at <= 0) continue;
      const name = pair.slice(0, at).trim(), value = pair.slice(at + 1).trim(), attrs = {};
      for (const part of parts) { const i = part.indexOf('='); attrs[(i < 0 ? part : part.slice(0, i)).trim().toLowerCase()] = i < 0 ? true : part.slice(i + 1).trim(); }
      const domain = typeof attrs.domain === 'string' ? attrs.domain.replace(/^\./, '').toLowerCase() : u.hostname;
      if (domain !== u.hostname && !u.hostname.endsWith('.' + domain)) continue;
      if (domain !== 'filekeeper.net' && !domain.endsWith('.filekeeper.net') && domain !== 'fetchio.cc' && !domain.endsWith('.fetchio.cc')) continue;
      const defaultPath = u.pathname.slice(0, u.pathname.lastIndexOf('/')) || '/';
      const cookiePath = typeof attrs.path === 'string' && attrs.path.startsWith('/') ? attrs.path : defaultPath;
      const secure = !!attrs.secure;
      if (name.startsWith('__Secure-') && (!secure || u.protocol !== 'https:')) continue;
      if (name.startsWith('__Host-') && (!secure || attrs.domain || cookiePath !== '/' || u.protocol !== 'https:')) continue;
      const age = typeof attrs['max-age'] === 'string' && /^-?\d+$/.test(attrs['max-age']) ? Number(attrs['max-age']) : null;
      const expires = age !== null ? Date.now() + age * 1000 : typeof attrs.expires === 'string' ? Date.parse(attrs.expires) : Infinity;
      const key = name + '\n' + domain + '\n' + cookiePath;
      if (Number.isFinite(expires) && expires <= Date.now()) cookies.delete(key);
      else cookies.set(key, { name, value, domain, path: cookiePath, secure, hostOnly: !attrs.domain, expires });
    }
  }
  function cookieHeader(target) {
    const u = webUrl(target), now = Date.now();
    return [...cookies.values()].filter(c => (!c.secure || u.protocol === 'https:') && (!Number.isFinite(c.expires) || c.expires > now)
      && (u.hostname === c.domain || (!c.hostOnly && u.hostname.endsWith('.' + c.domain)))
      && (u.pathname === c.path || (u.pathname.startsWith(c.path) && (c.path.endsWith('/') || u.pathname[c.path.length] === '/'))))
      .sort((a,b) => b.path.length - a.path.length).map(c => c.name + '=' + c.value).join('; ');
  }
  async function request(target, options = {}) {
    if (webUrl(target).origin !== origin) throw new Error('예상하지 못한 다운로드 페이지입니다.');
    const response = await fetchImpl(target, { ...options, redirect: 'manual', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30000)]) : AbortSignal.timeout(30000), headers: { 'User-Agent': userAgent, ...(cookieHeader(target) ? { Cookie: cookieHeader(target) } : {}), ...options.headers } });
    rememberCookies(response, target);
    return response;
  }
  let pageUrl = url, page;
  onStage('파일 페이지 연결');
  for (let i = 0; i < 6; i++) {
    const r = await request(pageUrl);
    if (r.status >= 300 && r.status < 400 && r.headers.get('location')) {
      pageUrl = new URL(r.headers.get('location'), pageUrl).href;
      await r.body?.cancel(); continue;
    }
    page = await readText(r);
    if (!r.ok || /File Not Found/i.test(page)) throw new Error(`파일 페이지를 열지 못했습니다 (${r.status}).`);
    break;
  }
  if (!page) throw new Error('리다이렉트가 너무 많습니다.');
  onStage('파일 페이지 분석');
  const container = page.match(/<[^>]+\bid=["']download-countdown["'][^>]*>/i)?.[0];
  if (!container) throw new Error('다운로드 페이지 형식이 변경되었거나 로그인이 필요합니다.');
  const attr = name => htmlValue(container.match(new RegExp(`data-${name}=["']([^"']*)["']`, 'i'))?.[1] || '');
  if (attr('has-captcha') === 'true') throw new Error('CAPTCHA가 필요합니다. 원본 페이지에서 확인해 주세요.');
  if (attr('has-password') === 'true') throw new Error('비밀번호가 필요한 파일입니다.');
  if (!attr('code')) throw new Error('파일 코드를 찾을 수 없습니다.');
  const delay = Number(attr('countdown') || 5);
  if (!Number.isFinite(delay) || delay < 0 || delay > 300) throw new Error('서버 대기 시간을 확인해 주세요.');
  onStage(`다운로드 대기 (${delay}초)`);
  await wait(delay * 1000, signal);
  onStage('직접 다운로드 주소 발급');
  const r = await request(pageUrl, { method: 'POST', headers: { Referer: pageUrl, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ op: 'download2', id: attr('code'), rand: attr('rand'), referer: attr('referer'), method_free: attr('method') || 'Free download', down_direct: '1' }) });
  const location = r.headers.get('location');
  await r.body?.cancel();
  if (r.status === 408 || r.status === 429 || r.status >= 500) throw new Error(`직접 주소 발급 오류 (${r.status}).`);
  if (!(r.status >= 300 && r.status < 400) || !location) throw new Error('직접 주소를 받지 못했습니다. 원본 페이지를 확인해 주세요.');
  const direct = webUrl(new URL(location, pageUrl).href);
  const fileServers = ['filekeeper.net', 'fetchio.cc'];
  const supportedServer = fileServers.some(host => direct.hostname === host || direct.hostname.endsWith(`.${host}`));
  if (direct.protocol !== 'https:' || !supportedServer) throw new Error(`지원하지 않는 파일 서버 주소입니다 (${direct.origin}).`);
  if (!withContext) return direct.href;
  return { url: direct.href, fetchImpl: async (target, options = {}) => {
    for (let redirects = 0; redirects < 6; redirects++) {
      const server = webUrl(target);
      if (server.protocol !== 'https:' || !fileServers.some(host => server.hostname === host || server.hostname.endsWith('.' + host))) throw new Error('지원하지 않는 Filekeeper 파일 서버 주소입니다.');
      const headers = { 'User-Agent': userAgent, Referer: pageUrl, ...options.headers };
      const scopedCookies = cookieHeader(server.href);
      if (scopedCookies) headers.Cookie = scopedCookies;
      const response = await fetchImpl(server.href, { ...options, redirect: 'manual', headers });
      rememberCookies(response, server.href);
      if (response.status >= 300 && response.status < 400 && response.headers.get('location')) {
        await response.body?.cancel(); target = new URL(response.headers.get('location'), server).href;
      } else return response;
    }
    throw new Error('Filekeeper 파일 서버 리다이렉트가 너무 많습니다.');
  } };
}
module.exports = { decryptDlc, parseDlcXml, resolveFilekeeper, supports, hostType, webUrl, readText, sharedUrlToFile, filekeeperUrlToFile, fileIdentity };
