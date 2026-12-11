#!/usr/bin/env node
// 전역 git commit-msg 훅. 커밋 제목에 한글이 없으면 커밋을 막는다.
//
// 커밋 언어를 정한 곳이 없는 레포에서는 AI가 세션마다 언어를 고른다. company-wiki에서 영어 커밋이 한 번 섞인 뒤
// 대부분 영어로 바뀌었다(2026-12-11). commitlint는 레포마다 설치해야 해서 새 레포에서 빠진다.
//
// 어느 레포에서 도는지는 등록 명령이 좁힌다(scripts/environment/precommit-hooks.mjs). 여기서는 그 안의 예외만 뺀다.
// ~/.ai-contexts/에 복사돼 홀로 돌므로 AC의 다른 모듈을 import하지 않는다.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// 제목을 `design: 2026-12-09-2nd`처럼 날짜와 차수로만 적는 레포.
const EXEMPT_REPOS = new Set(["test-playground"]);

// git이 스스로 만드는 제목. 막으면 `git merge`·`git revert`·`git commit --fixup`이 멈춘다.
const GENERATED_SUBJECT = /^(?:Merge |Revert "|Reapply "|(?:fixup|squash|amend)! )/;

// 제목에 한글이 없으면 그 제목을, 문제가 없으면 null을 낸다. 빈 메시지는 git이 스스로 거부한다.
export function findNonKoreanSubject(message) {
  const subject = message
    .split(/\r?\n/)
    .find((line) => line.trim() !== "" && !line.startsWith("#"))
    ?.trim();
  if (!subject || GENERATED_SUBJECT.test(subject) || /[가-힣]/.test(subject)) return null;
  return subject;
}

// 워크트리는 폴더 이름이 레포 이름과 달라 원본 `.git`의 위치로 본다.
function repoName() {
  const commonDir = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8" });
  return path.basename(path.dirname(commonDir.trim()));
}

function main(messageFile) {
  const subject = findNonKoreanSubject(fs.readFileSync(messageFile, "utf8"));
  if (!subject || EXEMPT_REPOS.has(repoName())) return 0;
  console.error(
    [
      `[커밋 제목 한글 검사] 커밋을 막았다. 제목에 한글이 없다: ${subject}`,
      "제목과 본문을 한국어로 고쳐 다시 커밋한다. `docs(scope):` 같은 앞머리와 파일·코드 이름은 영어 그대로 둔다.",
    ].join("\n"),
  );
  return 1;
}

if (process.argv[1] && path.relative(fs.realpathSync(process.argv[1]), fs.realpathSync(fileURLToPath(import.meta.url))) === "") {
  // 검사기 고장으로 커밋이 막히면 안 되므로, 위반이 아닌 오류는 통과시킨다.
  try {
    process.exitCode = main(process.argv[2]);
  } catch (error) {
    console.error(`[커밋 제목 한글 검사 내부 오류, 건너뜀] ${error.message}`);
  }
}
