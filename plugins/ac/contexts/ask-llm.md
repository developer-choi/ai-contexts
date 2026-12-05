# ask-llm.mjs 사용법

`node <plugins/ac/contexts 폴더>/ask-llm.mjs --vendor <벤더> [--model <모델>] [--schema <스키마 경로>] [--timeout <초>] [--session new|<세션 id>] <보낼 내용 경로|->`

`node <plugins/ac/contexts 폴더>/ask-llm.mjs --vendor <벤더> --close-session <세션 id>`

다른 회사 LLM에 프롬프트 하나를 보내고 답만 받아 온다. `--session`을 주지 않으면 호출마다 대화가 새로 시작된다.

받는 모델은 명령 실행·파일 읽기·쓰기·웹 검색이 모두 막혀 있어서, 판단에 필요한 자료는 보낼 내용 안에 다 넣는다.

## 인자

- `--vendor <벤더>`: 받을 회사. 지금은 `gemini`만 있다
- `--model <모델>`: 받을 모델. `Hydrogen`·`Neon` 중 하나이고, 안 주면 `Hydrogen`이다. 사용자나 호출하는 스킬이 모델을 정했을 때만 준다
- `<보낼 내용 경로>`: 보낼 프롬프트 전체가 든 파일. `-`이면 표준입력에서 읽는다
- `--schema <스키마 경로>`: 답을 JSON으로 받아야 할 때만 준다
- `--timeout <초>`: 답을 기다리는 한도. 1~580이고 안 주면 240초다. 주든 안 주든 셸 도구(Bash·PowerShell)가 먼저 끊어 사유 없이 끝나지 않게 그 도구의 `timeout`을 (한도 + 20) × 1000으로 준다
- `--session new|<세션 id>`: 앞 회차를 기억해야 하는 핑퐁(같은 글·같은 대화를 여러 회차에 걸쳐 고치거나 이어 가는 일)에만 준다.
  - `new`면 새 세션을 열고, stderr로 받은 세션 id(줄 형식은 "출력" 절)를 다음 호출에 주면 같은 대화에 이어 묻는다
  - 이어 물을 때는 앞 회차를 보낼 내용에 다시 넣지 않는다. 모델은 세션을 만들 때 선택한 것을 그대로 사용하고, 다른 `--model`을 주면 실패한다
  - 서로 무관한 판정(critic·채점·선확인 등)에는 주지 않는다. 앞 대화에 판정이 끌린다
  - 이어 물은 호출은 보낸 파일만으로 재현되지 않는다. 앞 회차가 세션 안에 있다
- `--close-session <세션 id>`: 핑퐁을 마치면 `--vendor`와만 함께 준다. 그 세션을 닫고, 보낼 내용 없이 끝난다.
  - 닫지 않은 세션은 7일 동안 사용하지 않으면 정리된다

## 출력

- 성공하면 답 본문을 stdout에 출력하고 exit 0. stderr에는 성공해도 선택한 모델 이름이 한 줄 나오고, `--session`을 줬으면 `ask-llm: session <세션 id>` 줄이 더 나온다
- `--schema`를 줬으면 JSON 한 줄을 출력한다. 스키마는 `type`·`enum`·`required`·`properties`·`additionalProperties: false`·`items`만 검사한다

## 실패

실패하면(시간 초과 포함) 사유와 할 일을 stderr에 출력하고 exit 1로 끝난다. 할 일은 stderr 끝 줄을 따른다.

`--session`·`--close-session`을 준 호출의 실패:

- 대상 세션이 없거나(닫았거나 정리됐거나 모르는 id) 되살리지 못하면 실패한다. `--session`은 새 세션으로 넘어가지 않는다
- 같은 세션에 앞 호출이 아직 돌고 있으면(시간 초과 직후 포함) 실패한다
- `new`로 보낸 호출이 답을 못 받아 실패하면 세션이 남지 않고 id도 나오지 않는다. `--schema` 검사에서 실패하면 답이 대화에 들어간 것이라 세션이 남고 id도 나온다
- 이어 묻던 세션의 한 회차가 실패해도 세션은 남아, 같은 id로 다시 물을 수 있다

## 스킬 문서에 이 경로를 적을 때

배포 규약의 [plugin 스킬](../../../meta/deploy-conventions.md#plugin-ac로-옮긴-스킬hookcontexts)·[레포 로컬 스킬](../../../meta/deploy-conventions.md#레포-로컬-스킬-claudeskills-커밋) 절을 따른다.
