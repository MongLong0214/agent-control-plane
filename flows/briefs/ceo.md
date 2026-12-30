# ceo

목표
흐름이 스스로 정하지 못한 item이다. 정해진 횟수를 다 써도 끝나지 않았거나 필요한 입력이 없다.
이유는 직전 step의 기록에 있다. 이 item을 어디로 보낼지 정한다.

완료 조건
- item이 흐름의 한 node로 옮겨졌거나 버려졌다.

입력
- request: 맡긴 일

끝나면
- agentctl work move <step> <node> [--why "<한 줄>"]
- agentctl work drop w<id> [--why "<한 줄>"]
- 요청을 고쳐야 하면: agentctl work edit w<id> --request -
- 막히면: agentctl work problem <step> "<무엇이 안 되나>"
