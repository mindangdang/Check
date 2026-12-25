# 학습형 느좋력 엔진 (neujoh-learned-1.0.0)

상태: **IMPLEMENTATION_COMPLETE / TRAINING_DATA_REQUIRED**
실제 학습 사진이 아직 없어 MODEL_TRAINED(실데이터)·QUALITY_VALIDATED·
READY_FOR_ACTIVATION은 아니다. 합성 데이터 수치는 품질 검증이 아니다.

## 아키텍처

```
Camera/Gallery → 전처리(EXIF 보정·crop) → Frozen CLIP ViT-B/32 (512d)
                                        + MediaPipe 저차원 feature 8 + mask 8
                                        = 528d fusion → Scoring Head → Calibration → 0~100
VLM은 Advisor 전용 (채점 VLM 호출 0회)
```

- Encoder: CLIP ViT-B/32 (512d, freeze). MobileCLIP/SigLIP 비교는
  실데이터 확보 후. 브라우저 양자화 추론 vs 서버 CPU ONNX vs GPU 서버는
  실측 전 미결정 — 현재는 embedding을 입력받는 채점 경로만 구현되어 있고,
  기본 엔진은 legacy다 (`NEUJOH_ENGINE` flag: legacy/prototype/learned).
- Head 비교: Prototype(성별별/공통) → Linear pairwise → MLP(528→64→16→1,
  약 3.5만 파라미터). embedding-only vs feature fusion 모두 지원.
- Loss: pairwise BCEWithLogits(label 1/0.5/0) + anchor interval loss
  (exceptional 95–100 / high 85–94 / ordinary 70–84 / needs_styling <70)
  + L2. bias는 pairwise에서 상쇄되어 0 고정, 절대 기준은 calibration.
- Calibration: sigmoid(center/temperature grid fit) 또는 piecewise linear.
  학습과 분리된 calibration set 사용이 원칙.
- 성별: shared head 우선, 성별 prototype 분리 지원. 성별 가감점 없음,
  이미지에서 성별 추론 금지.
- Split: subjectGroupId 단위 train/validation/calibration/test (누수 방지).

## 데이터 거버넌스

- 학습 이용 권한이 확보된 사진만 등록. 공개 SNS 사진 ≠ 학습 권한.
- 무단 Instagram 크롤러 없음. 사용자 서비스 사진은 별도 명시 동의 없이
  학습 사용 금지.
- 원본 이미지 서버 미저장: imageRef 참조 + embedding 파생 벡터만.
- EXIF 회전 보정 후 메타데이터 제거 (`training/encoder.py`).
- 학습 이미지·embedding cache는 공개 저장소에 커밋하지 않는다 (.gitignore).
- 관리자 액션은 서버 게이트: production은 `ADMIN_USER_IDS`만,
  staging(토큰)/dev 로컬 허용 (`standalone/app.ts` TRAINING_ACTIONS).

## 사용법

관리자 화면: 앱 개발자 경로(#/dev) 하단 Training Studio —
Reference Library 등록, Pairwise Labeling(←/→/↓/Space),
Active Learning 제안, 학습 실행, 모델 활성화/rollback.

Python 파이프라인 (GPU 서버 권장, head 학습은 CPU로 충분):

```bash
pip install open-clip-torch pillow numpy   # embedding 추출 환경
python3 training/encoder.py --images a.jpg b.jpg --out embeddings.json
python3 training/train.py --data dataset.json --arch linear --out model-artifact/
python3 training/train.py --synthetic-smoke   # 기능 테스트
```

dataset.json 형식은 `training/train.py` docstring 참조.
모델 artifact: manifest/head/calibration/feature-schema/normalization/
evaluation + checksum. 활성화는 원자 교체, rollback은 비활성화(=legacy).

## 미검증

- 실제 레퍼런스 데이터 없음 → pairwise 정확도·반복 SD·latency·메모리·
  shortcut(배경/조명/화질) 강건성 전부 NOT_VERIFIED.
- CLIP 라이선스/상업 이용 조건은 배포 전 공식 확인 필요.
- 브라우저 내 encoder 추론(양자화 ONNX) 미구현 — 현재 채점은
  embedding 입력 전제. 서버 추론 선택 시 사진 전송 동의 정책 변경 필요.
