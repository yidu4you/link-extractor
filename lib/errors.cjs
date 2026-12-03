function describeError(error) {
  const chain = []; const seen = new Set();
  for (let e = error; e && !seen.has(e) && chain.length < 5; e = e.cause) {
    seen.add(e);
    if (e.code) chain.push(String(e.code));
    if (e.message) chain.push(String(e.message));
    if (Array.isArray(e.errors)) for (const child of e.errors) {
      if (child.code) chain.push(String(child.code));
      if (child.message) chain.push(String(child.message));
    }
  }
  const details = [...new Set(chain)].join(' · ') || String(error);
  if (/\bEACCES\b|\bEPERM\b/.test(details)) return `저장 폴더 또는 파일에 접근할 권한이 없습니다. 쓰기 가능한 저장 폴더를 선택해 주세요. (${details})`;
  if (/\bENOSPC\b|\bEDQUOT\b/.test(details)) return `저장 장치의 공간 또는 할당량이 부족합니다. (${details})`;
  if (/\bENOENT\b|\bENOTDIR\b/.test(details)) return `저장 경로를 찾을 수 없거나 폴더가 아닙니다. 저장 장치와 폴더를 확인해 주세요. (${details})`;
  if (/\bEEXIST\b/.test(details)) return `저장 경로에 같은 이름의 파일이 이미 있습니다. 기존 파일을 확인해 주세요. (${details})`;
  if (/ECONNRESET|UND_ERR_SOCKET|ERR_CONNECTION_RESET|ERR_CONNECTION_CLOSED|ERR_EMPTY_RESPONSE|ERR_CONTENT_LENGTH_MISMATCH|ERR_INCOMPLETE_CHUNKED_ENCODING/.test(details)) return `서버 연결이 중단되었습니다. 저장된 부분 파일은 유지되며 재시도할 수 있습니다. (${details})`;
  if (/ENOTFOUND|EAI_AGAIN|ERR_NAME_NOT_RESOLVED/.test(details)) return `서버 주소를 찾지 못했습니다. DNS 또는 네트워크 연결을 확인해 주세요. (${details})`;
  if (/CERT_|CERTIFICATE|ERR_CERT|SELF_SIGNED|UNABLE_TO_VERIFY/.test(details)) return `서버 인증서를 검증하지 못했습니다. PC 시간 또는 회사 네트워크의 인증서 설정을 확인해 주세요. (${details})`;
  if (/ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|TimeoutError|timed out/i.test(details)) return `서버 연결 시간이 초과되었습니다. (${details})`;
  return details;
}
function isRetryable(error) {
  const details = describeError(error);
  if (/EACCES|EPERM|ENOSPC|EDQUOT|ENOENT|ENOTDIR|EEXIST|CERT_|CERTIFICATE|ERR_CERT|SELF_SIGNED|UNABLE_TO_VERIFY|CAPTCHA|비밀번호|로그인|검증 정보|범위가 올바르지|크기가 다릅니다|크기를 초과|부분 파일은 보존/i.test(details)) return false;
  return /ECONNRESET|ECONNREFUSED|ECONNABORTED|EPIPE|ENETUNREACH|EHOSTUNREACH|ENOTFOUND|EAI_AGAIN|ERR_CONTENT_LENGTH_MISMATCH|ERR_INCOMPLETE_CHUNKED_ENCODING|ERR_CONNECTION|ERR_NETWORK|ERR_NAME_NOT_RESOLVED|UND_ERR_(?:CONNECT_TIMEOUT|HEADERS_TIMEOUT|BODY_TIMEOUT|SOCKET)|ETIMEDOUT|TimeoutError|timed out|fetch failed|연결이 끊어졌습니다|데이터가 수신되지|(?:오류|열지 못했습니다) \((?:408|429|5\d\d)\)/i.test(details);
}
module.exports = { describeError, isRetryable };
