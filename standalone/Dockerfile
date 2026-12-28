# 외모체크 독립 배포 이미지 (Railway primary).
# 빌드 컨텍스트는 저장소 루트다. 데이터는 /data 볼륨에 영속한다.
# lockfile 고정(frozen) 설치로 CI와 같은 의존성 그래프를 재현한다.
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

FROM oven/bun:1.3.10
WORKDIR /app
ENV NODE_ENV=production \
    PORT=3000 \
    DATA_DIR=/data \
    MIGRATIONS_DIR=/app/drizzle \
    CLIENT_DIR=/app/standalone/dist/client \
    LOGIN_HTML=/app/standalone/dist/login.html
COPY --from=build /app/standalone/dist ./standalone/dist
COPY --from=build /app/drizzle ./drizzle
COPY standalone/docker-entrypoint.sh ./docker-entrypoint.sh
COPY standalone/scripts ./standalone/scripts
RUN chmod +x ./docker-entrypoint.sh ./standalone/scripts/*.sh \
    && mkdir -p /data/users \
    && chown -R bun:bun /data /app
VOLUME ["/data"]
EXPOSE 3000
# readiness(env·DB·migration)까지 통과해야 healthy다. liveness는 /healthz.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD bun -e "const r = await fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/readyz'); process.exit(r.ok ? 0 : 1)"
ENTRYPOINT ["./docker-entrypoint.sh"]
CMD ["bun", "standalone/dist/server.js"]
