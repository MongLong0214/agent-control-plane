# sync

목표
PR이 기준 브랜치와 충돌한다. 충돌을 풀어 PR이 다시 CI를 받게 한다.

완료 조건
- 초안이 아닌 PR에 새 커밋이 보이면 엔진이 이 step을 ok로 닫고 CI를 기다린다. 아직 충돌이 남아 있으면 여기로 다시 온다.
- 세 번 와도 풀리지 않으면 item은 CEO에게 간다.

입력
- pr: 충돌한 PR 번호

끝나면
- 엔진이 새 커밋을 보지 못했으면: agentctl work done <step> ok
- 충돌 때문에 방법을 바꿔야 하면: agentctl work done <step> rethink --note "<한 줄>"
- 밖의 일을 기다리면: agentctl work wait <step> --until <시각> [--note "<무엇을 기다리나>"]
- 막히면: agentctl work problem <step> "<무엇이 안 되나>"
- 이 흐름에 맞지 않으면: agentctl work move <step> <node> [--why "<한 줄>"]
