# Owner Setup — 소유자 실행 안내서

소유자가 직접 실행·설정해야 하는 것만 모았다. 설계 근거는
[PRODUCTION.md](PRODUCTION.md), 배포 상세는 [DEPLOYMENT.md](DEPLOYMENT.md)·
[VERCEL-STAGING.md](VERCEL-STAGING.md), 학습 엔진 구조는
[LEARNED-ENGINE.md](LEARNED-ENGINE.md), 통과 기준은
[RELEASE-CHECKLIST.md](RELEASE-CHECKLIST.md)를 본다. 이 문서는 중복을
피하고 실행 순서와 명령만 적는다.

현재 상태 요약 (2026-12-26): 기본 엔진은 legacy, 학습형 엔진은
구현만 완료(`TRAINING_DATA_REQUIRED`), Railway/Supabase 실배포와
실기기 검증은 전부 NOT_VERIFIED다.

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

| 변수 | 위치 | 필수 | 설명 |
|---|---|---|---|
| `AUTH_JWKS_URL`, `AUTH_ISSUER` | Railway | production 필수 | Supabase Auth JWKS/issuer (https). 둘 다 있어야 JWT 모드 |
| `SUPABASE_URL`, `SUPABASE_ANON_KEY` | Railway | production 필수 | 로그인 페이지 공개 설정 |
| `AUTH_AUDIENCE` | Railway | 선택 | 기본 `authenticated` |
| `DATA_DIR` | Railway | 필수(명시 권장) | `/data` 볼륨 경로. ephemeral 경로는 JWT 모드에서 거부 |
| `ALLOWED_USER_IDS` | Railway | 권장 | closed beta allowlist (쉼표 구분 user id). 비우면 인증된 누구나 가입 |
| `ADMIN_USER_IDS` | Railway | Training Studio 사용 시 | production에서 관리자 액션 허용 user id. 비우면 전부 차단 |
| `VISION_API_KEY` | Railway/Vercel Preview | 선택 | 없으면 Vision만 비활성, 로컬 분석 정상 |
| `VISION_API_BASE_URL`, `VISION_MODEL`, `VISION_ENGINE` | 동일 | 선택 | 기본 OpenAI 호환 엔드포인트 / `gpt-4o-mini` / `legacy` |
| `VISION_RATE_PER_MINUTE`(6), `VISION_DAILY_LIMIT`(30), `VISION_GLOBAL_DAILY_LIMIT`(500), `VISION_TIMEOUT_MS` | 동일 | 선택 | 시도 단위 캡 (재시도 포함) |
| `VISION_MONTHLY_COST_LIMIT_USD`, `VISION_PRICE_INPUT_USD_PER_1M`, `VISION_PRICE_OUTPUT_USD_PER_1M` | 동일 | 비용 캡 사용 시 | 월 비용 상한. 단가를 함께 넣어야 계산됨 |
| `RATE_LIMIT_PER_MINUTE`(120), `RATE_LIMIT_IP_PER_MINUTE`(300), `VISION_IP_RATE_PER_MINUTE`(12) | Railway | 선택 | 일반 rate limit |
| `MAX_USER_DBS`(1000), `DB_CACHE_MAX`(64) | Railway | 선택 | 사용자 DB 파일 상한/캐시 |
| `ENABLE_EVALUATION` | Railway | 선택 | production 기본 차단인 Evaluation 액션을 `1`로만 연다 |
| `CORS_ORIGINS`, `TRUST_PROXY` | Railway | 선택 | 프론트 분리 시에만. 기본 same-origin이라 비워 둠 |
| `STAGING_MODE=1`, `STAGING_ACCESS_TOKEN`(16자 이상), `STAGING_USER_ID` | Vercel **Preview만** | staging 시 | production에서는 거부됨. 토큰은 테스터에게만 전달 |
| `AUTH_MODE=dev`, `DEV_USER_ID` | 로컬만 | 로컬 개발 시 | production 거부 |
| `NEUJOH_ENGINE` | Railway/로컬 | 선택 | 채점 엔진 선택 `legacy`(기본)\|`prototype`\|`learned`. 알 수 없는 값은 legacy. `config.js`로 클라이언트에도 노출되며, 활성 모델이 없으면 score null + legacy 점수 유지 (가짜 점수 없음) |
| `INFERENCE_ENABLED` | Railway/로컬 | 학습형 inference 사용 시 | `1`일 때만 worker 기동. Docker 이미지는 `1` 내장, 로컬은 기본 꺼짐 |
| `INFERENCE_ENCODER` | Railway/로컬 | 선택 | Docker 이미지는 `siglip2-base-patch16-224`(768d) 내장. **로컬에서 비우면 코드 기본값 `clip-vit-b-32`(연구용 512d)** 이므로 SigLIP2를 쓰려면 명시한다 |
| `INFERENCE_ARTIFACT_PATH` | Railway/로컬 | 선택 | 기본 `DATA_DIR/model-artifact/active.json`. Training Studio import/활성화가 이 위치에 원자 배치한다 |
| `INFERENCE_CONSENT_VERSION` | 동일 | 선택 | 기본 `scoring-transmission-v1`. 동의 문구가 바뀌면 버전을 올려 재동의 |
| `INFERENCE_ALLOW_UNVALIDATED_ARTIFACT` | 로컬/연구용 | 선택 | `1`이면 품질 검증 전 artifact 활성화 허용. **production 금지** |
| `INFERENCE_ALLOW_RESEARCH_ONLY` | 로컬/연구용 | 선택 | `1`이면 RESEARCH_ONLY encoder 허용. production에서는 기동 거부 |
| `INFERENCE_MODEL_PATH`, `INFERENCE_MANIFEST_PATH`, `INFERENCE_MODEL_SHA256`, `INFERENCE_PYTHON`, `INFERENCE_WORKER_PATH` | 동일 | 선택 | 자산/런타임 경로 override. 기본은 encoder별 `training/models/` 자산과 `training/.venv` |
| `INFERENCE_MAX_CONCURRENCY`, `INFERENCE_MAX_QUEUE`, `INFERENCE_TIMEOUT_MS`, `INFERENCE_STARTUP_TIMEOUT_MS`, `INFERENCE_INTRA_OP_THREADS` | 동일 | 선택 | worker 동시성/큐/타임아웃 튜닝 (양의 정수만 반영) |
| `USAGE_SUBJECT_DAILY_LIMIT`(30), `USAGE_GLOBAL_DAILY_LIMIT`(500), `USAGE_DAILY_COST_LIMIT_USD` | Railway | 선택 | 영속 일일 캡 (`DATA_DIR/usage.db`). 비우면 `VISION_DAILY_LIMIT`/`VISION_GLOBAL_DAILY_LIMIT`를 따른다 |
| `USAGE_KILL_SWITCH`, `USAGE_RETENTION_DAYS`(90), `USAGE_FAIL_OPEN` | Railway | 선택 | `USAGE_KILL_SWITCH=1`이면 Vision 즉시 전면 차단 (로컬 분석 정상). DB 오류 시 기본 fail-closed, `USAGE_FAIL_OPEN=1`은 비권장 |
| `ANALYTICS_ENABLED` | Railway | 선택 | `0`이면 sanitize된 analytics 이벤트 수집 중단 |
| `PORT`, `NODE_ENV`, `MIGRATIONS_DIR`, `CLIENT_DIR`, `LOGIN_HTML` | 이미지 기본값 | 보통 불필요 | Dockerfile이 설정 |

## 3. 학습 사진 디렉터리와 등록

- 원본 사진은 레포 밖에 둔다. 레포 안에서는 `training/data/`가
  gitignore되어 있어 임시 보관만 허용된다. `training/embeddings*.json`,
  `model-artifact/`, `*.npy`도 커밋 금지다.
- 권장 구조 (소유자 로컬/암호화 저장소):

```text
training/data/
  raw/<subjectGroupId>/<sampleId>.jpg   # 원본 (EXIF 포함 가능, 외부 공유 금지)
  rights.md                             # 사진별 사용 권한 근거 목록
  embeddings.json                       # encoder.py 출력 (파생 벡터)
  dataset.json                          # train.py 입력 (아래 형식)
```

- 학습 이용 권한이 확보된 사진만 등록한다. 공개 SNS 사진은 권한이
  아니다. 사용자 서비스 사진은 별도 명시 동의 없이 학습에 쓰지 않는다.
- 서버에는 원본을 올리지 않는다. Training Studio 등록 시 `imageRef`는
  관리자 보관 위치 참조 문자열이고, embedding(기본 SigLIP2 768d, 연구용 CLIP 명시 시 512d)만 DB에 남는다.
  `usagePermission`(권한 근거)은 필수 입력이다.

## 4. Labeling (Training Studio)

```bash
AUTH_MODE=dev bun run dev   # 또는 production에서 ADMIN_USER_IDS에 본인 id 설정
# 브라우저에서 http://localhost:3000/#/dev → 하단 Training Studio
```

1. Reference Library에 샘플 등록: id, imageRef, subjectGroupId(동일
   인물 그룹), 성별, aestheticTier, 스타일 태그, 출처, 사용 권한 근거,
   embedding JSON(선택 — Python 파이프라인 출력 붙여넣기).
2. Pairwise Labeling: Active Learning 제안 쌍에 키보드로 답한다.
   `←` A가 더 느좋, `→` B가 더 느좋, `↓` 비슷함, `Space` 판단 보류.
   입력 필드에 포커스가 있을 때는 단축키가 동작하지 않는다.
   embedding 있는 샘플이 있어야 쌍이 제안된다.
3. Training Controls에서 arch(prototype/linear/mlp)와
   embedding-only 여부를 고르고 학습 실행 → 모델 목록에서 활성화.
   `legacy로 rollback` 버튼이 비활성화(legacy 복귀)다.

주의: 학습 데이터와 Training Studio 모델 목록은 **관리자 본인의
사용자 DB**에 저장된다. 반면 canonical artifact를 import·활성화하면
`DATA_DIR/model-artifact/active.json`에 전역 배치되어, `INFERENCE_ENABLED=1`
이고 worker가 ready이며 사용자가 채점 전송에 동의한 경우 일반
사용자 여정에서도 학습형 카드가 표시된다 (legacy 점수는 대체하지
않음). 비활성/모델 없음이면 score null이다
([PRODUCTION.md](PRODUCTION.md) §2, [AI-INTEGRATION.md](AI-INTEGRATION.md)).

## 5. Encoder 다운로드와 학습 (CPU-only, GPU 불필요)

상세: [CLIP-ENGINE.md](CLIP-ENGINE.md). Owner GPU 없음 전제.
기본 encoder는 **SigLIP2 `siglip2-base-patch16-224` (768d,
Apache-2.0, production 후보)** 다. `--encoder`를 생략하면 이 값이
기본이며, 연구용 CLIP(512d)은 `--encoder clip-vit-b-32`를 명시할
때만 쓴다.

```bash
python3 -m venv training/.venv
training/.venv/bin/pip install -r training/requirements.txt
# SigLIP2 자산 provisioning (고정 revision, checksum manifest 생성)
training/.venv/bin/python training/clip_pipeline.py provision --encoder siglip2-base-patch16-224
# 동등한 직접 명령: training/.venv/bin/python training/provision_encoder.py --encoder siglip2-base-patch16-224
training/.venv/bin/python training/clip_pipeline.py bench     # 기본 siglip2
training/.venv/bin/python training/clip_pipeline.py smoke     # fixture 기능 검증
training/.venv/bin/python training/synthetic_e2e.py           # 실제 SigLIP2+합성 이미지 학습→artifact→TS 검증→worker 점수 전체 경로 (합성, 품질 아님; 생성물은 /tmp)
```

주의: openai/clip-vit-base-patch32 모델 카드는 배포 사용을
out-of-scope로 명시한다 (`clip_pipeline.py download`는 이 연구용
CLIP 전용이다). SigLIP2도 라이선스와 별개로, production 활성화는
실데이터 학습·품질/편향 검증·Owner 승인 후에만 한다.

## 6. 학습 / 평가 / export

기본 encoder가 SigLIP2(768d)이므로 아래 명령은 `--encoder` 없이
768d embedding으로 동작한다. 다른 encoder로 만든 embeddings.json을
섞으면 dim 불일치로 거부된다.

```bash
training/.venv/bin/python training/clip_pipeline.py validate
training/.venv/bin/python training/clip_pipeline.py embed --out training/data/embeddings.json
training/.venv/bin/python training/clip_pipeline.py train-linear --embeddings training/data/embeddings.json
training/.venv/bin/python training/clip_pipeline.py evaluate --embeddings training/data/embeddings.json
training/.venv/bin/python training/clip_pipeline.py verify
```

라벨 등록은 `clip_pipeline.py label add|pair|anchor|list`.
권한 확보 사진만, 합성/실제 구분 필수.

## 7. 재학습 / 모델 교체 / rollback

1. 새 샘플·라벨을 추가 등록한다 (기존 subjectGroupId 규칙 유지,
   split 누수 방지).
2. Training Studio에서 다시 학습 → 새 `modelVersion` 생성.
3. 활성화 버튼으로 교체 (원자 교체, 이전 모델은 목록에 남음).
4. 문제가 있으면 `legacy로 rollback` — 즉시 legacy 채점으로 복귀.
5. Python 파이프라인으로 재학습한 경우 canonical artifact를
   Training Studio 하단 "canonical artifact import"로 등록·활성화한다
   (`INFERENCE_ENABLED=1` 필요, 품질 검증 전 artifact는 기본 거부).
   활성화하면 `DATA_DIR/model-artifact/active.json`으로 원자 교체되고
   이전 artifact는 `previous.json`에 남아 "runtime rollback"으로
   되돌릴 수 있다. `/api/inference/health`로 ready를 확인한다.

교체 전 조건: [RELEASE-CHECKLIST.md](RELEASE-CHECKLIST.md) G3 통과
(held-out 지표, calibration, shortcut 점검)와 소유자 승인.

## 8. Supabase / Railway / Vercel 절차

### Supabase (Auth 전용 — DB는 쓰지 않음)

1. 프로젝트 생성 → Auth 이메일 매직링크 활성화.
2. Redirect URL에 `https://<배포 도메인>/login` 등록.
3. 프로젝트 URL/anon key와 JWKS/issuer를 §2 변수로 Railway에 입력.
4. 본인 계정으로 로그인해 user id를 확인 → `ALLOWED_USER_IDS`와
   `ADMIN_USER_IDS`에 넣는다.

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

## 9. URL 확인

```bash
curl -s https://<도메인>/healthz   # liveness
curl -s https://<도메인>/readyz    # env·DB·migration readiness, persistentRecords 확인
curl -s https://<도메인>/config.js # 로그인 공개 설정 (secret 없음)
```

`/readyz`가 503이면 env 검증 실패다. 로그의 `startup_refused_env`
이벤트에 사유가 남는다. production에서 `persistentRecords: true`가
아니면 볼륨/`DATA_DIR` 문제로 보고 배포를 중단한다.

## 10. 비용 조건

- Vision: 키를 넣는 순간 과금이 시작된다. 기본 캡은 사용자 분당 6회,
  일 30회, 전역 일 500회이며 재시도도 센다. 월 상한을 쓰려면
  `VISION_MONTHLY_COST_LIMIT_USD`와 단가 변수 2개를 함께 넣는다.
  일일/전역/일일 비용 캡은 `DATA_DIR/usage.db`에 영속되어 재시작·
  재배포 후에도 유지되고, 분당 캡과 월 비용 누적은 인메모리라
  재시작 시 초기화된다 (Vercel staging의 usage.db는 /tmp라 비영속).
  따라서 **제공자 측 사용량 알림/한도 설정이 최종 방어선**이다.
  키 발급 시 함께 설정한다. 긴급 차단은 `USAGE_KILL_SWITCH=1`.
- Railway: 단일 서비스 + 볼륨 1개가 전제다. replica를 늘리면
  사용자별 SQLite가 split-brain이 되므로 금지. 비용은 서비스
  가동 시간 + 볼륨 용량에 비례한다 (요금은 플랫폼에서 확인,
  이 문서에 고정값을 적지 않는다).
- Vercel: Preview staging만 사용한다. production 트래픽을 올리지 않는다.
- GPU: §5대로 현 코드는 GPU를 쓰지 않으므로 학습용 GPU 지출은
  encoder 배선과 실데이터 확보 이후에만 검토한다.
- Supabase: Auth만 사용한다. 무료 티어 한도(메일 발송 등)는
  프로젝트 설정에서 확인한다.

## 11. 수동 검증 체크리스트 (소유자)

자동 테스트로 대체할 수 없는 항목이다. 결과는
[RELEASE-CHECKLIST.md](RELEASE-CHECKLIST.md)에 증거와 함께 기록한다.

- [ ] iPhone Safari / iPhone Chrome / KakaoTalk 인앱 / Android Chrome:
      카메라 권한 → 촬영 → 모델 로드 → 결과 표시
- [ ] HEIC 등 갤러리 사진 입력 → 결과, 실패 시 같은 사진 재시도
- [ ] Supabase 매직링크 로그인 왕복, 다른 계정 기록이 보이지 않음
- [ ] Railway 재배포 후 기록 유지 (볼륨 확인)
- [ ] 백업 → 복원 리허설 ([DEPLOYMENT.md](DEPLOYMENT.md) 명령,
      서버 중지 상태에서 복원). 백업에는 사용자 DB뿐 아니라
      `usage.db`와 `model-artifact/`도 포함되는지 확인
- [ ] Vision 동의 전에는 전송 없음, 동의 후 ROI만 전송, 캡 도달 시
      기본 분석은 계속 동작
- [ ] Training Studio: 비관리자 계정에서 관리자 액션 차단,
      활성화/rollback 동작
- [ ] staging 링크 토큰 없이 접근 시 차단, production에서 staging 거부

## 12. 학습형 inference / 장기기록 (2026-12-26 배선)

상세: [AI-INTEGRATION.md](AI-INTEGRATION.md). 활성화 전제 조건:

- [ ] 권리 확보 실사진 + 라벨링 (성별별 목표 각 50장 이상) —
      없으면 `TRAINING_DATA_REQUIRED` 유지, 가짜 점수 금지
- [ ] `clip_pipeline.py` 학습 (기본 SigLIP2 768d) → 품질·편향 검증 → artifact status를
      `QUALITY_VALIDATED` 이상으로 export
- [ ] Training Studio에서 import → 활성화, `/api/inference/health` 확인
- [ ] Docker 이미지 빌드 확인 (vision provisioning 포함):
      `docker build -f standalone/Dockerfile .`
      CI docker job이 빌드 후 컨테이너 실행 smoke까지 수행하므로
      (아래 workflow 수동 반영 이후), 로컬 Docker가 없으면 CI 결과로
      대신 확인한다.
- [ ] Vision 키는 제공자 설정(Vercel/Railway env)에만 설정 — 채팅 금지.
      키가 없으면 장기기록 비교와 AI 맞춤은 비활성으로 표시된다
- [ ] 실기기에서 채점 동의 토글·학습형 카드·장기기록 등록/비교 확인
- [ ] `.github/workflows/ci.yml` 수동 반영: Muse의 GitHub App은
      workflow 파일 push가 차단(403)되어 대신 올릴 수 없다. 로컬
      ci.yml이 원격과 다르면 소유자가 직접 맞춘다 — GitHub 웹 UI에서
      해당 PR head 브랜치의 `.github/workflows/ci.yml`을 열어
      로컬 파일 내용 전체로 교체해 커밋하거나, 로컬 클론에서 파일을
      교체해 본인 자격증명으로 commit·push한다. 반영 후 PR checks의
      docker job에 smoke 단계(production fail-closed, healthz/readyz,
      inference health/analyze, 재시작 후 데이터 보존, 로그·정리)가
      보이는지 확인하고, 실패하면 마지막 "Container logs and cleanup"
      단계의 컨테이너 로그를 본다.
      smoke 범위 주의: production에서는 staging/dev 인증이 거부되므로
      CI 컨테이너만 `NODE_ENV=development` + `STAGING_MODE=1` +
      CI 전용 고정 토큰으로 띄우고 `/data` named volume을 붙인다.
      artifact가 없는 새 볼륨이라 analyze의
      `model_unavailable` + score null이 정상 fail-closed다.
      이 smoke는 JWT production 경로, Supabase 로그인, Railway
      볼륨 실배포, 실기기를 검증하지 않는다 (전부 NOT_VERIFIED 유지).
