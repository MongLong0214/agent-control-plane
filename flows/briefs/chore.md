# chore

목표
요청에 적힌 일을 한다. PR 없이 끝나는 정리나 확인이다.

완료 조건
- 요청한 일을 했거나, 하지 않기로 했고 그 까닭이 답에 있다.

입력
- request: 맡긴 일

끝나면
- agentctl work done <step> done --set answer="<한 일이나 하지 않은 까닭, 한 줄>"
- 밖의 일을 기다리면: agentctl work wait <step> --until <시각> [--note "<무엇을 기다리나>"]
- 막히면: agentctl work problem <step> "<무엇이 안 되나>"
- 이 흐름에 맞지 않으면: agentctl work move <step> <node> [--why "<한 줄>"]
