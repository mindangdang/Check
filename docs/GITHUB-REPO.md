# GitHub 단일 레포

외모체크의 모든 소스코드(프론트엔드, 백엔드, 공유 스코어링 엔진, 얼굴
분석, Vision 어드바이저, DB schema·migration, 테스트, 문서, CI)는 이
단일 레포에 있다. 개인 기록 DB(`*.db`), secret(`.env`), 빌드 산출물,
Muse 플랫폼 내부 상태는 포함하지 않는다.

## 레포 최초 생성 (1회)

Muse GitHub App은 레포를 새로 만들 권한이 없어(403 Resource not
accessible by integration), 빈 레포 생성만 계정 소유자가 한다.

1. https://github.com/new 에서 `oemocekeu` 이름으로 **Private** 레포를
   만든다. README·.gitignore·license 초기화는 하지 않는다(빈 레포).
2. Muse GitHub App 설치 설정에서 이 레포를 접근 허용 목록에 추가한다.
3. 이후 소스 push는 Muse가 snapshot push로 수행하거나, 아래 로컬
   git 절차로 직접 push한다.

## 로컬 git으로 직접 push

```bash
# 레포 소스 디렉터리에서
git init -b main
git add -A
git commit -m "feat: 외모체크 전체 소스코드 단일 레포"
git remote add origin https://github.com/mindangdang/oemocekeu.git
git push -u origin main
```

## 검증 (push 전 확인된 것)

```bash
bun install          # bun.lock 기준 설치
bun run typecheck    # tsconfig.standalone.json (shim 타입 연결)
bun test             # 전체 테스트
bun run build        # standalone/dist 번들 (MediaPipe 자산 포함)
AUTH_MODE=dev bun run start   # 로컬 스모크 (개발 전용 인증)
```

CI(`.github/workflows/ci.yml`)가 push/PR마다 타입체크·테스트·빌드를
실행한다. 배포는 `standalone/Dockerfile` + `railway.toml` 기준이며
절차는 [MIGRATION.md](MIGRATION.md)를 참조한다.
