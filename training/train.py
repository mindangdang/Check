"""학습 진입점 — clip_pipeline 위임. --synthetic-smoke는 fixture 검증.
--vnext <cmd>는 vnext_training(Semantic Bank/multi-task/calibration/
ablation A-E)으로 위임한다. 예: train.py --vnext smoke"""
import sys
if "--vnext" in sys.argv:
    sys.argv = [sys.argv[0]] + sys.argv[sys.argv.index("--vnext") + 1:]
    from vnext_training import main
else:
    sys.argv = [sys.argv[0]] + (["smoke"] if "--synthetic-smoke" in sys.argv else sys.argv[1:])
    from clip_pipeline import main
if __name__ == "__main__":
    main()
