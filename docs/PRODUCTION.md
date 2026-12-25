# Production — 아키텍처 결정과 운영 기준

결정과 그 근거를 적는다. 실행 절차는 [OWNER-SETUP.md](OWNER-SETUP.md),
배포 상세는 [DEPLOYMENT.md](DEPLOYMENT.md)·[VERCEL-STAGING.md](VERCEL-STAGING.md),
목표 구조는 [TARGET-ARCHITECTURE.md](TARGET-ARCHITECTURE.md),
통과 기준은 [RELEASE-CHECKLIST.md](RELEASE-CHECKLIST.md)가 원본이다.

## 1. 아키텍처 결정 (현재)

| 결정 | 내용 | 근거/한계 |
|---|---|---|
| Primary 배포 | Railway 단일 서비스(Docker, replica 1) + `/data` 볼륨 | 사용자별 SQLite 파일 전제. 다중 replica는 split-brain이라 금지. 확장이 필요하면 Postgres 전환이 선행 과제 |
| Vercel | Preview staging 전용 | DB가 /tmp 비영속. JWT production 모드는 ephemeral 저장소를 거부(fail-closed) |
| 인증 | Supabase Auth 매직링크 + JWT 검증. Supabase DB는 쓰지 않음 | 인증 모드(JWT/staging/dev) 상호배타, 둘 이상 설정 시 API를 닫음 |
| 데이터 | 사용자별 SQLite 파일 (`DATA_DIR/users/<sha256(userId)>.db`) | 파일 단위 격리. migration forward-only, 롤백은 이전 이미지+백업 복원 |
| 기본 채점 | legacy 엔진. 원본 사진은 기기 내 처리, 서버 전송 없음 | Vision은 사전 동의 시 ROI만 전송. VLM은 Advisor 전용, 채점 호출 0회 |
| 학습형 엔진 | 구현 완료, 기본 비활성. embedding(512d) 입력 전제 채점 경로만 존재 | 학습 데이터 없음. 클라이언트 여정 미연결, 활성 모델은 관리자 DB에만 저장 — 전역 배포 구조 없음 |
| 관리자 기능 | Training Studio는 `ADMIN_USER_IDS`만 (production) | 비어 있으면 전부 차단. Evaluation 액션도 production 기본 차단 |

미배선 사항 (결정으로 오인 금지): `NEUJOH_ENGINE` env는 런타임이
읽지 않는다. Python `model-artifact/`를 앱에 import하는 경로가 없다.
`training/encoder.py`는 GPU를 사용하지 않고 모델 revision을 고정하지
않는다. 셋 다 G3([RELEASE-CHECKLIST.md](RELEASE-CHECKLIST.md)) 선행 과제다.

## 2. 추론 위치 비교 — 브라우저 ONNX vs CPU 서버

학습형 encoder(CLIP ViT-B/32) 추론을 어디서 돌릴지는 **미결정**이다.
실측([BENCHMARK-REPORT.md](BENCHMARK-REPORT.md)) 없이 정하지 않는다.

| 기준 | 브라우저 ONNX (양자화) | CPU 서버 (ONNX Runtime 등) |
|---|---|---|
| 사진 전송 | 없음 — 현 개인정보 정책 그대로 | 원본 또는 crop 전송 필요 → 동의 정책 변경, 전송 구간·서버 보관 정책 신설 필요 |
| latency | 기기 성능 의존. 모델 다운로드(수십 MB급) 후 로컬 추론. 실기기 p95 NOT_VERIFIED | 네트워크 왕복 + 서버 추론. 서버 스펙으로 통제 가능하나 동시성 큐 필요 |
| 비용 | 서버 추론 비용 0. CDN/정적 전송 비용만 | 요청당 CPU 시간 과금. Railway 단일 서비스에 얹으면 채점 부하가 API와 경합 |
| 호환성 | WASM/WebGPU 지원 편차, KakaoTalk 인앱 등에서 실패 가능성. MediaPipe WASM과 메모리 경합 | 브라우저 무관하게 동일 결과. 단 오프라인 불가 |
| 모델 교체 | 정적 자산 배포로 교체. 캐시 무효화 관리 필요 | 서버 배포로 즉시 교체, 버전 통제 쉬움 |
| 보안 | 가중치가 클라이언트에 공개됨 | 가중치 비공개. 단 embedding/점수 API 남용(rate limit) 방어 필요 |
| 현재 구현 | 미구현 (양자화·ONNX 변환 없음) | 미구현 (서버 encoder 없음. 채점은 embedding 입력만 받음) |

GPU 서버는 세 번째 선택지이나, 현 규모(closed beta 전제)와
encoder 코드 상태(GPU 미사용)에서는 비용 근거가 없다. CPU 서버로
부족하다는 실측이 나오기 전에는 검토하지 않는다.

판단 순서: 실데이터로 모델 품질(G3) 먼저 → 실기기 브라우저 추론
latency/실패율 실측 → 부족하면 CPU 서버와 개인정보 정책 변경을
함께 결정. 사진 전송 정책 변경은 소유자 승인 사항이다.

## 3. 보안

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

## 4. 비용

- Vision이 유일한 변동비다. 캡: 사용자 분당 6회, 일 30회, 전역 일
  500회(재시도 포함), 선택적 월 비용 상한(단가 변수 동반 필요).
  카운터가 인메모리라 재시작 시 초기화되므로 제공자 측 사용량
  알림/한도가 최종 방어선이다. 키가 없으면 Vision만 꺼지고
  기본 분석은 동작한다 — 비용 0 운영이 가능하다.
- Railway는 단일 서비스+볼륨 고정비 구조다. replica 증가는
  아키텍처상 금지이므로 비용 상한이 예측 가능하다.
- Vercel은 Preview staging만, Supabase는 Auth만 사용한다.
- 학습 비용: head 학습은 CPU로 충분하고, encoder 추출도 현재
  CPU 실행이다. GPU 지출은 실측 근거가 생기기 전에는 없다.

## 5. 개인정보와 analytics

- 원본 사진: 기본 로컬 처리, 서버 미전송·미저장. Vision 동의 시
  ROI만 전송하고, 학습 샘플은 `imageRef` 참조+embedding만 보관한다.
  EXIF는 encoder 전처리에서 회전 보정 후 제거된다.
- 저장 데이터: 사용자별 DB에 기록·기준선·파생 측정값.
  계정 삭제·export 범위는 G4에서 확정한다 (현재 reset/export 액션은
  있으나 정책 문서 미확정).
- analytics: **현재 어떤 analytics SDK도 없다.** 도입하려면 수집
  항목(사진·embedding·점수 원본 제외 원칙), 동의, 보존 기간을
  먼저 정하고 CSP `connect-src` 변경을 함께 검토한다. 도입 전에는
  서버 구조화 로그와 제공자 사용량 지표만으로 운영한다.

## 6. Backup / Restore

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
