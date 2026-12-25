# 외모체크 독립 배포 이미지 (Railway 등 컨테이너 플랫폼용).
# 빌드 컨텍스트는 저장소 루트다. 데이터는 /data 볼륨에 영속한다.
FROM oven/bun:1.3.10 AS build
WORKDIR /app
COPY standalone/package.json ./package.json
RUN bun install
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
VOLUME ["/data"]
EXPOSE 3000
CMD ["bun", "standalone/dist/server.js"]
