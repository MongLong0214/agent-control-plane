# backlog

목표
첫 PR이 병합됐다. 요구사항에서 남은 일을 로드맵에 올린다.

완료 조건
- 프로젝트 파일의 요구사항마다 이미 됐거나, 그것을 끝낼 item이 로드맵에 있다. 이미 있는 이슈는 --issue로 연결했다.
- 올린 순서대로 시작된다. 쓰는 사람에게 먼저 도움이 되는 것부터 올린다.
- item마다 무엇이 되면 끝인지가 request에 있다. 요구사항에 없는 일은 올리지 않는다.
- 이미 올린 것을 다시 올리지 않는다. 먼저 agentctl work board를 본다.

입력
- project_file: 프로젝트 파일

끝나면
- 일마다: agentctl work plan "<제목>" --project <프로젝트> --request - [--goal "<목표>"] [--issue <번호>]
- 모두 올렸으면: agentctl work done <step> ok
- 막히면: agentctl work problem <step> "<무엇이 안 되나>"
