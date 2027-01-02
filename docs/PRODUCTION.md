# 운영 구조와 저장소 전환

기준은 PR #32 병합 이후 main `e952413`이다. [설정](OWNER-SETUP.md) · [Railway](DEPLOYMENT.md) · [Vercel](VERCEL-STAGING.md)

## 실행 경로 감사

| 분류 | 참조 경로와 처리 |
|---|---|
| ACTIVE | React App → 카메라·MediaPipe·품질 검사 → evaluateCheck → 서버 규칙 점수·기준선. 저장과 미리보기는 측정 ID, payload 해시, revision을 공유한다. |
| ACTIVE | AI 동의 → analyzeContent → 평가권·소유자·이미지 확인 → standalone/vision.ts → Luna 1회, 최대 2,000 completion tokens → Zod·의미 검증 → TOP3 및 facialInsights → scoreContent. 완전한 평가에만 규칙 30% + AI 70%를 적용한다. |
| ACTIVE | 현재와 기록 화면은 같은 결과 컴포넌트와 대표 점수를 사용한다. 공유·통계는 채점 버전과 모드를 구분한다. 기존 밈과 판정 사진은 정적 import로 사용한다. |
| ACTIVE | 장기 비교는 별도 사진 동의와 질문별 계약을 사용한다. 실험 기록은 별도 테이블이다. 회귀 테스트, 번들, Docker smoke는 GitHub Actions에 남긴다. |
| ACTIVE | build.ts와 build-vercel.ts는 client-build.ts와 SDK shim을 공유한다. app.ts가 인증·인가·요청 제한을 담당한다. 로컬과 Railway는 Bun SQLite, Vercel은 Supabase PostgreSQL를 사용한다. |
| COMPATIBILITY | 적용된 drizzle migration, 과거 점수 종류·상세·삭제·내보내기, 사진의 학습 동의 메타데이터를 유지한다. VNext 지표 ID와 가중치는 조언 문맥과 기록 해석에 쓰인다. |
| REDUNDANT | 별도 manifest와 Muse 빌드 스크립트, 임시 결과 중복 맵을 제거했다. 루트 package.json과 bun.lock을 내보낸다. |
| DEAD | 레거시 평가 정규화, 모델 설치·검증 유틸리티 및 학습 전용 스타일을 제거했다. |
| DEPRECATED | 설정에서 선택하던 prototype·learned·VNext 채점, CLIP·SigLIP2·ONNX·Python worker, Training Studio와 학습 API, 구형 Vision 프롬프트·스키마 및 전용 CI 단계를 제거했다. Docker에서 모델 다운로드가 사라진다. |
| BLOCKED | SQL 적용, 환경 등록 및 실제 동시성 검증은 Owner 승인 이후 진행한다. |

기기에서 파생된 특징의 진위는 서버가 보장할 수 없다. 서버는 검증한 입력으로 점수를 재계산한다.
AI OFF는 자동 분석만 중지한다. 명시적인 철회는 분석·장기 비교 결과 및 혼합 공유 정보를
정리하고 기존 규칙 점수를 복원한다. 사진 자체는 장기 사진의 별도 저장 동의를 따른다.
장기 비교는 사진 두 장과 선택한 질문에 대한 단일 호출을 사용한다. 사진 변경과 비교 결과 저장은
revision으로 대조한다. Vercel은 동의 세대가 바뀐 요청의 커밋을 차단한다.

## 게스트 체험 (Owner Decision B, 확정)

비로그인 전체 서비스는 1회다. 서버 trial이 소비된 뒤에는 Rule 재촬영,
사진 재선택 신규 분석, AI 신규 분석을 모두 막고 회원가입/로그인으로
안내한다. 가입 팝업을 닫는 것은 이용권이 아니다. 동일 결과 열람,
새로고침, 멱등 재조회는 신규 분석이 아니며, 완료 결과는 최대 15분
열람·복원할 수 있고 로그인 후 복원 경로도 유지한다. 15분이 지나면
복원본은 만료되고 새 분석 시도 시 가입 안내를 보여준다.

소비·반환 조건은 서버 trial 계약이 정한다. Rule 결과는 표시 전에
`guestClaimRule` 서버 원자 claim(measurementId와 사진 SHA-256 해시만
전송, 사진·특징·점수 미전송·미저장)으로 소비를 확정하며, 확정
거부 시 결과를 보여주지 않는다. 같은 measurement·같은 사진 해시의
AI 업그레이드만 허용되고, 같은 measurementId에 다른 사진을 붙인
업그레이드와 해시 없이 기록된 구 claim의 업그레이드는 차단한다
(fail-closed). 동의 철회·AI 실패 반환은 Rule 소비를 되살리지 않는다.
클라이언트는 서버 상태를 읽어 화면을 막으며, 상태를 확인할 수 없으면
신규 분석을 시작하지 않는다. `available`이어도 `ruleMeasurementId`가
있으면 신규 분석은 소비된 상태다. 이 정책을 Rule 무료 무제한으로
재분류하지 않는다.

claim 응답이 유실돼도 소비만 확정되고 결과를 영영 못 보지 않는다.
같은 measurement·같은 해시 재claim은 멱등하며, 클라이언트는 모호한
실패에서 재시도와 `guestStatus` 재조회로 커밋 여부를 확인한다. 그래도
확인이 안 되면 표시 대기 결과(사진 제외)를 기기에 보관하고, 재방문 시
서버 소비 상태·binding·동의 세대와 대조해 복원하거나 같은 claim을
재시도한다. 복원된 결과는 사진이 없어 AI 업그레이드를 이어갈 수 없다.

서버 claim은 [002_guest_trial.sql](../standalone/postgres/002_guest_trial.sql)과
[003_guest_rule_claim.sql](../standalone/postgres/003_guest_rule_claim.sql)
적용이 전제다. 두 파일은 적용 순서를 바꿔도, 어느 쪽을 재실행해도
같은 최종 연결(public=003 wrapper → 002 게스트 wrapper → 001 core)이
되도록 현재 배치를 분류해 재배치한다. 003을 먼저 적용한 뒤 002를
적용하거나, 002 적용 후 003을 재실행하면 복구된다. 배포 전에는 두
파일이 모두 적용돼 있어야 한다. 적용 전 배포하면 claim이 실패해
게스트 Rule 결과가 표시되지 않는다(fail-closed). 운영 DB 적용은
Owner 승인 후 수동이다.

65초 UI 대기 종료와 서버 terminal은 별개다. UI 대기가 먼저 끝나면
Rule 결과를 먼저 보여주고, 기존 `guestStatus` 조회로 같은 측정·요청·
동의 세대의 완료 결과를 확인해 새로고침 없이 화면에 화해한다. 추가
Luna 호출은 없고, 삭제·철회·만료된 결과나 이전 측정은 복구하지 않는다.

## PostgreSQL 전환과 복구

1. 신규 프로젝트의 SQL Editor에서 기존 check_private 스키마, public.check_transition 및 구 001 적용 여부를 확인한다. 기존 객체가 있으면 중단하고 별도 차등 migration을 준비한다. 쓰기 중단 후 기존 저장소를 백업하고 [환경 변수](VERCEL-STAGING.md)를 준비한다.
2. [001_evaluations.sql](../standalone/postgres/001_evaluations.sql) 전체를 한 번 실행한다. 단일 트랜잭션이며 기존 스키마가 있으면 재실행이 실패한다. owners는 소유자·동의 세대·쓰기 버전, records는 종류별 JSONB 행, previews는 15분 평가권, requests는 실행권·비용, tombstones는 삭제 ID, budget은 전역 잠금과 중단 상태다. 초기 budget.id=1, paused=false다.
3. 기본키와 날짜·측정·비교·공유 고유 인덱스, 점수·해시·revision 제약, 만료·실행 인덱스, RLS를 확인한다. check_private 직접 접근을 차단하고 public.check_transition(text,text,jsonb) 실행권은 service_role에만 부여한다. 서버에서 검증한 principal로만 RPC를 호출한다. Secret Key는 RLS를 우회하므로 서버 전용으로 보관한다.
4. 기존 데이터가 있으면 별도 승인 후 격리된 환경에서 사용자별 SQLite 파일명 SHA-256과 인증 subject를 대조한다. 매핑이 불명확한 행은 격리한다. 소유자별 트랜잭션으로 owners를 먼저 생성하고 원본 열 이름과 JSON 문자열, epoch 밀리초, 식별자, revision을 유지하여 records에 종류별로 옮긴다. baseline_state와 anchor, 설정, 측정·분석, 장기 사진·비교, 공유 순으로 참조를 대조한다. 정수 ID 최대값 이후로 record_id 시퀀스를 조정한다. 사용자별 건수, 날짜, 해시, 규칙 점수, 혼합 점수, 분석 연결을 대조한다. 구형 스냅샷은 제약 충족 여부를 따로 검토하며 점수를 추정하지 않는다. 자동 이관기는 없다.
5. 이미 사라진 Vercel /tmp 파일, 프로세스 메모리의 미저장 평가 및 진행 중 요청은 복구할 수 없다. 기존 비용 집계는 공급자 원장과 대조하고 잔여 한도를 정한다. 승인된 배포 후 /readyz 및 사용자별 읽기·저장·철회 계약 확인 뒤 쓰기를 재개한다.
6. 롤백은 쓰기를 중단하고 PostgreSQL과 기존 백업을 보존한 뒤 진행한다. 신규 쓰기 전에는 이전 버전과 기존 저장소를 함께 복원할 수 있다. 신규 쓰기 후에는 추가·변경·삭제·철회 및 비용을 역반영하고 대조해야 한다. 이전 백업만 복원하면 신규 기록이 유실되고 삭제된 정보가 되살아날 수 있다. 역이관이 불가능하면 쓰기를 닫고 PostgreSQL을 유지한다.

## 분석 실행과 한계

RPC가 사용자 잠금과 전역 예산 잠금으로 요청을 선점한 뒤 트랜잭션 밖에서 Luna를 호출한다.
결과 저장 시 실행권·동의 세대·측정 revision 또는 사진 두 장의 revision과 해시를 다시 검사한다.
미저장 결과는 명시 저장 전까지 previews에만 남는다. 저장된 결과는 기록과 함께 커밋한다.
getAnalysisStatus는 content:<measurementId> 또는 comparison:<cacheKey>로 상태와 남아 있는 분석 결과를 조회한다.
동일 요청은 유효한 미리보기 또는 저장된 분석에서 복구한다. 90초 경과 또는 응답 유실 시
상태를 먼저 조회한다. uncertain은 자동 재시도하지 않는다. 공급자 실행과 청구의 정확히 한 번 처리는 보장할 수 없다.

일일 한도는 서울 시간, 월 한도는 UTC 기준이다. 사용량 추정치가 없으면 예약액을 유지한다.
실제 청구액은 공급자에서 확인한다. 만료 행은 요청 시 제한된 수씩 정리하며 유휴 기간에는
물리 삭제가 지연될 수 있다. HTTP 제한은 인스턴스별이다. DB 동작과 동시성은 운영 전 별도 확인이 필요하다.

## 보안

- fail-closed: env 검증 실패, 인증 모드 중복, production에서
  staging/dev 모드, JWT 모드의 로컬 SQLite에서 ephemeral `DATA_DIR`은 전부
  기동 거부 또는 API 503. `/readyz`가 이를 반영한다.
- 헤더: CSP(스크립트 출처 `self`/blob, MediaPipe embind 때문에
  `unsafe-eval`만 예외 허용), `Permissions-Policy: camera=(self)`,
  HSTS, frame 차단 등 (`standalone/headers.ts`).
- 액션 경계: same-origin(또는 CORS allowlist) + `application/json`만,
  body 상한, 사용자/IP rate limit, Vision 시도 캡.
- 가입: `ALLOWED_USER_IDS` allowlist 권장. 비우면 인증된 누구나
  가입하고 DB 파일이 생성된다 (`MAX_USER_DBS` 상한).
- 로그: 구조화 JSON, 토큰·본문·사용자 id 원문 미기록.
  추적은 응답 `x-request-id`로 한다.
- secret은 플랫폼 env에만 둔다. 레포의 `.env.example`에는 이름과
  placeholder만 있다.

## Backup / Restore

아래는 SQLite 전용이다. 명령과 동작 상세는 [DEPLOYMENT.md](DEPLOYMENT.md)가 원본이다. 기준만 적는다.

- 백업: `VACUUM INTO` 스냅샷 + integrity_check + sha256 manifest.
  실행 중 서버에서도 WAL 포함 일관 스냅샷을 만든다.
- 복원: manifest·integrity 검증 후에만 교체하고, 기존 파일은
  `.pre-restore-*`로 보존한다. **서버 중지 상태에서만 실행한다.**
- 보관: 백업본은 볼륨 밖 오프사이트에 둔다. 볼륨 자체가 단일
  장애점이므로 볼륨 안 백업은 백업이 아니다.
- 리허설: 백업→복원 전체 과정은 아직 NOT_VERIFIED다.
  G2 통과 조건이며, 이후 주기는 G5에서 소유자가 확정한다.
- migration은 forward-only다. 스키마를 되돌리는 롤백은 없고,
  이전 이미지 + 백업 복원이 유일한 경로다.
