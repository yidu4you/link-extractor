const fs = require('node:fs/promises');
const { sharedUrlToFile, fileIdentity, supports } = require('./links.cjs');
const MAX_BYTES = 16 * 1024 * 1024;
const MAX_URLS = 10000;
function decodeUrlText(buffer) {
  if (buffer.length > MAX_BYTES) throw new Error('TXT 파일의 합계 크기는 16 MB 이하여야 합니다.');
  let encoding = 'utf-8';
  if (buffer[0] === 0xff && buffer[1] === 0xfe) encoding = 'utf-16le';
  else if (buffer[0] === 0xfe && buffer[1] === 0xff) encoding = 'utf-16be';
  try {
    const text = new TextDecoder(encoding, { fatal: true }).decode(buffer);
    if (text.includes('\u0000')) throw new Error('Binary data');
    return text;
  } catch { throw new Error('TXT 파일을 UTF-8 또는 BOM이 있는 UTF-16 텍스트로 저장해 주세요.'); }
}
function parseUrlList(text) {
  if (typeof text !== 'string') throw new Error('URL 목록 텍스트가 필요합니다.');
  if (Buffer.byteLength(text, 'utf8') > MAX_BYTES) throw new Error('TXT 파일의 합계 크기는 16 MB 이하여야 합니다.');
  const files = [], seen = new Set();
  let found = 0, invalid = 0, unsupported = 0, duplicates = 0;
  // A new scheme also starts a new URL when there is no whitespace between links.
  const pattern = /https?:\/\/(?:(?!https?:\/\/)[^\s<>"'\x60])*/gi;
  for (const match of text.matchAll(pattern)) {
    if (++found > MAX_URLS) throw new Error('TXT에서 한 번에 최대 10,000개 URL을 가져올 수 있습니다.');
    const url = match[0].replace(/[),;\]}.]+$/g, '');
    if (url.length > 8192) { invalid++; continue; }
    try {
      // Validate before classifying unsupported hosts, including credentials and ports.
      const parsed = new URL(url);
      if (!parsed.hostname || parsed.username || parsed.password || parsed.port) { invalid++; continue; }
      if (!supports(url)) { unsupported++; continue; }
      const file = sharedUrlToFile(url), identity = fileIdentity(file.url);
      if (seen.has(identity)) { duplicates++; continue; }
      seen.add(identity); files.push(file);
    } catch { invalid++; }
  }
  return { files, found, invalid, unsupported, duplicates };
}
async function readUrlListFiles(paths) {
  const chunks = []; let total = 0;
  for (const file of paths) {
    const stat = await fs.stat(file);
    if (!stat.isFile()) throw new Error('TXT 파일을 선택해 주세요.');
    if (total + stat.size > MAX_BYTES) throw new Error('TXT 파일의 합계 크기는 16 MB 이하여야 합니다.');
    const buffer = await fs.readFile(file); total += buffer.length;
    if (total > MAX_BYTES) throw new Error('TXT 파일의 합계 크기는 16 MB 이하여야 합니다.');
    chunks.push(decodeUrlText(buffer));
  }
  return parseUrlList(chunks.join('\n'));
}
module.exports = { parseUrlList, readUrlListFiles, decodeUrlText };
