import { execSync, spawnSync } from "node:child_process";
import { allInFreeRepos, originRepoName, repoTier, tierOfRepoName } from "./repo-tiers.mjs";
import {
  findGhPrCreates,
  findGhPrMerges,
  findGitInvocations,
  invocationCwd,
  parseGitInvocation,
  splitSegments,
  tokenize,
} from "./git-command-parser.mjs";
import { ask, deny, getCommand, getCwd, lacksTidyLine, readPayload, tidyRequest } from "./hook-utils.mjs";

// 보호 브랜치 push는 레포 등급(repo-tiers.mjs)으로 가른다. FREE는 통과, 승인 등급은 승인 창(ask), PR 전용은 차단.
// 승인 등급이어도 되돌리기 어려운 push(강제·브랜치 삭제·--all·--mirror)는 차단한다.
// 원격 PR 머지(gh pr merge·gh api)는 FREE가 아니면 여기서 막는다.
const PUSH_TAIL = {
  "approval-gated": "승인 등급 레포도 강제 push·브랜치 삭제·--all·--mirror는 사용자가 합니다.",
  "pr-only": "PR 전용 레포는 작업 브랜치를 push하고 PR을 엽니다.",
};

const payload = readPayload();
const cmd = getCommand(payload);
if (typeof cmd !== "string") process.exit(0);

// 호출마다 실제로 도는 폴더(git -C → 폴더 이동 → 세션 폴더 순)를 cwd에 담아 둔다.
const sessionCwd = getCwd(payload);
const pushInvocations = findGitInvocations(cmd, "push").map((inv) => ({ ...inv, cwd: invocationCwd(inv, sessionCwd) }));
const ghMerges = findGhPrMerges(cmd);
const ghCreates = findGhPrCreates(cmd);
if (pushInvocations.length === 0 && ghMerges.length === 0 && ghCreates.length === 0) process.exit(0);

// gh로 PR을 여는 호출. PR이 열리면 AI는 그 브랜치에 push하지 못해(아래 열린 PR 검사) 커밋을 더 정리할 수 없다.
// 그래서 여는 직전에 들어갈 커밋 목록을 보이고 정리했다는 줄을 요구한다. 레포 등급과 무관하다 —
// PR의 커밋 이력은 채용 레포에서 평가 대상이고, 정리 기준은 어느 레포든 같다.
if (ghCreates.length > 0 && lacksTidyLine(payload)) {
  deny(tidyRequest("PR 생성", ghCreates.map((c) => prCommits(c, invocationCwd({ moveCwd: c.moveCwd }, sessionCwd) || sessionCwd))));
}

// gh로 PR을 머지하는 호출. `-R owner/name`이나 API 경로에 레포가 적혀 있으면 그 이름으로, 없으면 gh가
// 실제로 보는 작업 폴더로 등급을 정한다.
for (const { repo, moveCwd } of ghMerges) {
  const where = invocationCwd({ moveCwd }, sessionCwd) || sessionCwd;
  const name = repo ?? originRepoName(where);
  const tier = repo ? tierOfRepoName(repo) : repoTier(where);
  if (tier !== "free") {
    deny(
      `${name || "(레포 이름 미확인)"}의 PR을 gh로 머지하려 했습니다 — 원격 보호 브랜치를 바로 바꾸므로 막습니다. ` +
        "FREE 등급이 아닌 레포의 PR 머지는 사용자가 합니다.",
    );
  }
}
if (pushInvocations.length === 0) process.exit(0);

// FREE 등급 레포에서는 이 정책을 통째로 걷는다. chain 검사보다 먼저 본다 —
// 뒤에 두면 FREE 레포의 `reset && push --force`가 여기서 먼저 막힌다.
if (allInFreeRepos(pushInvocations, sessionCwd)) process.exit(0);

// chained 우회 차단: 같은 명령에 history rewrite와 force push가 함께 들어오면, PreToolUse 훅은
// rewrite 실행 전 상태로 1회만 검사하므로 push 시점의 실제 diff를 못 본다 (reset && push --force 패턴).
// 둘이 한 명령에 공존하면 deny하고 분리 실행을 안내한다 — 분리하면 두 번째 push가 정상 검증된다.
const forcePushPresent = pushInvocations.some((inv) =>
  inv.args.some((t) => /^(--force|--force-with-lease|-f)$|^--force-with-lease=/.test(t)),
);
if (forcePushPresent && findHistoryRewrites(cmd).length > 0) {
  deny(
    "history rewrite(reset --soft/--mixed/--hard, rebase, cherry-pick, commit --amend)와 force push를 한 명령으로 chain하면 훅이 push 시점 상태를 검증하지 못합니다. 두 명령을 분리해 각각 실행하세요 (rewrite 먼저 → 그다음 force push).",
  );
}

const protectedBranches = /^(master|main|develop|release)$/;

// 승인 창은 모든 호출을 다 본 뒤에 띄운다 — ask()는 그 자리에서 종료하므로, 같은 명령 뒤쪽의 차단
// 대상이 승인 창 한 번에 묻혀 함께 실행되지 않게 한다.
const approvals = [];

for (const inv of pushInvocations) {
  if (inv.args.includes("--no-verify")) {
    deny("--no-verify 금지. pre-push hook을 우회하지 마세요.");
  }

  const invCwd = inv.cwd || sessionCwd;
  const gitOpts = invCwd ? { encoding: "utf8", cwd: invCwd } : { encoding: "utf8" };
  const gitOptsQuiet = { ...gitOpts, stdio: "pipe" };
  const tier = repoTier(invCwd);

  let branch;
  try {
    branch = execSync("git rev-parse --abbrev-ref HEAD", gitOpts).trim();
  } catch (e) {
    // execSync throw 시 process가 비정상 종료되어 deny()가 호출되지 못한다 → 보호 브랜치 검증 우회.
    deny(`Hook이 브랜치를 확인할 수 없습니다 (cwd=${invCwd ?? "<inherit>"}): ${e.message}`);
  }
  const targetBranch = extractPushTargetBranch(inv.args) || branch;

  if (tier !== "free") {
    const repo = originRepoName(invCwd) || "(레포 이름 미확인)";
    // --all·--mirror는 refspec 없이 보호 브랜치까지 함께 민다.
    if (inv.args.some((t) => t === "--all" || t === "--mirror")) {
      deny(`${repo}의 모든 브랜치를 push하려 했습니다(보호 브랜치 포함) — ${PUSH_TAIL[tier]}`);
    }
    if (protectedBranches.test(targetBranch) && !isFirstPush(inv.args, gitOptsQuiet)) {
      const source = extractPushSource(inv.args, branch);
      if (tier === "pr-only" || isHardToUndo(inv.args)) {
        deny(`${repo}의 ${targetBranch} 보호 브랜치에 ${source}을(를) push하려 했습니다 — ${PUSH_TAIL[tier]}`);
      }
      approvals.push(`${repo}의 ${targetBranch} 보호 브랜치에 ${source}을(를) push합니다.`);
    }
  }

  try {
    const prState = execSync(`gh pr view ${targetBranch} --json state -q .state`, gitOptsQuiet).toString().trim();
    if (prState === "OPEN") {
      deny(`${targetBranch} 브랜치에 열린 PR이 있어 AI 푸시를 막습니다 — 사용자가 직접 푸시하세요.`);
    }
  } catch {
    // No PR, gh unavailable, or no GitHub remote. Continue with local checks.
  }

  // 비교는 push가 실제로 올리는 것(refspec 소스)과 올라갈 자리(push 원격의 대상 브랜치)로 한다.
  // 실행 폴더의 HEAD 브랜치로 비교하면 `git -C <폴더> push origin <다른 브랜치>`에서 엉뚱한 두 브랜치를
  // 비교해, 메시지만 고친 push를 막고 코드를 바꾼 push를 통과시킨다. 원격도 origin으로 고정하지 않는다.
  if (inv.args.some((t) => /^(--force|--force-with-lease|-f)$|^--force-with-lease=/.test(t))) {
    const source = extractPushSourceRef(inv.args);
    // 삭제(`:dst`)는 이력을 다시 쓰는 것이 아니라 트리 비교 대상이 아니다. 보호 브랜치 삭제는 위에서 막혔다.
    if (source === null) continue;

    // FETCH_HEAD로 받고 `--refmap=`로 추적 ref(origin/<브랜치>)는 건드리지 않는다 — 건드리면 값 없는
    // --force-with-lease가 방금 받은 값을 기준으로 삼아, 그사이 남이 올린 커밋을 덮어도 막지 못한다.
    // 대상 브랜치가 원격에 없으면(첫 push) 덮어쓸 것이 없으므로 통과한다.
    const remote = pushPositionals(inv.args)[0] || "origin";
    const fetched = spawnSync("git", ["fetch", "--quiet", "--no-tags", "--refmap=", remote, `refs/heads/${targetBranch}`], gitOptsQuiet);
    if (fetched.status !== 0) continue;

    const diff = spawnSync("git", ["diff", "--quiet", "FETCH_HEAD", source], gitOptsQuiet);
    if (diff.status === 1) {
      deny(`force push 차단: ${source}이(가) ${remote}의 ${targetBranch}과 코드가 다릅니다. 히스토리 정리(squash, reword)만 허용됩니다.`);
    }
    if (diff.status !== 0) {
      deny(`force push 차단: ${source}을(를) ${remote}의 ${targetBranch}과 비교하지 못했습니다(소스 ref를 확인하세요): ${String(diff.stderr).trim()}`);
    }
  }
}

if (approvals.length > 0) ask(approvals.join(" / "));

// PR에 들어갈 커밋 목록(오래된 것부터). base가 없으면 원격 기본 브랜치, head가 없으면 지금 브랜치다.
// 못 읽으면 그렇다고 적는다 — 목록은 안내일 뿐이라 이것 때문에 통과시키지 않는다.
function prCommits({ base, head }, cwd) {
  const opts = { encoding: "utf8", stdio: "pipe", ...(cwd ? { cwd } : {}) };
  const git = (...args) => spawnSync("git", args, opts);
  let baseRef = base ? `origin/${base}` : null;
  if (!baseRef) {
    const r = git("symbolic-ref", "--short", "refs/remotes/origin/HEAD");
    baseRef = r.status === 0 ? r.stdout.trim() : null;
  }
  const headRef = head && !head.includes(":") ? head : "HEAD";
  const title = `PR에 들어갈 커밋(${baseRef ?? "기준 브랜치 미확인"}..${headRef}):`;
  if (!baseRef) return `${title} (기준 브랜치를 못 정했습니다 — \`git log --oneline origin/<기준>..HEAD\`로 직접 보세요)`;
  const r = git("log", "--reverse", "--oneline", `${baseRef}..${headRef}`);
  if (r.status !== 0) return `${title} (목록을 못 뽑았습니다 — \`git log --oneline ${baseRef}..${headRef}\`로 직접 보세요)`;
  return `${title}\n${r.stdout.trim() || "(없음)"}`;
}

function findHistoryRewrites(command) {
  const out = [];
  for (const seg of splitSegments(command)) {
    const tokens = tokenize(seg);
    for (let i = 0; i < tokens.length; i += 1) {
      if (tokens[i] !== "git") continue;
      const parsed = parseGitInvocation(tokens, i + 1);
      if (parsed && isHistoryRewrite(parsed)) out.push(parsed);
      break;
    }
  }
  return out;
}

function isHistoryRewrite(parsed) {
  const { subcommand, args } = parsed;
  if (subcommand === "rebase" || subcommand === "cherry-pick") return true;
  if (subcommand === "reset") return args.some((t) => /^--(soft|mixed|hard|keep|merge)$/.test(t));
  if (subcommand === "commit") return args.some((t) => t === "--amend");
  return false;
}

// 원격 이름·refspec 자리. 값을 따로 받는 옵션(`-o ci.skip`)은 값까지 건너뛴다 — 안 그러면 값이
// 원격 이름으로, 원격 이름이 refspec으로 밀려 보호 브랜치 판정이 통째로 빗나간다.
function pushPositionals(args) {
  const out = [];
  for (let i = 0; i < args.length; i += 1) {
    const t = args[i];
    if (!t) continue;
    if (t === "-o" || t === "--push-option") i += 1;
    else if (!t.startsWith("-")) out.push(t);
  }
  return out;
}

// 강제 push(옵션·`+` refspec)나 브랜치 삭제(옵션·`:dst` refspec)인가. 묶은 짧은 옵션(`-uf`)도 본다.
function isHardToUndo(args) {
  return (
    args.some((t) => /^--(force|delete|prune)/.test(t) || /^-[a-z]*[fd]/.test(t)) ||
    pushPositionals(args).slice(1).some((ref) => /^\+|^:./.test(ref))
  );
}

// 원격에 브랜치가 하나도 없으면 첫 push다 — 빈 레포에는 PR을 받을 base가 없어 보호 브랜치에 바로 민다.
// 대상 브랜치 하나만 없는지 보면 base가 있는 레포에도 `release` 같은 보호 브랜치를 새로 만들게 된다.
// 조회가 실패하면(원격 없음·네트워크) 첫 push로 보지 않는다 — 모를 때 막는 쪽으로 틀린다.
function isFirstPush(args, gitOpts) {
  const remote = pushPositionals(args)[0] || "origin";
  const res = spawnSync("git", ["ls-remote", "--heads", remote], { ...gitOpts, timeout: 15000 });
  return res.status === 0 && String(res.stdout).trim() === "";
}

// 보호 브랜치로 들어가는 쪽. `src:dst`면 src, 콜론 없는 refspec이면 같은 이름의 로컬 브랜치,
// refspec이 없거나 src가 HEAD면 현재 브랜치다.
function extractPushSource(args, currentBranch) {
  const refspec = pushPositionals(args)[1];
  if (!refspec) return currentBranch;
  const src = (refspec.includes(":") ? refspec.split(":")[0] : refspec).replace(/^\+/, "").replace(/^refs\/heads\//, "");
  return !src || src === "HEAD" ? currentBranch : src;
}

// force 검사가 diff에 넘길 소스 ref. extractPushSource와 달리 브랜치 이름으로 바꾸지 않고 refspec에 적힌
// 그대로(sha·HEAD 포함) 돌려준다 — git -C 폴더에서 풀리므로 `HEAD`는 그 폴더의 HEAD다.
// 삭제 refspec(`:dst`)은 보낼 소스가 없어 null이다.
function extractPushSourceRef(args) {
  const refspec = pushPositionals(args)[1];
  if (!refspec) return "HEAD";
  const bare = refspec.replace(/^\+/, "");
  if (!bare.includes(":")) return bare;
  const [src, dst] = bare.split(":");
  if (!src) return dst ? null : "HEAD";
  return src;
}

function extractPushTargetBranch(args) {
  const positional = pushPositionals(args);

  const refspec = positional[1];
  if (!refspec) return null;

  // 강제 표시 `+`를 벗긴다 — 남기면 `+master`가 보호 브랜치 이름과 안 맞아 검사를 빠져나간다.
  const branch = (refspec.includes(":") ? refspec.split(":").pop() : refspec).replace(/^\+/, "");
  if (!branch || branch === "HEAD") return null;
  return branch.replace(/^refs\/heads\//, "");
}
