# 외모체크 독립 배포 이미지 (Railway primary).
# 빌드 컨텍스트는 저장소 루트다. 데이터는 /data 볼륨에 영속한다.
# lockfile 고정(frozen) 설치로 CI와 같은 의존성 그래프를 재현한다.
#
# 학습형 inference: Python ONNX worker(training/inference_worker.py)를
# 같은 이미지에 넣는다. encoder 자산은 빌드 시 고정 revision으로
# provisioning한다(git에 모델 금지, text tower 제외 — semantic bank는
# artifact에 사전계산되어 들어간다). artifact는 이미지에 넣지 않고
# /data/model-artifact/active.json(볼륨)에 관리자 활성화로 배치한다.
# artifact가 없으면 model_unavailable + score null이며 legacy 점수가
# 그대로 쓰인다 (가짜 점수 금지).
FROM oven/bun:1.3.10 AS build
WORKDIR /app
COPY package.json bun.lock bunfig.toml ./
RUN bun install --frozen-lockfile
COPY client ./client
COPY server ./server
COPY drizzle ./drizzle
COPY standalone ./standalone
COPY tsconfig.base.json ./
RUN bun run standalone/build.ts

# encoder provisioning (vision tower만, checksum manifest 생성)
FROM python:3.12-slim AS encoder
WORKDIR /app
COPY training/encoder_contract.py training/provision_encoder.py ./training/
ARG INFERENCE_ENCODER=siglip2-base-patch16-224
RUN python3 training/provision_encoder.py --encoder "$INFERENCE_ENCODER" --vision-only

FROM oven/bun:1.3.10
WORKDIR /app
# Python worker 런타임 (CPU-only onnxruntime)
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 python3-venv \
    && rm -rf /var/lib/apt/lists/*
COPY training/requirements-worker.txt ./training/requirements-worker.txt
RUN python3 -m venv /app/training/.venv \
    && /app/training/.venv/bin/pip install --no-cache-dir \
       -r training/requirements-worker.txt
COPY training/encoder_contract.py training/inference_worker.py training/clip_pipeline.py training/vnext_training.py ./training/
COPY --from=encoder /app/training/models ./training/models
ARG INFERENCE_ENCODER=siglip2-base-patch16-224
ENV NODE_ENV=production \
    PORT=3000 \
    DATA_DIR=/data \
    MIGRATIONS_DIR=/app/drizzle \
    CLIENT_DIR=/app/standalone/dist/client \
    LOGIN_HTML=/app/standalone/dist/login.html \
    INFERENCE_ENABLED=1 \
    INFERENCE_ENCODER=${INFERENCE_ENCODER} \
    INFERENCE_PYTHON=/app/training/.venv/bin/python \
    INFERENCE_WORKER_PATH=/app/training/inference_worker.py \
    INFERENCE_ARTIFACT_PATH=/data/model-artifact/active.json
COPY --from=build /app/standalone/dist ./standalone/dist
COPY --from=build /app/drizzle ./drizzle
COPY standalone/docker-entrypoint.sh ./docker-entrypoint.sh
COPY standalone/scripts ./standalone/scripts
RUN chmod +x ./docker-entrypoint.sh ./standalone/scripts/*.sh \
    && mkdir -p /data/users /data/model-artifact \
    && chown -R bun:bun /data /app
VOLUME ["/data"]
EXPOSE 3000
# readiness(env·DB·migration)까지 통과해야 healthy다. liveness는 /healthz.
# inference health는 /api/inference/health로 분리한다 (장애 격리).
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD bun -e "const r = await fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/readyz'); process.exit(r.ok ? 0 : 1)"
ENTRYPOINT ["./docker-entrypoint.sh"]
CMD ["bun", "standalone/dist/server.js"]
