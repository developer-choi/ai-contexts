#!/usr/bin/env node
// 사용법: check-skill-purpose.md (같은 폴더)
//
// 전역 git pre-commit 훅. 이 커밋에 올린 SKILL.md에 「## 목적」 헤딩이 없으면 커밋을 막는다.
// ~/.ai-contexts/에 복사돼 어느 레포에서든 돌므로 아무것도 import하지 않는다(node 내장 제외).
//
// 목적이 없으면 "본문이 목적에서 벗어났는가"를 판정할 기준 자체가 없어, 스킬이 조용히 다른 것이 된다.
// 커밋 때 막는 까닭: 다른 레포 스킬을 보는 검사가 배포(sync:system) 때만 돌던 시절, PP에서 목적 없이
// 커밋·푸시된 스킬(PP 9b14e76c)이 다음 날 배포를 막았다. 만든 사람이 만든 그 자리에서 알아야 한다.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HEADING = /^##[ \t]+목적[ \t]*$/m;

// git의 stderr는 삼킨다. 실패는 예외로 받아 내부 오류 한 줄로 알린다.
const git = (args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 1024 * 1024 * 32, stdio: ["ignore", "pipe", "pipe"] });

export function hasPurposeHeading(content) {
  return HEADING.test(content);
}

// 스테이징된(추가·복사·수정·이름 바꿈) SKILL.md. 지운 파일은 볼 것이 없다.
function stagedSkillFiles() {
  const out = git(["-c", "core.quotepath=false", "diff", "--cached", "--name-only", "--diff-filter=ACMR", "-z"]);
  return out.split("\0").filter((file) => path.posix.basename(file) === "SKILL.md");
}

function runHook() {
  // 작업 트리가 아니라 커밋될 내용을 본다.
  const missing = stagedSkillFiles().filter((file) => !hasPurposeHeading(git(["show", `:${file}`])));
  if (missing.length === 0) return 0;
  console.error("[목적 없음] 커밋을 막았다. 「## 목적」 헤딩이 없는 SKILL.md:");
  for (const file of missing) console.error(`  ${file}`);
  console.error("그 스킬이 무엇을 위해 있는지 「## 목적」 아래 한 줄로 적어 스테이징한 뒤 다시 커밋한다.");
  console.error("사용자에게 되묻지 말고 지금 고친다. --no-verify로 건너뛰지 않는다.");
  return 1;
}

function runReport(targets) {
  const absent = targets.find((t) => !fs.existsSync(t));
  if (targets.length === 0 || absent) {
    console.error(`${absent ? `파일이 없다: ${absent}` : "--report 뒤에 SKILL.md 경로가 없다"}\n사용법: ai-contexts 레포 scripts/hooks/check-skill-purpose.md`);
    return 2;
  }
  const missing = targets.filter((file) => !hasPurposeHeading(fs.readFileSync(file, "utf8")));
  if (missing.length === 0) {
    console.log("적중 없음.");
    return 0;
  }
  console.error("「## 목적」 헤딩이 없는 파일:");
  for (const file of missing) console.error(`  ${file}`);
  return 1;
}

if (process.argv[1] && path.relative(fs.realpathSync(process.argv[1]), fs.realpathSync(fileURLToPath(import.meta.url))) === "") {
  if (process.argv[2] === "--report") {
    process.exitCode = runReport(process.argv.slice(3));
  } else {
    // 검사기 고장으로 기기의 모든 커밋이 막히면 안 되므로, 위반이 아닌 오류는 통과시킨다.
    try {
      process.exitCode = runHook();
    } catch (error) {
      console.error(`[목적 검사 훅 내부 오류, 건너뜀] ${error.message.split("\n")[0]}`);
    }
  }
}
