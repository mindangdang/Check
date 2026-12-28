# Vercel Production 및 Preview

레포 루트, Framework Other, Node 24.x, `bun install --frozen-lockfile`, `bun run build:vercel`,
Output Directory 미지정. `.vercel/output`에 정적 자산과 서버 함수가 포함된다.
[저장소 전환 순서](PRODUCTION.md)대로 SQL을 먼저 적용하고 배포는 Owner가 별도 승인한다.

## Production 환경 변수

| 이름 | 값 또는 조건 |
|---|---|
| SUPABASE_URL | `https://yirqfgvlamzjbjwmskkc.supabase.co` |
| SUPABASE_SECRET_KEY | 신규 `sb_secret_…`. 서버 전용, Sensitive 설정. 공개 접두사 금지 |
| SUPABASE_PUBLISHABLE_KEY | `sb_publishable_…`. 로그인 페이지 전용 |
| AUTH_ISSUER | `https://yirqfgvlamzjbjwmskkc.supabase.co/auth/v1` |
| AUTH_JWKS_URL | `https://yirqfgvlamzjbjwmskkc.supabase.co/auth/v1/.well-known/jwks.json` |
| AUTH_AUDIENCE | `authenticated` |
| ALLOWED_USER_IDS | 허용할 Supabase 사용자 UUID 목록. 비우면 인증된 모든 사용자 허용 |
| VISION_API_KEY | AI 사용 시 서버 전용. 미설정 시 규칙 평가만 가능 |
| VISION_RESERVATION_USD | 일·월 비용 한도 사용 시 필수. 이미지와 토큰을 포함한 건당 최대 예상 비용을 USD로 지정. Owner가 공급자 요금 기준으로 결정 |

Supabase Auth에서 비대칭 JWT 서명 및 로그인 리디렉션 URL을 확인한다.
서버가 검증한 JWT의 subject만 DB 소유자로 사용한다. DB 요청은 신규 Secret Key를 `apikey`
헤더에만 넣는다. [Supabase API 키](https://supabase.com/docs/guides/api/api-keys)

선택 설정은 기존 운영값을 유지한다.

- `VISION_MODEL`은 `gpt-6-luna` 고정. `VISION_PROVIDER`, `VISION_API_BASE_URL`, `VISION_REASONING_EFFORT`, `VISION_STRUCTURED_OUTPUT`, `VISION_TIMEOUT_MS`는 기존 공급자 설정을 따른다. Vercel 제한은 50초다.
- `VISION_RATE_PER_MINUTE`, `VISION_DAILY_LIMIT`, `VISION_GLOBAL_DAILY_LIMIT` 기본값은 6, 30, 500이다. `USAGE_SUBJECT_DAILY_LIMIT`와 `USAGE_GLOBAL_DAILY_LIMIT` 중 더 엄격한 일일 한도를 적용한다.
- `USAGE_DAILY_COST_LIMIT_USD`, `VISION_MONTHLY_COST_LIMIT_USD`는 양수일 때 적용한다. `USAGE_RETENTION_DAYS` 기본 90일, 최소 32일. `USAGE_KILL_SWITCH=1`은 새 분석을 차단한다.
- `RATE_LIMIT_PER_MINUTE`, `RATE_LIMIT_IP_PER_MINUTE`, `VISION_IP_RATE_PER_MINUTE`는 HTTP 진입점의 인스턴스별 방어다. `CORS_ORIGINS`는 별도 프론트가 있을 때만 지정한다. `TRUST_PROXY`, `ANALYTICS_ENABLED`, `ENABLE_EVALUATION`은 기존 정책을 따른다.

Vercel은 `DATA_DIR`, `MAX_USER_DBS`, `VLM_SNAPSHOT_SECRET`을 사용하지 않는다.
Production에는 dev 및 staging 변수를 넣지 않는다. `/healthz`는 프로세스 상태,
`/readyz`는 환경과 RPC 연결을 확인한다. 설정 오류나 DB 장애 시 API는 503으로 닫힌다.

## Preview

운영 키와 데이터를 공유하지 않는다. 이미 별도로 승인된 테스트 프로젝트가 있을 때만
해당 URL과 신규 Secret Key, 동일 SQL을 사용한다. staging 인증은 JWT 변수 대신
`STAGING_MODE=1`, `STAGING_ACCESS_TOKEN`(16자 이상), `STAGING_USER_ID`를 설정한다.
단일 계정의 데이터가 DB에 남으므로 실사용자 정보를 입력하지 않는다.
테스트 종료 후 staging 활성화를 해제한다.
