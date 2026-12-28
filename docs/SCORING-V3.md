# Neujoh Scoring V3 (neujoh-4.0.0)

이 문서는 과거 채점 계약의 기록이다. 현재 경로는 [PRODUCTION.md](PRODUCTION.md) 참조.

## 버전 명명

개편 brief의 후보명은 neujoh-3.0.0이었으나, 기존 Hybrid 엔진이 이미
`neujoh-3.0.0`을 사용 중이라 충돌을 피하기 위해 이번 개편은
**neujoh-4.0.0** (`feature-4.0.0`, `calib-experimental-4`,
`config-4.0.0`)으로 기록한다. 기존 기록은 재계산·덮어쓰기 없이
legacy로 보존되며, 기록 화면에서 알고리즘 버전과 측정 조건
(기본 분석 / 분위기 포함 / 구 알고리즘)을 구분해 표시한다.
기본 분석 점수와 Vision 포함 점수는 같은 조건의 점수처럼 섞어
평균내거나 추세 비교하지 않는다.

## 느좋력의 정의

현재 촬영된 얼굴과 스타일링이 얼마나 매력적이고 조화로우며 감각적인
인상을 전달하는가. 건강 상태, 평소 대비 컨디션, 수학적 대칭성,
피부의 완벽함, 표정의 자연스러움, 타인에게 호감을 얻을 확률과
구분한다. 점수는 사람의 가치나 객관적인 외모 등급이 아니다.

카테고리: H 얼굴 조화 25% · S 피부 표현 15% · F 헤어/프레이밍 20% ·
C 색감·스타일 조화 15% · V 전체 분위기 25%.
피부색 밝기, 화장 여부·특정 스타일, 고정된 얼굴형/피부색/성별 표현을
기준으로 삼지 않는다. 배경·고가 의류·필터·카메라 성능이 점수를
지배하지 않도록 Vision rubric 지침에 명시한다.

## 개인 컨디션 분리

Dual Baseline(adaptive 최근 14일 + anchor 초기 30일 창)은 평소 대비
변화 설명 전용이다. 개인 컨디션(평소=75)은 느좋력에 합산되지 않으며,
기준선 확보 여부 때문에 같은 사진의 느좋력이 달라지지 않는다.
첫날에도 기본 점수가 나온다. 구 Hybrid 점수는 Evaluation 비교용
`legacyScore`로만 계산한다.

## 표정 점수 제거

Feature registry, 최종 가중치, 기여도, 결과 UI, 추천, calibration에서
표정 채점을 제거했다. 표정 관련 랜드마크 proxy는 자세 정규화, 측정
신뢰도, ROI 왜곡 보정, 극단 표정의 측정 불가 판단에만 쓴다.
Vision rubric도 표정·미소를 매력 기준으로 사용하지 않는다.
기존 기록의 표정 feature는 legacy snapshot에 그대로 보존된다.
`expression_variation` 실험 유형은 채점이 아닌 조건 변화 실험으로 유지한다.

## 피부: 96점 문제의 원인과 수정

확인된 원인:

1. `skinUniformity`가 볼 ROI inlier의 MAD 기반이라 국소 붉은기·잡티가
   면적 50% 미만이면 거의 움직이지 않았다.
2. ROI 통계가 Lab 거리 18 초과 픽셀을 outlier로 제거해 붉은 영역이
   통계에서 삭제됐다.
3. 붉은기 feature는 개인 컨디션에만 있고 외형 점수 입력이 아니었다.
4. sigmoid mapping이 포화되어 분산 ≈2에서 96점이 나왔다.

수정 (`server/src/shared/skin.ts`, skin-presentation-1.0.0):

- 다중 영역 ROI: 이마, 양 볼, 코 주변, 턱. 눈·입술·눈썹·머리카락·
  수염·배경 후보를 가능한 범위에서 제외한다. 붉은 픽셀은 필터를
  통과시켜 삭제하지 않는다.
- local patch(0.055 정규화) 단위 분석.
  `rednessResidual = a*(x) − localSkinReferenceA*(x)` (이웃 patch
  중앙값들의 중앙값, 자기 patch 제외). 넓은 붉은 영역 내부는 이웃도
  붉어 잔차가 사라지므로 개인 피부 전체 중앙값 대비 편차(0.75배
  감쇠)와 max로 결합한다. 전역 톤 이동(화이트밸런스)은 상쇄된다.
- 측정값: 붉은기 면적 비율, 강도 p95, 평균 초과분, 영역별 분포,
  잡티 면적 비율, 잡티 patch 비율, 최대 연결 요소 비율.
- 잡티: 국소 색상 잔차(명도 가중 0.6) + 붉어지거나 어두워지는 방향.
  의학적 진단이 아니며 문구는 "관찰 가능한 붉은 영역/잡티/불균일"로
  제한한다.
- 하위점수 U/R/B/T/L 가중치 0.15/0.25/0.25/0.20/0.15, generalized
  mean p=0.5. 전역 균일도(U)와 종합 피부 점수(S)를 분리해 표시하며
  U를 임의로 낮추지 않는다. 측정 불가 항목은 100점 처리하지 않고,
  커버리지 부족 또는 R·B 동시 결측이면 S를 만들지 않는다.
- 한계: 블러셔·자연스러운 혈색·조명 색상·화이트밸런스를 완전히
  구분하지 못한다. reliability 상한(0.8)과 한계 문구로 다룬다.
  threshold·mapping은 초기 실험값이며 실제 사진 calibration은
  NOT_VERIFIED다.

## 기본 점수와 Vision 포함 점수

- 기본 분석(로컬): H_local(균형 30%·윤곽 35%·눈가 인상 35%,
  reliability 가중) + S_local만으로 재정규화한 점수. 헤어·착장·분위기를
  임의로 생성하지 않으며 "기본 분석 점수"로 명시한다.
- Vision: 카테고리별 3개 세부 기준을 0~4단계 rubric으로 평가하고
  `12 + 21·평균단계`로 결정론적 변환한다(2단계≈54, 3단계=75,
  4단계=96 — 포화 방지). 세부 기준 2개 미만 평가 가능하면
  unavailable(null)이며 0점이 아니다.
- 결합: H = 0.70·H_local + 0.30·H_vision,
  S = 0.80·S_local + 0.20·S_vision, F/C/V = Vision.
  로컬에서 확인된 국소 붉은기·잡티 요약을 프롬프트에 포함해 Vision이
  근거 없이 무시하지 못하게 한다.
- 최종: 가중 산술평균 `0.25H + 0.15S + 0.20F + 0.15C + 0.25V`,
  identity calibration. generalized mean(p=0.5)은 Evaluation
  ablation으로 비교한다. F/C/V 중 하나라도 unavailable이면 완전한
  Vision 포함 점수로 표시하지 않는다(partial).
- 점수 구간 문구는 brief 4.5를 따르되, 실측 분포를 강제하지 않는다.

## 비동기 Vision과 동의

- 촬영 전 동의 체크박스(기본 미선택, 선택은 기기에만 기억, 언제든
  변경·철회). 동의하지 않으면 이미지를 전송하지 않는다.
- 로컬 기본 결과는 저장·Vision 완료를 기다리지 않고 즉시 표시한다.
  동의 시 저장과 병렬로 Vision을 시작하며, 진행 중 문구
  "헤어·메이크업·전체 분위기를 추가로 분석하고 있어요"를 표시한다.
  완료 시 어떤 항목이 추가됐는지 설명하고 전체 점수로 전환한다.
- 상태 머신: LOCAL_ANALYZING, LOCAL_READY, VISION_PENDING,
  VISION_RUNNING, VISION_READY, VISION_PARTIAL, VISION_FAILED,
  VISION_SKIPPED, VISION_CANCELLED. measurementId 중복 요청 방지,
  이전 촬영의 늦은 결과 폐기, timeout 100초, 자동 재시도 1회
  (bounded), 실패 시 기본 점수 유지, 철회 시 서버
  `cancelVisionAnalysis`로 기록 적용 차단.
- 백그라운드 실행은 결과 화면을 보는 동안의 비동기 분석을 뜻한다.
  앱 전환·종료 후 JS 지속 실행을 가정하지 않으며 UI에 명시한다.
- 서버 canonical: 클라이언트 Vision 점수를 신뢰하지 않는다. 기록이
  있으면 snapshot feature로 로컬 H/S를 재계산해 결합하고, 이미
  완료된 measurementId는 재추론 없이 저장된 결과를 반환한다.
  Vision 완료는 기준선 revision을 올리지 않아 기준선이 중복
  갱신되지 않는다. 기록이 없으면(스타일링 세션·기존 기록 유지·
  저장 실패) 표시 전용으로만 결합한다.
- snapshot 기록: measurementId, algorithmVersion, featureSchemaVersion,
  calibrationVersion, rubricVersion, visionModelVersion, promptVersion,
  configHash, localScore, enhancedScore, categoryScores, skinSubScores,
  featureReliability, visionAnalysisStatus, baselineComparison.
- 성능 목표(로컬 p95 2초 등)는 목표일 뿐 측정된 값이 아니다.
  실기기 latency는 NOT_VERIFIED다.

## Muse 호스트 권한·공유 환경

확인된 사실(사용자 실측): Muse 웹에서는 카메라 권한 팝업과 모델
로딩이 정상. 카카오톡 인앱에서는 NotAllowedError/permission=denied.
Muse 공유 페이지 기기 권한 메뉴에서 카메라·마이크·위치·공간 추적이
차단됨으로 표시되고 권한 재설정 메뉴가 존재한다. 사진 입력에서도
`policy · graph · Load failed`가 발생했다.

앱 코드에서 확인 가능한 것: Permissions-Policy camera 허용 여부
(`document.permissionsPolicy`), secure context, iframe 여부, CSP 위반
이벤트의 directive. 확인 불가능한 것: iframe sandbox/allow 속성,
상위 호스트 CSP, 공간별 기기 권한 정책의 선언 방법. 공식 SDK 권한
요청 API는 확인되지 않았으므로 추정 구현하지 않는다.

대응:

- 정책 차단으로 분류되면 Muse 기기 권한 메뉴 확인·재설정을 "한 번
  시도해볼 수 있는" 조치로 안내하되, 호스트 정책상 허용되지 않으면
  재설정해도 열리지 않음을 함께 명시하고 반복 재시도를 유도하지
  않는다. 재설정의 유효성은 NOT_VERIFIED다.
- 실시간 카메라가 불가능해도 카메라 앱 촬영·사진 선택으로 분석이
  완료되는 경로를 유지한다.
- 모델 실패 분류는 관련 CSP directive(script-src/connect-src/
  worker-src/default-src 등)가 관측될 때만 policy로 본다.
  "Load failed" 문자열만으로 정책 차단을 단정하지 않는다.
  모델 리소스는 기존대로 앱 번들 self-hosting + CDN fallback이다.
- 사진 입력 후에도 모델이 정책으로 차단되면 해당 공유 환경을
  지원하지 못함을 안내하고 진단 JSON 전달을 요청한다.
- 모바일 오류 UI: 탭 고정 해제(≤640px), 오류 카드 누적 방지
  (사진 입력 성공 시 카메라 오류 제거), 기술 코드는 펼쳐보기,
  같은 사진 재시도 유지.

실기기 검증 상태: Muse 웹 정상(사용자 확인). Muse 공유 페이지,
카카오톡 인앱, iPhone Chrome/Safari, Android 전 조합은
NOT_VERIFIED다. 공유 링크가 최신 버전을 가리키는지는 플랫폼
동작이라 앱 코드로 보장할 수 없다.

## 검증 상태

- 자동화 테스트: 기존 126개 regression + 신규 피부/Vision/상태 머신/
  모델 분류 테스트. synthetic 데이터 기반이며 실제 사진·Vision 품질
  검증이 아니다.
- NOT_VERIFIED: 실제 사진 피부 calibration(블러셔 혼동, 피부색·조명
  강건성), Vision rubric 품질·반복 안정성·포화 여부, 선호도 일치,
  로컬/Vision latency, 전 실기기 환경 조합, 호스트 권한 재설정 유효성.
- 공개 배포 차단 상태(플랫폼 DB 격리 미확인, owner-only fail-closed)는
  기존대로 유지한다.
