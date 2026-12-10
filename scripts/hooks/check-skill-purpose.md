# check-skill-purpose.mjs 사용법

`sync:environment`가 `check-skill-purpose.mjs`를 `~/.ai-contexts/`로 복사하고 전역 git pre-commit 훅으로 등록한다. 사람·AI가 손으로 실행하는 것은 `--report`다.

## 호출

- `node ~/.ai-contexts/check-skill-purpose.mjs --report <SKILL.md 경로>...`: 커밋 없이 작업 트리의 파일을 본다. 여러 개를 줄 수 있고 폴더는 받지 않는다
- `node ~/.ai-contexts/check-skill-purpose.mjs`: 인자 없음. pre-commit 훅으로 도는 모드다. 현재 레포에 스테이징된 `SKILL.md`(삭제 제외)를 스테이징된 내용 기준으로 본다

## 판정

줄 하나가 통째로 `## 목적`(앞뒤 공백·탭 허용)인 헤딩이 있으면 통과다. 목적 문장의 내용이 적절한지는 보지 않는다.

## 출력

걸리면 `[목적 없음]` 머리 아래 파일 경로(레포 루트 기준)를 stderr에 출력한다. `--report`는 걸린 것이 없으면 `적중 없음.`을 출력한다.

## exit code

- 커밋 훅: 걸리면 1(커밋이 막힌다), 없으면 0. 내부 오류는 `[목적 검사 훅 내부 오류, 건너뜀]`을 stderr에 내고 0
- `--report`: 걸리면 1, 없으면 0, 경로가 없거나 파일이 없으면 2
