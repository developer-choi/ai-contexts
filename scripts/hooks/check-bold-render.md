# check-bold-render.mjs 사용법

`sync:environment`가 `check-bold-render.mjs`를 `~/.ai-contexts/`로(옆의 `commit-block.mjs`도 함께) 복사하고 전역 git pre-commit 훅으로 등록한다. 사람·AI가 손으로 실행하는 것은 `--report`다.

## 호출

- `node ~/.ai-contexts/check-bold-render.mjs --report <md 경로>...`: 커밋 없이 작업 트리의 파일을 본다. 여러 개를 줄 수 있고 폴더는 받지 않는다
- `node ~/.ai-contexts/check-bold-render.mjs`: 인자 없음. pre-commit 훅으로 도는 모드다. 현재 레포에 스테이징된 md(삭제·내용 그대로인 이름 바꿈 제외)를 통째로 본다

## 출력

걸리면 `<파일>:<줄>: <줄 내용>`을 stderr에 출력하고, 그 아래에 이유와 고치는 법을 출력한다. 커밋 훅은 20건까지 출력하고, 원래 있던 위반부터 커밋하는 순서를 덧붙인다. `--report`는 걸린 것이 없으면 `적중 없음.`을 출력한다.

## 못 잡는 것

- 밑줄로 쓴 굵게(`__가__`)
- 줄 앞에 `|`가 없는 표에서 칸을 넘나드는 `**`

## exit code

- 커밋 훅: 걸리면 1(커밋이 막힌다), 없으면 0. 내부 오류는 `[굵게 깨짐 훅 내부 오류, 건너뜀]`을 stderr에 내고 0
- `--report`: 걸리면 1, 없으면 0, 경로가 없거나 파일이 없으면 2

## 회귀 검사

`npm run verify:bold-render`가 GitHub 렌더 결과와 대조해 둔 사례를 다시 돌린다. 판정을 고치면 돌린다.
