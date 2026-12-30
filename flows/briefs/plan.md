# plan

목표
요청을 끝낼 길을 정한다. 처음부터 나눠야 하는 일이거나, build를 세 번 해도 CI를 통과하지 못해 방법을 바꿔야 할 때 온다.

완료 조건
- one: PR 하나로 끝낼 수 있다. item은 build로 간다.
- many: 따로 병합할 part로 나눈다. part마다 하위 item이 생기고, 모두 병합되면 이 item도 끝난다.
  part는 title, request, 바꿀 paths, 먼저 끝나야 할 part의 title을 담은 after로 적는다.
  part는 모두 동시에 열린다. after는 앞의 결과가 있어야만 만들 수 있을 때 적는다. 독립인 part는 서브에이전트에게 하나씩, 각자의 worktree에서 함께 맡긴다.
  part마다 그것만으로 병합하고 확인할 수 있어야 한다. 하나라도 버려지면 item은 다시 plan으로 온다.
- 하위 item도 더 크면 다시 나눌 수 있다.
- plan에 두 번 와도 끝나지 않으면 item은 CEO에게 간다.

입력
- request: 맡긴 일
- tried, ci_log: 있으면. 앞서 해 본 것, 마지막 CI 실패 로그

끝나면
- agentctl work done <step> one
- agentctl work done <step> many --set parts='[{"title":"…","request":"…","paths":["…"],"after":["…"]}]'
- 하위 item의 방향이 틀려 계획부터 다시 짜야 할 때: agentctl work drop w<id> [--why "<한 줄>"]
- 밖의 일을 기다리면: agentctl work wait <step> --until <시각> [--note "<무엇을 기다리나>"]
- 막히면: agentctl work problem <step> "<무엇이 안 되나>"
- 이 흐름에 맞지 않으면: agentctl work move <step> <node> [--why "<한 줄>"]
