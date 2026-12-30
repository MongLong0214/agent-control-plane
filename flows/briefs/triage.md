# triage

목표
요청을 읽고 어떤 일인지 정한다. 고른 결과에 따라 item이 다음 단계로 간다.

완료 조건
- one: PR 하나로 끝낼 수 있는 일이다. item은 build로 간다.
- many: 따로 병합할 여러 PR로 나눠야 하는 일이다. item은 plan으로 간다.
- answered: 코드를 바꾸지 않고 답만 하면 되는 질문이다. 답이 소유자에게 간다.

입력
- request: 맡긴 일

끝나면
- agentctl work done <step> one
- agentctl work done <step> many
- agentctl work done <step> answered --set answer="<답>"
- 밖의 일을 기다리면: agentctl work wait <step> --until <시각> [--note "<무엇을 기다리나>"]
- 막히면: agentctl work problem <step> "<무엇이 안 되나>"
- 이 흐름에 맞지 않으면: agentctl work move <step> <node> [--why "<한 줄>"]
