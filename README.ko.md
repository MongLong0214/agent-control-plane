<h1><picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/readme/acp-logo-dark.svg">
  <img src="assets/readme/acp-logo.svg" alt="Agent Control Plane" width="500">
</picture></h1>

[English](README.md) · [예제](#내-mac에서-돌려-보기) · [첫 PR](#평소-쓰는-에이전트에게-맡기기) · [병합 조건](#어떤-pr을-병합하나) · [명령 모음](#자주-쓰는-명령)

Agent Control Plane(ACP)은 코딩 에이전트가 세션을 닫은 뒤에도 맡긴 일을 추적합니다. 한 사람이 Mac 한 대에서 쓰는 도구입니다.
백그라운드에서 실행되는 데몬이 GitHub 풀 리퀘스트(PR)의 지속적 통합(CI) 결과를 확인하고 병합까지 맡을 수 있습니다.
별도로 세션 관리를 설정하지 않으면 에이전트는 직접 실행합니다. 저장소를 등록해도 새 에이전트가 뜨거나 열어 둔 세션에 연결되지는 않습니다.

> **ACP는 병합 전에 묻지 않습니다.** 데몬이 쓰는 GitHub 명령줄 도구(`gh`)의 로그인 계정으로 병합합니다.
> 작업 번호를 적은 PR은 CI를 통과하면 병합됩니다. 담당 에이전트까지 배정하면 그 계정으로 새로 연 PR은 **작업 번호가 없어도 병합됩니다.**
> [아래 실습](#평소-쓰는-에이전트에게-맡기기)에서는 담당 에이전트를 배정하지 않습니다.<br>
> **초안은 병합하지 않습니다.** 먼저 검토하려면 초안으로 여세요. 초안을 지원하는 저장소에서는 [이미 연 PR도 초안으로 돌릴 수 있습니다](https://cli.github.com/manual/gh_pr_ready).<br>
> 해당 저장소에서 `gh pr ready <n> --undo`를 실행하세요. `<n>` 자리에 PR 번호를 넣습니다.

## 내 Mac에서 돌려 보기

Git, Node.js(22.18.0 이상의 22.x 또는 24 이상), [pnpm 10.5.0 이상](https://github.com/pnpm/pnpm/releases/tag/v10.5.0), Python 3, Xcode 명령줄 도구가 필요합니다.
네이티브 모듈을 빌드하므로 경로에 공백이 없는 폴더에 받으세요. pnpm 10.5.0, 10.34.5, 11.24.0에서 확인했습니다.

```bash
git clone https://github.com/MongLong0214/agent-control-plane.git
cd agent-control-plane
pnpm install --frozen-lockfile
pnpm build
bash docs/first-item.sh
```

[예제](docs/first-item.sh)는 임시 홈에서 실제 데몬과 명령줄 도구를 실행한 뒤 데몬을 끄고 임시 홈을 지웁니다.
스크립트가 에이전트 대신 답하고 [테스트용 `gh`](tests/process/fake-gh-merge.ts)가 GitHub 응답을 흉내 냅니다. 실제 GitHub, 메신저, 모델은 쓰지 않습니다.

### 로그인을 해도 다시 로그인 화면이 뜬다면

이 버그를 작업(`item`) 한 건으로 등록하면 `w1`이라는 번호가 붙습니다. 작업이 거칠 경로를 흐름(`flow`), 경로의 각 지점을 노드(`node`)라고 합니다.
먼저 어떻게 처리할지 분류합니다(`triage`). 지금 답할 차례는 `w1.1`입니다. 단계(`step`)가 바뀌면 뒷번호가 바뀝니다.
현황판(`board`)을 보면 진행 중인 작업이 하나 있습니다.

```console
$ agentctl work add "Fix login loop" --project widget
w1 open at triage, open step w1.1

$ agentctl board
widget  예정 0 · 대기 0 · 진행 1 · 확인 0 · 결정 필요 0 · 완료 0 · 장부 밖 0
```

[보드](src/flow/board.ts)에서 `확인`은 CI나 리뷰, 병합 등의 결과를 기다리는 일입니다. `완료`에는 도중에 취소한 작업도 들어갑니다.
`장부 밖`은 작업에 연결되지 않은 PR이나 열린 단계 없이 일하는 담당 세션을 가리킵니다.

프로젝트에 배정한 코딩 에이전트를 **CTO**라고 부릅니다. 아래 두 줄은 CTO에게 보내려고 쌓아 둔 메시지의 첫 부분입니다.
예제에서는 스크립트가 PR 하나면 된다고 답합니다(`one`). 이제 구현(`build`) 차례입니다.

```console
[work step w1.1] Fix login loop
project widget (widget) · flow code · node triage

$ agentctl work done w1.1 one
w1 open at build, open step w1.2
```

데몬을 끈 사이에 `fix/w1-login` 브랜치로 7번 PR이 올라오고 검사를 통과합니다.
다시 켠 데몬은 브랜치 이름에서 `w1`을 찾아 새 커밋을 확인하고 병합합니다. 아래 출력에서 시각, 메모, 변수는 생략했습니다.

```console
$ agentctl board
widget  예정 0 · 대기 0 · 진행 0 · 확인 0 · 결정 필요 0 · 완료 1 · 장부 밖 0

$ agentctl work show w1
w1 Fix login loop
project widget · flow code · done at end · waiting - · pr 7 · due -
evidence pr:7

step  node    outcome
w1.1  triage  one
w1.2  build   ok
w1.3  ci      pass
w1.4  merge   merged
```

에이전트가 따로 완료 보고를 하지 않아도 `완료 1`로 바뀝니다. `evidence pr:7`은 7번 PR을 다시 읽어 병합을 확인했다는 뜻입니다.

## 평소 쓰는 에이전트에게 맡기기

Claude Code나 Codex 세션에 할 일과 실패한 검사 내용을 직접 전해 주세요. 메신저를 연결하거나 담당 세션을 등록할 필요는 없습니다.

```mermaid
flowchart TD
  T["내가 ACP에 분류 결과를 기록<br/>PR 하나로 처리"] -->|수정 요청| A[에이전트가 구현]
  A -->|PR에 커밋| G[GitHub가 CI 실행]
  G --> D{"ACP 데몬이 확인<br/>CI가 통과했나?"}
  D -->|실패하면 내가<br/>결과를 전달| A
  D -->|통과| M["ACP가 GitHub에<br/>병합 요청"]
```

믿을 수 있는 연습용 저장소를 `$HOME/widget`에 받아 두세요. `origin`이 GitHub를 가리키고 PR에 CI가 돌며 초안을 지원하는 저장소를 고릅니다.
다른 저장소를 쓰려면 이 경로와 아래 명령의 `widget`을 바꾸면 됩니다. 별도 ACP 설정이 없는 저장소에서 시작하세요. `gh`에는 병합 권한이 있는 계정으로 로그인해 둡니다.
**여기부터는 실제 PR이 병합될 수 있습니다.** 아래 절차는 담당 세션을 등록하지 않고 모의 GitHub로 확인했습니다.

### 1. 데몬 켜기

`ACP_*` 환경 변수가 없는 새 터미널에서 빌드한 ACP의 루트로 이동하세요. 끝까지 이 터미널을 열어 둡니다.
[`gh` 설정](https://cli.github.com/manual/gh_help_environment)은 기본 위치인 `~/.config/gh`에 있다고 가정합니다. ACP에만 별도 홈을 줍니다. 출력된 경로를 적어 두세요.

```bash
trial=$(mktemp -d "$HOME/acp.XXXXXX")
echo "$trial"
operator=$(uuidgen)
GH_CONFIG_DIR="$HOME/.config/gh" \
  HOME="$trial" \
  ACP_MCP_TOKEN="$(uuidgen)" \
  ACP_OPERATOR_TOKEN="$operator" \
  node dist/daemon/agentcpd.js &
acp_pid=$!
```

데몬의 환경 변수로 비밀값 두 개를 넘깁니다. `ACP_MCP_TOKEN`은 로컬 모델 컨텍스트 프로토콜(MCP) 연결에, `ACP_OPERATOR_TOKEN`은 저장소 등록 등에 씁니다.
**작업 명령에는 둘 다 필요 없습니다.** 같은 사용자 계정으로 실행한 프로세스는 작업을 바꿀 수 있습니다.

### 2. 저장소를 등록하고 PR 하나로 고칠 일 맡기기

`work socket started`가 보이면 같은 터미널에서 실행하세요. 담당 세션이 없으면 [`DEGRADED`](docs/guide.ko.md#다음-단계로-넘어가지-않을-때)도 함께 뜰 수 있습니다.
`trialctl`은 방금 켠 데몬에 연결할 명령입니다. 프로젝트 이름과 ID는 둘 다 `widget`으로 정합니다. `one`은 분류에 대한 답으로, PR 하나면 된다는 뜻입니다.
`Fix login loop` 자리에 [위험이 낮은](docs/guide.ko.md#리뷰) 작은 수정 사항을 적으세요.

```bash
trialctl() {
  HOME="$trial" node \
    dist/cli/agentctl.js "$@"
}
ACP_OPERATOR_TOKEN="$operator" \
  trialctl project register \
    widget "$HOME/widget" widget
unset operator
trialctl work add "Fix login loop" \
  --project widget
trialctl work done w1.1 one
```

### 3. 에이전트에게 건넬 말

`widget`에서 평소 쓰는 세션에 같은 일을 맡깁니다. 브랜치 이름에 작업 번호를 꼭 넣어 주세요.

> 새 브랜치 `fix/w1-login`에서 로그인 화면이 반복되는 버그를 고쳐 줘. 재발을 잡을 테스트를 추가하고 실행한 뒤 푸시해 줘.
> 내 `gh` 계정으로 **초안 PR**을 열고 번호만 알려 줘. 병합은 ACP에 맡길게.

변경 내용을 살펴보고 병합해도 되면 ACP 터미널에서 초안을 해제하세요. `7`은 에이전트가 알려 준 PR 번호로 바꿉니다.

```bash
(cd "$HOME/widget" && gh pr ready 7)
trialctl work show w1
```

데몬은 5분마다 GitHub를 확인합니다. `trialctl work show w1`을 다시 실행해 `done`과 병합 근거를 확인하세요. 7번 PR이라면 `evidence pr:7`입니다.
CI가 실패하면 어떤 검사가 실패했는지 에이전트에게 알려 주고, 같은 브랜치에 수정 커밋을 올려 달라고 하세요. [진행이 멈췄을 때](docs/guide.ko.md#다음-단계로-넘어가지-않을-때)

### 4. 끄고 지우기

```bash
kill -TERM "$acp_pid"
wait "$acp_pid"
```

이렇게 띄운 데몬은 Mac을 재시동해도 자동으로 켜지지 않습니다. 처음 출력된 폴더의 `.agent-control-plane/`에 SQLite 작업 기록과 저장소 설정 사본이 남습니다.
[기록을 이어서 쓰거나](docs/guide.ko.md#다시-시작하기) 데몬을 끈 뒤 처음 출력된 폴더만 휴지통으로 옮기세요.
`widget` 저장소와 GitHub의 PR은 그대로 남습니다.

## 어떤 PR을 병합하나

- 데몬의 `gh` 계정으로 PR을 열 때 브랜치 이름에 작업 번호를 넣거나 본문 한 줄에 번호만 적으면
  CTO가 없어도 같은 저장소에 열린 작업과 [연결됩니다](src/flow/pr-reader.ts).
- CTO를 배정했거나 `.agent-control-plane/work.yaml`에 `cto`를 지정했다면 주 저장소를 처음 확인한 시점부터 그 계정이 새로 연 PR도 살핍니다.
  연결된 작업이 없고 초안이 아니면 ACP가 직접 작업을 만들어 CI 단계부터 진행합니다.
  에이전트를 실행하지 않아도 `cto` 설정만 있으면 이렇게 동작합니다. 둘 다 없으면 작업 번호가 없는 PR은 건드리지 않습니다.
- `agentctl work add "제목" --project widget --set pr=7`은 [누가 연 PR이든](src/flow/board-canvas.ts) 7번 PR을 따라갑니다. 기본 흐름에서는 CI를 통과하면 병합합니다.
- 병합 직전에 [CI를 다시 확인](src/flow/effects/merge.ts)하고 검사한 커밋을 지정합니다. 커밋이 바뀌면 CI로 돌아갑니다.
  건너뛴 검사와 중립 판정은 통과로 셉니다. 검사가 하나도 없으면 `work.yaml`에 `ci: none`을 설정한 경우에만 통과합니다.
- 분류할 때 `--set risk=high`로 표시하거나 [위험 경로](src/flow/project-settings.ts)의 파일을 바꾸면 [리뷰](docs/guide.ko.md#리뷰)를 거칩니다.
  리뷰 중 PR의 코드가 내 Mac에서 실행될 수 있습니다. 로컬 프로세스가 단계를 건너뛸 수도 있으니 GitHub의 브랜치 보호 규칙을 유지하세요.

## 자주 쓰는 명령

`bash docs/first-item.sh --shell`로 예제를 다시 돌리면 `agentctl`을 쓸 수 있는 임시 셸이 열립니다. `exit`로 나가면 기록이 지워집니다.

- `agentctl work brief`로 막힌 일과 결정할 일을 찾고 `agentctl board widget`으로 프로젝트 전체를 봅니다.
- `agentctl work show w1 --full`로 변수의 전체 값을 봅니다. 같은 셸에서 [두 번째 일도 맡겨 보세요](docs/guide.ko.md#두-번째-작업).

### 에이전트와 메신저를 연결하면

목표를 정하고 질문에 답하는 사용자가 **소유자**입니다. 여러 프로젝트를 조율하는 에이전트(**CEO**)는 CTO가 막혔을 때 다음에 할 일을 정할 수 있습니다.
[**Buzz**](src/buzz/)는 서명한 메시지를 주고받는 서비스입니다. Claude Code가 CTO 역할을 넘겨받으려면 Buzz 채널이 필요합니다.
에이전트 플랫폼 **Hermes**는 CEO를 맡거나 [텔레그램 알림](src/flow/owner-notices.ts)을 보낼 수 있습니다.
둘 다 [별도 설정](docs/guide.ko.md#세션-연결)이 필요합니다. Hermes가 없으면 ACP는 실패한 알림 전송을 재시도합니다.

- 기본 설정에서는 한 시간 동안 소식이 없으면 [진행 상황을 묻습니다](src/flow/stall.ts). 답변을 작성 중이면 더 기다릴 수 있습니다.
- CTO가 바뀌면 새 담당자에게 열린 단계를 다시 보냅니다. 메모, 로컬 변경과 실행 중인 작업의 상태도 [인계할 수 있습니다](src/cto/).
- 빌드 순서를 정해 주는 도구 [`heavy`](deploy/heavy)는 부하, 메모리 여유와 프로젝트별 한도를 봅니다. `agentctl load`로 대기열을 확인하세요.

## 흐름 바꾸기

[기본 흐름](flows/code.yaml)의 구현 단계(`build`) 끝에 있는 세 줄입니다. 결과에 따라 어디로 갈지와 몇 번까지 시도할지를 YAML로 정합니다.

```yaml
    next: { ok: ci, rethink: plan }
    max: 3
    over: plan
```

네 번째 구현 차례에는 계획을 다시 짭니다(`plan`). 계획도 두 번 세우면 다음 차례에는 CEO에게 판단을 맡깁니다.
충돌이 나면 브랜치를 최신 상태로 맞추는 단계(`sync`)로 갑니다. [노드 종류와 흐름 수정·검사 방법](docs/guide.ko.md#흐름-정의)을 참고하세요.

## 개발

[명령줄 도구](src/cli/)가 [데몬](src/daemon/)에 요청하면 [엔진](src/flow/)이 각 단계와 다음에 할 일을 [SQLite](src/db/schema.sql)에 함께 기록합니다.
빌드 후 `pnpm test`로 테스트하세요. 지난 버그로 [흐름과 지시문을 바꾼 효과를 비교](docs/guide.ko.md#하네스-시험)할 수도 있습니다.
자동으로 시작하려면 [launchd 설치와 이전 버전 복구](docs/guide.ko.md#설치와-복구)를 참고하세요.

[기여 안내](docs/CONTRIBUTING.md) · [보안 안내](docs/SECURITY.md) · [흐름 설계서](docs/prd/FLOW_ENGINE_PRD.md)
