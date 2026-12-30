# base

목표
새 프로젝트의 첫 코드, 테스트, CI를 PR 하나로 올린다. 다음 사람이 여기서 바로 기능을 만들 수 있어야 한다.

완료 조건
- 요구사항에 맞는 기술을 골랐고, 고른 까닭이 PR 본문에 두세 줄로 있다. 앞으로 쓸지 모르는 것은 넣지 않는다.
- 요구사항 가운데 가장 작은 하나가 처음부터 끝까지 실제로 돌아간다. 쓰는 사람의 방식으로 한 번 돌려 봤다.
- 테스트가 그 동작을 확인하고, CI가 PR과 기준 브랜치에서 그 테스트를 돌린다.
- 새로 받은 폴더에서 README에 적힌 명령만으로 설치하고 돌릴 수 있다.
- AGENTS.md에는 코드를 읽어서 알 수 없는 것만 있다: 테스트를 돌리는 명령, 바꾸면 안 되는 것과 그 까닭.
- 설치 명령이나 다시 만들 수 있는 큰 폴더가 있으면 .agent-control-plane/work.yaml의 setup, clean에 적었다.
- PR의 브랜치 이름에 이 item의 번호(w<id>)가 있거나, 본문의 한 줄에 w<id>만 있다.
- 공개 저장소면 비밀값, 이 Mac의 경로, 받은 메모(private.notes)의 글이 커밋과 PR에 없다.

입력
- request: 소유자가 한 말
- project_file: 프로젝트 파일. 요구사항과 받은 메모가 있다.
- ci_log: 있으면. 마지막 CI 실패 로그. 충돌이나 닫힌 PR 때문에 다시 왔을 수도 있으니 PR을 먼저 본다.

끝나면
- 이 step이 열린 뒤의 커밋이 초안이 아닌 PR에 보이면 엔진이 ok로 닫는다. 엔진이 보지 못했으면: agentctl work done <step> ok --set pr=<번호>
- 밖의 일을 기다리면: agentctl work wait <step> --until <시각> [--note "<무엇을 기다리나>"]
- 막히면: agentctl work problem <step> "<무엇이 안 되나>"
- 이 흐름에 맞지 않으면: agentctl work move <step> <node> [--why "<한 줄>"]
