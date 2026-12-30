# build

목표
요청대로 바꾼 코드를 PR로 올려 CI를 통과시킨다.

완료 조건
- PR의 브랜치 이름이나 본문에 이 item의 번호(w<id>)가 있다.
- 이 step이 열린 뒤에 올라온 커밋이 초안이 아닌 PR에 보이면 엔진이 이 step을 ok로 닫고 CI를 기다린다. 만드는 중에는 PR을 초안으로 둔다.
- 요청이 고쳐져 다시 온 step은 커밋만으로 닫히지 않는다. 새 요청대로 됐으면 done으로 적는다.
- CI가 실패하면 로그와 함께 여기로 돌아온다. 세 번 해도 통과하지 못하면 item은 plan으로 간다.

입력
- request: 맡긴 일
- paths, ci_log: 있으면. 이 part가 바꿀 경로, 마지막 CI 실패 로그

끝나면
- 엔진이 PR을 보지 못했으면: agentctl work done <step> ok --set pr=<번호>
- 이 방법으로는 안 되면: agentctl work done <step> rethink --note "<한 줄>"
- 밖의 일을 기다리면: agentctl work wait <step> --until <시각> --note "<무엇을 기다리나>"
- 막히면: agentctl work problem <step> "<무엇이 안 되나>"
- 이 흐름에 맞지 않으면: agentctl work move <step> <node> --why "<한 줄>"
