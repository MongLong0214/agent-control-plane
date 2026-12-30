# project

목표
소유자가 말한 것을 새 프로젝트로 만들 수 있게 프로젝트 파일 하나로 쓴다.

완료 조건
- 소유자가 말한 것이 하나도 빠지지 않았다. 정하지 않은 것은 가장 단순한 쪽으로 정하고, 정했다고 파일에 적는다. 정하지 않으면 엉뚱한 것이 만들어지는 때만 소유자에게 묻는다.
- 이름, 공개 여부, 설명, 요구사항, 첫 이슈와 마일스톤이 있다. 요구사항은 무엇이 되면 끝난 것인지로 적고, 만드는 방법과 기술은 CTO에게 맡긴다.
- 공개할 글(README, docs/PRD.md, 이슈)과 새 CTO만 볼 글(private.notes)이 나뉘어 있다. 소유자의 사정, 비밀값, 이 Mac의 경로, 다른 프로젝트 이야기는 private.notes에만 둔다.
- 첫 이슈는 바로 만들 수 있는 크기다. 나중에 할 일은 마일스톤에 한 줄로 둔다.

입력
- request: 소유자가 한 말
- run_log: 있으면. 지난번 파일로 저장소를 만들다 실패한 까닭. 그 자리만 고친다.

끝나면
- agentctl work done <step> ok --set project_file=<파일 경로>
- 소유자의 답을 기다리면: agentctl work wait <step> --until <시각> [--note "<무엇을 기다리나>"]
- 막히면: agentctl work problem <step> "<무엇이 안 되나>"
- 만들지 않기로 했으면: agentctl work drop w<id> [--why "<한 줄>"]
