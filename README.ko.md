<div align="center">

[English](README.md) · 한국어

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/readme/acp-logo-dark.svg">
  <img src="./assets/readme/acp-logo.svg" width="560" alt="Agent Control Plane">
</picture>

**소유자가 맡긴 일을, 소유자가 다시 묻지 않아도 끝날 때까지 끌고 가는 로컬 엔진.**

</div>

## 개요

Agent Control Plane(ACP)은 소유자 한 명이 자기 Mac에서 쓰는 로컬 데몬 `agentcpd`와 CLI `agentctl`입니다. CEO 세션(Hermes)과 프로젝트마다 하나인 CTO 세션(Claude Code)은 Buzz 방과 MCP 소켓으로 서로, 그리고 데몬과 이야기합니다. ACP는 코드를 쓰지 않고 에이전트를 돌리지도 않습니다. 그 일은 CTO와 그 CLI가 합니다. ACP는 일의 장부를 지키고, 단계마다 그것을 맡은 역할에게 보여 주고, GitHub를 지켜보고, CI가 통과한 것을 병합하고, 일이 멈추면 알아야 할 사람에게 알립니다.

설계는 [`docs/prd/FLOW_ENGINE_PRD.md`](docs/prd/FLOW_ENGINE_PRD.md)에 있습니다. 데몬은 감독되는 Node 프로세스 하나와 로컬 SQLite 데이터베이스 하나입니다([ADR-0001](docs/adr/ADR-0001-runtime-and-persistence.md)).

## 동작 방식

| 이름 | 뜻 |
|---|---|
| **item** | 맡긴 일 하나. `w12`처럼 끝날 때까지 같은 번호 |
| **flow** | 일의 종류별 YAML 그래프([ADR-0011](docs/adr/ADR-0011-flows-are-data.md)) |
| **node** | 흐름의 한 단계. item은 한 순간에 한 node에 있음 |
| **step** | item이 node를 한 번 지난 기록. `w12.3` |
| **holder** | step을 끝낼 역할(`cto`, `ceo`, 소유자). 세션이 아님 |

- **흐름은 데이터입니다.** 기본값은 [`flows/`](flows/)에 있고, 프로젝트는 자기 저장소의 `.agent-control-plane/flows/`로 덮어씁니다. 이 파일은 GitHub의 기본 브랜치에서 읽습니다. node 종류: `task`, `split`, `wait`, `switch`, `review`, `run`, `merge`, `ask`, `end`. `agentctl flow check <파일>`로 검사합니다.
- **step은 holder에게 갑니다**([ADR-0012](docs/adr/ADR-0012-events-go-to-the-holder.md)). 열린 step은 그 역할을 가진 세션의 Buzz 채널로 한 번 보입니다. 새 세션에는 새 메시지로 다시 보입니다. 전달과 완료는 다른 사실입니다. step은 결과가 적히거나(`agentctl work done`) 엔진이 GitHub에서 그것을 볼 때 끝납니다.
- **초록이면 병합합니다**([ADR-0013](docs/adr/ADR-0013-review-converges-and-green-means-merge.md)). 엔진이 PR의 검사를 읽고, CI가 통과한 커밋을 병합하고, 실패는 로그와 함께 CTO에게 돌려보냅니다. 위험도가 높은 변경은 다른 회사 모델이 한 번 리뷰하며, 지적은 실패하는 재현이 있을 때만 셉니다.
- **조용한 step은 묻습니다.** 소식이 없는 step은 한 번 묻고, 그다음 CEO에게, 그래도 없으면 소유자에게 알립니다. `agentctl work wait`로 다시 볼 시각을 적습니다.
- **소유자는 필요한 것만 듣습니다.** `ask` node, 끝나거나 버려진 item, 아무도 답하지 않은 멈춤입니다. 알림은 `hermes send`로 나가고 모델을 깨우지 않습니다.
- **어디서 죽어도 남습니다.** 전이 하나는 SQLite 트랜잭션 하나이고, 효과는 실행하기 전에 적고 재시작 뒤에 결과를 알아냅니다.
- **일의 주변.** 장부에서 그린 보드(`agentctl board`), 무거운 작업의 줄(`agentctl load`), 끝난 worktree의 디스크 정리(`agentctl disk`), 옛 대화의 작업을 끊지 않고 새 대화에 모두 넘기는 CTO 교대(`agentctl cto`).
- **하네스 변경은 시험을 통과해야 합니다**([ADR-0014](docs/adr/ADR-0014-harness-changes-must-pass-an-exam.md)). 흐름, brief, 모델을 바꾸면 쓰기 전에 기록한 사례로 비교합니다.

## 요구 사항

- macOS(launchd). CI는 Linux에서 테스트를 돌리고, `tests/macos`에는 launchd나 네이티브 애드온이 필요한 것만 있습니다.
- Node `^22.18.0 || >=24`([`package.json`](package.json)의 `engines`). CI는 `22.23.2`를 씁니다.
- [pnpm](https://pnpm.io/). 설치할 때 `postinstall`이 이 프로젝트의 네이티브 애드온도 빌드하므로([ADR-0010](docs/adr/ADR-0010-native-addon-build-and-load-convention.md)) C/C++ 툴체인이 필요합니다.
- 호스트에 `gh`, `buzz`, `hermes`, `claude`.

## 설치와 빌드

```bash
pnpm install
pnpm rebuild better-sqlite3
pnpm build
```

pnpm의 빌드 승인 게이트가 그 의존성에 걸리므로 `pnpm rebuild better-sqlite3`는 따로 실행합니다. 빌드 결과는 `dist/`에 생깁니다. 패키지는 `agentctl`, `agentcpd`, `agentcpd-state` 세 실행 파일을 제공합니다.

## 빠른 시작

```bash
export ACP_MCP_TOKEN="$(openssl rand -hex 32)"
export ACP_OPERATOR_TOKEN="$(openssl rand -hex 32)"
node dist/daemon/agentcpd.js
```

두 토큰 가운데 하나가 없거나 둘이 같으면 `agentcpd`는 시작하지 않습니다. 다른 셸에서:

| 명령 | 용도 |
|---|---|
| `agentctl work add\|list\|show\|done\|wait\|move\|problem ...` | item과 step. `agentctl work help` |
| `agentctl board [<프로젝트>]` | 장부에서 그린 보드 |
| `agentctl project create <파일>` / `cto create <파일>` | 새 프로젝트의 저장소, 그다음 그 CTO |
| `agentctl cto list\|add\|relaunch\|retire\|finish\|recall ...` | CTO의 생애와 대화 기록 검색 |
| `agentctl load ...` / `agentctl disk [clean]` | 무거운 작업의 줄과 디스크 정리 |
| `agentctl doctor` / `agentctl daemon status` | 상태 |

전체 목록은 `agentctl help`가 보여 줍니다. `work`, `board`, `load`, `disk`는 토큰 없이 `agentcpd.work.sock`으로 데몬에 닿고, 나머지는 `ACP_OPERATOR_TOKEN`을 씁니다.

## 설정과 상태

상태 루트는 `~/.agent-control-plane`입니다(`agentctl`은 `ACP_STATE_DIR`로 바꿀 수 있습니다). `state.sqlite`, `settings.json`, `health.json`, 소켓, work run 로그가 들어 있습니다. 소유자만 읽을 수 있고, 프로젝트 checkout 안에 두면 안 됩니다. `settings.json`은 엔진의 quiet·cap 분, `hermes` 프로그램, GitHub webhook을 정합니다([`deploy/README.md`](deploy/README.md#the-flow-engine-on-this-machine)).

## 운영

사용자별 launchd 작업으로 실행합니다.

```bash
pnpm build
security add-generic-password -U -s com.agentcontrolplane.agentcpd -a ACP_MCP_TOKEN -w
security add-generic-password -U -s com.agentcontrolplane.agentcpd -a ACP_OPERATOR_TOKEN -w
deploy/install-launchd.sh install --app-root "$(pwd)" --node "$(command -v node)"
deploy/install-launchd.sh status        # 그 밖에: start, stop, restart, upgrade, rollback, uninstall
```

업그레이드는 스키마를 옮기기 전에 데이터베이스를 백업하고, 롤백은 봉인된 한 쌍(데이터베이스 백업, 런타임, launchd 세대)을 한꺼번에 되돌립니다. 모든 플래그는 [`deploy/README.md`](deploy/README.md)에, 소유자만 하는 단계는 [소유자 작업](docs/ops/owner-actions.md)에 있습니다.

## 개발

```bash
pnpm gates           # typecheck, lint, build, test — CI가 돌리는 것
```

| 스크립트 | 용도 |
|---|---|
| `pnpm test` | `tests/macos`를 뺀 테스트 |
| `pnpm test:macos` | `tests/macos`: launchd와 네이티브 애드온. Mac에서 손으로 |
| `pnpm typecheck` / `pnpm lint` | `tsc --noEmit` / `eslint .` |

CI는 [`.github/workflows/ci.yml`](.github/workflows/ci.yml)입니다. 작업 하나가 typecheck, lint, build를 돌리고, Linux 샤드 둘이 테스트를 돌리고, 마지막 `verify` 작업이 모두 통과했는지 봅니다. 바꾸기 전에 [CONTRIBUTING](docs/CONTRIBUTING.md)을 읽으세요.

## 프로젝트 구조

| 경로 | 내용 |
|---|---|
| `src/flow` | 엔진: 장부, 흐름, step, 전달, GitHub 읽기, 리뷰, 병합, 보드 |
| `src/project`, `src/cto` | 새 프로젝트와 CTO, CTO 교대와 recall |
| `src/buzz`, `src/outbox`, `src/ingress` | Buzz 채널과 릴레이, 지속 전달, 소유자 ingress |
| `src/session`, `src/registry` | 역할 바인딩, 세션, 프로젝트, canonical CTO claim |
| `src/daemon`, `src/app`, `src/cli`, `src/mcp` | `agentcpd`, 조립, `agentctl`, CEO와 CTO의 MCP 서버 |
| `src/load`, `src/disk`, `src/exam` | 부하 줄, 디스크 정리, 하네스 시험 |
| `src/db`, `src/doctor`, `src/deploy`, `src/core` | SQLite 스키마와 마이그레이션, 상태 점검, 롤백 쌍, 공용 기본 요소 |
| `flows/`, `deploy/`, `native/`, `scripts/`, `tests/` | 기본 흐름, launchd 설치 스크립트, 네이티브 애드온, 저장소 스크립트, 테스트 |

## 문서

[Flow engine PRD](docs/prd/FLOW_ENGINE_PRD.md) · [운영](docs/OPERATIONS.md) · [launchd 배포](deploy/README.md) · [소유자 작업](docs/ops/owner-actions.md) · [보안](docs/SECURITY.md) · [ADR](docs/adr/) · [변경 기록](CHANGELOG.md)

## 라이선스

이 저장소에는 공개된 라이선스가 없습니다. 공개되어 있다고 해서 재사용, 재배포, 배포를 허락한 것은 아닙니다. 조건은 [저장소 소유자](https://github.com/MongLong0214)에게 문의하세요.
