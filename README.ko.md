<!-- Language: [English](./README.md) · **한국어** -->

<p align="center">
  <img src="./assets/icon.png" width="112" alt="vitals-diff" />
</p>

<h1 align="center">vitals-diff</h1>

> 작업 전후 React 앱의 **성능·번들 크기를 명령 한 줄로 비교**하는 Claude Code / Codex 플러그인.

AI 에이전트(또는 사람)가 코드를 수정한 뒤, 그 변경이 성능을 좋게 했는지 나쁘게 했는지
**숫자로** 알려준다. **기준 브랜치(Before)** 와 **현재 작업트리(After)** 를 측정해
**Lighthouse 지표**(Performance Score, FCP, LCP, TBT, Speed Index)와 **번들 크기**를
마크다운 스코어보드로 비교한다.

```
📊 === 작업 전후 성능 비교 리포트 ===
Next.js · 경로 / · mobile · runs 3

| Metric                   | Before (main) | After (feature) | Diff       |
| :----------------------- | :-----------: | :-------------: | :--------: |
| Performance Score        |      82       |       95        | 🟢 +13     |
| First Contentful Paint   |     2.1s      |      1.4s       | 🟢 -0.7s   |
| Total Blocking Time      |     450ms     |      120ms      | 🟢 -330ms  |
| Bundle Size              |    245 KB     |     252 KB      | 🔴 +7 KB   |
```

🟢 = 개선, 🔴 = 회귀.

---

## 동작 방식

feature 브랜치에서, 측정할 앱 디렉토리에서 실행한다. 그러면 엔진이:

1. **기준 브랜치를 `git worktree` 로 스냅샷.** 기준 브랜치(기본 `main`)를 임시 디렉토리에
   체크아웃한다. 사용자의 브랜치·작업트리·미커밋 변경은 **절대 건드리지 않는다** —
   `git stash` / `git checkout` 곡예가 없어 중간에 끊겨도 어정쩡한 상태로 남지 않는다.
2. **양쪽을 프로덕션 빌드.** Before = 기준 worktree, After = 현재 작업트리. 프로젝트의 실제
   `build` 스크립트(또는 직접 지정한 `--build-cmd`)로 빌드한다.
3. **각각 서버 기동 후 측정.** Next.js 는 `next start`, Vite/CRA/정적 빌드는 의존성 없는
   **내장 정적 서버**(SPA `index.html` 폴백 포함)로 서빙. Lighthouse 를 **N회 돌려 중앙값**을
   취해 로컬 노이즈를 완화한다.
4. **번들 크기는 정적 측정** — 빌드 산출물(`.next/static` · `dist` · `build`)의 바이트 합계.
   서버 불필요.
5. **스코어보드 출력 후 정리.** worktree 는 자동 제거되며, `Ctrl+C`/종료 시에도 정리가 돌아
   서버나 임시 체크아웃이 남지 않는다.

### 단일 레포 / 모노레포

`vitals-diff` 는 **git 루트**(worktree 단위)와 **앱 디렉토리**(빌드/측정 단위)를 분리한다:

- **단일 레포** — 프로젝트 루트에서 실행(둘이 동일).
- **모노레포** — worktree 에는 레포 전체가 체크아웃되고, 대상 앱(예: `apps/web`)만 빌드한다.
  `node_modules` 는 **루트 + 앱 레벨 모두 심링크**로 재사용하므로 pnpm 워크스페이스 / npm
  호이스팅이 그대로 동작한다. 내부 워크스페이스 패키지 빌드가 선행돼야 하면 `--build-cmd` 로
  git 루트에서 빌드를 돌린다(예: Turborepo).

## 신뢰할 수 있는 이유

- **비파괴적 · 크래시 세이프** — `git worktree` 사용. 브랜치를 바꾸거나 변경을 stash 하지 않는다.
  언제든 중단해도 임시 worktree 정리만 필요하며 그건 자동이다.
- **dev 서버가 아닌 프로덕션 빌드 측정** — 사용자가 실제로 받는 결과를 잰다.
- **노이즈 완화** — Performance Score 는 로컬에서 흔들린다. `--runs N`(기본 3) 중앙값으로 안정화.
- **결정적 번들 지표** — 빌드 산출물 바이트 합계. 상대 비교에 적합.
- **한계도 솔직히 명시**(아래 참고) — 로컬 점수는 절대값이 아니라 상대 지표다.

## 설치

### Claude Code

```
/plugin marketplace add kaen7/vitals-diff
/plugin install vitals-diff
```

### Codex

```
/plugin marketplace add kaen7/vitals-diff
/plugin install vitals-diff
```

## 사용법

측정할 앱 디렉토리에서:

- **Claude Code (슬래시 커맨드):** `/vitals-diff --base main --route /`
- **직접 실행:**
  ```bash
  node <플러그인경로>/scripts/compare-perf.mjs --base main --route /
  ```

첫 실행 시 측정 의존성(`lighthouse`, `chrome-launcher`)이 플러그인 내부에 자동 설치된다(잠깐 소요).

### 옵션

| 옵션                | 설명                                                   | 기본                |
| ------------------- | ------------------------------------------------------ | ------------------- |
| `--app <dir>`       | 빌드/측정할 앱 디렉토리(모노레포)                      | 현재 디렉토리       |
| `--base <branch>`   | 비교 기준 브랜치                                       | `main`              |
| `--route <path>`    | 측정할 경로                                            | `/`                 |
| `--runs <n>`        | Lighthouse 반복(중앙값)                                | `3`                 |
| `--build-cmd "<c>"` | 커스텀 빌드 명령(git 루트에서 실행, 모노레포 Turbo 등) | 앱 `build` 스크립트 |
| `--desktop`         | 데스크톱 폼팩터                                        | 모바일              |
| `--install`         | worktree 클린 설치(브랜치 간 deps 다를 때)             | node_modules 심링크 |
| `--html` / `--json` | HTML 리포트 저장 / JSON 출력                           | off                 |

### 모노레포 예시

```bash
# apps/web 측정, 내부 워크스페이스 빌드는 루트에서 Turbo 로
node <플러그인경로>/scripts/compare-perf.mjs \
  --app apps/web --build-cmd "pnpm --filter web build"
```

## 요구사항

- **Node ≥ 18**
- 로컬에 **Chrome 또는 Chromium** (없으면 `CHROME_PATH=/path/to/chrome` 지정)
- 대상은 **git 레포**여야 하고 **기준 브랜치가 존재**해야 함
- 측정은 **프로덕션 빌드**(`build`) 기준 (dev 서버 아님)

## 한계

- Lighthouse Performance Score 는 로컬 환경 노이즈가 있다. **절대값보다 상대 변화**로 보고,
  안정성이 필요하면 `--runs` 를 늘린다.
- 번들 크기는 산출 폴더 전체 바이트 합계(gzip 전) — 상대 비교에 적합하다.
- 브랜치 간 의존성이 다르면 `--install` 로 worktree 를 클린 설치해야 정확하다.

## 라이선스

MIT
