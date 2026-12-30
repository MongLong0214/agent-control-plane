# decide

목표
엔진이 스스로 찾았고 CEO가 정할 일이다. 무엇이 보였는지와 그 숫자가 요청에 있다.

완료 조건
- 정할 것을 정했고 무엇을 정했는지 답으로 남겼다. 아무것도 바꾸지 않기로 한 것도 답이다.

입력
- request: 엔진이 본 것과 지난 한 시간의 숫자

끝나면
- agentctl work done <step> done --set answer="<무엇을 정했나>"
- 밖의 일을 기다리면: agentctl work wait <step> --until <시각> [--note "<무엇을 기다리나>"]
- 막히면: agentctl work problem <step> "<무엇이 안 되나>"
