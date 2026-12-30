# ACP 사용 안내

[한국어 README](../README.ko.md) · [English](guide.md)

## 다시 시작하기

[첫 PR을 맡길 때](../README.ko.md#평소-쓰는-에이전트에게-맡기기) 출력된 폴더가 이 데몬의 홈입니다.
작업 요청, 저장소 경로, 단계별 결과와 앞으로 할 일은 `$trial/.agent-control-plane/state.sqlite`에 남습니다.
저장소 설정 사본도 있으니 폴더 전체를 본인만 볼 수 있게 관리하세요.

데몬을 끈 뒤 같은 작업을 이어 가려면 새 터미널에서 빌드한 ACP의 루트로 이동하세요.

1. `trial`에 적어 둔 폴더 경로를 넣습니다. 새 폴더를 만들고 경로를 출력하는 두 줄은 건너뜁니다.
2. [1단계](../README.ko.md#1-데몬-켜기)의 `operator=$(uuidgen)`부터 실행합니다. 토큰 두 개를 새로 만들고 새 데몬의 프로세스 번호를 기억해 둡니다.
3. `work socket started`가 뜨면 [2단계](../README.ko.md#2-저장소를-등록하고-pr-하나로-고칠-일-맡기기)의 `trialctl` 함수만 다시 정의하고 `unset operator`를 실행합니다.
4. `trialctl work show w1`으로 이전 작업을 확인하세요. 이미 등록된 저장소와 작업이 남아 있습니다. 데몬은 시작할 때 GitHub를 읽고 열린 작업을 다시 추적합니다.

데몬을 끌 때는 이번에 데몬을 띄운 터미널에서 종료 명령을 실행하세요.
위와 같이 `HOME`을 따로 지정하지 않으면 ACP는 기본으로 `~/.agent-control-plane/`을 씁니다. 기존 설치의 데이터는 그대로 두세요.

### 로컬 접근 권한

토큰 두 개를 에이전트에게 건네지 마세요. `ACP_OPERATOR_TOKEN`이 없으면 [명령줄 도구](../src/cli/operator-token.ts)는
`ACP_OPERATOR_TOKEN_FILE`로 지정한 비공개 파일에서 토큰을 읽을 수 있습니다. 작업 명령은 본인만 접근할 수 있는
[별도 소켓](../src/daemon/agentcpd.ts)(`0600`)을 씁니다. 같은 사용자 계정으로 실행한 프로세스라면 CTO 역할이 없어도 단계에 답할 수 있습니다.

CTO에게 [장부 밖 PR을 등록하라는 안내](../src/flow/board-canvas.ts)가 올 수 있습니다. 안내에 적힌 명령을 실행하면 CI 단계에서 바로 시작합니다.
먼저 검토할 PR이라면 **등록하기 전에** 초안으로 돌리세요.

### 다음 단계로 넘어가지 않을 때

- **`waiting cto`가 보이면** 프로젝트 담당자가 답할 차례입니다. 예제처럼 평소 쓰는 세션에 직접 일을 맡겨도 됩니다.
  담당 세션이 없으면 `doctorStatus`에 `DEGRADED`가 표시될 수 있습니다. Buzz 방이 없으면 메신저에 현황을 게시할 수 없습니다.
  이때도 터미널에서 `trialctl board widget`으로 확인할 수 있습니다.
- **`pr -`가 보이면** 아직 PR이 연결되지 않았습니다. 등록한 저장소, PR을 연 계정과 작업 번호를 확인하세요.
  번호는 브랜치 이름에 넣거나 PR 본문 한 줄에 단독으로 씁니다. 데몬이 켜질 때, GitHub 결과를 기다리는 단계에 들어갈 때, 그리고 5분마다 확인합니다.
  [웹훅](../src/flow/webhook.ts)을 설정해 두면 신호가 왔을 때도 다시 읽습니다.
- **`build`에 그대로 있다면** 초안인지 확인하세요. 초안도 작업에 연결되지만 준비 상태로 바꿔야 다음으로 넘어갑니다.
  커밋은 구현 단계가 열린 뒤에 만드세요. 도중에 요청을 고쳤다면 새 단계에 직접 답해야 합니다. `w1.1`에 뒤늦게 답해도 `w1.2`는 닫히지 않습니다.
- **다시 `build`로 왔다면** `trialctl work show w1 --full`에서 실패한 검사를 찾습니다. 로그가 있으면 에이전트에게 함께 전하세요.
  브랜치가 충돌하면 `sync`로 갑니다. 기준 브랜치의 변경을 반영해 새 커밋을 올려 달라고 하세요.
- **`ci`에서 기다린다면** 진행 중이거나 취소된 검사가 있는지 살펴보세요. 검사가 하나도 없어도 기다립니다.
  CI가 없는 저장소라면 `.agent-control-plane/work.yaml`에 `ci: none`을 설정할 수 있습니다. [CI 판정 코드](../src/flow/ci-verdict.ts)

## 두 번째 작업

ACP 루트에서 `bash docs/first-item.sh --shell`을 실행합니다. 열린 임시 셸에서 이번에는 PR 없이 끝낼 수 있는 일을 맡겨 보세요.
[`chore` 흐름](../flows/chore.yaml)은 글로 답하면 끝납니다. 아래처럼 직접 묻고 답해 볼 수 있습니다.

```bash
agentctl work add "왜 반복됐나?" \
  --project widget --flow chore
agentctl work list --waiting cto
agentctl work done w2.1 done \
  --set answer="/login으로 다시 이동"
agentctl work show w2
```

`w2`가 답변을 근거로 완료됩니다. `agentctl board widget --json`으로 보드의 원본 데이터를 볼 수 있습니다.
`agentctl work --help`에서 선행 작업 지정(`plan`), 다시 볼 시각 지정(`wait`), 문제 보고(`problem`), 단계 이동(`move`) 방법도 살펴보세요.
그대로 두고 다음 절의 흐름을 검사하거나 `exit`로 셸을 닫으면 됩니다. 나가면 예제 기록이 지워집니다.

## 흐름 정의

코드를 고칠 때는 [`code.yaml`](../flows/code.yaml), 질문에 답할 때는 [`chore.yaml`](../flows/chore.yaml)에서 시작하세요.
[`decide`](../flows/decide.yaml)는 여러 프로젝트를 조율하는 에이전트에게 결정을 맡깁니다.
[`project`](../flows/project.yaml)는 실제 GitHub 저장소를 만들고 담당 에이전트까지 마련할 수 있습니다.

1. 대상 저장소의 `.agent-control-plane/flows/`에 YAML을 복사합니다. `code`를 바꾸려면 `code.yaml`과 `flow: code`를 그대로 둡니다.
   새 흐름은 `inspect.yaml`에 `flow: inspect`처럼 이름을 맞춥니다. 일을 맡길 때 `--flow inspect`로 고릅니다.
2. 노드와 결과별 목적지(`next`)를 고칩니다. `in`은 필수 입력, `maybe`는 있을 때만 전달하는 입력, `sets`는 답과 함께 기록할 수 있는 값입니다.
   [지시문](../flows/briefs/build.md)을 따로 쓰려면 YAML 옆의 `briefs/` 폴더에 넣으세요.
3. 적용하기 전에 파일을 검사하세요. 예제 셸에는 복사본이 있습니다. 거기서 `agentctl flow check .agent-control-plane/flows/code.yaml`을 실행해 보세요.

GitHub 저장소라면 ACP가 [기본 브랜치의 사본](../src/flow/repo-config.ts)에서 흐름을 읽습니다. 첫 사본이 생길 때까지는 내장 흐름을 쓸 수 있습니다.
작업 브랜치에서 파일을 고치는 것만으로는 적용되지 않습니다. 그 밖의 저장소에서는 로컬 작업 폴더에서 읽습니다.
[바뀐 흐름](../src/flow/flow-source.ts)은 진행 중인 작업에도 다음 단계부터 적용될 수 있습니다.

### 노드 종류

| YAML의 `kind` | 하는 일 |
| --- | --- |
| `task` | 프로젝트 담당자(`cto`)나 조율 담당자(`ceo`)에게 지시문을 보냅니다. |
| `ask` | 소유자에게 묻고 승인이나 수정 요청을 받습니다. |
| `run` | 명령을 실행합니다. 재시작 때 다시 실행해도 되는 명령을 쓰세요. |
| `split` | 하위 작업을 만들고 결과를 기다립니다. |
| `switch` | 값에 따라 바로 다음 노드를 고릅니다. |
| `wait` | GitHub에서 CI 결과나 병합 여부를 확인합니다. |
| `review` | 리뷰어가 PR에서 결함을 찾습니다. |
| `merge` | 검사한 커밋의 병합을 요청하고 GitHub에서 결과를 다시 읽습니다. |
| `end` | PR 병합, 하위 작업 전체 완료, 비어 있지 않은 답변 중 하나를 근거로 작업을 닫습니다. |

[문법 검사](../src/flow/flow-file.ts)를 통과하려면 `end`나 기본 결정 단계인 `ceo`로 갈 길이 있어야 합니다.
`ceo`는 모든 흐름에 내장된 `task` 노드입니다. 순환하는 경로에는 결정을 기다릴 곳이나 횟수 제한을 둡니다.
자동으로 넘어갈 때 `max`를 초과하면 그 노드의 횟수를 0으로 돌리고 `over`에 적힌 곳으로 갑니다.

## 리뷰

[기본 흐름](../flows/code.yaml)에서는 분류 단계에 `--set risk=high`를 붙여 리뷰를 요청할 수 있습니다.
바뀐 파일의 경로도 확인합니다. `.agent-control-plane/work.yaml`의 `high`에 목록을 적으면 마이그레이션, `schema.sql`, 배포 파일을 포함한
[기본 목록](../src/flow/project-settings.ts)을 대체합니다.

모델 리뷰에는 Codex나 Claude Code 명령줄 도구가 필요합니다. 어느 쪽이 코드를 썼는지 알면 다른 쪽을 먼저 시도합니다.
실행할 수 없거나 사용량을 다 썼다면 바꿔 시도할 수 있습니다. 데몬의 홈을 따로 두면 평소 쓰는 모델 설정이 없을 수 있습니다.

- [리뷰어](../src/flow/review/run.ts)가 버그를 보여 줄 명령을 제시할 수 있습니다. PR에서 실제로 실패해야 구현 단계로 돌려보냅니다.
- 이전에 실패한 검사를 먼저 다시 돌립니다. 이미 통과한 변경이 그대로라면 그 판정을 재사용할 수 있습니다.
- 한 작업에서 모델의 판정을 두 번 받으면 그다음부터는 앞서 실패한 검사만 다시 돌립니다.
  판정을 내리지 못하고 끝난 리뷰는 다시 시도합니다.

**믿을 수 있는 코드에만 쓰세요.** 리뷰 지시문과 준비 명령(`setup`)을 PR에서 읽습니다. 준비 명령은 Mac에서 직접 실행되고,
실패를 재현하는 명령도 샌드박스 없이 실행될 수 있습니다. 로컬 프로세스는 리뷰 단계를 건너뛸 수 있고, 외부에서 병합한 PR도 완료로 인식합니다.

## 세션 연결

[저장소를 등록](../README.ko.md#평소-쓰는-에이전트에게-맡기기)하면 작업 번호를 적은 PR을 추적할 수 있습니다.
에이전트에게 할 일을 자동으로 전하려면 CTO 역할을 맡은 세션과 메시지를 전달할 채널이 필요합니다.

- Claude Code를 띄울 때 tmux를 쓰며 건별 확인을 생략할 수 있습니다. [Buzz 채널](../src/cli/buzz-channel.ts)에는 계정과 대화방이 필요합니다.
  [Hermes 게이트웨이](../src/daemon/agentcpd.ts)가 조율을 맡을 수 있습니다. 이 연동에는 저장소 밖에서 준비할 설정이 있습니다.
- [`IN_BAND_MESSAGES_UNSEEN`](../src/doctor/doctor.ts) 경고가 뜨면 CTO의 Buzz 채널을 확인하세요.
  10분이 지나도록 전송을 한 번도 시도하지 못한 지시나 알림이 대기열에 남아 있다는 뜻입니다.
- CTO가 바뀌면 열린 작업을 새 담당자에게 다시 보냅니다. [인계 자료](../src/cto/handover-facts.ts)에는 메모, 로컬 변경, 열린 단계와
  이전 프로세스에서 여전히 돌아가는 작업의 상태를 담을 수 있습니다. 세션 타이머는 새 세션으로 옮겨지지 않습니다.
- [`cto finish`](../src/cli/cto-command.ts)는 무엇을 종료할지 먼저 보여 줍니다. `--job`을 생략하고 `--apply`로 실행하면
  **이 프로젝트에서 역할을 넘기고 아직 남아 있는 이전 세션들과 그 안의 작업이 모두 종료될 수 있습니다.** 하나만 끝내려면 해당 작업의 출력을 쓰는 셸을 식별할 수 있어야 합니다.
- [`heavy`](../deploy/heavy)를 거친 명령만 [스케줄러](../src/load/)가 순서를 정합니다. 따로 실행한 명령은 이 대기열을 거치지 않습니다.

## 설치와 복구

macOS에서 [launchd 설치 스크립트](../deploy/install-launchd.sh)로 사용자별 서비스를 등록할 수 있습니다.
기본 설정에서는 키체인의 `com.agentcontrolplane.agentcpd` 서비스에서 데몬 토큰 두 개를 읽습니다.
`uninstall`로 서비스를 해제해도 데이터베이스와 백업은 남습니다.

기존 설치를 업데이트한다면 [데이터베이스 변경을 승인](../src/db/database.ts)하기 전에 사용 중인 ACP와 데이터베이스를 함께 백업하세요.
[스키마 64로 올리면](../src/db/migrations.ts) 더 이상 쓰지 않는 테이블과 그 안의 데이터가 삭제됩니다. README 예제에서는 새 데이터베이스를 씁니다.

**이전 버전으로 돌아가려면 그 세대로 다시 업그레이드합니다:** `deploy/install-launchd.sh upgrade --app-root <그 세대>`.
데이터베이스가 그 세대가 열 수 있는 버전보다 앞서 있으면, 먼저 멈춘 상태로 보관해 둔 데이터베이스 사본을 되돌려 놓습니다.
자세한 내용은 [deploy/README.md](../deploy/README.md)에 있습니다.
README 예제에서는 launchd 설치나 복구를 실행하지 않았습니다.

## 하네스 시험

흐름과 에이전트 지시문을 묶어 **하네스**라고 합니다. 하네스를 바꾼 효과가 궁금하다면 [시험](../src/exam/run.ts)에서
바꾸기 전과 후에 모델이 같은 버그를 얼마나 잘 고치는지 비교할 수 있습니다.

먼저 [시험 사례](../exam/cases/agent-control-plane-1611/case.yaml)가 버그와 수정본을 구분하는지 확인하세요.
이 저장소가 `origin`이고 전체 이력을 받은 복제본에서 빌드한 뒤 별도 시험용 홈을 두고 실행합니다.

```bash
node dist/cli/agentctl.js \
  exam check agent-control-plane-1611
```

이 [검사](../src/exam/check.ts)에서는 모델을 부르지 않습니다. 같은 채점 테스트가 수정 전에는 실패하고 알려진 수정본에서는 통과해야 합니다.
