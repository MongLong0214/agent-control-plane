# build

목표
요청대로 바꾼 코드를 PR로 올려 CI를 통과시킨다.

완료 조건
- PR의 브랜치 이름에 이 item의 번호(w<id>)가 있거나, 본문의 한 줄에 w<id>만 있다.
- CI만 믿지 않고, 바꾼 것을 쓰는 사람의 방식으로 한 번 돌려 봤다.
- 같은 실수를 두 번째로 고치는 것이면, 다시 생기지 못하게 하는 테스트나 린트가 같은 PR에 있고 따라 할 나쁜 예가 코드에 남아 있지 않다.
- 이 step이 열린 뒤에 올라온 커밋이 초안이 아닌 PR에 보이면 엔진이 이 step을 ok로 닫고 CI를 기다린다. 만드는 중에는 PR을 초안으로 두고 자주 push한다. 세션이 죽어도 후임이 거기서 이어 간다.
- 요청이 고쳐져 다시 온 step은 커밋만으로 닫히지 않는다. 새 요청대로 됐으면 done으로 적는다.
- CI가 실패하면 로그와 함께 여기로 돌아온다. 세 번 해도 통과하지 못하면 item은 plan으로 간다.

입력
- request: 맡긴 일
- paths, ci_log: 있으면. 이 part가 바꿀 경로, 마지막 CI 실패 로그

끝나면
- 엔진이 PR을 보지 못했으면: agentctl work done <step> ok --set pr=<번호>
- 코드가 아니라 CI가 흔들려 실패했으면 그 실행을 다시 돌리고: agentctl work done <step> ok
- 이 방법으로는 안 되면: agentctl work done <step> rethink --note "<한 줄>"
- 밖의 일을 기다리면: agentctl work wait <step> --until <시각> [--note "<무엇을 기다리나>"]
- 막히면: agentctl work problem <step> "<무엇이 안 되나>"
- 이 흐름에 맞지 않으면: agentctl work move <step> <node> [--why "<한 줄>"]
