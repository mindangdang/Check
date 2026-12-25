# 백엔드 무결성 (neujoh-3.0.0)

## 접근 제어 / 플랫폼 격리

- 모든 액션(19개)은 `requireOwner`를 거치며 **fail closed**다:
  verified owner(`ctx.viewer.isOwner === true`)만 허용하고,
  viewer 없는 호출과 non-owner viewer는 `FORBIDDEN`으로 거부한다.
  클라이언트가 보내는 owner 여부나 user ID는 권한 근거로 사용하지
  않는다.
- SDK 계약상 소유자 페이지 호출과 소유자의 Muse(delegate)는
  `isOwner=true` viewer를 받는다. Space가 시작한 task와 helper
  작업은 viewer가 없으므로 거부되는 것이 정상이며, 감사·빌더
  sandbox 호출도 마찬가지다(2026-12-24 감사에서 `FORBIDDEN` 실측).
  UI는 이 경우 오류 안내와 다시 불러오기를 표시한다.
- **플랫폼 DB 격리 자체는 여전히 실측 미확인이다.** 다른 사용자·
  다른 아티팩트·signed-out 공유 링크에서의 거부와 DB 접근
  가능성을 이 환경에서 검증할 수 없으므로 보장한다고 주장하지
  않는다. 공개 배포 전 플랫폼 격리 실측 확인이 필수 gate다
  (BLOCKED: 플랫폼 확인 수단 없음).

## Canonical scoring

클라이언트는 미리보기를 계산하고, 서버는 공유 모듈
(`server/src/shared/scoring.ts`)로 기준선·G/V/C·최종 점수를
재계산한 canonical result만 저장한다. 클라이언트 점수는
authoritative가 아니며 불일치는 `clientScoreMismatch`로 표시한다.
서버 검증은 제출된 feature에 대한 수학적 정합성 검증이며,
feature의 진위나 실제 촬영 여부를 보장하지 않는다.

## 원자성 (읽기-계산-쓰기)

`baseline_state.revision` 기반 optimistic concurrency:

1. 클라이언트는 `listChecks`의 `baselineRevision`을 읽어 저장 시
   `expectedBaselineRevision`으로 보낸다. 생략해도 서버가 계산 전에
   읽은 revision을 guard로 사용하므로, guard 없는 저장 경로는 없다.
2. 서버는 기준선·anchor를 읽고 canonical score를 계산한다.
3. checks upsert + anchor 형성 + revision 증가를 **revision guard가
   걸린 단일 `db.batch`** 로 실행한다. 각 문장은
   `EXISTS (SELECT 1 FROM baseline_state WHERE id=1 AND revision=?)`
   조건을 가지므로, guard 불일치 시 어떤 문장도 적용되지 않고
   `BASELINE_REVISION_CONFLICT`를 반환한다. revision 검사와 쓰기가
   같은 batch 안에서 원자적으로 처리된다.
4. 삭제·초기화·anchor 재설정도 같은 batch로 revision을 증가시킨다.

한계: batch가 단일 트랜잭션이라는 것은 플랫폼 SQLite/Drizzle
batch 계약에 의존한다. 다중 인스턴스 환경의 직렬화까지는
보장하지 않으며, 충돌 시 클라이언트 재시도(새로고침 후 재저장)가
복구 경로다. JavaScript mutex는 사용하지 않는다.

## Idempotency

- 클라이언트는 측정마다 `measurementId`(UUID)를 생성하고, 저장
  재시도 시 같은 ID를 재사용한다.
- 서버는 payload의 SHA-256 hash를 저장한다. 같은 ID + 같은
  payload → 기존 기록 반환(`idempotentReplay=true`, revision
  증가 없음). 같은 ID + 다른 payload → `IDEMPOTENCY_CONFLICT`.
- DB UNIQUE 인덱스(부분 인덱스)가 동시 재전송 경합을 막고,
  경합 시 replay로 수렴시킨다. guard 실패 시에도 같은
  `measurementId` + payload가 이미 저장됐으면 충돌 오류가 아니라
  idempotent replay로 수렴한다.

## 하루 대표 기록 정책

우선순위: 측정 유효성 > feature coverage > 측정 품질 > 최신 촬영.
점수 자체는 교체 기준이 아니다(selection bias 방지). 품질이
0.05 넘게 낮거나 coverage가 0.1 넘게 낮은 재측정은 기존 기록을
유지한다(`keptExisting`). `forceReplace`로 강제 가능.
`expectedRevision`(날짜별)과 `expectedBaselineRevision`(전역)
충돌은 명시적 오류다.

## 입력 검증

- 모든 요청 스키마 `.strict()` — 허용되지 않은 추가 필드 거부.
- feature/visual allowlist + registry 유효 범위 + reliability 0–1
  + payload 개수 상한. NaN/Infinity는 Zod finite 검사로 거부.
- 버전 allowlist: algorithm/feature schema/calibration/model/config.
- 달력 유효 dateKey, capturedAt 범위(과거 48h–미래 24h),
  timezone↔dateKey 정합, quality gate(retakeReasons 있으면 거부).
- 서버가 계산할 수 있는 파생값(점수·기여도·coverage)은 클라이언트
  입력값을 신뢰하지 않는다.
- 오류는 `CODE: message` 형식의 명시적 코드로 반환한다.

## 데이터 모델 / 재현성 (migration 0004)

- `checks`에 `measurement_id`(UNIQUE 부분 인덱스), `payload_hash`,
  `model_version`, `config_version` 추가. 기존 기록 보존(비파괴).
- `baseline_state`(단일 행 revision), `preference_pairs` 신규.
- MeasurementSnapshot(JSON): measurementId, dateKey, 버전 5종 +
  config hash, capturedAt, timezone, feature 값·reliability,
  visual raw, qualitySummary(coverage·effectiveCoverage 포함),
  baselineSnapshot(adaptive/anchor 통계, effectiveDays, reliability,
  revision), scoringSnapshot(G/V/C, weights, fusionParameter,
  rawScore, bonus, finalScore, legacyScore, shapley).
  동일 snapshot + config로 동일 점수 재현 가능(테스트 고정).
- 레거시 행은 legacy 버전으로 보존하고 누락값을 임의 생성하지
  않는다. 호환되지 않는 feature schema는 기준선에서 제외한다.
- 손상 JSON은 corrupt 플래그 + 기준선 제외 + 구조화 로그.
  민감 payload 자체는 로그에 남기지 않는다.

## 실험 데이터 격리 (migration 0005)

- `experiment_measurements` / `experiment_pairs` /
  `experiment_configs`는 `checks`·anchor·`baseline_state`와 분리된
  테이블이다. 실험 저장은 기준선을 읽기 전용으로 참조해 snapshot을
  만들 뿐, 일일 기록·anchor·revision을 쓰지 않는다.
- 실험 측정도 서버 canonical 재계산 + `measurementId` + payload
  hash idempotency를 거친다. retake 측정도 저장할 수 있다(일반
  기록과 다름). 과거 사진 허용, 미래 24시간 초과 금지. 사진 날짜
  이후 형성된 anchor는 과거 사진 평가에 사용하지 않는다.
- 손상된 실험 snapshot은 분석·export에서 제외하고 `corruptCount`와
  구조화 로그로 드러낸다.
- 상세: `docs/EVALUATION.md`.

## Lifecycle

| 동작 | checks | anchor | preference | 실험 | revision |
|---|---|---|---|---|---|
| 개별 삭제 | 해당 행 | anchor 창 안이면 무효화 | 유지 | 유지 | +1 |
| 전체 초기화 | 전체 삭제 | 삭제 | 삭제 | 측정·쌍·config 삭제 | +1 |
| anchor 재설정 | 유지 | 삭제(다음 저장 시 재형성) | 유지 | 유지 | +1 |
| preference 삭제 | 유지 | 유지 | 전체 삭제 | 유지 | 유지 |
| 실험 세션/전체 삭제 | 유지 | 유지 | 유지 | 해당 범위 삭제 | 유지 |
| export | JSON(preference 포함)/CSV | – | JSON 포함 | 별도 JSON/CSV | – |

원본 사진·전체 랜드마크·얼굴 식별 임베딩은 전송·저장하지 않는다.
파생 feature도 민감 데이터로 취급해 owner 전용으로 제한한다.

## 검증 결과 (sandbox)

- 자동화 테스트 68/68 (`bun test tests/`)
- sandbox 액션 통합: 정상 저장(canonical 83, legacy 84,
  clientScoreMismatch 플래그), idempotent replay(revision 불변),
  같은 ID 다른 payload 충돌 거부, 알 수 없는 필드 거부,
  preference 저장·모델 상태, CSV export, 전체 초기화 시
  preference 함께 삭제 확인.
- 실험 격리·동시성(2026-12-24): 실험 저장 후 일일 기록·revision
  불변; 같은 revision 병렬 saveCheck는 한 건만 성공, 다른 건은
  `BASELINE_REVISION_CONFLICT`; 동일 요청 병렬 재전송은 replay로
  수렴; 실험 병렬 저장 중복 행 없음. 병렬 호출의 런타임 직렬화
  가능성은 배제할 수 없다(상세: `docs/EVALUATION.md`).
- 미검증: 실제 이미지 반복 측정, 400건 이상 실데이터, 모바일
  실기기 성능, 플랫폼 격리(공개 배포 BLOCKED). 빌드 성공을
  실기기 검증으로 주장하지 않는다.
