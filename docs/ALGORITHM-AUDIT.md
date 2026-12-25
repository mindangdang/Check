# 외모체크 알고리즘 감사 및 개선 기록 (neujoh-1.0.0 → 2.0.0)

실측 검증 결과와 임시 heuristic parameter를 구분한다. 이 문서의 수치 중
반복 촬영 실측으로 검증된 것은 없다. Synthetic feature test 통과는
이미지 기반 측정 타당성 검증이 아니다.

## Phase 0. 기존 구현(1.0.0) 결함

| # | 결함 | 영향 |
|---|---|---|
| 1 | 기준선 5일째 `0.6A+0.4C`로 급전환 | 점수 불연속, 신뢰 저하 |
| 2 | 카테고리 일부 누락 시 남은 카테고리로 C 재규격화 | 측정 불가 상태가 정상 점수처럼 표시 |
| 3 | eyeOpenness가 eyeOpenness/eyeOpennessF 두 키로 중복 반영 | 총 유효 가중치 미통제 |
| 4 | 서버가 클라이언트 계산 점수를 범위 검사만 하고 저장 | 위조·버그 점수가 authoritative |
| 5 | feature별 reliability 없음 (카테고리 공통 confidence) | 그림자 진 볼과 깨끗한 기하 feature 동일 취급 |
| 6 | ROI 평균·표준편차 사용, 과노출 픽셀 포함 | 반사광·머리카락에 취약 |
| 7 | dateKey 달력 유효성·미래 날짜·feature 범위·버전 검증 없음 | 오염 데이터가 기준선에 유입 |
| 8 | 같은 날 저품질 재측정이 고품질 기록 무조건 덮어씀 | 기준선 오염 |
| 9 | JSON 파싱 실패를 조용히 기본값으로 변환 | 손상 기록이 정상처럼 취급 |
| 10 | listChecks limit 400 전량 전송, pagination 없음 | 장기 기록 병목 |
| 11 | 재현 재료(기준선 snapshot, reliability, 버전) 미저장 | 점수 재현 불가 |
| 12 | 장기(anchor) 기준선 없음, 14일 창으로 장기 악화에 적응 | "갑자기 늙어 보임" 감지 불가 |
| 13 | 모델 로딩 timeout 없음, 동시 detect 경합 가능 | 무한 대기/콜백 유실 |
| 14 | confidence가 capture/landmark/lighting/baseline 혼합 단일값 | 개념 혼동, 초기 사용자에게 불리 |

확인된 정상 사항: sRGB linearization 포함 CIELAB 변환은 정확했다
(회색 128 → L*≈53.6, 테스트로 고정). 양안 중심 similarity transform,
MAD 기반 sigma, sigmoid 매핑, 결정론은 유지했다.

## Feature 정의 (2.0.0)

정규화 좌표계: 양안 중심 원점, 양안 거리=1, 눈높이 수평.
2D similarity transform은 원근 왜곡·3D 자세를 제거하지 못하므로
자세 민감 feature는 reliability를 낮춘다. MediaPipe 상대 깊이(z)는
사용하지 않는다.

| feature | 정의 | 단위/범위 | 방향 | 교란변수 | 실패 조건 |
|---|---|---|---|---|---|
| cheekWidthRatio | 볼 랜드마크(234,454) 거리 / 이마-턱 거리 | 무차원 0.4–1.2 | 작을수록 + | yaw, 촬영 거리(원근), 얼굴형(개인 기준선으로 상쇄) | 범위 밖, pose 불량 |
| lowerFaceWidth | 턱 랜드마크(172,397) 정규화 거리 | 무차원 0.6–2.6 | 작을수록 + | yaw/pitch, 표정 | 동일 |
| jawSharpness | 턱선 13점 gradient/(평균L*+15) 평균 | 0–1.5 | 클수록 + | 조명 방향, 배경 대비, 수염, 블러 | 블러/노출 |
| eyeOpenness | 양안 EAR 평균 | 0.05–0.55 | 클수록 + | 웃음, 눈 크기(선천), 졸림 | 눈 감김 gate |
| redness | 볼 ROI median a* − 이마 median a* | CIELAB −25–40 | 작을수록 + | 조명 색온도, 화장, 피부색(상대값으로 완화) | ROI 오염 |
| skinUniformity | −(0.55·dispL+0.9·dispA+0.9·dispB), disp=1.4826·MAD | −40–0 | 클수록 + | 그림자, 반사광, 화장 | ROI 오염 |
| glossDeviation | 광택(p95L−medianL)의 적정구간[6,22] 이탈량 | L* 0–60 | 작을수록 + | 조명, 유분(직접 측정 아님) | 과노출 |
| underEyeDiff | 같은 쪽 (볼 medianL − 눈밑 medianL) 양쪽 평균 | L* −20–45 | 작을수록 + | 조명 기울기(같은 쪽 비교로 완화), 안경 그림자 | ROI 오염 |
| eyeContour | 눈밑 경계 gradient 정규화 평균 | 0–1.5 | 작을수록 + | 조명, 블러 | 블러 |

Visual 지표 normalization: 전부 bounded monotonic mapping
(로지스틱 CDF 근사 × p^0.45), expression은 optimal-range penalty 기반.
인구 ECDF가 아니며 calibration 상태는 experimental이다.
facialBalance(좌우 반사 오차)는 yaw에 민감해 reliability를 pose²로
낮춘다. 특정 얼굴형·이목구비 크기를 우월 기준으로 삼는 항은 없다.

중복: eyeOpenness는 붓기(0.2)·피로(0.35) 양쪽 소속이나 C 내 총 유효
가중치를 0.15로 상한 조정한다. skinUniformity는 A와 C 양쪽에 쓰이나
A는 절대 인상, C는 개인 대비 변화로 역할이 다르다.

## 개선된 수학 정의

- 기준선: adaptive = 오늘 제외 최근 14일 유효 기록(품질 통과, 손상·
  미지원 스키마 제외, 하루 1개), 같은 시간대 5일 이상이면 분리,
  아니면 통합 + reliability ×0.92. anchor = 첫 유효 기록일부터 30일
  창에서 10일 이상 확보 시 형성, 이후 자동 갱신 없음(명시적
  resetAnchor 또는 anchor 창 기록 삭제 시 무효화).
- `mu=median`, `sigma=max(1.4826·MAD, noiseFloor)`,
  `z=clip(direction·(x−mu)/sigma, −3, 3)`,
  anchor 있으면 `z=0.7·z_adaptive+0.3·z_anchor` (검증 전 초기값).
- noiseFloor는 반복 촬영 실측이 아닌 초기 heuristic이다.
- 카테고리: `S_k=Σ(w_i·r_i·f(z_i))/Σ(w_i·r_i)`,
  `f(z)=100·sigmoid(0.8z+ln3)`, coverage(유효 기본 가중치 비율)
  <0.6이면 unavailable, 하나라도 unavailable이면 C=null → provisional.
- 전환: `t=clip((effectiveDays−4)/10,0,1)`, `b=smoothstep(t)·quality`,
  `alpha=0.4·b`, `R=(1−alpha)A+alpha·C`,
  `Bonus=3·b·h(A)·h(C)`, `h(x)=clip((x−85)/15,0,1)`.
- 품질 개념 분리: capture/pose/lighting/featureCoverage/
  baselineReliability/overallQuality. overall은 통계적 신뢰구간이나
  정확도 확률이 아니다. 품질로 점수를 직접 차감하지 않는다.
- 점수 분포 목표(중앙값 70–75, 90+ 5–10%, 97+ ~1%)는 미검증 목표다.

## 백엔드 무결성

- 접근 제어: viewer 컨텍스트가 있으면 owner만 허용. viewer 없는 호출은
  플랫폼 계약상 소유자 위임으로 취급. 그 외 플랫폼 격리는 미확인이며
  보장한다고 주장하지 않는다. 공개 배포 전 플랫폼 격리 계약 확인 필요.
- 서버 canonical 재계산: 공유 모듈(server/src/shared/scoring.ts)을
  클라이언트 미리보기와 서버 저장이 함께 사용. 서버는 feature 진위를
  보장하지 않는다.
- 검증: 달력 유효 dateKey, capturedAt↔timezone↔dateKey 정합, 미래 제한,
  feature allowlist·범위, payload 상한, 버전 allowlist, quality gate.
  오류는 `CODE: message` 형식.
- 교체 정책: 품질이 0.05 넘게 낮은 재측정은 기존 기록 유지
  (forceReplace로 강제 가능), expectedRevision 충돌 시 거부.
  upsert+anchor 형성은 db.batch로 원자화. 단, 읽기-계산-쓰기 전체의
  직렬화는 플랫폼 transaction 부재로 보장되지 않는다(잔여 위험).
- 데이터: MeasurementSnapshot(버전, capturedAt, timezone, feature 값·
  reliability, visual raw, qualitySummary, baseline snapshot) 저장.
  레거시 행은 legacy-1.0.0으로 표시, snapshot 없음. 과거 점수는 보존.
  손상 JSON은 corrupt 플래그 + 기준선 제외 + 구조화 로그.
- 조회: dateKey 커서 pagination(limit≤100), 기간 조회, JSON/CSV export.
- Migration 0003: checks 테이블 재구축(CHECK 제약 추가) + 신규 컬럼 +
  anchor_baseline 테이블. 기존 행 보존.

## 남은 한계 / 배포 차단 사항

1. 실제 이미지 반복 촬영 검증 미완료 (docs/VALIDATION.md 절차만 존재).
2. A calibration·noiseFloor·0.7/0.3 혼합·coverage 0.6은 미검증 초기값.
3. yaw/pitch는 기하 proxy, 실제 자세 각도 아님.
4. 플랫폼 DB/RPC 격리 계약 미확인 — 공개 배포 전 확인 필요.
5. 읽기-계산-쓰기 직렬화 미보장 (동시 저장 경합 잔여).
6. 알림은 페이지가 열려 있을 때만 동작 (푸시 서버 없음, UI에 명시).
7. MediaPipe CDN 의존 (버전 고정 + fallback + timeout 적용, 자체
   호스팅은 번들러 제약으로 불가).

## neujoh-3.0.0 Hybrid 확장 (2026-12-24)

감사 결과 2.0.0의 잔여 결함과 대응:

| # | 결함 (2.0.0) | 대응 (3.0.0) |
|---|---|---|
| 1 | A/C 2축이라 기하·외형 분리 불가, 한 영역 저하가 평균에 묻힘 | G/V/C Hybrid + generalized mean(p=0.5) |
| 2 | 공간 텍스처·국소 색상 변화 미측정 | skinTexture(Laplacian), localVariation(4분면 dispersion) |
| 3 | 표정 proxy가 mouthOpen/EAR 중심 | 미소·눈썹·시선 proxy, optimal-range penalty, 미소 시 eyeOpenness reliability 하향 |
| 4 | coverage만 게이트, reliability 낮은 feature로 통과 가능 | effective coverage ≥0.3 동시 게이트 |
| 5 | 읽기-계산-쓰기 원자성 미보장 | baseline revision guard 단일 batch (BACKEND-INTEGRITY.md) |
| 6 | 저장 재전송 시 중복 revision | measurementId + payload hash idempotency |
| 7 | preference 학습 구조 없음 | 동의 기반 쌍 수집 + Bradley–Terry (미적용, 검증 전) |
| 8 | 검증 harness 없음 | 앱 내 다중 사진 harness + ablation 비교 |
| 9 | 설명이 카테고리 기여도뿐 | Shapley(컴포넌트) + counterfactual(카테고리) |

신규 feature: skinTexture(피부, personal_deviation), symmetryError
(기하, decreasing), expressionDeviation(기하, optimal_range).
상세 수학 정의·Vision encoder 미채택 근거·Landmarker 보류 근거는
docs/SCORING-V2.md. 실측 검증 상태는 변하지 않았다: calibration,
noise floor, 점수 분포, 반복 촬영 표준편차 모두 미검증이다.
