# 카메라 접근 — 원인 분석과 호환성 (camera-1.0.0)

## 확인된 원인

"권한이 켜져 있는데 카메라가 안 열리고 팝업도 안 뜬다"의 주원인은
앱 코드가 아니라 **호스트 임베드 정책**이다.

- 외모체크는 Muse 셸의 iframe 안에서 실행된다. 상위 호스트가
  Permissions-Policy / iframe `allow` 속성으로 `camera`를 위임하지
  않으면, 브라우저 사이트 권한이 허용 상태여도 `getUserMedia`는
  권한 팝업 없이 `NotAllowedError`로 실패한다. 앱 코드로 우회할 수
  없다.
- 권한이 이미 허용된 상태에서 팝업이 뜨지 않는 것 자체는 정상이다.
  성공 기준은 팝업 표시가 아니라 MediaStream 확보 + preview 재생이다.
- 카카오톡 인앱 브라우저(WebView)는 환경에 따라 `getUserMedia`를
  지원하지 않거나 권한 팝업을 띄우지 않는다. 역시 앱 코드로 강제할
  수 없다.
- iOS Chrome/Safari는 사용자 제스처 없는 `getUserMedia`에서 팝업을
  띄우지 않는다. 버튼 클릭 핸들러 안에서 즉시 호출해야 한다.

## 구현된 흐름

- 버튼 클릭 → 즉시 `getUserMedia` 호출 (API 요청·모델 로딩을 기다리지
  않음, 모델 preload는 병렬). Permissions API 조회는 진단용 병렬
  실행이며 호출을 차단하지 않는다.
- 전면 카메라 우선, `ideal` 해상도 제약 → 단계 완화 재시도
  (`facingMode:user 1080` → `facingMode:user` → `video:true`).
  `OverconstrainedError`/`NotReadableError`/`AbortError`는 완화 재시도,
  권한·장치 없음은 즉시 분류.
- 상태 머신: IDLE / REQUESTING_CAMERA / CAMERA_READY / MODEL_LOADING /
  CAPTURE_READY / CAPTURING / ANALYZING / PERMISSION_DENIED /
  CAMERA_UNAVAILABLE / HOST_POLICY_BLOCKED / UNSUPPORTED_BROWSER /
  ERROR. 스트림 확보와 모델 준비를 분리 관리한다.
- 중복 요청 방지, generation 카운터로 늦게 도착한 스트림 즉시 정리,
  8초 경과 시 팝업 안내, 60초 상한으로 무한 대기 차단.
- 오류 분류는 오류 이름 + 실행 환경(정책 허용 여부, iframe, 카카오톡
  인앱, 권한 상태)을 함께 본다. 정책 차단 시 권한 재설정 안내 대신
  우회 경로(카메라 앱 촬영 `capture="user"`, 사진 선택, 카카오톡
  메뉴에서 다른 브라우저로 열기)를 제시한다. 서비스 링크 복사는
  셸이 공유를 소유하는 플랫폼 규칙상 제공하지 않는다.
- 개발자 평가 탭에 카메라 진단 패널: 브라우저/OS, secure context,
  iframe 여부, mediaDevices/Permissions API 지원, 정책 허용 여부,
  권한 상태, 요청 시각, 스트림 확보, 비디오 상태, 오류 name/message,
  모델 상태, 초기화 소요 시간. 사진·프레임·장치 식별 정보는 저장하지
  않는다 (localStorage에 마지막 진단 1건만).

## 브라우저 호환성 검증 상태

이 빌드 환경에서는 실기기 검증이 불가능하다. 아래는 전부 **미검증**
이며, 자동화 테스트는 오류 분류 로직의 synthetic 검증일 뿐이다.

| 환경 | 상태 | 비고 |
|---|---|---|
| iOS Safari | 미검증 | 최상위 페이지에서 클릭 시 팝업 예상 |
| iOS Chrome | 미검증 | 동일 (WebKit) |
| Android Chrome | 미검증 | |
| Desktop Chrome | 미검증 | 임베드 정책 차단 시 우회 경로 안내 |
| iOS 카카오톡 인앱 | 미검증 | 외부 브라우저 안내 + capture 입력 |
| Android 카카오톡 인앱 | 미검증 | 동일 |
| Muse 임베드 | 정책 차단 확인됨(이전 실측) | 카메라 앱 촬영·사진 선택이 대체 경로 |

실기기에서 확인할 것: 최초 권한 요청, 이미 허용된 상태, 권한 거부 후
재시도, 재진입, 반복 촬영, 페이지 이동 후 재실행. 실패 시 개발자
평가 탭의 진단 정보를 복사해 공유하면 원인 구분이 가능하다.
