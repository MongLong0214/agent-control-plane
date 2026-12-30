<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/acp-logo-dark.svg">
    <img src="assets/readme/acp-logo.svg" alt="Agent Control Plane" width="500">
  </picture>
</h1>

[English](README.md) · [첫 실행](#내-mac에서-돌려-보기) · [자주 쓰는 명령](#자주-쓰는-명령) · [흐름](#흐름-바꾸기) · [안전](#github-연결-전-확인할-점)

Agent Control Plane(ACP)은 코딩 에이전트의 세션이 바뀌어도 맡긴 일을 추적하고,
GitHub 풀 리퀘스트(PR)가 검사를 통과하면 병합까지 할 수 있는 로컬 데몬입니다.

에이전트가 PR을 올리고 세션을 끝내면 지속적 통합(CI) 결과를 챙기고 다음 에이전트에게 일을 다시 설명해야 합니다.
ACP는 처음 맡긴 일을 보드에 남깁니다. CI가 실패하면 현재 담당자에게 수정을 맡기고, 병합되면 어느 PR로 끝났는지 기록합니다.

**한 사람이 Mac 한 대에서 쓰는 도구입니다.** 기본 흐름에서는 GitHub 명령줄 도구(`gh`)에 로그인한 계정으로
추가 확인 없이 병합할 수 있습니다. 신뢰하는 저장소와 에이전트만 연결하세요.

## 내 Mac에서 돌려 보기

Git, Node.js(22.18.0 이상의 22.x 또는 24 이상), pnpm 10, macOS의 `sqlite3`, Python 3, Xcode 명령줄 도구가 필요합니다.
저장소 루트에서 실행하세요. 폴더 경로에 공백이 있으면 네이티브 모듈 `peercred`를 빌드할 때 실패할 수 있습니다.

```bash
pnpm install --frozen-lockfile
pnpm build
bash docs/first-item.sh
```

[예제](docs/first-item.sh)는 임시 홈에서 실제 데몬(`agentcpd`)과 명령줄 도구(`agentctl`)를 띄우고 빈 저장소를 `acme/widget`으로 등록합니다.
스크립트가 담당자 역할을 하고 [테스트용 gh](tests/process/fake-gh-merge.ts)가 GitHub 응답을 대신합니다.
GitHub 계정이나 모델, 메신저는 필요 없습니다. 예제가 끝나면 데몬을 끄고 임시 홈을 지웁니다.

### 로그인 오류 하나를 맡기면

로그인 화면이 반복해서 뜨는 오류를 작업(`item`) 한 건으로 등록합니다. 작업 번호는 `w1` 그대로이고
단계(`step`)가 바뀔 때마다 `w1.1`, `w1.2`처럼 뒷번호가 올라갑니다.

```console
$ agentctl work add "Fix login loop" --project widget
w1 open at triage, open step w1.1

$ agentctl board
widget  예정 0 · 대기 0 · 진행 1 · 확인 0 · 결정 필요 0 · 완료 0 · 장부 밖 0
```

프로젝트를 맡은 코딩 에이전트를 **CTO**라고 부릅니다. 데몬이 CTO에게 보내려고 준비한 메시지의 첫 두 줄입니다.
예제에서는 실제 에이전트에게 전송하지 않습니다.

```text
[work step w1.1] Fix login loop
project widget (widget) · flow code · node triage
```

PR 하나로 고칠 수 있다고 판단해 `one`이라고 답합니다. 분류(`triage`)가 끝나고 구현(`build`)이 시작됩니다.

```console
$ agentctl work done w1.1 one
w1 open at build, open step w1.2
```

데몬을 끈 사이에 테스트용 GitHub에 `fix/w1-login` 브랜치로 7번 PR이 올라오고 검사를 통과합니다.
데몬을 다시 켜면 그 안의 엔진이 브랜치 이름에서 `w1`을 찾아 작업에 PR을 연결합니다.
검사 결과를 읽고 병합한 뒤 PR 상태를 다시 확인하면 보드의 `진행 1`이 `완료 1`로 바뀝니다. 아래에서 시각, 메모, 변수는 생략했습니다.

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

새 커밋을 확인한 엔진이 CTO의 답을 따로 기다리지 않고 구현 단계를 `ok`로 닫았습니다.
작업 전체가 `done`이 된 근거는 `evidence pr:7`입니다. 7번 PR이 병합된 걸 확인했다는 뜻입니다.

## 자주 쓰는 명령

`bash docs/first-item.sh --shell`로 예제를 다시 돌리면 임시 저장소에서 셸이 열립니다.
두 번째 일은 직접 맡기고 답해 보세요. `chore` 흐름에서는 답변이 완료 근거가 됩니다.

```bash
agentctl work add "왜 반복됐나?" \
  --project widget --flow chore
agentctl work list --waiting cto
agentctl work done w2.1 done \
  --set answer="/login으로 다시 이동"
agentctl work show w2
```

| 확인할 것 | 예제 셸에서 실행할 명령 |
| --- | --- |
| 결정할 일과 멈춘 일 | `agentctl work brief` |
| 프로젝트별 보드 | `agentctl board widget` |
| 스크립트에서 읽을 보드 데이터 | `agentctl board widget --json` |
| 단계별 이력과 변수의 전체 값 | `agentctl work show w1 --full` |
| 실행 중이거나 대기 중인 작업 | `agentctl load` |

`agentctl work --help`에서 선행 작업 지정(`plan`), 다시 확인할 시각 지정(`wait`), 문제 보고(`problem`), 단계 이동(`move`) 방법을 볼 수 있습니다.
`w1.1`에 뒤늦게 답해도 `w1.2`가 닫히지 않으니 현재 단계 번호를 쓰세요. `exit`로 나가면 예제가 멈추고 임시 기록도 지워집니다.

## 담당자가 바뀌거나 소식이 끊기면

**소유자**는 목표를 정하고 질문에 답하는 사용자입니다. **CEO**는 여러 프로젝트를 조율하고 CTO가 막히면 다음에 할 일을 정하는 에이전트입니다.
엔진은 단계가 바뀔 때마다 그 기록과 다음에 실행할 동작을 SQLite에 함께 저장합니다.

- **CTO가 바뀌면** 맡고 있던 단계가 새 담당자의 대기열에 들어갑니다. [인수인계](src/cto/)에는 메모와 로컬 변경 목록,
  원래 프로세스에서 계속 실행 중인 작업의 상태도 담을 수 있습니다. 이전 세션의 타이머는 옮겨지지 않습니다.
- **한 시간 동안 소식이 없으면** 기본 설정상 담당자에게 결과나 다시 확인할 시각, 막힌 이유를 묻습니다.
  응답을 작성 중이면 더 기다릴 수 있습니다. 담당자가 없거나 계속 답이 없으면 요약에 표시하고 CEO나 소유자에게 알릴 수 있습니다.
- **무거운 작업**을 [heavy](deploy/heavy)로 실행하면 데몬의 [스케줄러](src/load/)가 프로세서 부하, 메모리 여유,
  프로젝트별 한도를 보고 순서를 정합니다. 따로 실행한 명령은 이 대기열을 거치지 않습니다.

## 흐름 바꾸기

흐름(`flow`)은 YAML 파일에 여러 단계(노드)를 연결해 둔 것입니다. 다음은 [기본 코드 흐름](flows/code.yaml)에서
CTO에게 [작업 지시문](flows/briefs/build.md)을 주는 노드입니다. `in`은 필수 입력이고 `maybe`는 값이 있을 때만 전달합니다.

```yaml
  build:
    kind: task
    to: cto
    brief: briefs/build.md
    in: [request]
    maybe: [paths, findings, ci_log, tried]
    sets: [pr]
    next: { ok: ci, rethink: plan }
    max: 3
    over: plan
```

CI가 실패하면 `build`로 돌아갑니다. 읽어 온 로그가 있으면 함께 보냅니다. 충돌은 `sync`에서 풉니다.
엔진이 `build`를 세 번 거치면 다음 차례에는 `plan`에서 방법을 다시 짭니다.
`plan`도 두 번 거치면 다음에는 `ceo`에서 판단을 기다립니다. 이렇게 우회할 때마다 해당 노드의 횟수를 처음부터 다시 셉니다.

- `task`는 에이전트에게 맡기고 `ask`는 소유자에게 묻습니다. `run`은 재시작 때 다시 실행해도 되는 명령에 씁니다.
- `split`은 하위 작업을 만들고 `switch`는 값에 따라 다음 단계를 고릅니다. `wait`은 GitHub 상태를 확인합니다.
- `review`는 변경을 검토하고 `merge`는 병합을 시도합니다. `end`에서는 병합된 PR, 모두 끝난 하위 작업, 비어 있지 않은 답변 중 하나가 필요합니다.

한 번에 끝낼 일은 [chore](flows/chore.yaml), CEO에게 맡길 결정은 [decide](flows/decide.yaml),
실제 GitHub 저장소와 담당 에이전트를 새로 마련하는 일은 [project](flows/project.yaml)를 참고하세요.

`code`를 바꾸려면 YAML 파일을 대상 저장소의 `.agent-control-plane/flows/code.yaml`로 복사하세요.
`flow: code`는 그대로 두고 노드를 바꿉니다. 지시문을 따로 쓴다면 그 옆의 `briefs/` 폴더에 둡니다.
새 흐름을 만들 때는 `inspect.yaml`에 `flow: inspect`처럼 이름을 맞추고 `--flow inspect`로 선택합니다.

예제 셸에서 `agentctl flow check .agent-control-plane/flows/code.yaml`로 복사본을 검사해 보세요.
엔진은 로컬 저장소의 작업 폴더나 GitHub 저장소의 기본 브랜치에서 흐름을 읽습니다. 처음 동기화하기 전에는 내장 흐름을 쓸 수 있습니다.
진행 중인 작업도 다음 단계부터 바뀐 흐름을 따를 수 있습니다.

## GitHub 연결 전 확인할 점

**데몬의 `gh` 로그인 계정이 가진 병합 권한을 엔진도 씁니다.** 데몬이 뜰 때와 GitHub 결과를 기다리는
단계에 들어갈 때, 그리고 5분마다 상태를 읽습니다. 웹훅이 오면 다시 읽을 수도 있습니다.

- 그 계정으로 같은 저장소에 PR을 열 때 브랜치 이름에 `fix/w1-login`처럼 작업 번호를 넣거나 본문 한 줄에 `w1`만 쓰면 열린 작업과 연결됩니다.
  초안이 아닌 PR의 새 커밋으로 `build`가 끝날 수 있습니다. 도중에 요청이 바뀌었다면 새 단계에 직접 답해야 합니다.
- CTO가 배정됐거나 `cto` 설정이 있는 프로젝트의 주 저장소에서는 처음 확인한 뒤 그 계정이 연 PR이
  초안이 아니면 **작업 번호가 없어도** 자동으로 병합될 수 있습니다. `build`를 마칠 때 `--set pr=7`로 직접 지정하면 작성자가 달라도 추적합니다.
  CTO가 자리를 비워도 연결된 PR은 계속 확인합니다.
- 엔진은 CI를 다시 확인하고 검사한 커밋을 지정해 병합합니다. 커밋이 바뀌면 CI로 돌아갑니다.
  건너뛴 검사와 중립 판정은 통과로 셉니다. 검사가 하나도 없으면 `.agent-control-plane/work.yaml`에 `ci: none`을 적어 둔 경우에만 통과합니다.
- `code`에서는 분류할 때 `--set risk=high`로 표시하거나 위험 경로의 파일을 바꾸면 리뷰합니다. `work.yaml`의 `high` 목록을 지정하면
  마이그레이션, `schema.sql`, `deploy/`를 포함한 [기본 목록](src/flow/project-settings.ts)을 대체합니다.
- 리뷰에는 Codex나 Claude Code가 필요합니다. 작성에 쓴 모델과 다른 회사의 모델을 먼저 시도하고 여의치 않으면 바꿉니다.
  엔진이 PR에서 실패를 재현한 경우에만 `build`로 돌려보냅니다. 통과한 변경이 그대로라면 다시 리뷰하지 않습니다.
  한 작업에 모델 리뷰가 두 차례 기록되면 이전 실패만 다시 확인합니다. 판정 없이 끝난 리뷰는 재시도합니다.

**PR의 내용도 신뢰할 수 있어야 합니다.** [리뷰](src/flow/review/run.ts)는 저장소별 준비 명령(`setup`)과 지시문을 PR에서 읽습니다.
준비 명령과 실패를 재현하는 명령이 Mac에서 직접 실행될 수 있습니다. 로컬에서 단계를 옮겨 리뷰를 건너뛸 수 있고,
외부에서 병합한 PR도 완료로 인식합니다. GitHub의 브랜치 보호 규칙은 유지하세요.

## 예제 밖에서 쓰려면

Buzz와 Hermes가 없어도 보드를 보고 단계마다 직접 답하거나 PR을 추적할 수 있습니다.
[**Buzz**](src/buzz/)는 서명한 메시지를 주고받는 서비스입니다. Claude Code가 CTO 역할을 넘겨받으려면 Buzz 채널이 필요합니다.
**Hermes**는 에이전트 플랫폼입니다. 게이트웨이가 CEO 역할을 맡을 수 있고 명령줄 도구는
[소유자 알림](src/flow/owner-notices.ts)을 텔레그램에 보냅니다. 전송에 실패하면 엔진이 재시도합니다.
이 구성에는 저장소 밖에서 마련한 계정과 대화방, 연동 파일이 필요합니다. CTO를 띄울 때 tmux를 쓰며 Claude Code가 건별 확인 없이 일할 수 있습니다.

1. 데몬의 환경 변수 `ACP_MCP_TOKEN`(모델 컨텍스트 프로토콜용)과 `ACP_OPERATOR_TOKEN`에 서로 다른
   비밀값을 넣습니다. `USER` 또는 `ACP_OPERATOR_ACTOR`를 설정하고 `node dist/daemon/agentcpd.js`로 시작합니다.
2. 같은 홈을 쓰는 다른 터미널에서 저장소 루트로 이동하세요. `agentctl` 자리에 `node dist/cli/agentctl.js`를 쓰면 됩니다.
   `node dist/cli/agentctl.js project register widget "$HOME/widget" widget`은 기존 저장소를 이름과 식별자가 모두 `widget`인 프로젝트로 등록합니다.
   등록만으로 에이전트가 뜨지는 않습니다. 등록할 때는 클라이언트에도 `ACP_OPERATOR_TOKEN`을 설정하거나
   `ACP_OPERATOR_TOKEN_FILE`로 본인만 읽을 수 있는 토큰 파일을 지정하세요. 두 값이 다 있으면 앞의 것을 씁니다.
3. 터미널에서 띄운 데몬은 Ctrl+C로 끕니다. `~/.agent-control-plane/`의 데이터베이스, 로그, 백업을 보호하세요.
   작업 소켓은 소유자 전용(`0600`)이지만 작업 명령은 토큰이나 역할을 검사하지 않습니다.
   같은 계정으로 실행한 프로세스라면 작업을 바꿀 수 있습니다.

[launchd 설치 스크립트](deploy/install-launchd.sh)는 기본적으로 키체인의 `com.agentcontrolplane.agentcpd`에서
두 토큰을 읽고 `~/.local/bin/agentctl`을 설치할 수 있습니다. `uninstall`로 설치를 해제해도 데이터베이스와 백업은 남습니다.
이전 버전으로 되돌리려면 데이터베이스와 실행 환경을 한 쌍으로 봉인한 백업의 식별자, 따로 보관한 검증값,
예상 스키마 버전과 서비스 세대, Node.js 버전이 필요합니다.

## 개발

[명령줄 도구](src/cli/)가 [데몬](src/daemon/)에 요청하면 [엔진](src/flow/)이 [SQLite에 기록한 작업](src/db/schema.sql)을 진행합니다.
테스트와 [시험 사례 하나](exam/cases/agent-control-plane-1611/case.yaml)를 확인하려면 이 저장소를 `origin`으로 두고 전체 이력을 받은 복제본에서 실행하세요.

```bash
pnpm test
node dist/cli/agentctl.js \
  exam check agent-control-plane-1611
```

위 명령은 모델을 부르지 않습니다. 채점 명령이 수정 전에는 실패하고 수정 후에는 통과해야 시험에 쓸 수 있는 사례입니다.
흐름과 지시문을 묶어 하네스라고 합니다. [하네스 시험](src/exam/)은 따로 남겨 둔 사례로 하네스를 바꾸기 전과 후의 성적을 비교합니다.

이 예제에서는 실제 GitHub, launchd, Buzz, Hermes, 모델 호출을 검증하지 않았습니다.
[기여 안내](docs/CONTRIBUTING.md)와 [보안 안내](docs/SECURITY.md), [흐름 설계서](docs/prd/FLOW_ENGINE_PRD.md)도 참고하세요.
