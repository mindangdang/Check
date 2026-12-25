"""느좋력 학습 파이프라인 패키지.

기존 encoder.py / train.py는 재사용 전제이며, 보완 모듈:
- encoders.py   후보 encoder manifest (CLIP/DINOv2/MobileCLIP/aesthetic)
- dataset.py    hash/중복/group split/manifest/CSV·JSONL
- multitask.py  128-64 MLP + aux heads + distillation (numpy)
- evaluate.py   pairwise/Spearman/Kendall/anchor MAE/반복 SD/ablation
- pipeline.py   명령군 + resume 상태파일
"""
