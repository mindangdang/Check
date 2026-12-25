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
| `NEUJOH_ENGINE` | — | **현재 미배선** | `.env.example`에만 있고 런타임이 읽지 않는다. 엔진 전환은 §7의 모델 활성화로 한다 |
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
  관리자 보관 위치 참조 문자열이고, embedding(512d)만 DB에 남는다.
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
   `←` A가 더 느좋, `→` B가 더 느좋, `↓`/`Space` 비슷함.
   embedding 있는 샘플이 있어야 쌍이 제안된다.
3. Training Controls에서 arch(prototype/linear/mlp)와
   embedding-only 여부를 고르고 학습 실행 → 모델 목록에서 활성화.
   `legacy로 rollback` 버튼이 비활성화(legacy 복귀)다.

주의: 학습 데이터와 활성 모델은 **관리자 본인의 사용자 DB**에
저장된다. 다른 사용자에게 전역 적용되는 구조가 아직 아니며,
클라이언트 채점 경로도 embedding 입력 전제라 일반 사용자 여정에
연결되어 있지 않다 ([PRODUCTION.md](PRODUCTION.md) §2).

## 5. Encoder 다운로드 (Hugging Face) 와 GPU

embedding 추출은 Python 파이프라인이 한다. 모델 가중치는 첫 실행 시
자동 다운로드된다 (open_clip `pretrained="openai"` 또는 transformers
`openai/clip-vit-base-patch32`). 미리 받아 두려면:

```bash
pip install open-clip-torch pillow numpy        # 또는 transformers torch pillow
huggingface-cli download openai/clip-vit-base-patch32   # 선택, 캐시 선다운로드
python3 training/encoder.py --images a.jpg b.jpg --out training/data/embeddings.json
```

- 다운로드 위치는 기본 HF 캐시(`~/.cache/huggingface`)다. 레포에
  가중치를 커밋하지 않는다.
- **revision 고정과 checksum 기록이 아직 없다.** manifest의
  `encoderRevision`/`encoderChecksum`은 `unverified-local`로 남는다.
  CLIP 라이선스/상업 이용 조건도 배포 전 공식 확인이 필요하다.
- **GPU 주의:** 현재 `training/encoder.py`는 device 선택 코드가 없어
  GPU 서버에서도 CPU로 돈다. head 학습(`train.py`, numpy)은 CPU로
  충분하다. GPU를 실제로 쓰려면 encoder에 device 배선이 먼저 필요하고,
  그 전까지 GPU 서버 비용을 지출할 이유가 없다. 확인 명령:

```bash
python3 -c "import torch; print(torch.cuda.is_available())"  # True여도 현 코드는 CPU 실행
```

## 6. 학습 / 평가 / export

```bash
# 기능 점검 (합성 데이터 — 품질 검증 아님)
python3 training/train.py --synthetic-smoke --out /tmp/model-artifact

# 실데이터 학습
python3 training/train.py --data training/data/dataset.json --arch linear --out model-artifact/
python3 training/train.py --data training/data/dataset.json --arch mlp --embedding-only --out model-artifact-mlp/
```

`dataset.json` 형식은 `training/train.py` docstring 참조:
`samples[{id, subjectGroupId, gender, aestheticTier, embedding[512],
localFeatures|null}]`, `pairs[{aId, bId, label: 1|0.5|0}]`.
**embeddings.json + 라벨을 dataset.json으로 합치는 변환 스크립트는
아직 없다** — 수작업 또는 신규 스크립트가 필요하다.

export 산출물 (`model-artifact/`): `manifest.json`, `head.json`,
`calibration.json`, `feature-schema.json`, `normalization.json`,
`evaluation.json`, `checksum.txt`. 단, **이 artifact를 앱에 import하는
경로가 아직 없다.** 앱 내 활성화는 Training Studio 학습 결과만
가능하다. Python artifact는 오프라인 비교·보관용이다.

평가 지표는 현재 train pairwise accuracy뿐이다 (독립 검증 아님).
held-out 평가는 [BENCHMARK-REPORT.md](BENCHMARK-REPORT.md) 기준을
따르고, 실측 전에는 어떤 수치도 품질 근거로 쓰지 않는다.

## 7. 재학습 / 모델 교체 / rollback

1. 새 샘플·라벨을 추가 등록한다 (기존 subjectGroupId 규칙 유지,
   split 누수 방지).
2. Training Studio에서 다시 학습 → 새 `modelVersion` 생성.
3. 활성화 버튼으로 교체 (원자 교체, 이전 모델은 목록에 남음).
4. 문제가 있으면 `legacy로 rollback` — 즉시 legacy 채점으로 복귀.
5. Python 파이프라인으로 재학습한 경우 artifact 디렉터리를 버전별로
   보관하고 `checksum.txt`로 무결성을 확인한다. 앱 반영은 import
   경로가 생기기 전까지 불가하다.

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
  캡 카운터는 인메모리라 재시작 시 초기화되므로, **제공자 측 사용량
  알림/한도 설정이 최종 방어선**이다. 키 발급 시 함께 설정한다.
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
      서버 중지 상태에서 복원)
- [ ] Vision 동의 전에는 전송 없음, 동의 후 ROI만 전송, 캡 도달 시
      기본 분석은 계속 동작
- [ ] Training Studio: 비관리자 계정에서 관리자 액션 차단,
      활성화/rollback 동작
- [ ] staging 링크 토큰 없이 접근 시 차단, production에서 staging 거부
