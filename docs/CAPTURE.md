# 촬영 경험 개선 (capture-1.0.0, config-3.1.0)

상태: **구현 완료, 실측 검증 미완료**. 실제 이미지·실기기 반복 측정이
없어 아래 임계값은 초기 configuration이며, synthetic 테스트 통과를
실측 타당성으로 주장하지 않는다.

설계 원칙: 사용자가 알고리즘에 맞추는 것이 아니라 알고리즘이
사용자의 자연스러운 촬영 조건에 적응한다.

## 개선 전후 게이트 비교

| 항목 | 개선 전 (config-3.0.0) | 개선 후 (capture-1.0.0) |
|---|---|---|
| Roll | ±3° 초과 차단 | 권장 ±10°, 허용 ±20° (정규화 보정) |
| Yaw/Pitch | ±8° 초과 차단 | 권장 ±10°, 허용 ±20° (reliability 감쇠) |
| 얼굴 너비 비율 | 55~70% 밖 차단 | 권장 45~70%, 허용 35~80% |
| 그림자 차이 | 15 초과 차단 | 차단 없음, ROI reliability 감쇠 |
| 밝기 L* | 30~90 밖 차단 | 16 미만/95 초과만 차단 |
| 과노출 비율 | 0.2 초과 차단 | 0.45 초과만 차단 |
| 블러 비율 | 0.016 미만 차단 | 0.006 미만(심각)만 차단 |
| 가림 outlier | 0.52 초과 차단 | 0.75 초과(심각)만 차단 |
| 눈 감김 EAR | 0.1 미만 차단 | 0.07 미만만 차단 |
| 입 벌림 | 0.5 초과 차단 | 0.85 초과만 차단 |
| 얼굴 잘림 | 검사 없음 | 주요 영역 잘림 시 차단 (신규) |
| 최소 얼굴 해상도 | 검사 없음 | 분석 이미지 기준 120px 미만 차단 (신규) |
| 카운트다운 | 5초 자동 촬영 버튼 | 제거. 즉시 수동 촬영 + 선택적 자동 촬영 |
| 가이드 | 점선 타원 고정 | 얼굴형 타원 + dimming + 실시간 상태 피드백 |

Synthetic grid 비교 (roll 0~20 × yaw 0~20 × pitch 0~20 × 너비
35~80%, 400조합): 구 게이트 허용률 10% 미만, 새 게이트 100%
(`tests/capture.test.ts`). 실측 허용률이 아니다.

## Hard / Soft Gate

- `captureAllowed = hardGatePassed`. Hard gate는 얼굴 없음·2명 이상,
  얼굴 잘림, 자세 ±20° 초과, 얼굴 너비 35~80% 밖, 최소 해상도 미달,
  극단적 어둠/과노출, 심각한 블러/가림, 거의 감긴 눈, 크게 벌린 입만
  포함한다 (`server/src/shared/capture.ts` `evaluateCaptureGate`).
- 허용 범위 안의 차이는 `measurementReliability =
  f(pose, resolution, lighting, blur, occlusion)` 연속 지표와
  feature별 reliability 감쇠로 처리한다. 권장 영역은 안내일 뿐
  차단 조건이 아니다.
- 얼굴 너비 비율 분모는 실제 분석 대상 이미지 너비로 통일한다.
  가이드(360px 프레임)와 최종 분석(최대 900px) 모두 전체 프레임
  기준이며 crop이 없어 좌표계가 일치한다. preview는 미러링,
  분석 이미지는 미러 보정 후 같은 방향이다.

## 실시간 가이드 · 촬영

- 가이드 단계: 저해상도(360px) 프레임에서 얼굴 검출·위치·대략
  자세·노출만 평가 (`lightFrameConditions`). blur/occlusion/그림자는
  측정하지 않고 중립값을 넣어 가이드에서 차단하지 않으며, 실제
  촬영 프레임에서 최종 hard gate를 재검증한다.
- 상태 3종: searching("얼굴을 화면 안에 넣어주세요") /
  ready("좋아요, 바로 촬영하세요", 촬영 버튼 활성) /
  adjust(가장 중요한 안내 하나만). 정상 분석 가능 상태에서는
  세부 각도·거리 문구를 반복 표시하지 않는다.
- 안정화: 숫자 조건 EMA smoothing, ready 진입 즉시·해제는
  350ms grace 후(hysteresis), 상태 변경 시에만 re-render,
  추론 직렬화 + 최대 약 15fps.
- 수동 촬영이 기본. 카운트다운 없음, 버튼 입력 즉시 flash 피드백 후
  분석 시작. 가이드가 끝내 ready가 되지 않아도 8초 뒤 수동 촬영을
  허용해 사용자가 갇히지 않는다 (모델 로딩 실패 시 즉시 허용).
- 자동 촬영은 선택 옵션(기기 localStorage 저장). 유효 얼굴 1개 +
  hard gate 통과 + ready 400ms 안정 유지 시 촬영한다.
- 카메라 초기화와 모델 로딩 병렬화, 모델 인스턴스 재사용,
  종료 시 트랙·루프·타이머 정리. 모달에 촬영 준비 시간(카메라
  오픈→첫 ready)을 실측 표시한다.

## Pose / Scale 정규화

- Roll: 양안(홍채) 중심 similarity transform(이동·회전·스케일)으로
  정규화 좌표계에서 feature를 계산한다 (기존 유지). Roll 민감도는
  잔여분만 reliability에 반영한다.
- Scale: 랜드마크 상대 비율(양안 거리=1), ROI를 정규화 좌표계 고정
  간격으로 샘플링해 해상도 의존을 줄인다. 작은 얼굴은 피부 텍스처
  등 해상도 민감 feature의 reliability를 낮추고, 큰 얼굴은 근거리
  원근 왜곡 가능성을 기하 feature reliability에 반영한다. 크기
  정규화만으로 원근 왜곡이 제거된다고 가정하지 않는다.
- Yaw/Pitch: 2D 보정으로 정면을 복원하지 않는다. 자세에 민감한
  feature(대칭성·윤곽·하안면 비율)의 reliability를 낮추고, 심하게
  왜곡된 측정은 coverage 규칙으로 제외한다. 얼굴 형태를 생성·
  복원하지 않는다.

## Feature별 Adaptive Reliability

`FEATURE_CAPTURE_SENSITIVITY`에 feature별 민감도(roll/yaw/pitch/
smallFace/largeFace/blur)를 정의하고, smoothstep 감쇠
`1 - (1-floor)·u²(3-2u)`, `u = clip((|angle|-preferred)/
(maximum-preferred), 0, 1)`를 민감도 지수로 적용한다. 모든
feature에 동일 감쇠를 일괄 적용하지 않는다. 권장 영역 안에서는
factor가 1이라 정상 촬영의 reliability가 바뀌지 않는다.

예: yaw 15°에서 symmetryError factor ≈0.65, redness ≈0.86.
얼굴 너비 35%에서 skinTexture factor ≈0.39, cheekWidthRatio ≈0.77.

낮은 reliability는 외모 점수 감점이 아니다. 점수 산출에서 해당
feature 가중치만 줄고, 필수 coverage(컴포넌트/카테고리)가 부족할
때만 재촬영을 요청한다. overallQuality 재촬영 하한은 0.65→0.5로
낮춰 hard gate·coverage가 주 트리거가 되게 했다.

## 기준선 무결성 분리

촬영 가능 / 당일 점수 산출 가능 / 기준선 반영 가능을 분리한다.

- 기록 단위 `qualityOk`(overallQuality ≥0.75 + coverage)는 유지.
  저품질 측정이 고품질 대표 기록을 덮지 않는 기존 교체 정책 유지.
- feature 단위: reliability < 0.5인 feature 값은 기준선 통계
  (adaptive·anchor 공통 `statsFor`)에서 제외한다. reliability가
  저장되지 않은 레거시 행은 기존대로 포함한다.
- snapshot에 `captureConditions`, `captureConfigVersion`,
  `baselineEligibility`(기록 qualityOk + feature별 eligible/excluded)를
  기록한다. 서버는 제출된 촬영 조건으로 hard gate를 재검증한다
  (feature 진위 보장이 아니라 게이트 정합성 검증).
- 결과 카드에 기준선 제외 여부를 표시한다.

## UX 성능 목표 (개발 목표, 실측 아님)

- 모델 준비 후 얼굴 검출→촬영 가능 500ms 이내
- 정상 위치에서 세부 각도 조정 없이 촬영 가능
- 촬영 버튼 입력 후 즉시 시각 피드백 (flash)
- 모델 준비 후 촬영→결과 p95 2초 이내
- 일반 실내 환경에서 불필요한 재촬영 최소화

모델 최초 로딩 시간과 이후 촬영 시간은 분리 측정한다 (모달의
촬영 준비 시간, 결과 카드의 분석 latency). 실기기 p95는 미검증.

## 검증 절차 (Evaluation Harness)

개발자 평가 탭의 기존 실험 유형을 사용한다. 실험 측정에는
`captureConditions`(자세·너비·밝기·블러·가림 파생값)가 자동
기록되고 CSV export에 captureAllowed·measurementReliability 열이
포함된다. 실험 데이터는 일일 기록·기준선과 분리된다.

1. `pose_variation`: roll 0/±5/±10/±15/±20°,
   yaw·pitch 0/±10/±15/±20° 라벨(예: `yaw+15`)로 동일 상태 촬영.
2. `distance_variation`: 얼굴 너비 35/45/55/65/80% 라벨
   (예: `width-35`).
3. `lighting_variation`: 일반 실내 조명 변화.
4. `expression_variation`: 무표정/자연스러운 미소.
5. 화면 중앙에서 약간 벗어난 위치 촬영.

평가 지표: 촬영 허용률, 재촬영 요청 비율, 촬영 준비 시간,
촬영→결과 시간, feature별 측정 오차, feature coverage, 최종
점수 편차, 기준선 반영 가능 비율. 동일 얼굴 상태에서 허용 범위
내 조건만 바꿨을 때 점수가 과도하게 달라지지 않는지 확인하고,
동일 환경 반복 촬영 표준편차 3점 이하 목표를 유지한다.

## 미검증 항목

- 실제 이미지 반복 측정 (자세·거리 grid 실측 허용률·점수 편차)
- iPhone Safari 실기기 가이드 fps·촬영 준비 시간·p95 latency
- 임베드 화면 카메라 정책 차단 환경에서는 가이드 자체를 열 수
  없어 사진 경로만 동작 (기존 제약 유지)
- 임계값·민감도·감쇠 floor의 실측 기반 조정
- 플랫폼 DB 격리 계약 (공개 배포 BLOCKED 유지)

## 카메라/사진 게이트 분리 (capture-1.1.0, 2026-12-25)

- 카메라: roll ±35(보정 가능, 기울어짐 허용)·yaw/pitch ±25·얼굴 너비 28~85%.
  가이드 탐색/조정은 흰·회색 점선, 촬영 가능은 초록 실선 + 버튼 활성 +
  "좋아요! 지금 찍어도 돼요". smoothing EMA + hysteresis grace 250ms.
- 사진 가져오기: 검출 가능하면 최대한 분석한다. Roll ±45/Yaw ±35/Pitch ±30
  초기 후보를 landmark 안정성(oval 완결성·좌우 대칭·눈/입 비율 proxy)으로
  조정하고, 중앙·비율·표정·조명·안경·앞머리·메이크업·필터·종횡비는 강제하지
  않는다. Hard gate는 검출 실패·저해상도(얼굴 <56px 또는 비율 <6%)·심각
  가림/잘림(oval 35% 초과)·극단 측면·심각 흐림/노출·디코딩 실패만이다.
- 작은 얼굴은 확대 재검출하되 원본 얼굴 해상도를 conditions에 남겨 기준선
  엄격성을 유지한다. 다중 얼굴은 임의 평가하지 않고 사용자가 선택한다.
- 날짜 불명 사진(EXIF 없음/오늘이 아님)은 오늘 기록에 자동 반영하지 않고
  명시 저장만 받는다. 저품질 측정이 정상 기록을 덮는 것은 서버 교체
  정책(품질·coverage)이 막는다. 품질로 일괄 감점하지 않고 feature별
  reliability로만 반영하며, 누락 항목은 coverage cap으로 드러낸다.
- 합성 grid(768조건, 실사진 아님): 구 게이트 1.0% → 사진 게이트 42.2%.
  실사진 성공률은 미검증이다.

## 점수 문구·성별 (2026-12-25)

- 구간 97-100/93-96/85-92/75-84/65-74/50-64/0-49, 구간마다 공통+남/여
  풀로 성별별 15개 이상. measurementId+구간+성별 해시로 고정되어
  재조회·공유 카드에서 같고, Vision 구간 변경 시만 갱신된다. LLM 없음.
- 성별은 남성/여성 필수(기타·미설정·건너뛰기 없음). 첫 체크 전 bottom
  sheet 1회 선택, 기존 custom/unspecified는 다음 체크 전 1회 재선택,
  기록 보존, MY에서 변경 가능, 사진 추론 금지, 점수 가감점 없음.
  명시 선호가 성별 기본 카테고리보다 항상 우선한다.
