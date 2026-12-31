# Flow Engine — 제품 요구사항

- **상태:** 제안 (8판)
- **날짜:** 2026-12-30
- **전제:** 소유자 한 명이 자기 Mac에서만 쓴다. 보안 위협은 다루지 않는다. 남기는 장치는 일이 멈추거나, 사라지거나, 엉뚱하게 끝나는 것을 막는 것뿐이다.
- **대체 범위:** `AGENT_CONTROL_PLANE_PRD_v1.3_FINAL.md` 가운데 run·contract·candidate·blind review·merge gate, `REPO_FACTORY_CONTROL_PLANE_INTEGRATION_PRD_v1.1_FINAL.md`의 bootstrap run과 ADR-0008. 세션·역할 바인딩, outbox, Buzz 채널, CTO 교대는 유효하다.
- **결정 기록:** [ADR-0011](../adr/ADR-0011-flows-are-data.md) 흐름 · [ADR-0012](../adr/ADR-0012-events-go-to-the-holder.md) 전달과 완료 · [ADR-0013](../adr/ADR-0013-review-converges-and-green-means-merge.md) 리뷰와 병합 · [ADR-0014](../adr/ADR-0014-harness-changes-must-pass-an-exam.md) 자기개선

## 1. 한 문장

**소유자가 맡긴 일을, 소유자가 다시 묻지 않아도 끝날 때까지 끌고 가는 로컬 엔진.**

일의 흐름은 파일로 정의한 그래프이고, 단계마다 얇은 하네스가 붙으며, 하네스는 시험을 통과한 변경으로만 나아진다.

## 2. 지금 무엇이 안 되나

2026-10-03부터 12-29까지 상태 DB에 남은 기록이다.

| 관찰 | 값 |
|---|---|
| run 67개 중 완료 | 12 |
| 공식 gate로 실행한 병합 | 3 |
| worker 실행 155회 중 성공 | 144 |
| worker가 실제로 일한 시간 / 그 run들이 열려 있던 시간 | 3.4시간 / 약 1,512시간 |
| 리뷰를 받은 run 34개 중 첫 리뷰 통과 | 3 |

모델은 대부분 해낸다. 일은 그 바깥에서 멈춘다.

1. **범위를 고칠 수 없다.** 한 줄이 달라져도 새 run이 필요하다.
2. **리뷰가 모이지 않는다.** 리뷰어는 매번 새 세션이고 이전 지적을 받지 않는다.
3. **알림이 담당자에게 가지 않는다.** CEO를 깨우고, 많은 경우 할 일 없이 끝난다.
4. **"받았다"와 "끝났다"를 구분하지 못한다.**
5. **나아졌는지 알 수 없다.** 규칙이나 모델을 바꿔도 비교할 시험이 없다.

같은 기간 이 절차를 거치지 않은 `logic-pro-mcp`는 장부 파일, 주기적 점검, 자동 병합 스크립트로 12월에만 PR 272개를 병합했다. 이 제품은 그 방식을 모든 프로젝트가 쓸 수 있게 일반화한다.

## 3. 하지 않을 것

- 허가, 승인, 증명을 위한 절차.
- 필요 없는 제한. 엔진이 거부하는 것은 일이 사라지거나, 엉뚱한 곳으로 가거나, 끝나지 않았는데 끝났다고 할 때뿐이다.
- 한 프로젝트만을 위한 흐름, 기능, 설정. ACP에는 모든 프로젝트가 쓰는 `code`와 `project` 흐름만 있고, 한 프로젝트만 쓰는 흐름은 그 저장소에 둔다(§7).
- 시각 편집기, 점수판, 장부와 따로 관리하는 보드. 보드는 장부에서 그려 낸다(§9.1).
- 에이전트 실행 환경. worker를 띄우고 부리는 일은 CTO와 각 CLI가 이미 한다.
- 남이 보낸 PR의 처리. 엔진은 건드리지 않고, 지금처럼 그 프로젝트의 CTO가 다룬다.

## 4. 개념

| 이름 | 뜻 |
|---|---|
| **item** | 맡긴 일 하나. `w12`처럼 끝날 때까지 같은 번호를 쓴다 |
| **flow** | 일의 종류별 그래프. YAML 파일 하나 |
| **node** | 그래프의 한 단계. 한 item은 한 순간에 한 node에 있다 |
| **step** | item이 node를 한 번 지난 기록. `w12.3`은 `w12`의 세 번째 step이다 |
| **holder** | 지금 step을 끝낼 역할. 세션이 아니라 역할이다(ADR-0003) |
| **brief** | node가 모델에게 주는 글. 목표, 완료 조건, 입력만 담는다 |

그래프는 두 개다. **흐름 그래프**는 한 item이 지나갈 단계이고 되돌아갈 수 있다. **일 그래프**는 item 사이의 선후 관계이고 되돌아가지 않는다. 재시도는 흐름 그래프가, 병렬은 일 그래프가 맡는다.

## 5. 쓰는 모습

**코드.** 소유자가 Telegram에서 버그를 맡긴다. CEO가 item을 만든다. CTO 세션에 step이 뜬다. CTO가 고치고 PR을 올리면 엔진이 그것을 보고 CI를 기다린다. 실패하면 로그와 함께 같은 CTO에게 돌아오고, 통과하면 바로 병합한다. 소유자는 PR 링크가 든 한 줄을 받는다. CEO는 처음 한 번만 깨어났다.

**확인.** 소유자에게 보여야 하는 흐름이면, 만든 파일이나 글이 `w31.4`라는 번호와 함께 소유자에게 간다. 고칠 점을 말하면 Hermes가 그 말을 그대로 `w31.4`의 결과로 적고, item은 만들던 단계로 돌아간다. 좋다고 하면 다음 단계로 간다.

**멈춤.** CTO가 일을 놓은 지 한 시간이 지났고 새 커밋도 없다. 엔진이 CTO에게 한 번 묻는다. 질문을 본 뒤 한 시간이 더 지나도 답이 없으면 CEO에게 간다. CTO가 "외부 빌드 대기, 14:00에 다시 봄"이라고 적어 두었다면 14:00까지 아무도 깨우지 않는다.

## 6. 흐름

### 6.1 node 종류

| kind | 하는 일 | 끝나는 때 |
|---|---|---|
| `task` | 역할(`cto`, `ceo`)에게 brief를 전달 | holder가 결과를 적거나, 엔진이 PR을 보고 알 때 |
| `split` | 하위 item을 만들고 끝나길 기다림 | 모두 끝나거나 하나라도 버려질 때 |
| `wait` | GitHub의 상태가 조건에 맞길 기다림 | 조건이 맞을 때 |
| `switch` | item의 값으로 갈림길을 고름 | 즉시 |
| `review` | 일회성 리뷰어를 실행(§8) | 판정이 나올 때 |
| `run` | `with`에 적은 명령을 실행 | 종료 코드로 `ok`나 `fail` |
| `merge` | PR을 병합 | 병합 결과가 나올 때 |
| `ask` | 소유자에게 결과물을 보내고 물음 | 소유자가 답할 때 |
| `end` | item을 닫음 | 즉시 |

모든 흐름에는 적지 않아도 `ceo` node가 있다. 결정이 필요한 item이 가는 곳이고, CEO는 돌아갈 node를 고른다.

### 6.2 코드 흐름

```yaml
flow: code
start: triage

nodes:
  triage:
    kind: task
    to: cto
    brief: briefs/triage.md
    in: [request]
    sets: [risk, answer]
    next: { one: build, many: plan, answered: answered }

  plan:
    kind: task
    to: cto
    brief: briefs/plan.md
    in: [request]
    maybe: [tried, findings, ci_log]
    sets: [parts]                      # 각 part: title, request, paths, 필요하면 after
    next: { one: build, many: parts }
    max: 2
    over: ceo

  parts:
    kind: split
    each: parts
    child: { flow: code, at: build }
    next: { all_done: joined, any_dropped: plan }

  build:
    kind: task
    to: cto
    brief: briefs/build.md
    in: [request]
    maybe: [paths, findings, ci_log]
    sets: [pr]
    next: { ok: ci, rethink: plan }
    max: 3
    over: plan

  ci:
    kind: wait
    for: github.checks
    in: [pr]
    next: { pass: risk, fail: build, conflict: sync, closed: triage }

  sync:
    kind: task
    to: cto
    brief: briefs/sync.md
    in: [pr]
    next: { ok: ci, rethink: plan }
    max: 3
    over: ceo

  risk:
    kind: switch
    by: risk
    next: { low: merge, high: review }

  review:
    kind: review
    in: [request, diff]
    maybe: [findings]
    next: { pass: merge, fail: build }

  merge:
    kind: merge
    in: [pr]
    next: { merged: end, moved: ci, conflict: sync }
    max: 3
    over: ceo

  end:      { kind: end, evidence: merged_pr, tell: owner }
  joined:   { kind: end, evidence: children, tell: owner }
  answered: { kind: end, evidence: answer, tell: owner }
```

`risk`는 적지 않으면 `low`이고, `high`가 되는 때는 §8에 있다. 하위 item은 `request`, `paths`, `risk`를 물려받고, 완료 알림은 맨 위의 item만 보낸다. part는 적어 둔 `after` 말고는 모두 동시에 열리고, 하위 item도 다시 나눌 수 있다. 같은 파일을 고쳐 충돌하면 `sync`가 푼다.

### 6.3 소유자에게 묻기

`ask`는 결과물을 소유자에게 보내고 답을 기다린다. 어느 프로젝트의 흐름이든 쓸 수 있다.

```yaml
look: { kind: ask, send: draft_file, sets: [approved_file], next: { good: publish, change: make } }
```

- **`approved_file`은 소유자가 좋다고 한 바로 그 파일의 사본이다.** 다음 node가 이것을 `in`으로 받으면 확인 전에는 열리지 않고, 확인한 것과 다른 것이 나가지도 않는다.
- **이 이름은 `ask` node만 정한다.** 다른 step의 `--set`으로 적으면 거절한다. 잘못 적은 한 줄로 소유자가 보지 않은 것이 나가면 되돌릴 수 없기 때문이다. 다시 물을 때는 지난번 값이 지워진다.
- **고칠 점을 말하면** 그 말이 `answer`로 앞 node에 그대로 간다.
- **`max`가 없다.** 몇 번 고칠지는 소유자가 정한다.

### 6.4 프로젝트 흐름

```yaml
flow: project
start: brief
nodes:
  brief: { kind: task, to: ceo, brief: briefs/project.md, in: [request], maybe: [run_log], sets: [project_file], next: { ok: repo }, max: 3, over: ceo }
  repo:  { kind: run, with: agentctl project create, in: [project_file], next: { ok: cto, fail: brief } }
  cto:   { kind: run, with: agentctl cto create, in: [project_file], next: { ok: base, fail: ceo } }
  base:  { kind: task, to: cto, brief: briefs/base.md, in: [request, project_file], maybe: [ci_log], sets: [pr], next: { ok: ci }, max: 3, over: ceo }
  ci:    { kind: wait, for: github.checks, in: [pr], next: { pass: merge, fail: base, conflict: base, closed: base } }
  merge: { kind: merge, in: [pr], next: { merged: rest, moved: ci, conflict: base }, max: 3, over: ceo }
  rest:  { kind: task, to: cto, brief: briefs/backlog.md, in: [project_file], next: { ok: end } }
  end:   { kind: end, evidence: merged_pr, tell: owner }
```

지금 `repo-factory`가 하던 일이다. 소유자는 이름과 만들 것만 말한다.

- **`brief`:** CEO가 이름, 공개 여부, 설명, 요구사항, 첫 이슈 목록을 파일 하나로 쓴다. 공개할 글과 새 CTO에게만 줄 글을 나눠 적는다.
- **`repo`:** 저장소를 만들고 `dev`를 기본 브랜치로 두며, README, `docs/PRD.md`, 이슈, 마일스톤, 브랜치 보호, webhook을 갖춘다. 브랜치 보호는 강제 push와 삭제만 막는다. 첫 PR 전에는 CI가 없어 필수 검사를 걸면 그 PR이 병합되지 못하고, CI는 어차피 엔진이 본다. CTO에게만 줄 글이 공개할 글에 섞여 있으면 멈춘다. 파일을 만드는 코드는 지금의 `bootstrap-brief.ts`에서 가져온다.
- **`cto`:** 새 CTO의 대화, Buzz 신원과 방, checkout을 만들고, 그 checkout을 프로젝트의 저장소로 등록한 뒤 세션을 띄운다.
- **`base`:** 새 CTO가 기술을 고르고 첫 코드, 테스트, CI를 PR로 올린다. 지금은 무엇을 만들든 Node 골격으로 시작하는데, 이 단계가 그 제약을 없앤다.
- **`rest`:** 첫 PR이 병합되면 CTO가 남은 일을 `work add`로 등록한다. 다 했다고 적어야 끝나므로 도중에 세션이 죽어도 후임이 이어받는다.

`repo`와 `cto`는 이미 있는 것을 건너뛰므로 다시 돌려도 둘이 생기지 않는다. `work add --flow project`는 프로젝트를 저장소 없이 먼저 등록한다.

### 6.5 문법 규칙

파일을 읽을 때 검사하고, 틀리면 직전에 읽은 정상 파일을 계속 쓴다.

- 모든 `next`는 존재하는 node를 가리키고, 모든 node에서 `end`나 `ceo`에 닿을 수 있다.
- `max`는 그 node에 들어갈 수 있는 횟수다. 다 쓰면 들어가는 대신 `over`로 가고 0부터 다시 센다. 판정하는 node가 아니라 **일하는 node에 건다.** 그래야 마지막으로 고친 것도 CI를 받는다.
- 모든 순환에는 멈출 곳이 있다. `ask`나 `ceo`를 지나거나, `max`가 있는 node를 그 node의 `over`가 아닌 길로 지나야 한다. 또 `max`가 있는 node에서 `over`를 따라가면 같은 node를 다시 지나지 않고 `ceo`나 `ask`에 닿아야 한다. `over`로 나가면 횟수가 0이 되므로, 두 node가 서로를 `over`로 가리키면 영원히 번갈아 돈다. 코드 흐름에서 세 번 만들어도 통과하지 못하면 `plan`에서 방법을 바꾼다. 방법을 두 번 바꿔도 안 되면 `ceo`로 간다.
- `in`은 꼭 있어야 하는 입력이고 `maybe`는 있으면 주는 입력이다. `in`이 비면 그 node는 열리지 않고 무엇이 없는지 알려 준다. `start`는 `request`를 `in`으로 받는다.
- 값이 나오는 곳은 셋이다. node가 `sets`로 만든 값, `split`이 part에서 물려준 값, 엔진이 주는 값(`request`, `diff`, `ci_log`, `run_log`, `findings`, `tried`, `pr`, `risk`)이다. `answer`는 엔진이 주지 않는다. 그것을 `sets`로 만드는 node나 `ask`가 준다.

### 6.6 실행 의미

```ts
advance(flow: Flow, item: Item, input: Result | Observation): { item: Item; effects: Effect[] }
```

- **순수 함수.** DB, 시계, 네트워크를 만지지 않는다. 그래서 테스트가 쉽고, 지난 기록을 새 흐름에 다시 흘려 볼 수 있다.
- **한 트랜잭션.** 지금 step 닫기, item 이동, 다음 step 열기, 할 효과 기록이 SQLite 트랜잭션 하나다. 어디서 죽어도 옮겨졌거나 안 옮겨졌거나 둘 중 하나다.
- **답은 step 번호로 받는다.** step은 한 번만 닫힌다. 옛 질문에 대한 답이 늦게 와도 새 질문의 답이 되지 않는다.
- **`wait`은 소식이 아니라 상태를 본다.** node에 들어올 때, 재시작할 때, 점검할 때마다 GitHub의 현재 상태를 읽는다. CI가 먼저 끝났어도 놓치지 않는다.
- **엔진이 볼 수 있는 것은 적지 않아도 된다.** `build`, `sync`, `base`처럼 다음이 `ci`인 `task`는 item의 PR에 초안이 아닌 새 커밋이 보이면 `ok`로 닫힌다. 새 커밋은 그 step이 열린 뒤에 올라온 것이다. 열릴 때 이미 있던 커밋은 결과가 아니다. 아직 만드는 중이면 PR을 초안으로 둔다. 요청이 고쳐져 다시 연 step은 예외다. 그 커밋이 새 요청을 읽기 전에 올라온 것일 수 있으므로 결과를 적어야 닫힌다.
- **효과는 먼저 적고 나중에 실행한다.** item이 이미 닫혔어도 보내지 못한 알림은 재시작 뒤에 나간다. 병합 도중에 죽었으면 PR을 읽어 결과를 안다. `run`은 다시 실행될 수 있으므로 두 번 돌아도 괜찮은 명령만 적는다.
- **흐름 파일이 바뀌면** 열린 item도 다음 전이부터 새 파일을 따른다. 지금 node가 없어졌으면 CTO에게 묻는다.
- **일 그래프.** `after`가 있는 item은 앞선 item이 끝나야 열리고, 앞선 것이 버려지면 함께 버려진다. 서로를 기다리는 `after`는 받지 않는다. 부모가 `split`을 떠나거나 버려지면 남은 하위 item도 버려진다. 그사이 병합된 것은 소유자에게 알린다.

### 6.7 엔진은 막지 않는다

이전 설계는 절차가 일을 거부했고, 실제로 그렇게 멈췄다. holder와 CEO는 item을 아무 node에나 옮긴다. 이유는 적으면 남기고, 없어도 옮긴다. 리뷰도 건너뛸 수 있다. 엔진이 고집하는 것은 둘뿐이다.

1. **끝났다는 말에는 결과물이 있어야 한다.** 흐름의 `end`가 정한 것으로, 병합된 PR, 질문에 대한 답, 모두 끝난 하위 item 가운데 하나다. 파일이 있다는 것은 끝났다는 증거가 아니다.
2. **CI가 깨진 PR은 병합하지 않는다.**

요청은 언제든 고칠 수 있다. 고치면 그 item이 시작한 node로 돌아가 CTO가 새 요청을 읽는다. 시작한 node가 `request`를 읽지 않으면 흐름의 `start`로 간다. 번호와 PR은 그대로이고, `max`의 횟수는 0부터 다시 센다. 병합이 이미 시작됐으면 그 결과를 먼저 기다리고, 병합됐으면 바뀐 요청은 새 item이 된다. CTO가 읽었더라도 아직 만들기 전이면 마찬가지다. 이미 한 일이 맞으면 CTO가 앞으로 옮기고, 그러면 새 item은 생기지 않는다.

## 7. 하네스

`task`의 brief는 네 부분이다.

```
목표        무엇이 참이 되어야 하나, 왜 필요한가
완료 조건   엔진이나 CI가 확인할 수 있는 사실
입력        선언한 값만. 긴 것은 경로나 링크로
남은 여유   이 item에 쓴 시간
```

- **방법은 쓰지 않는다.** 순서가 결과를 바꿀 때만 적는다.
- **지켜야 할 규칙은 brief에 두지 않는다.** 테스트, 린트, CI로 만든다. 프로젝트의 사실은 그 저장소의 지침 파일에 둔다.
- **같은 실수가 두 번 나오면 글을 늘리지 않는다.** 다시 생기지 못하게 테스트나 린트로 막고, 따라 할 나쁜 예를 코드에서 지운다. 모델은 저장소에 남아 있는 것을 그대로 베낀다.
- **입력을 선언한다.** 모델은 `in`과 `maybe`에 적은 것만 받는다.
- **막히면 신고할 길을 준다.** 없는 파일, 안 되는 로그인, 조용히 실패하는 도구는 `work problem`으로 남기며, 이것이 자기개선의 입력이 된다.

흐름과 brief의 기본값은 ACP 저장소의 `flows/`에 있고, 프로젝트는 자기 저장소의 `.agent-control-plane/flows/`로 덮어쓴다. 프로젝트의 흐름과 `work.yaml`은 GitHub에 있는 기본 브랜치에서 읽는다. 이 Mac의 checkout은 오래된 채로 남아 있을 수 있어서, 거기서 읽으면 병합한 변경이 오지 않는다. 읽지 못하면 마지막으로 읽은 것을 쓰고, 그것도 없으면 기본값을 쓰며 step에 그렇게 적는다. 파일이 깨졌으면 마지막으로 멀쩡했던 것을 쓰고, 그 프로젝트의 CTO에게 고칠 item을 하나 만든다.

## 8. CI, 리뷰, 병합

**CI.** PR의 지금 커밋에서 각 검사의 가장 최근 시도를 본다.

| 관찰 | 판정 |
|---|---|
| 이미 병합됨 | 어느 node에 있든 병합 다음 단계로 간다 |
| 병합되지 않고 닫혔거나 사라짐 | `closed` |
| 기준 브랜치와 충돌 | `conflict` |
| 실제로 돌고 실패한 작업이 있음 | `fail` |
| 실행기를 받지 못해 시작하지 못한 작업이 있음 | 그 실행을 다시 돌리고 기다린다 |
| 진행 중, 취소됨, 아직 없음, 읽지 못함 | 계속 기다린다 |
| 모두 끝남 | `pass` |

위에서부터 먼저 맞는 줄을 따른다. 취소는 실패가 아니다. 새 커밋이 올라오면 이전 실행은 늘 취소된다. 실행기를 받지 못한 작업은 단계가 하나도 없이 취소된다. 같은 실행에서 그 뒤에 시작해 실패한 작업은 결과를 모으는 검사이므로 실패로 세지 않는다. 이런 실행은 CTO에게 돌려보내지 않고 두 번까지 다시 돌린다. CI가 없는 프로젝트는 설정에 `ci: none`으로 적고 기다리지 않는다.

**위험도.** 적지 않으면 `low`다. CTO가 `high`로 적거나, PR이 프로젝트의 `work.yaml`에 적힌 `high` 경로를 바꾸면 `high`가 된다. 적어 두지 않은 프로젝트에서는 데이터베이스 구조와 배포 코드(`**/migrations/**`, `**/migrations.*`, `**/schema.sql`, `deploy/**`)가 그 경로다. 틀리면 되돌리기 어려운 것들이다. 엔진이 `high`를 낮추지는 않는다.

**리뷰.** `high`일 때만, 작성에 쓴 모델과 다른 회사의 모델이 새 세션에서 한다. 그 모델이 한도에 걸렸거나 시작하지 못하면 다른 쪽이 대신하고, 이 Mac은 `ACP_REVIEW_<PROVIDER>_COMMAND`·`_MODEL`·`_EFFORT`로 리뷰어를 바꿀 수 있다. 지적마다 실패하는 테스트나 명령을 붙이고, 엔진이 임시 worktree에서 실행한다. 그 전에 `work.yaml`의 `setup`(예: 설치)을 돌리고, 재현 하나에 `review_minutes`(적지 않으면 10분)까지 준다. 설치가 안 됐거나, 명령을 시작하지 못했거나, 시간이 다 된 재현은 아무것도 증명하지 못하므로 의견으로 센다.

- **실제로 실패하면** `build`로 돌아간다. CTO가 고치면서 그 테스트를 PR에 넣는다. 엔진은 PR에 커밋하지 않는다.
- **그 밖의 의견은** CTO에게 전달만 하고 병합을 막지 않는다.
- **두 번째부터는** 엔진이 이전 재현을 먼저 다시 실행하고, 아직 실패하면 그대로 `build`로 돌려보낸다. PR에 그 재현이 들어 있으면 PR의 것을 실행한다. 고치면서 이름을 바꾸면 옛 재현은 고친 뒤에도 실패하기 때문이다. 다시 돌렸더니 시작하지 못하거나 시간이 다 된 재현은 고쳐진 것이 아니므로 의견으로 CTO에게 알린다. 리뷰어는 이전 지적을 받고 새로 바뀐 부분만 본다. 원래 있던 문제와 사소한 의견은 적지 않고, 같은 종류의 결함은 한꺼번에 적는다.
- **리뷰어는 item마다 두 번까지만 부른다.** 세 번째부터는 이전 재현만 다시 실행하고, 모두 통과하면 `pass`다.
- **`sync`를 거쳤어도 PR 자체의 변경이 그대로면** 다시 리뷰하지 않는다.
- **판정 없이 끝난 리뷰는** 통과도 실패도 아니다. 다시 실행한다.

**병합.** CI가 통과하면 바로 병합한다. CI가 본 커밋을 지정하므로(`--match-head-commit`) 그 뒤에 올라온 커밋은 섞이지 않고 `moved`로 CI에 돌아간다. 엔진이 병합하므로 어느 세션이 올린 PR이든 병합된다. 결과는 명령의 말이 아니라 PR을 읽어 정한다. 충돌이거나, 기준 브랜치를 먼저 합쳐야 한다고 GitHub가 거절하면 `conflict`, 그 밖에 병합되지 않았으면 `moved`다. 스스로 병합하는 봇이 있는 프로젝트만 `merge` 자리에 `wait: github.merged`를 둔다.

**병합한 뒤.** 기준 브랜치의 CI가 깨지면 로그와 최근 병합 목록을 담아 그 프로젝트의 CTO에게 item을 하나 만든다. 같은 실패로 두 번 만들지 않는다. 병합 전에 기준 브랜치를 다시 합쳐 검사하지 않는 대신 두는 장치다. 그래서 기준 브랜치에서도 테스트를 돌린다.

**PR 연결.** 브랜치 이름에 든 `w12`나, 본문에서 한 줄에 그것만 적힌 `w12`로 item에 연결한다. 글 속에서 예로 든 번호 때문에 엉뚱한 item이 끝나지 않게 하려는 것이다. 열린 item의 번호가 적힌 PR은 새 item으로 만들지 않는다. 번호 없이 소유자 계정이 연 PR은 `ci`에서 시작하는 item으로 만들고, PR의 제목과 본문을 `request`로 쓴다. 엔진이 이런 PR을 찾는 곳은 보류(`suspended`)되지 않은 프로젝트의 primary 저장소 가운데 CTO가 바인딩되어 있거나 설정에 `cto`가 적힌 곳뿐이다. 초안은 아직 item이 아니고, 엔진이 저장소를 처음 읽기 전부터 열려 있던 PR도 스스로 item으로 만들지 않는다. 켜는 순간 진행 중이던 일이 한꺼번에 새 일로 가기 때문이다. 소유자가 먼저 보겠다고 한 PR은 초안으로 둔다. PR 하나는 item 하나에만 연결된다. 버려진 item의 PR로 다른 item이 일을 이어 가면 연결도 옮겨 간다.

## 9. 전달과 보고

| 무엇 | 받는 곳 |
|---|---|
| 새 step, CI 실패, 충돌, 긴 명령의 종료 | 그 item의 holder |
| 멈춤 | holder에게 한 번, 질문을 본 뒤 같은 간격이 더 지나면 CEO, 그래도 소식이 없으면 소유자 |
| `work problem`으로 적은 문제 | 바로 CEO. CEO가 적은 것은 소유자 |
| 방향·우선순위 결정 | CEO |
| 확인 요청, 완료, 버려짐과 그 이유, 약속한 시각을 넘김 | 소유자 |

- **전달은 열린 step에서 만들어 낸다.** 엔진은 열린 step마다 "지금 holder의 세션이 이걸 봤나"를 견주고, 아니면 보낸다. 세션이 죽고 새로 떠도 열린 step은 새 세션에 한 번 보인다. 세션마다 새 메시지로 보낸다. 앞 세션에 보낸 메시지를 옮기면, 채널이 이미 보여 준 번호로 알고 새 세션에 보여 주지 않을 수 있다.
- **전달과 완료는 다른 사실이다.** 메시지는 세션에 보이면 끝나고, step은 결과가 적혀야 끝난다.
- **멈춤은 기본으로 감지한다.** holder의 세션이 일하는 중이면 묻지 않는다. 일을 놓은 지 한 시간 동안 결과도, 새 커밋도, 돌고 있는 `work run`도 없으면 묻는다. 로그가 상한만큼 늘지 않은 `work run`은 돌고 있는 것으로 보지 않는다. 끝나지 않는 명령 하나가 step을 영영 가리지 않게 하려는 것이다. CTO가 `work wait`로 다시 볼 시각을 적으면 그때까지 묻지 않는다.
- **알리는 데서 끝나지 않는다.** CEO에게 알린 뒤에도 그 step의 상한만큼 소식이 없으면 소유자에게 한 번 알린다. 맡은 CTO가 없으면 CEO에게, CEO가 없으면 소유자에게 알린다. 받은 쪽이 움직이지 않는 것도, 받을 쪽이 없는 것도 멈춤이다. holder의 프로세스가 사라진 것이 확인되면 기다리지 않고 바로 알린다.
- **문제를 적은 것은 답이다.** 무엇이 안 되는지 그 말 그대로 바로 CEO에게 간다.
- **일하는 중이어도 상한은 있다.** 한 CTO가 여러 일을 들고 있을 때 하나가 잊히지 않게 하려는 것이므로 step마다 잰다. 상한은 그 프로젝트에서 같은 node가 지금까지 걸린 시간에서 구하고, 기록이 모이기 전에는 시작값을 쓴다.
- **질문은 한 번에 묻는다.** 조용한 step이 여럿이면 한 메시지에 담고, step의 본문을 다시 보낸다. 처음 보낸 것이 보이기 전에 채널이 죽었을 수도 있기 때문이다.
- **엔진이 잠깐 실패한 것은 알리지 않는다.** GitHub가 답하지 않는 것 같은 실패는 엔진이 다시 해 보고, 한 시간 넘게 이어질 때만 그 까닭과 함께 묻는다.
- **기다리는 node도 본다.** `wait`, `review`, `run`, `merge`가 한 시간 넘게 끝나지 않을 때도 그 프로젝트의 CTO에게 묻고, 아직 CTO가 없으면 CEO에게 묻는다.
- **소유자 알림은 모델을 깨우지 않는다.** daemon이 `hermes send`로 보낸다. 글에는 늘 step 번호와 한 줄 설명이 있고, 파일은 첨부한다. Telegram 봇이 보낼 수 있는 크기를 넘는 파일은 작은 판을 보낸다.
- **소유자의 답은 Hermes로 들어온다.** Hermes가 답한 메시지의 번호로 `work done`을 적는다. 번호가 없으면, 기다리는 확인이 하나뿐이고 그것을 보낸 뒤에 쓴 답일 때만 그것으로 적는다. 아니면 어느 것인지 묻는다.
- **소유자에게 묻는 것은** 흐름에 `ask`로 적은 확인, 결제, 외부 게시, 복구할 수 없는 삭제뿐이다.
- **열린 item이 있는 저장소는 늘 읽는다.** 담당 CTO가 없는 동안에도 병합과 완료를 알아채야 한다.
- **GitHub webhook이 오면 그 저장소를 바로 읽는다.** webhook은 깨우는 신호일 뿐이고 판단은 읽은 상태로 한다. 놓친 것이 있을 수 있으므로 5분마다도 읽는다. webhook을 받을 공개 주소는 Tailscale Funnel 같은 터널로 만든다. 주소가 없는 동안에는 5분 점검만으로 돈다.

### 9.1 로드맵과 보드

CTO마다 로드맵과 작업 현황이 하나씩 있다. 개발팀의 칸반 보드와 같은 것이다. **정본은 장부이고, 보드는 장부에서 그려 낸다.** 사람이나 모델이 보드를 따로 고치지 않으므로 어긋날 수가 없다.

- **로드맵은 아직 시작하지 않은 item이다.** `work plan`으로 목표(goal) 아래에 순서대로 적는다. 목표에는 이름과 기한이 있다.
- **열은 item의 위치에서 정해진다.**

| 열 | 들어 있는 item |
|---|---|
| 예정 | `work plan`으로 적었고 아직 시작하지 않음 |
| 대기 | 앞선 item(`after`)을 기다림 |
| 진행 | CTO의 `task`가 열려 있음 |
| 확인 | CI, 리뷰, 병합, 명령을 기다림 |
| 결정 필요 | CEO나 소유자의 답을 기다림 |
| 완료 | 끝났거나 버려짐. 최근 것부터 |

- **다음 일은 엔진이 꺼낸다.** CTO에게 열린 `task`가 없으면 로드맵의 맨 앞 item이 시작된다. CTO와 CEO는 언제든 순서를 바꾸거나 먼저 시작할 수 있다. 로드맵에는 하기로 정한 일만 적는다.
- **장부 밖의 일도 드러난다.** item에 연결되지 않은 소유자 계정의 PR(초안과 엔진을 켜기 전의 것도)과, 열린 step 없이 일하고 있는 CTO 세션은 보드의 "장부 밖" 칸에 보인다. CTO에게는 `work add`로 적으라고 한 번 알린다. 보드가 맞으려면 장부에 없는 일이 없어야 하기 때문이다.
- **보이는 곳은 셋이고 내용은 같다.** `agentctl board <프로젝트>`, ACP 모니터, 그 프로젝트 Buzz 방의 canvas다. canvas는 장부가 바뀔 때마다 다시 쓰고, 15분마다 저장소를 훑어 만들던 상태판을 대신한다.
- **GitHub 이슈는 출처로 연결한다.** `--issue 12`로 적은 item이 끝나면 엔진이 이슈를 닫는다.

### 9.2 CTO 교대

지금까지 75번의 교대에서 백그라운드 작업 214개가 끊겼고, 인계문은 2KB에 맞추느라 내용을 덜어 냈다.

**돌던 일은 멈추지 않는다.** 두 대화가 겹쳐서 바뀐다.

- 새 대화가 바로 역할을 받는다. 옛 프로세스는 역할 없이 남아 서브에이전트와 백그라운드 작업이 끝나기만 기다린다. 시간이 지났다고 끝내지 않는다.
- 거기서 끝난 일의 결과는 ACP가 옛 대화의 기록에서 읽어 새 CTO에게 보낸다. 옛 모델이 잊지 않고 말해 주기를 기대하지 않는다.
- 더 돌고 있는 것이 없으면 옛 프로세스를 끝낸다. 끝나지 않는 감시 작업은 새 CTO에게 알려 주고, 필요 없을 때 새 CTO가 끝낸다.
- 죽었다가 이어 열린 대화에도 끝나지 못한 서브에이전트의 목록과 기록을 준다.

**중요한 것은 빠지지 않는다.**

- 새 CTO가 먼저 읽는 파일은 4만 자를 넘지 않는다. 지난 일을 모두 넣으면 시작하자마자 맥락이 차고, 요약만 주면 지난 일을 묻는 질문의 22~35%만 맞힌다. 전체 기록을 찾아볼 수 있게 하면 81~94%다([측정](https://arxiv.org/abs/2611.39334)).
- 첫 파일의 순서: 옛 CTO의 인계문, 돌고 있는 일, 지금 열려 있는 것, 소유자의 모든 말, 마지막 대화 원문, 나머지가 어디 있는지. 다 담지 못한 부분은 몇 건이 빠졌고 어느 파일에 있는지 적는다. 길다고 인계문을 거절하지 않는다.
- 나머지는 옆 파일에 전부 두고, `agentctl cto recall <말>`로 지금 대화와 앞선 대화, 서브에이전트의 기록 원문을 찾는다. 모르겠다고 답하거나 다시 하기 전에 먼저 찾아보라는 규칙이 모든 CTO에게 늘 걸려 있다.
- 교대할 때마다 앞 인계문이 아니라 기록 원문에서 새로 만든다. 여러 번 바뀌어도 내용이 옅어지지 않는다.
- ACP가 기계로 읽어 붙인다: 소유자의 모든 말, CEO의 판정과 답하지 않은 메시지, 다른 CTO와 주고받은 말, 장부의 item과 열린 step, 건드린 PR·브랜치·worktree와 올리지 않은 변경, 걸어 둔 예약, 옛 대화 기록의 경로.
- 임시 폴더의 파일은 남는 곳으로 옮긴다.
- 옛 대화가 살아 있는 동안 한 번 맞춰 본다. 새 CTO가 이해한 것을 적으면 옛 CTO가 빠졌거나 틀린 것만 답한다. 새 CTO는 기다리지 않고 일한다.

### 9.3 부하 관리

한 대의 Mac에서 여러 CTO의 빌드, 테스트, 렌더가 함께 돈다. 12-24부터 일주일 동안 작업 9,638개가 모두 133시간을 기다렸고, 1분 넘게 기다린 1,674개 가운데 1,027개는 CPU가 40% 넘게 노는 중에 기다렸다. **빠른 판단은 daemon이, 배분은 CEO가 한다.**

- **시작할 때마다 daemon이 정한다.** 무거운 명령은 지금처럼 `heavy <명령>`으로 부르고, ACP가 받는다. 그 명령이 전에 쓴 최대 메모리와 지금 여유를 견주어 들어가면 시작한다. 기록이 없으면 4GB로 본다. 평균 부하(load)로는 막지 않는다. CPU가 놀아도 높게 나오기 때문이다.
- **순서는 프로젝트 우선순위, 그다음 먼저 온 것이다.** CEO는 소유자가 정한 우선순위 안에서 조정한다. 맨 앞의 큰 작업이 자리를 기다리는 동안, 그 시작을 늦추지 않는 작업은 먼저 들어간다. 전에 걸린 시간으로 보아 맨 앞이 들어갈 때까지 끝나거나, 맨 앞이 들어가고도 남는 메모리만 쓰는 작업이다. 일주일의 기록으로 돌려 보니, 앞지르기를 아예 막으면 메모리가 빠듯할 때 큰 빌드 하나 뒤로 줄 전체가 몇 시간을 섰다. CPU가 바쁜 것만으로는 맨 앞을 5분 넘게 막지 않는다. 느려질 뿐 망가지지 않기 때문이다. 도는 작업이 없으면 맨 앞은 무조건 시작한다.
- **1분마다 잰다.** 메모리 압박, 스왑 증가, CPU 여유, 디스크 여유, 작업별 사용량, 기다린 시간과 까닭이다.
- **CEO는 할 일이 있을 때 깨어난다.** 압박이 몇 분 이어지거나, 여유가 있는데도 줄이 길거나, 한 시간 동안 그런 일이 있었으면 숫자와 함께 item이 간다. 조용하면 깨우지 않는다.
- **CEO가 바꿀 수 있는 것:** 동시에 도는 수, 프로젝트별 우선순위와 상한, 줄의 순서, 새 작업의 보류, 로드맵에서 먼저 할 일. 도는 작업을 끊는 것은 다시 해도 되는 작업이라고 적혀 있을 때만 한다.
- **바꾼 결과를 다시 보여 준다.** 15분 뒤의 대기, 압박, 실패를 바꾸기 전과 나란히 다음 판단에 붙인다. 나빠졌으면 되돌린다.
- **시작할 때 코어 수를 나눠 주는 것은** JobBalancer의 비교 결과를 보고 정한다.

### 9.4 디스크

**ACP는 아무것도 지우지 않는다.** 2026-12-30 정리의 첫 실행이 아무도 동의하지 않은 worktree 11개와 폴더 31개를 지웠다. 그래서 `src/disk`에는 지우거나 옮기거나 쓰는 길이 없다. 시작할 수 있는 명령은 읽기만 하는 몇 개뿐이다.

- **`agentctl disk [--json]`** 은 여유 공간과, 프로젝트마다 가장 큰 폴더와 그 크기, 후보를 보여 준다. 크기는 git 없이 `du`로 잰다. `git status`는 clean 필터를 돌리고 공유 index를 건드리기 때문이다. worktree는 그 안의 git이 이 저장소의 git이라고 답할 때만 본다.
- **어떤 규칙도 무엇이 지워도 되는지 다 가려내지 못한다.** 그래서 판단하지 않고, 큰 것과 프로젝트가 직접 적은 것만 보여 준다. 후보는 프로젝트가 `.agent-control-plane/work.yaml`의 `clean:`에 적은, 등록된 checkout 안의 폴더이고, 막는 것이 하나도 없을 때뿐이다. worktree는 누군가의 작업이라 그 안은 후보로 말하지 않는다. 막는 것은 다음과 같고, 걸리면 크기와 첫 이유를 붙여 "left out"에 둔다.
  - 지금 읽은 설정에 없다(파일이 깨졌거나 GitHub 사본이 broken이면 아무것도 후보가 아니다).
  - 이 저장소에 열렸거나 예정된 item이 있다(디스크 item은 빼고), checkout이 잠겨 있다, 살아 있는 세션이 그 checkout에서 일한다.
  - 링크이거나 링크를 거친다, 폴더 자체가 git에서 무시되지 않는다, HEAD나 index가 그 안의 무엇을 안다, 저장소가 공유 index를 쓴다(읽으면 건드린다).
  - 안에 링크, 하드 링크가 둘 이상인 파일, `.git`, bare 저장소처럼 보이는 것, 보류·검수·복구·보존 같은 이름이 있다. 프로세스가 그 안의 파일을 열었다.
- **여유가 10% 아래면 CTO에게 알린다.** daemon은 10분마다 여유 공간만 읽는다. 디스크 item은 이 Mac 전체에서 한 번에 하나다. 어느 프로젝트든 디스크 item(예전 `disk-clean:` 것도)이 열려 있거나 예정되어 있으면 아무것도 재지 않는다. 그렇지 않고 10% 아래일 때만, 모자란 파일 시스템 위의 폴더만 재서 그중 가장 큰 폴더를 가진 프로젝트의 CTO에게 경로와 크기를 적은 item을 하나 보낸다. 프로젝트마다 하루에 한 번을 넘지 않는다. 무엇이 끝났는지는 CTO가 정하고, CEO가 동의한 것만 CTO가 지운다.
- 예전 정리 기록 `disk-clean.jsonl`은 증거로 남기고 코드는 읽지도 건드리지도 않는다.

### 9.5 CEO의 기억

CEO가 총괄하려면 모든 것을 알아야 한다. 2주 동안 소유자가 CTO에게 직접 한 말 336건 가운데 CEO에게 원문이 간 것은 21건이었다. 잊은 것이 아니라 듣지 못했다. 그래서 기억을 늘리기 전에 듣게 한다.

- **들은 것은 턴마다 온다.** CEO의 턴이 시작될 때, 마지막으로 끝낸 턴 뒤에 생긴 것을 붙인다. 소유자가 어느 대화에서든 한 말은 원문 그대로, 장부의 변화는 한 줄씩이다. 어디까지 보였는지는 턴이 끝났을 때만 옮기고, 다 담지 못한 것은 다음 턴에 이어진다. 그래서 빠지는 것이 없다. 이미 CTO가 받은 말이므로 CEO가 다시 지시하지 않는다.
- **지금 상태는 기억하지 않고 읽는다.** 새 세션은 장부에서 그린 전체 그림으로 시작한다. 프로젝트마다 진행, 막힌 것, 결정할 것, 로드맵의 맨 앞이다. `agentctl work brief [--since <번호>]`가 이 두 가지를 준다. 적어 둔 상태는 곧 틀리므로 CEO의 메모에 상태를 적지 않는다.
- **지난 일은 찾는다.** 소유자의 말, CTO의 답, CEO의 지난 대화를 뜻으로도 단어로도 찾는다. 턴마다 그 주제로 전에 나온 말을 몇 개 자동으로 붙이고, 더 필요하면 CEO가 직접 찾는다. 결과에는 때와 출처가 있고, 같은 주제면 나중 말이 맞다.
- **경험은 확인된 것만 규칙이 된다.** §7의 되풀이된 실수 규칙을 CEO에게도 쓴다. 실패마다 지침을 늘리지 않는다. 사실이 낡았으면 그 사실을, 찾지 못했으면 찾는 방법을, 절차가 흔들렸으면 스킬을 고친다. 밤마다 기억을 스스로 정리해 고쳐 쓰는 기능은 두지 않는다. 원문이 바뀌면 근거가 사라진다.

기억의 저장과 검색은 CEO 쪽 플러그인이 하고, ACP는 장부의 변화와 전체 그림만 준다.

## 10. 시험과 자기개선

**사례.** 저장소의 시작 상태, 요청 글, 채점 명령이다.

- 병합된 PR: 부모 커밋에서 시작하고, 그 PR의 테스트로 채점한다.
- 병합 뒤 되돌렸거나 급히 고친 변경: 그 변경을 리뷰하게 하고, 결함을 재현하는지로 채점한다.

채점 명령이 시작 상태에서 실패하고 알려진 답에서 통과하는 것만 사례로 쓴다. 실제 앱이나 외부 계정, 소유자의 눈이 필요한 일은 넣지 않는다.

**답을 못 보게 한다.** 우리 저장소는 공개되어 있어서, 그냥 두면 모델이 git 기록과 웹에서 답을 찾아 점수가 거짓말을 한다. 기록을 지운 사본을 쓰고 네트워크를 끊는다. 시험이라는 말도 파일 이름이나 요청에 드러내지 않는다.

**고치기와 남기기.** 사례를 `practice`와 `held_out`으로 나눈다. 개선 모델은 `practice`의 실패, step 기록, 옮긴 이유, `work problem`을 읽고 흐름이나 brief의 **변경 하나**와 예상 효과를 낸다. 삭제도 변경이다. 현재 하네스와 후보를 `held_out`에서 각각 새로 돌려, 통과한 사례가 늘면 남긴다. **같으면 짧은 쪽을 남긴다.** 경로, 명령, 오탈자 같은 기계적인 수정은 시험 없이 고친다. 버린 것까지 문제, 변경, 예상, 실제 점수를 기록하고 다음 제안이 먼저 읽는다.

**모델이 바뀌면** 같은 시험으로 규칙을 하나씩 빼 본다. 빼도 점수가 같으면 지운다. 새로 끝난 일로 사례를 계속 갈아 넣는다.

시작값은 공개된 사례에서 가져온다. 사례 10~20개와, 실패가 10건은 쌓인 뒤 고치는 것은 Warp의 방식이고, 조건마다 3회 반복은 공개된 프롬프트 ablation 절차의 값이다. 우리 시험으로 근거가 생기면 바꾼다.

## 11. 데이터

```sql
CREATE TABLE work_items (
  id            INTEGER PRIMARY KEY,         -- 12는 w12로 보인다
  project_id    TEXT NOT NULL REFERENCES projects(project_id),
  split_step    TEXT REFERENCES work_steps(id),   -- 이 item을 만든 split. 없으면 맡은 일이다
  flow          TEXT NOT NULL,
  node          TEXT NOT NULL,
  title         TEXT NOT NULL,
  request       TEXT NOT NULL,
  repository_id TEXT REFERENCES repositories(repository_id),
  pr_number     INTEGER,
  vars_json     TEXT NOT NULL DEFAULT '{}',
  origin        TEXT UNIQUE,                 -- 엔진이 스스로 만든 item의 까닭. 같은 까닭으로 두 번 만들지 않는다
  due_at        TEXT,
  state         TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','done','dropped')),
  evidence      TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  CHECK (state <> 'done' OR evidence IS NOT NULL),
  UNIQUE (repository_id, pr_number)
);

CREATE TABLE work_after (
  item_id  INTEGER NOT NULL REFERENCES work_items(id),
  needs_id INTEGER NOT NULL REFERENCES work_items(id),
  PRIMARY KEY (item_id, needs_id)
);

CREATE TABLE work_steps (
  id          TEXT PRIMARY KEY,              -- w12.3
  item_id     INTEGER NOT NULL REFERENCES work_items(id),
  node        TEXT NOT NULL,
  role_key    TEXT,
  harness     TEXT NOT NULL,                 -- 흐름, brief, 모델, effort의 digest
  outcome     TEXT,
  note        TEXT,
  output_json TEXT,
  again_at    TEXT,
  started_at  TEXT NOT NULL,
  ended_at    TEXT
);
CREATE UNIQUE INDEX work_steps_one_open ON work_steps(item_id) WHERE ended_at IS NULL;
CREATE INDEX work_steps_item ON work_steps(item_id);

CREATE TABLE work_effects (
  id         INTEGER PRIMARY KEY,
  step_id    TEXT NOT NULL REFERENCES work_steps(id),
  kind       TEXT NOT NULL,                  -- ask_owner, tell_done, tell_dropped, tell_late, merge, review, run
  input_json TEXT NOT NULL,
  state      TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','started','done','cancelled')),
  at         TEXT NOT NULL,
  UNIQUE (step_id, kind)
);

CREATE TABLE harness_log (
  id        INTEGER PRIMARY KEY,
  at        TEXT NOT NULL,
  problem   TEXT NOT NULL,
  change    TEXT NOT NULL,                   -- diff
  predicted TEXT NOT NULL,
  observed  TEXT,
  kept      INTEGER
);
```

item을 옮기거나 요청을 고치면 아직 시작하지 않은 효과는 `cancelled`가 된다. 옮긴 이유와 늦은 답은 기존 `audit_events`에 남긴다. 사람이 보는 상태(진행, 대기, 막힘)는 저장하지 않고 계산한다.

**outbox에 필요한 변경.** `WORK_STEP` 종류를 더한다. 지금 outbox는 run이 없는 지시를 `RUN_MISSING`으로 버리므로(`instructionHandoverOf`) 이 종류에는 run을 묻지 않게 한다. 채널이 읽고 닫는 경로(`src/buzz/buzz-channel-daemon-reads.ts`)에도 이 종류를 더한다.

## 12. 명령

모든 참여자가 같은 CLI를 쓴다. 새 MCP 도구는 만들지 않는다. 토큰도 역할 검사도 없다. ACP에 묶이지 않은 Codex 세션이나 셸 스크립트도 그대로 쓴다. 배포할 때 설치 스크립트가 `~/.local/bin/agentctl`을 함께 설치하므로 어느 세션에서나 이름만으로 부른다.

```
agentctl work add "<제목>" --project <p> [--flow code] [--due <시각>] [--request -]
agentctl work plan "<제목>" --project <p> [--goal "<목표>"] [--before w12] [--issue 12]
agentctl work start w12
agentctl work list [--project <p>] [--waiting owner|ceo|cto]
agentctl work show w12
agentctl work edit w12 --request -
agentctl work drop w12 [--why "<한 줄>"]

agentctl work done w12.3 <결과> [--set pr=12] [--note "<한 줄>"]
agentctl work wait w12.3 --until <시각> [--note "<무엇을 기다리나>"]
agentctl work move w12.3 <node> [--why "<한 줄>"]
agentctl work run w12.3 -- <명령>
agentctl work problem w12.3 "<무엇이 안 되나>"

agentctl project create <파일>
agentctl cto create <파일>

agentctl board <프로젝트>
agentctl load [set|project|move|hold|release]
agentctl disk
agentctl work brief [--since <번호>]

agentctl flow check <파일>
agentctl exam run [--candidate <diff>]
```

`work run`은 명령이 끝났을 때 daemon이 없으면 결과를 파일로 남기고, daemon이 시작할 때 읽는다.

## 13. 받아들일 조건

각 항목은 자동 테스트로 확인할 수 있는 동작이다.

1. 전이 도중 어느 지점에서 daemon을 죽여도, 재시작 뒤 열린 step은 정확히 하나다.
2. CI가 `build` 중에 이미 끝났어도 item은 `ci`에서 멈추지 않는다.
3. 질문 A의 번호가 붙은 답이나, 질문 B를 보내기 전에 쓴 답은 질문 B의 답이 되지 않는다. 소유자가 답하기 전에는 다음 node가 열리지 않는다. 질문과 답은 재시작을 거쳐도 남고, 두 번 보내거나 두 번 적용되지 않는다.
4. CI가 계속 실패하는 item은 `build` 세 번마다 `plan`을 거치고, `plan` 두 번을 다 쓴 뒤 `ceo`에 있다.
5. `after`가 없는 part는 모두 동시에 열리고, 하위 item을 다시 나눠도 맨 위의 item은 모두 끝난 뒤에 한 번만 알린다. 하위 item 하나가 버려지면 부모는 바로 `plan`으로 간다. 부모가 버려지면 남은 하위 item도 버려진다.
6. 어느 단계에서 요청을 고쳐도 번호와 PR은 그대로이고, 병합 전에 CTO가 새 요청을 받는다. `ci`에서 시작한 item도 같다.
7. CI 실패는 그 프로젝트의 CTO 세션에 로그와 함께 보이고, CEO에게는 아무 메시지도 만들지 않는다. 취소된 CI와 실행기를 받지 못해 시작하지 못한 CI는 실패로 치지 않는다.
8. step을 본 CTO 세션이 결과를 적기 전에 죽으면, 새 세션에 그 step이 한 번 보인다.
9. 멈춘 step은 CTO에게, 이어서 CEO에게, CEO도 움직이지 않으면 소유자에게 간다. 맡은 CTO나 CEO가 없어도 누군가는 듣고, CTO가 적은 문제는 그 말 그대로 바로 CEO에게 간다. 일하는 중인 CTO에게는 상한 전에 묻지 않고, 다른 일로 바쁜 CTO가 잊은 step도 상한이 지나면 묻는다.
10. item이 끝나거나 버려진 직후 daemon이 죽어도 알림은 재시작 뒤 소유자에게 간다. 모델 호출은 없다.
11. 재현이 실패하지 않는 리뷰 지적은 병합을 막지 않는다. 두 번째 리뷰는 첫 번째 지적을 받고, 이전 재현이 아직 실패하면 통과하지 못한다. 리뷰어는 한 item에 두 번까지만 실행된다.
12. CI가 본 뒤에 올라온 커밋은 병합되지 않고 `ci`로 돌아간다.
13. 기준 브랜치의 CI가 깨지면 CTO에게 item이 하나 생기고, 같은 실패를 여러 번 읽어도 하나다.
14. 점수가 오르지도, 같은 점수로 짧아지지도 않은 하네스 변경은 적용되지 않고 기록에는 남는다.
15. 프로젝트를 만드는 도중 어느 지점에서 daemon을 죽여도, 끝나면 저장소, CTO, 방이 하나씩만 있다.
16. 서브에이전트와 백그라운드 작업이 도는 중에 CTO를 교대해도 둘 다 끝까지 돌고, 새 CTO가 두 결과를 한 번씩 받는다.
17. 옛 대화의 소유자 메시지, 열린 CEO 메시지, 열린 step, 올리지 않은 브랜치는 길이와 상관없이 모두 새 CTO가 읽는 것에 들어 있다.
18. 장부가 바뀌면 보드의 세 곳이 같은 내용이 되고, item에 연결되지 않은 PR과 step 없이 일하는 세션은 "장부 밖"에 보인다.
19. 메모리가 모자라면 새 작업이 시작되지 않고, CPU와 메모리에 여유가 있으면 기다리는 작업이 시작된다. CEO가 바꾼 우선순위는 다음 시작부터 지켜진다.
20. ACP는 디스크에서 아무것도 지우지 않는다. `agentctl disk`, 10분마다의 확인, daemon 재시작, 여유 부족 경고 어느 길로 가도 파일, 바이트, 수정 시각, worktree 목록이 그대로다.
21. 소유자가 어느 CTO에게 한 말이든 CEO의 다음 턴에 원문으로 있고, 그 턴이 실패하면 다음 턴에 다시 있다. 한 턴에 담지 못하면 이어지는 턴에 순서대로 모두 온다.

## 14. 만드는 순서

순서는 앞 단계가 있어야 다음을 만들 수 있어서 둔 것이고, 사이에 써 보는 기간을 두지 않는다.

1. **장부, 엔진, 전달, 멈춤 감지, 소유자 알림.** `ci` 다음에 `wait: github.merged`를 둔 짧은 `code` 흐름으로 시작한다. 리뷰와 병합은 각 프로젝트가 지금 하는 대로 둔다.
2. **`ask`.** 모든 프로젝트가 쓰는 기능만 만들고, 시험 안에만 있는 작은 흐름으로 확인한다.
3. **리뷰와 병합.** 이때부터 새 일은 run으로 만들지 않는다. 프로젝트 생성만 4단계까지 지금 방식을 쓴다.
4. **프로젝트 생성을 `project` 흐름으로.** 새 CTO의 대화, Buzz 신원, 방을 만드는 코드는 지금 bootstrap run 안에만 있고 `agentctl cto add`는 이것을 만들지 못한다. 그래서 이것을 run 없이 부르는 `cto create`로 떼어 내는 일이 먼저다. 옮길 것은 `resident-project-provisioning.ts`, `activation.ts`가 하는 저장소 등록, 새 CTO의 첫 실행 문구다. 지금 문구는 bootstrap 인계를 기다리게 하므로 열린 step을 읽게 바꾼다. 끝나면 CEO의 프로젝트 생성 지침을 이 흐름으로 바꾸고, 더 쓰지 않는 `repo-factory` 저장소는 새 위치를 적고 보관 처리한다.
5. **보드, 교대, 부하, 디스크, CEO의 기억(§9.1~9.5).** 교대는 CTO를 다시 띄우는 코드를 고칠 때 함께 바꾼다. `heavy`를 바꿔 끼우는 것은 JobBalancer의 비교 측정이 끝난 뒤에 한다.
6. **옛 코드 삭제.** 4단계가 끝난 뒤에 한다. 먼저 지우면 새 프로젝트에 CTO를 붙일 길이 없어진다. `src` 15만 4천 줄 가운데 약 10만 줄이다. 표부터 지우면 daemon이 시작하지 못하므로, 먼저 운영 DB를 정리나 교체의 대상이 아닌 곳에 통째로 한 벌 남긴다. 옛 기록은 거기에만 있게 된다. 그다음 run을 읽는 남은 코드를 끊는다(시작할 때의 reconcile, 바인딩과 지시의 인계, 프로젝트 은퇴, resident project 등록과 그 외래 키, manifest 활성화 trigger, migration의 불변조건). `src/bootstrap`에 있지만 계속 쓰는 Hermes 입양 코드는 옮긴다. 남은 보안용 장치와 옛 체계의 문서(인계, 진행, 상태 기록, 증거 파일)도 이때 함께 지운다. 남겨 두면 모델이 더는 맞지 않는 규칙을 읽는다. 계속 쓰는 코드에서도 §3의 기준에 맞지 않는 확인과 제한을 없앤다. 옛 표를 읽는 ACP 모니터는 그 전에 새것으로 바꾼다.
7. **시험, 그다음 자기개선.** 지금 하네스를 한 번 재고 나서 켠다.

## 15. 정해야 할 것

| 질문 | 정하는 사람 | 정하지 않으면 |
|---|---|---|
| 멈춤을 묻는 간격 | 소유자 | 한 시간. 근거가 있는 값이 아니라 시작값이다 |
| 시험을 언제 돌리나. 시험은 모델 사용량을 쓴다 | 소유자 | 사람이 `exam run`을 부를 때만 돌린다 |
| `logic-pro-mcp`에 1단계를 언제 붙이나 | CEO | 다른 프로젝트부터 붙인다 |
| 열린 `JobBalancer` run을 어떻게 옮기나 | CEO | run을 취소하고, 부하 관리에 쓸 결과는 ACP로 옮긴다 |
