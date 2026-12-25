"""학습 진입점 — clip_pipeline 위임. --synthetic-smoke는 fixture 검증."""
import sys
sys.argv = [sys.argv[0]] + (["smoke"] if "--synthetic-smoke" in sys.argv else sys.argv[1:])
from clip_pipeline import main
if __name__ == "__main__":
    main()
