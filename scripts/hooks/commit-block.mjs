// md 위반으로 커밋을 막는 전역 훅들(check-wording.mjs·check-bold-render.mjs)이 함께 쓰는 안내문.
// 훅과 같은 폴더(`~/.ai-contexts/`)에 복사된다(precommit-hooks.mjs의 `companions`).
// 훅은 이 파일을 try 안에서 동적 import한다. 정적 import면 사본이 없을 때 모든 레포의 커밋이 막힌다.
import { execFileSync } from "node:child_process";
import fs from "node:fs";

const git = (args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 1024 * 1024 * 32 });

// 이 커밋에서 추가·수정한 줄 번호(스테이징된 내용 기준). `-U0` hunk 머리 `+시작,개수`에서 읽는다.
// 못 읽으면 null을 낸다. 빈 집합을 내면 새로 쓴 줄이 모두 원래 있던 줄로 보인다.
export function stagedAddedLines(file) {
  try {
    const diff = git(["--literal-pathspecs", "diff", "--cached", "-U0", "--no-color", "--no-ext-diff", "-M", "--", file]);
    const added = new Set();
    for (const m of diff.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
      const start = Number(m[1]);
      const count = m[2] === undefined ? 1 : Number(m[2]);
      for (let n = start; n < start + count; n++) added.add(n);
    }
    return added;
  } catch {
    return null;
  }
}

// 병합·리베이스 등이 진행 중인지. 이때 스태시하면 진행 상태(MERGE_HEAD 등)가 풀려 병합 기록이 사라진다.
function operationInProgress() {
  return ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply"].some((name) =>
    fs.existsSync(git(["rev-parse", "--git-path", name]).trim()),
  );
}

// 막힌 뒤 할 일. `reports`는 `{ file, lineNo }` 목록이다.
export function blockGuide(reports) {
  const addedByFile = new Map();
  const isOld = ({ file, lineNo }) => {
    if (!addedByFile.has(file)) addedByFile.set(file, stagedAddedLines(file));
    const added = addedByFile.get(file);
    return added !== null && !added.has(lineNo);
  };
  const old = reports.filter(isOld);
  const closing = "사용자에게 되묻지 말고 지금 고친다. --no-verify로 건너뛰지 않는다.";

  if (operationInProgress()) {
    return ["[커밋 막힘] 병합·리베이스 중이라 스태시하지 않는다. 걸린 줄을 모두 고쳐 스테이징한 뒤 이어서 진행한다.", closing];
  }
  if (old.length === 0) {
    return ["[커밋 막힘] 모두 이번 커밋에서 쓰거나 고친 줄이다. 고쳐서 다시 커밋한다.", closing];
  }

  const tag = `md-fix-${Date.now()}`;
  return [
    `[커밋 막힘] 원래 있던 위반 ${old.length}줄, 이번 커밋에서 쓰거나 고친 위반 ${reports.length - old.length}줄. 아래 순서로 커밋을 나눈다:`,
    `  1. 작업 중이던 것을 스태시한다: git stash push -u -m "${tag}"`,
    `     이어서 git stash list --format="%H %gd %gs" 에서 ${tag}의 해시를 적어 둔다.`,
    "     스태시 목록은 다른 워크트리·세션과 함께 쓰므로 pop 대신 이 해시로 되살린다.",
    "  2. 아래 파일에 원래 있던 위반을 먼저 고쳐 그것만 커밋한다:",
    ...[...new Set(old.map(({ file }) => file))].map((file) => `       ${file}`),
    "  3. 작업을 되살린다: git stash apply <해시>",
    "     충돌하면 작업 내용을 살리되 2에서 고친 말로 맞춘다.",
    "  4. 작업한 부분의 위반도 고쳐 작업과 함께 커밋한다.",
    `  5. git stash list에서 ${tag}의 stash@{번호}를 다시 찾아 git stash drop한다.`,
    closing,
  ];
}
