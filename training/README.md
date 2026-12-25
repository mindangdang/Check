# 느좋력 학습 파이프라인 (training/)

Frozen encoder embedding + scoring head 학습. 기존 `encoder.py`(CLIP ViT-B/32
추출)와 `train.py`(prototype/linear/MLP 64-16)는 그대로 재사용하고,
아래 모듈이 그 주변을 보완한다. 설계 배경은 `docs/LEARNED-ENGINE.md`.

| 파일 | 역할 |
|---|---|
| `encoder.py` (기존) | CLIP ViT-B/32 embedding 추출, EXIF 보정 |
| `train.py` (기존) | prototype/linear/MLP head 학습, calibration, artifact |
| `encoders.py` | 후보 encoder manifest: CLIP ViT-B/32, DINOv2 ViT-S/14(384d), MobileCLIP-S2(512d, apple-amlr 연구용), LAION aesthetic baseline(768d 입력, scalar 출력). 미확인 revision/license는 `UNKNOWN` |
| `dataset.py` | sha256/perceptual hash(dHash/aHash), exact·near 중복 탐지, subjectGroup+중복 클러스터 group split(누수 방지), manifest/validate, CSV·JSONL import-export |
| `multitask.py` | 128-64 MLP + aux heads(tier 4-class, local feature 8 회귀), pairwise+anchor+aux+distillation loss 조합. numpy 전용, 순수 python forward 포함 |
| `evaluate.py` | pairwise accuracy, Spearman, Kendall tau-b, anchor MAE, 반복 측정 SD, bootstrap CI, ablation 틀 |
| `pipeline.py` | 아래 명령군 + resume 상태파일 |
| `requirements.txt` | core(numpy/Pillow) + 선택(torch/open-clip/transformers) |

## 빠른 확인 (합성 smoke)

```bash
pip install -r training/requirements.txt
python3 training/pipeline.py smoke          # 임시 폴더에서 end-to-end 기능 테스트
python3 training/train.py --synthetic-smoke # 기존 head 3종 smoke
python3 training/encoders.py                # 후보 manifest 출력 (UNKNOWN 포함)
```

합성 수치는 기능 테스트일 뿐 품질 검증이 아니다.

## 실데이터 파이프라인

데이터 형식은 `train.py` docstring 참조
(`samples`: id/subjectGroupId/gender/aestheticTier/embedding/localFeatures,
선택 imagePath/sha256/dhash/split/source/license/consent,
`pairs`: aId/bId/label 1·0.5·0).
CSV/JSONL도 가능: `samples.csv`+`pairs.csv`, `samples.jsonl`+`pairs.jsonl`.

```bash
# 환경 점검 (python/모듈/GPU·CUDA/teacher 키 존재 여부 — 키 값은 출력 안 함)
python3 training/pipeline.py env-check --workdir training/data/run1

# encoder manifest 확인 (실제 다운로드는 --allow-download 명시 시에만)
python3 training/pipeline.py download --encoder clip-vit-b-32 --workdir training/data/run1

# 한 번에: validate→split→embed→distill→train×3→benchmark→calibrate→export→verify
python3 training/pipeline.py all \
  --data training/data/dataset.json --workdir training/data/run1

# 단계별 실행도 가능. 완료 단계는 pipeline-state.json 기준으로 건너뛴다
# (입력 fingerprint가 같을 때만; --force로 재실행)
python3 training/pipeline.py validate --data training/data/dataset.json --workdir training/data/run1
python3 training/pipeline.py split    --data training/data/dataset.json --workdir training/data/run1
python3 training/pipeline.py embed    --data training/data/dataset.json --workdir training/data/run1
python3 training/pipeline.py distill  --workdir training/data/run1   # 키/teacher 점수 없으면 skip
python3 training/pipeline.py train-prototype --workdir training/data/run1
python3 training/pipeline.py train-linear    --workdir training/data/run1
python3 training/pipeline.py train-mlp       --workdir training/data/run1                    # 기존 64-16
python3 training/pipeline.py train-mlp --mlp-kind multitask --workdir training/data/run1     # 128-64+aux
python3 training/pipeline.py benchmark --workdir training/data/run1 --ablation
python3 training/pipeline.py calibrate --workdir training/data/run1 --arch linear
python3 training/pipeline.py export    --workdir training/data/run1 --arch linear
python3 training/pipeline.py verify    --workdir training/data/run1 --arch linear
```

- split 비율: `--train-ratio 0.7 --validation-ratio 0.1 --calibration-ratio 0.1 --test-ratio 0.1`
  같은 `subjectGroupId`와 exact/near 중복(dHash 해밍 ≤ 6)은 클러스터로 묶여
  같은 split에만 들어간다. benchmark는 test→validation 순으로 평가 split을 고른다.
- embedding 추출(`embed`)은 torch+open_clip/transformers가 있는 환경(GPU 서버
  권장)에서만 된다. 없으면 명확히 실패한다 — 가짜 embedding을 만들지 않는다.
  직접 추출: `python3 training/encoder.py --images a.jpg b.jpg --out embeddings.json`
- distillation: teacher 점수 파일(`{sampleId: score}` JSON)을
  `--teacher-scores`로 넘기면 multitask 학습에 soft pairwise + score loss로
  반영된다. 키만 있고 점수가 없으면 skip한다. VLM teacher 자동 호출은 사진
  전송 동의 정책 확정 전까지 구현하지 않는다.
- encoder를 바꾸면(`--encoder dinov2-vit-s-14` 등) embedding dim/공간이
  달라져 head 재학습이 필요하고, `train.py`의 fusion dim(512+16)은
  CLIP ViT-B/32 전제다. MobileCLIP은 apple-amlr(연구용)이라 제품 적용 전
  라이선스 확인 필수. manifest의 `UNKNOWN`은 다운로드 시점에 실제
  revision/checksum/license로 해소해 기록할 것.

## 데이터 거버넌스

- 학습 이용 권한이 확보된 사진만 등록 (`consent`/`license` 필드에 근거 기록,
  없으면 validate 경고). 공개 SNS 사진 ≠ 학습 권한.
- 학습 이미지·embedding cache·artifact는 공개 저장소에 커밋하지 않는다
  (`.gitignore`: `training/data/`, `model-artifact/` 등). workdir은
  `training/data/` 아래에 두는 것을 권장.
- EXIF는 회전 보정 후 버린다. 성별 aux head/추론은 만들지 않는다.
