# review-round.mjs 사용법

`node <이 폴더>/review-round.mjs --reviewers <리뷰어>[,<리뷰어>...] --work <작업 폴더> [--findings <지적 파일>] [--ask <요청 파일>] [--no-checks] <리뷰 대상 경로>`

prompt-review 리뷰 회차 하나를 한 명령으로 돌린다.

- 기계 검사 둘(`check-md-size.mjs --report`, `check-wording.mjs --report`)을 돌린다
- 리뷰어마다 [build-review-request.mjs](build-review-request.md)로 요청을 묶어 Gemini Neon(`ask-llm.mjs --timeout 480`)에 동시에 보낸다

## 인자

- `--reviewers <리뷰어>,...`: 맡길 리뷰어([SKILL.md "기준" 표](../SKILL.md#기준)의 리뷰어 이름). 여럿이면 쉼표로 구분한다
- `--work <작업 폴더>`: 요청·답 파일을 둘 폴더. 같은 폴더를 회차마다 주면 파일 이름 앞에 호출 번호(`r1-`, `r2-`…, 폴더의 가장 큰 번호 다음)가 들어간다
- `--findings <지적 파일>`, `--ask <요청 파일>`: 리뷰어마다 build-review-request.mjs에 그대로 넘긴다
- `--work`·`--findings`·`--ask`는 세션 scratchpad처럼 대상 레포 밖에 둔다(레포 안이면 요청 묶기가 실패한다)
- `--no-checks`: 기계 검사를 돌리지 않는다. 리뷰어 하나만 다시 맡길 때처럼 검사 결과가 필요 없을 때 준다. `--ask`가 있으면 이것 없이도 건너뛴다
- `<리뷰 대상 경로>`: md 파일 하나나 폴더

검사기는 `~/.ai-contexts/`의 것을 호출한다. 대상이 ai-contexts 체크아웃 안이면 검사기가 그 체크아웃의 같은 스크립트로 넘겨 돈다.

## 출력

stdout에 `=== ` 줄로 나눈 구획을 차례로 출력한다.

- 검사마다 그 출력
- 리뷰어마다 답 파일 경로, 묶은 요청 한 줄, ask-llm의 stderr(모델 이름 등), 답 본문

리뷰어가 하나라도 실패하면(요청 묶기나 ask-llm) 그 리뷰어 구획에 실패 출력을 그대로 싣는다. 할 일은 ask-llm 실패면 그 구획의 끝 줄에, 요청 묶기 실패면 "사용법:" 줄 바로 앞의 사유 줄에 있다. 나머지를 다 출력한 뒤 stderr에 실패한 리뷰어를 적고 exit 1로 끝난다.

인자 오류도 exit 1이고, 사유와 이 문서 경로를 stderr에 출력한다.
