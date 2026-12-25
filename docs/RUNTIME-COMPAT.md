# 실행 환경 호환성 — 카메라·모델 로딩 (runtime-compat-1.0.0)

## 실측 증거 (사용자 iPhone 테스트, 2026-12-25)

- 카카오톡 인앱 브라우저: 카메라 접근 시 `NotAllowedError`.
- 카카오톡 인앱: 카메라 앱 촬영(capture 입력)은 가능.
- 카메라 앱 촬영 후에도 "얼굴 분석 모델을 가져오지 못했다" 오류.
- iPhone Chrome에서도 카메라·모델 문제 동일.
- Muse 웹에서 직접 실행했을 때만 카메라 권한 팝업 정상 표시.

## 실행 환경 감사 — 확인 가능한 것과 불가능한 것

앱 내부 JavaScript로 확인 가능한 항목은 개발자 평가 탭 "실행 환경
진단" 패널에 표시한다. 상위 호스트 정책은 앱 내부에서 직접 읽을 수
없으며, 아래처럼 구분한다.

| 항목 | 앱 내부 확인 | 비고 |
|---|---|---|
| Secure Context | 가능 (`isSecureContext`) | |
| top-level / iframe | 가능 (`window.self !== window.top`) | |
| MediaDevices 지원 | 가능 | |
| Permissions API / 권한 상태 | 가능(지원 브라우저) | 미지원 시 unknown, 거부로 해석 안 함 |
| Permissions-Policy camera | 가능(지원 브라우저) | `document.permissionsPolicy.allowsFeature("camera")` |
| WebAssembly / SIMD / WebGL | 가능(probe) | SIMD는 validate probe, WebGL은 context 생성 시도 |
| CSP 위반 | 이벤트로 관측 가능 | `securitypolicyviolation` → directive·차단 파일명 기록 |
| document origin | 표시하지 않음 | 내부 게이트웨이 URL 노출 방지. scheme·same-origin 여부만 의미 있음 |
| iframe sandbox / allow 속성 | **확인 불가(unknown)** | 상위 문서 접근 불가 |
| 상위 호스트 Permissions-Policy 원문 | **확인 불가(unknown)** | allowsFeature 결과로만 추정 |
| Content-Security-Policy 원문 | **확인 불가(unknown)** | 위반 이벤트로만 추정 |
| Worker 실행 가능 여부 | 해당 없음 | MediaPipe Face Mesh는 Worker를 쓰지 않음(코드 확인) |
| 모델 리소스 요청 경로 | 가능 | locateFile 요청 파일·단계·소요 시간 기록 |

Muse 편집/웹 환경에서 정상 작동한다는 사실은 공유 페이지에서도
정상 작동한다는 근거가 되지 않는다. 공유 페이지는 다른 호스트
정책(iframe 위임, CSP) 아래에서 실행될 수 있다.

## 카메라 NotAllowedError 원인 구분

가능성: OS 권한 거부 / 브라우저 사이트 권한 거부 / iframe 카메라
권한 위임 누락 / 상위 Permissions-Policy 차단 / WebView 권한 처리
제약 / 사용자 제스처 문제 / 기타 보안 정책.

- `permissionsPolicy.allowsFeature("camera") === false`이면 호스트
  정책 차단으로 분류한다. 이 경우 앱 코드로 우회할 수 없으며,
  카메라 앱 촬영·사진 선택·다른 브라우저로 열기가 대체 경로다.
- 권한 상태가 `granted`인데 `NotAllowedError`이면 OS 권한 또는
  호스트 정책 쪽으로 안내한다.
- Muse 플랫폼의 공식 카메라 위임 SDK/standalone 실행 방식은 이
  빌드 환경에서 확인할 수 없었다. 플랫폼이 위임하지 않으면 실시간
  카메라는 앱 내부 JavaScript만으로 해결할 수 없다.
- 상세 흐름은 docs/CAMERA.md 참조.

## 모델 로딩 — 단계 추적과 self-hosting

기존 구조는 모델 JS·WASM·데이터 전부를 외부 CDN(jsdelivr→unpkg)에서
가져왔다. 공유 페이지/인앱 브라우저에서 CDN이 CSP(`script-src`,
`connect-src`)나 네트워크 정책으로 차단되면 사진 입력과 무관하게
모델 초기화가 실패한다. 이것이 "카메라 앱으로 찍어도 모델 오류"의
가장 유력한 경로이며, 단계별 진단으로 확정할 수 있게 했다.

현재 공급 순서 (버전 `0.4.1633559619` 고정, JS·WASM·데이터 동일 버전):

1. **번들 자산 (same-origin)**: `@mediapipe/face_mesh` 패키지를 앱과
   함께 배포한다.
   - WASM binary(SIMD/비SIMD), packed assets `.data`, graph
     `.binarypb`는 same-origin 자산 파일로 배포되고 `locateFile`로
     매핑된다.
   - 플랫폼 빌드는 JS 번들을 1개만 허용해 로더 JS를 별도 자산
     파일로 배포할 수 없다(빌드 실패로 확인). 그래서 `face_mesh.js`
     런타임과 WASM/packed 로더 JS는 텍스트로 인라인해 blob URL
     스크립트로 제공한다. 패키지 `sideEffects: []` 선언 때문에 코드
     import는 tree-shaking으로 제거됨을 빌드에서 확인했다.
2. jsdelivr CDN fallback, 3. unpkg CDN fallback.

상태 머신: `UNINITIALIZED → LOADING_RUNTIME → LOADING_ASSETS →
INITIALIZING_BACKEND → READY`, 실패 시 `FAILED_NETWORK /
FAILED_POLICY / FAILED_RUNTIME / FAILED_TIMEOUT / UNSUPPORTED`.
단계: runtime-script / construct / wasm-loader / wasm-binary /
packed-assets / graph / backend-init / inference. `locateFile` 요청
파일명으로 단계를 추정하고, CSP 위반 이벤트가 관측되면 정책 차단으로
분류한다. HTTP status·Content-Type은 브라우저가 노출하지 않아
unknown으로 남긴다(PerformanceResourceTiming으로 소요 시간만 기록).

동시 초기화는 single-flight로 1회만 실행되고, 실패 후 재시도가
가능하다. 카메라 상태와 모델 상태는 독립적이다.

남은 플랫폼 의존성: blob 스크립트 실행(`script-src blob:`)과 WASM
컴파일(`wasm-unsafe-eval`)이 공유 페이지 CSP에서 허용되는지는 실기기
진단으로만 확정할 수 있다. 차단되면 진단 패널의 CSP 위반 항목에
directive가 기록되고, 그 경우 대체 모델(TF.js WebGL 등) 검토가
다음 단계다(Part 6 — 현재 모델이 실행 불가능하다고 확정되기 전에는
교체하지 않는다. 랜드마크 체계가 바뀌면 feature 의미·scoring
호환성 검증이 필요하다).

## 사진 입력 파이프라인 (카메라와 독립)

Live Camera / Native Capture(capture 입력) / Photo Library 모두
decode → 정규화(EXIF 방향, 긴 변 900px) → 추론 → feature extraction
→ Hybrid Scoring → Advisor로 연결된다. 사진 파일 분석은
getUserMedia 성공 여부나 video element에 의존하지 않는다.

- JPEG/PNG/WebP/GIF: 헤더 바이트로 형식 판별 후 decode.
- HEIC/HEIF: 브랜드 판별. 브라우저가 decode하면 그대로 분석하고
  (iOS Safari 계열은 가능한 경우가 많음), 실패하면 HEIC 전용 안내
  (JPG 내보내기·다른 사진)를 표시한다. 별도 변환 라이브러리는
  번들 크기·라이선스 검토 후 도입 여부 결정.
- 고해상도 사진은 정규화 단계에서 축소해 메모리 사용을 제한한다.

## 오류 복구 UX

포괄적인 "모델을 가져오지 못했어요" 대신 실패 종류별 안내를 표시한다:
네트워크(재분석), 정책 차단(다른 브라우저 안내), timeout(재분석),
미지원 브라우저(환경 안내), 추론 실패(재분석/다른 사진), 형식 미지원
(다른 사진). 촬영한 사진은 세션 메모리에 보관되어 "같은 사진으로
다시 분석"이 가능하며, 다시 촬영을 요구하지 않는다. 사진은 서버로
전송·저장되지 않는다.

## 진단 패널

개발자 평가 탭 "실행 환경 진단": Environment / Camera / Model /
Image Input 섹션, 시도 기록(공급 경로별 성공·실패·단계·종류), 리소스
목록, CSP 위반, WASM/SIMD/WebGL 상태, 초기화·추론 소요 시간.
진단 JSON 복사/다운로드 제공(사진·프레임·장치 식별 정보 제외).

## 검증 상태

자동화 테스트 126/126 (`bun test tests/`; 기존 105 + 모델/입력 21).
감사 브라우저(외부 네트워크 차단)에서는 번들 경로 초기화 여부를
프로브로 확인한다. 실기기 항목은 전부 **NOT_VERIFIED**이며, 아래
절차로 사용자가 확인해야 한다.

| 실행 환경 | 실시간 카메라 | 카메라 앱 촬영 | 사진 선택 | 모델 초기화 | 최종 결과 |
|---|---|---|---|---|---|
| Muse 웹 | NOT_VERIFIED | NOT_VERIFIED | NOT_VERIFIED | NOT_VERIFIED | NOT_VERIFIED |
| Muse 공유 페이지 | NOT_VERIFIED | NOT_VERIFIED | NOT_VERIFIED | NOT_VERIFIED | NOT_VERIFIED |
| iPhone Safari | NOT_VERIFIED | NOT_VERIFIED | NOT_VERIFIED | NOT_VERIFIED | NOT_VERIFIED |
| iPhone Chrome | NOT_VERIFIED | NOT_VERIFIED | NOT_VERIFIED | NOT_VERIFIED | NOT_VERIFIED |
| iOS 카카오톡 | NOT_VERIFIED | NOT_VERIFIED | NOT_VERIFIED | NOT_VERIFIED | NOT_VERIFIED |
| Android Chrome | NOT_VERIFIED | NOT_VERIFIED | NOT_VERIFIED | NOT_VERIFIED | NOT_VERIFIED |
| Android 카카오톡 | NOT_VERIFIED | NOT_VERIFIED | NOT_VERIFIED | NOT_VERIFIED | NOT_VERIFIED |

### 실기기 테스트 절차 (환경마다 반복)

1. 공유 링크를 해당 환경에서 연다.
2. "사진으로 check"로 얼굴 사진을 선택한다. 결과(점수 또는 재촬영
   사유)가 표시되는지 확인한다.
3. 실패하면 오류 카드의 제목·코드(kind·stage)를 캡처한다.
4. 개발자 평가 탭 → 실행 환경 진단 → "진단 JSON 복사"로 복사해
   개발자에게 전달한다. 특히 Model 섹션의 상태·단계·시도 기록·CSP
   위반 항목이 원인 확정에 필요하다.
5. "지금 외모 check"로 실시간 카메라를 시도한다. 팝업/촬영 화면/
   오류 안내 중 무엇이 뜨는지 확인한다.
6. 카메라가 막히면 안내의 "카메라 앱으로 촬영"으로 찍어 최종 결과
   표시까지 확인한다.

실제 모바일 공유 환경에서 사진 입력부터 최종 분석 결과까지 성공이
확인되기 전에는 이 문제를 해결 완료로 보지 않는다.
