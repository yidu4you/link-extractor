# GitHub 정책 및 라이선스 검토

검토일: 2026-11-30 (Asia/Seoul). 검토 기준 소스: `41ce4f7` 및 이 문서와 함께 반영하는 배포 고지 변경.

기능 변경 기록 (2026-12-01): Datanodes 지원은 별도 샌드박스 창에서 사용자가 사이트의 인증과 다운로드를 진행한 뒤 정상 발급된 주소를 앱에 연결하는 방식입니다. CAPTCHA 자동 풀이와 대기 시간 생략은 포함하지 않습니다. 아래 표의 자동 처리 중단 설명은 최초 검토 당시 Filekeeper 동작이며, 현재 호스트별 동작은 README.md와 USAGE_NOTICE.md에 설명합니다. 이 기록은 최초 검토 범위를 확대하는 법률 판단을 의미하지 않습니다.

## 결론과 범위

검토한 코드·공개 파일·빌드 절차에서 명백한 GitHub 정책 위반 요소를 확인하지 못했습니다. 이는 GitHub의 승인, 서비스 이용 허락, 법률 의견 또는 게시 유지 보장이 아닙니다. 특히 개별 다운로드 콘텐츠의 권리와 호스팅·키 서비스 약관은 별도입니다.

## 확인 사항

| 항목 | 확인 결과 |
| --- | --- |
| 저작권·접근 통제 | [GitHub AUP](https://docs.github.com/en/site-policy/acceptable-use-policies/github-acceptable-use-policies)는 권리 침해와 비인가 접근 등을 금지합니다. 이 앱은 링크 컨테이너와 정상 다운로드 흐름을 처리하며, CAPTCHA·로그인·파일 비밀번호가 필요한 경우 중단합니다. 구체적인 접근 통제 우회 여부의 법적 판단까지 보증하지 않습니다. |
| 공개 데이터 | 추적 파일 목록과 현재까지의 커밋 내용에서 테스트 게임명·샘플 실제 링크를 검색했고 일치 항목이 없었습니다. DLC·다운로드 파일·개인 진단 파일은 커밋 대상이 아닙니다. 이 검사는 모든 종류의 비밀 정보 부재를 증명하는 포괄적 보안 감사는 아닙니다. |
| Actions | 외부 콘텐츠의 대리 다운로드에 사용하지 않고 로컬 테스트·앱 빌드·배포에 사용합니다. [Actions 제품 약관](https://docs.github.com/en/site-policy/github-terms/github-terms-for-additional-products-and-features#actions) 및 사용량 제한을 계속 준수해야 합니다. |
| Releases | 앱 EXE·체크섬·고지 문서를 배포합니다. 약 127 MB의 EXE는 [개별 자산 2 GiB 미만 제한](https://docs.github.com/en/repositories/releasing-projects-on-github/about-releases#storage-and-bandwidth-quotas) 안에 있습니다. |
| 신고 가능성 | [DMCA 정책](https://docs.github.com/en/site-policy/content-removal-policies/dmca-takedown-policy)은 저작권·접근 통제 우회 주장을 별도로 다룹니다. 범용 도구나 MIT 라이선스라는 이유만으로 신고·삭제 가능성이 없어지지는 않습니다. |

## 라이선스 조치

- 자체 코드·에셋: 표준 MIT를 유지하고 저작권자와 앱 이름을 명시했습니다. 콘텐츠 권리를 허락하는 것으로 해석하지 않도록 USAGE_NOTICE.md를 분리했습니다.
- 런타임 npm 패키지 8개: 설치된 버전 및 원문 MIT 고지를 기록합니다. 패키지에 원문이 빠진 `@nodable/entities`는 해당 버전의 gitHead에서 원문을 보존했습니다.
- DLC 구현 참고: MIT인 dlc-decrypter의 원저작자 고지와 라이선스를 보존합니다. [상위 구현](https://github.com/Athe81/dlc-decoder)을 참고한 JavaScript 포트이며 해당 Rust 패키지 자체를 실행하지 않습니다.
- Electron·Chromium: Electron 원문과 LICENSES.chromium.html을 배포물에 보존합니다. 이 파일의 여러 제3자 라이선스는 앱의 MIT로 대체되지 않습니다.
- 휴대용 래퍼: NSIS 및 7-Zip 계열 구성 요소의 원문 고지와 소스 안내를 포함합니다. LGPL/CPL 등 개별 조건은 해당 구성 요소에 적용되며, 고지 파일을 추가하는 것만으로 모든 조건의 충족이 자동 인증되지는 않습니다.

THIRD_PARTY_NOTICES.txt, third-party-licenses/ 및 THIRD_PARTY_SOURCES.md에서 원문과 소스 경로를 확인할 수 있습니다. 빌드에서 라이선스 생성 및 패키지 포함 여부를 검사합니다. 의존성·배포 방식 변경 시 다시 검토해야 합니다.
