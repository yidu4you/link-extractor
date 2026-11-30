# Link Extractor / DLC Downloader

Windows용 DLC 복호화·직접 다운로드 주소 추출·동시 다운로드 앱입니다.

## 사용 방법

1. [Releases](https://github.com/yidu4you/link-extractor/releases)에서 최신 `DLC-Downloader-버전-x64.exe`를 내려받아 실행합니다. 설치가 필요 없는 휴대용 앱입니다.
2. **DLC 가져오기**에서 `.dlc` 파일을 선택합니다. 여러 파일도 가져올 수 있습니다.
3. 저장 폴더와 동시 다운로드 수(1~6)를 지정합니다.
4. 파일을 선택하고 **다운로드**를 누릅니다. 직접 주소만 필요하면 **주소 추출** 후 **내보내기**를 사용합니다.
5. **일시정지** 후 **다운로드**를 다시 누르면 부분 파일에서 이어받습니다. 실패 항목도 다시 선택해 재시도할 수 있습니다.

처리 흐름: DLC 복호화 → 파일별 호스팅 페이지 열기 → 쿠키 유지 → 페이지의 대기 시간 준수 → 다운로드 폼 제출 → 직접 파일 주소 → 스트리밍 다운로드.

## 지원 범위

- DLC: 여러 패키지의 파일명·크기·URL 읽기. 복호화 키 교환에 `service.jdownloader.org`를 사용합니다. DLC의 마지막 88자 키 영역만 해당 서비스에 전달하며, 본문 복호화는 로컬에서 수행합니다.
- 직접 주소 추출: **Filekeeper (`filekeeper.net`)**. 그 외 호스트는 미지원으로 표시합니다. 사이트별 어댑터를 추가해 확장할 수 있습니다.
- Filekeeper가 발급하는 HTTPS 파일 서버로 `*.filekeeper.net` 및 `*.fetchio.cc` CDN을 지원합니다.
- Filecrypt·Swiftuploads 폴더 URL 자체를 수집하는 기능은 포함하지 않습니다. 사이트에서 내려받은 DLC를 가져오세요.
- CAPTCHA·파일 비밀번호·로그인이 필요한 다운로드는 중단하고 원본 페이지 확인을 안내합니다. 브라우저 인증 세션 가져오기는 지원하지 않습니다.
- 다운로드 시 직접 주소를 새로 발급합니다. 내보낸 주소의 유효 시간이나 다른 IP에서의 사용은 호스팅 서버 정책에 따릅니다.
- Filekeeper 기준 기본 동시 다운로드는 6개이며 최대 6개로 제한합니다.
- 파일 단위 동시 다운로드입니다. 한 파일을 여러 연결로 분할하지 않습니다.
- `.part` 파일과 큐 상태를 보관하므로 앱을 다시 열어도 이어받을 수 있습니다. 서버가 Range를 무시하거나 파일이 변경되었다고 응답하면 처음부터 다시 받습니다.
- 기존 파일을 덮어쓰지 않고 `(2)` 등의 이름을 사용합니다. 저장 폴더 변경 전 이미 생성한 부분 파일은 원래 위치에서 이어받습니다.
- 파일 크기 검증은 제공하지만 원본 해시가 없어 암호학적 무결성 검증은 제공하지 않습니다.

큐와 직접 주소는 `%APPDATA%/dlc-downloader/queue.json`에 로컬로 저장됩니다. 휴대용 실행 파일도 설정은 이 위치를 사용합니다.

## 다운로드 실패 진단

실패한 행의 **실패 · 오류 보기**를 누르면 실패 단계와 상세 오류를 볼 수 있습니다. 대화상자의 **오류 복사**로 문구를 복사하거나, 목록 아래 **진단 정보 저장**으로 JSON을 저장하세요. 진단 파일에는 앱 버전, 호스트, 파일명, 실패 단계와 오류 코드가 담기며 원본/직접 URL과 쿠키는 포함하지 않습니다. 진단 파일을 자동 전송하지 않습니다.

- `ECONNRESET` / `ERR_CONNECTION_RESET`: 서버 또는 중간 네트워크에서 연결을 중단했습니다. 보안 프로그램·회사 네트워크 정책·서버 상태 등을 확인해야 합니다. 브라우저에서 열린다는 사실만으로 앱의 연결도 허용된다고 판단할 수 없습니다.
- `ENOTFOUND` / `EAI_AGAIN`: DNS 조회 실패입니다.
- `EACCES` / `EPERM`: 저장 폴더 또는 파일 접근 권한 문제입니다. 다운로드 시작 전에 선택한 저장 폴더의 생성·실제 쓰기·임시 파일 삭제가 가능한지 확인합니다.
- `ENOSPC` / `EDQUOT`: 디스크 공간 또는 할당량 부족입니다.
- 인증서 오류: PC 시간 및 사용하는 네트워크의 인증서 구성을 확인하세요. 앱은 인증서 검증을 끄지 않습니다.
- 파일 서버의 HTTP 오류 또는 파일 크기 불일치: 해당 행의 정확한 단계와 오류로 구분합니다.

0.0.1 갱신 빌드에는 실패 단계·원인 표시와 저장 폴더 쓰기 검사가 포함됩니다. 특정 PC의 네트워크 차단을 해제하거나 모든 다운로드 실패를 해결한 빌드는 아닙니다.

## 개발 / 빌드

권장 환경: Windows 10/11 x64, Node.js 22.12 이상, npm.

```powershell
npm ci
npm test
npm start
npm run smoke
npm run build
```

실행 파일은 `dist/`에 생성됩니다. 코드 서명을 적용하지 않은 개인용 빌드입니다.

## GitHub 자동 빌드 / 릴리즈

- `main` 커밋과 Pull Request: 테스트 및 Windows EXE 빌드 → Actions 실행 결과의 `DLC-Downloader-Windows-x64` 아티팩트에 보관합니다.
- `v`로 시작하는 태그 푸시: 테스트와 빌드가 모두 통과하면 GitHub Release에 EXE와 `SHA256SUMS.txt`를 첨부합니다.
- 수동 실행: Actions → **Windows build and release** → **Run workflow**에서 `publish_release`를 선택하면 릴리즈까지 발행합니다. 선택하지 않으면 빌드만 수행합니다.
- 태그와 `package.json` 버전이 일치해야 합니다. 수동 실행의 `release_tag`는 비우면 `v` + 현재 버전이 됩니다.
- 동일 버전을 다시 게시하려면 수동 실행에서 `publish_release`와 `replace_existing`을 함께 선택하세요. 기존 EXE·체크섬을 교체하고 태그도 빌드한 소스 커밋으로 갱신합니다. 기본값으로는 기존 릴리즈를 덮어쓰지 않습니다.

예시:

```powershell
npm version 0.0.2 --no-git-tag-version
git add package.json package-lock.json
git commit -m "Release 0.0.2"
git push origin main
git tag v0.0.2
git push origin v0.0.2
```

일반 커밋 메시지에 별도 옵션을 붙일 필요는 없습니다. 릴리즈가 필요할 때 태그를 푸시하거나 수동 실행 옵션을 사용하세요. 다운로드한 EXE는 Node.js 설치 없이 실행할 수 있습니다.

## 구조

- `lib/links.cjs`: DLC AES 복호화, XML 파싱, Filekeeper 세션 및 직접 주소 추출
- `lib/downloads.cjs`: 다운로드 슬롯, 진행률, 일시정지, Range 이어받기, 큐 저장
- `main.cjs`, `preload.cjs`: Electron IPC 및 OS 파일 선택/저장 대화상자
- `ui/`: 로컬 UI, 외부 스크립트 없음
- `test/`: 키 교환·쿠키 회귀 테스트, 로컬 HTTP 서버 기반 동시성·이어받기 검증

## 참고

DLC 처리 순서는 [dlc-decrypter 공개 구현](https://docs.rs/dlc-decrypter/latest/src/dlc_decrypter/lib.rs.html)을 참고했습니다. 호스팅 사이트가 페이지나 다운로드 절차를 변경하면 어댑터 수정이 필요합니다. 사용자 DLC 파일, 실제 파일 링크, 다운로드 파일은 소스 저장소에 포함하지 않습니다.
