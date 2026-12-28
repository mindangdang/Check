# 운영 구조와 저장소 전환

기준은 PR #32 병합 이후 main `e952413`이다. [설정](OWNER-SETUP.md) · [Railway](DEPLOYMENT.md) · [Vercel](VERCEL-STAGING.md)

## 실행 경로 감사

| 분류 | 참조 경로와 처리 |
|---|---|
| ACTIVE | React App → 카메라·MediaPipe·품질 검사 → evaluateCheck → 서버 규칙 점수·기준선. 저장과 미리보기는 측정 ID, payload 해시, revision을 공유한다. |
| ACTIVE | AI 동의 → analyzeContent → 서명·소유자·이미지 확인 → standalone/vision.ts → Luna 1회, 최대 2,000 completion tokens → Zod·의미 검증 → TOP3 및 facialInsights → scoreContent. 완전한 평가에만 규칙 30% + AI 70%를 적용한다. |
| ACTIVE | 현재와 기록 화면은 같은 결과 컴포넌트와 대표 점수를 사용한다. 공유·통계는 채점 버전과 모드를 구분한다. 기존 밈과 판정 사진은 정적 import로 사용한다. |
| ACTIVE | 장기 비교는 별도 사진 동의와 질문별 계약을 사용한다. 실험 기록은 별도 테이블이다. 회귀 테스트, 번들, Docker smoke는 GitHub Actions에 남긴다. |
| ACTIVE | build.ts와 build-vercel.ts는 client-build.ts와 SDK shim을 공유한다. app.ts가 인증·인가·요청 제한을 담당한다. Railway는 Bun SQLite, Vercel은 Node SQLite를 사용한다. |
| COMPATIBILITY | 적용된 drizzle migration, 과거 점수 종류·상세·삭제·내보내기, 사진의 학습 동의 메타데이터를 유지한다. VNext 지표 ID와 가중치는 조언 문맥과 기록 해석에 쓰인다. |
| REDUNDANT | 별도 manifest와 Muse 빌드 스크립트, 임시 결과 중복 맵을 제거했다. 루트 package.json과 bun.lock을 내보낸다. |
| DEAD | 레거시 평가 정규화, 모델 설치·검증 유틸리티 및 학습 전용 스타일을 제거했다. |
| DEPRECATED | 설정에서 선택하던 prototype·learned·VNext 채점, CLIP·SigLIP2·ONNX·Python worker, Training Studio와 학습 API, 구형 Vision 프롬프트·스키마 및 전용 CI 단계를 제거했다. Docker에서 모델 다운로드가 사라진다. |
| BLOCKED | 서버 동의 상태, 전역 요청 상태와 영속성은 PostgreSQL 전환 후 확인한다. 현행 배포는 프로세스별 캐시·취소·제한과 로컬 SQLite에 의존한다. |

기기에서 파생된 특징의 진위는 서버가 보장할 수 없다. 서버는 검증한 입력으로 점수를 재계산한다.
AI OFF는 자동 분석만 중지한다. 명시적인 철회는 분석·장기 비교 결과 및 혼합 공유 정보를
정리하고 기존 규칙 점수를 복원한다. 사진 자체는 장기 사진의 별도 저장 동의를 따른다.
장기 비교는 사진 두 장과 선택한 질문에 대한 단일 호출을 사용한다. 사진 변경과 비교 결과 저장은
revision으로 대조한다. 같은 프로세스에서 철회한 요청은 다시 저장하지 않는다.

## PostgreSQL 준비 상태

`standalone/postgres/001_evaluations.sql`과 `store.ts`는 전환용 코드다. 현재 액션은 SQLite를 쓴다.
JWT 검증을 마친 서버 viewer만 principal을 공급한다. 기존 Supabase Auth 프로젝트를 재사용할 수
있지만 DB 권한과 Data API는 별도 설정이다. 비공개 스키마와 RLS, service_role 전용 RPC를 사용한다.
서버 전용 `SUPABASE_SERVICE_ROLE_KEY`와 `SUPABASE_URL`이 필요하다. 브라우저에는 anon key만 보낸다.

- owners는 설정, 동의, epoch, 기준선 revision을 보관한다. OFF는 철회 RPC를 호출하지 않는다.
- evaluations는 사용자·측정 ID별 한 행이다. 날짜당 저장 기록 하나, 15분 미리보기, 원본 없는
  canonical snapshot, 점수·버전·가중치와 분석을 함께 관리한다. 삭제는 본문을 비우고 90일간 재생을 차단한다.
- requests는 키와 digest, 상태, claim, revision, epoch를 저장한다. 사용자 행 잠금과 유일 제약으로
  예약을 직렬화한다. 같은 키와 다른 digest는 충돌한다. 일일 전역·개인 및 분당 개인 시도를 예약할 때 차감한다.
- 호출은 트랜잭션 밖에서 한 번 실행한다. 결과 확정은 claim과 revision, 동의 및 epoch를 다시 검사한다.
  취소·삭제·철회 후 도착한 결과는 거절한다. 2분 lease가 끝나면 uncertain으로 전환한다. 응답 유실 시
  status와 read로 확인한다. 공급자가 처리한 뒤 장애가 발생하면 과금 여부를 알 수 없다.
- 사용자 요청 시 만료 행을 정리한다. 휴면 사용자도 정리할 예약 작업이 필요하다. 서명은 15분 동안
  소유자·측정·이미지·미저장 payload 또는 저장 revision을 결속한다. 전환 시 동의 epoch를 서명에
  포함하고 DB 행을 필수로 조회한다. 프로세스 캐시는 성능용으로만 남긴다.

## 전환 순서와 비용

1. Owner가 프로젝트·리전·요금제와 DB 접근을 승인한다. [Supabase 요금표](https://supabase.com/pricing)
   기준 Free는 DB 500 MB, Pro는 월 $25부터다. 컴퓨트·저장·네트워크·백업 초과 비용은 별도 확인한다.
   [키 관리](https://supabase.com/docs/guides/api/api-keys) · [RLS](https://supabase.com/docs/guides/database/postgres/row-level-security)
2. 별도 환경에서 migration과 RPC 권한을 확인한다. 실제 전환 전 전 액션을 단일 저장소에 연결한다.
   특히 기준선·날짜 교체·공유·장기 비교·실험·삭제·내보내기·기존 기록 호환, 전역 사용량과 비용 상한,
   만료 정리 및 동의 버전 연결이 남았다. 어댑터는 금액 한도가 설정되면 호출을 차단한다.
3. 쓰기 중단 후 SQLite 백업을 보존한다. 현재 사용자별 파일명 해시와 인증 계정의 대응을 확인하고,
   측정 ID·해시·revision·점수·분석을 대조해 이관한다. 기존 동의는 확인 전까지 미동의로 둔다.
   Vercel에서 사라진 /tmp 파일은 복구할 수 없다. 사용자 매핑이 불명확한 기록은 격리한다.
4. 행 수와 점수, 사용자 격리, 철회·재생·동시 저장을 확인한 후 단일 저장소로 전환한다.
   롤백은 쓰기를 멈추고 전환 이후 변경·삭제·철회를 역반영한 뒤 백업과 이전 런타임을 복구한다.
   역반영이 불가능하면 읽기 전용으로 유지한다. 기존 SQLite migration은 변경하지 않는다.

## 보안

- fail-closed: env 검증 실패, 인증 모드 중복, production에서
  staging/dev 모드, JWT 모드에서 ephemeral `DATA_DIR`은 전부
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

명령과 동작 상세는 [DEPLOYMENT.md](DEPLOYMENT.md)가 원본이다. 기준만 적는다.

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
