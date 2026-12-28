# Owner Setup

[운영 구조와 PostgreSQL 전환 조건](PRODUCTION.md) · [배포](DEPLOYMENT.md) · [검증 기준](RELEASE-CHECKLIST.md)

## 1. 로컬 실행

전제: bun **1.3.10** 고정 (`package.json` packageManager, CI,
Dockerfile 일치). bun 1.4.x로 non-frozen install하면 lockfileVersion이
올라가 CI가 깨진다 ([DEPLOYMENT.md](DEPLOYMENT.md) 하단).

```bash
bun install --frozen-lockfile
AUTH_MODE=dev bun run dev        # 빌드 후 http://localhost:3000 (개발 전용 인증)
bun test                         # 전체 테스트
bun run typecheck
bun run build                    # standalone/dist/ 번들
bun run build:vercel             # Vercel Build Output (.vercel/output)
```

`AUTH_MODE=dev`는 production에서 거부된다. 인증 없이 열려면 이
모드뿐이며, 실데이터를 넣지 않는다.

## 2. 환경 변수 — 이름과 넣는 위치

값은 절대 레포에 커밋하지 않는다. 위치는 셋 중 하나다:
로컬 `.env`(gitignore됨, `.env.example` 복사), Railway 서비스
Variables, Vercel 프로젝트 Environment Variables(Preview 전용).
인증 모드는 상호배타다 — JWT / staging / dev 중 하나만 설정한다.

| 구분 | 변수와 동작 |
|---|---|
| JWT | AUTH_JWKS_URL, AUTH_ISSUER, AUTH_AUDIENCE, SUPABASE_URL, SUPABASE_ANON_KEY. ALLOWED_USER_IDS 권장 |
| 로컬 | AUTH_MODE=dev, DEV_USER_ID. 개발용 데이터만 사용 |
| Preview | STAGING_MODE=1, STAGING_ACCESS_TOKEN, STAGING_USER_ID. 실사용자 데이터 금지 |
| 기록 | DATA_DIR=/data, MAX_USER_DBS. Railway에서 볼륨 연결 필수 |
| AI | VISION_API_KEY, VLM_SNAPSHOT_SECRET(64자리 hex). 둘 다 서버 전용. VISION_MODEL은 gpt-6-luna로 고정 |
| 요청 | VISION_API_BASE_URL, VISION_PROVIDER, VISION_STRUCTURED_OUTPUT, VISION_REASONING_EFFORT, VISION_TIMEOUT_MS |
| 제한 | VISION_RATE_PER_MINUTE, VISION_IP_RATE_PER_MINUTE, VISION_DAILY_LIMIT, VISION_GLOBAL_DAILY_LIMIT, VISION_MONTHLY_COST_LIMIT_USD |
| 일일 사용량 | USAGE_SUBJECT_DAILY_LIMIT, USAGE_GLOBAL_DAILY_LIMIT, USAGE_DAILY_COST_LIMIT_USD, USAGE_RETENTION_DAYS, USAGE_KILL_SWITCH |
| 운영 | RATE_LIMIT_PER_MINUTE, RATE_LIMIT_IP_PER_MINUTE, CORS_ORIGINS, TRUST_PROXY, ANALYTICS_ENABLED, ENABLE_EVALUATION |

서명 키 변경 시 기존 서명은 만료된다. 공급자 계정의 지출 상한을 별도로 설정한다.
Supabase DB 권한과 인증은 별개다. PostgreSQL 전환 전에는 서비스 키를 배포하지 않는다.

## 3. Supabase / Railway / Vercel 절차

### Supabase (Auth 전용 — DB는 쓰지 않음)

1. 프로젝트 생성 → Auth 이메일 매직링크 활성화.
2. Redirect URL에 `https://<배포 도메인>/login` 등록.
3. 프로젝트 URL/anon key와 JWKS/issuer를 §2 변수로 Railway에 입력.
4. 본인 계정으로 로그인해 user id를 확인 → `ALLOWED_USER_IDS`에 넣는다.

### Railway (primary)

1. 레포 연결, Dockerfile 빌드 (`railway.toml`이 지정, replica 1 고정).
2. **`/data` 볼륨 연결** — 없으면 readiness는 통과해도 재배포 시
   기록이 사라진다. 배포 전 반드시 확인.
3. §2 production 변수 입력 (JWT 모드 + `DATA_DIR=/data`).
4. 배포 후 §9 URL 확인 → 로그인 → 기록 저장 → 재배포 후 기록 유지 확인.

### Vercel (Preview staging 전용)

1. 프로젝트 설정은 [VERCEL-STAGING.md](VERCEL-STAGING.md) 표 그대로
   (Framework Other, Node 24.x, Root는 레포 루트).
2. Preview 환경에만 `STAGING_MODE=1` + `STAGING_ACCESS_TOKEN` 설정.
   Production 환경에는 넣지 않는다 (넣어도 API가 닫힌다).
3. 실기기 링크: `https://<preview-domain>/#staging_token=<token>`.
   기록은 /tmp 비영속이며 개인 데이터를 넣지 않는다.
4. 테스트 종료 시 staging 변수 제거.

## 4. URL 확인

```bash
curl -s https://<도메인>/healthz   # liveness
curl -s https://<도메인>/readyz    # env·DB·migration readiness, persistentRecords 확인
curl -s https://<도메인>/config.js # 로그인 공개 설정 (secret 없음)
```

`/readyz`가 503이면 env 검증 실패다. 로그의 `startup_refused_env`
이벤트에 사유가 남는다. production에서 `persistentRecords: true`가
아니면 볼륨/`DATA_DIR` 문제로 보고 배포를 중단한다.

## 5. 수동 검증 체크리스트 (소유자)

자동 테스트로 대체할 수 없는 항목이다. 결과는
[RELEASE-CHECKLIST.md](RELEASE-CHECKLIST.md)에 증거와 함께 기록한다.

- [ ] iPhone Safari / iPhone Chrome / KakaoTalk 인앱 / Android Chrome:
      카메라 권한 → 촬영 → 모델 로드 → 결과 표시
- [ ] HEIC 등 갤러리 사진 입력 → 결과, 실패 시 같은 사진 재시도
- [ ] Supabase 매직링크 로그인 왕복, 다른 계정 기록이 보이지 않음
- [ ] Railway 재배포 후 기록 유지 (볼륨 확인)
- [ ] 백업 → 복원 리허설 ([DEPLOYMENT.md](DEPLOYMENT.md) 명령,
      서버 중지 상태에서 복원). 백업에는 사용자 DB뿐 아니라
      `usage.db`도 포함되는지 확인
- [ ] Vision 동의 전에는 전송 없음, 동의 후 ROI만 전송, 캡 도달 시
      기본 분석은 계속 동작
- [ ] AI OFF에서 기록 유지, 명시적 철회에서 규칙 점수 복원 및 AI 파생 결과 제거
- [ ] staging 링크 토큰 없이 접근 시 차단, production에서 staging 거부
