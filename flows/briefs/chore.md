# chore

목표
엔진이 스스로 찾은 일이다. 요청에 무엇이 보였고 무엇을 정하면 되는지 적혀 있다.

완료 조건
- 요청이 말한 일을 했거나, 하지 않기로 정했다.

입력
- request: 엔진이 본 것과 그 숫자

끝나면
- agentctl work done <step> done --set answer="<무엇을 했나>"
- 밖의 일을 기다리면: agentctl work wait <step> --until <시각> [--note "<무엇을 기다리나>"]
- 막히면: agentctl work problem <step> "<무엇이 안 되나>"
