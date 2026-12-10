import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { findGitInvocations, invocationCwd, normalizeCwd } from "./git-command-parser.mjs";
import { HOOK_SCOPES } from "./hook-scopes.mjs";
import { isCompanyRepo } from "./repo-tiers.mjs";

// write-doc 스킬 scripts/ 아래 파일의 경로. 없으면 null이다(부르는 쪽이 그 검사만 건너뛴다).
// 훅과 write-doc 스킬은 같은 plugin `ac` 폴더 안에 있어 형제 skills로 찾는다.
export function writeDocScript(name) {
  const file = path.join(import.meta.dirname, "..", "skills", "write-doc", "scripts", name);
  return fs.existsSync(file) ? file : null;
}

// Claude Code에 directory marketplace `ac`로 등록된 AC 원본 폴더. 등록 정보가 없는 기기면 null이다.
export function acMarketplaceRoot() {
  try {
    const configDir = process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), ".claude");
    const marketplaces = JSON.parse(fs.readFileSync(path.join(configDir, "plugins", "known_marketplaces.json"), "utf8"));
    return marketplaces.ac?.installLocation ?? null;
  } catch {
    return null;
  }
}

// ask()가 호출자를 가르려고 기억해 둔다. 훅마다 페이로드를 넘기게 하면 빠뜨린 훅에서 조용히 ask가 남는다.
let lastPayload = null;

// 적용 범위(hook-scopes.mjs)가 PERSONAL인 훅은 회사 레포를 대상으로 불리면 여기서 끝난다.
export function readPayload() {
  lastPayload = JSON.parse(fs.readFileSync(0, "utf8"));
  if (HOOK_SCOPES[path.basename(process.argv[1] ?? "")] === "PERSONAL" && targetsCompanyRepo(lastPayload)) process.exit(0);
  return lastPayload;
}

// 이 도구 호출이 회사 레포를 건드리는가. 세션 폴더가 아니라 실제 대상을 본다 — 파일 도구는 그 파일의 레포,
// 커밋 명령은 `git -C`까지 푼 레포다. 한 명령이 다른 레포에도 커밋하면 거짓이라 검사가 돈다.
export function targetsCompanyRepo(payload) {
  const session = normalizeCwd(getCwd(payload)) || process.cwd();
  const filePath = payload.tool_input?.file_path;
  if (typeof filePath === "string" && filePath) return isCompanyRepo(existingDir(path.dirname(path.resolve(session, filePath))));
  const commits = findGitInvocations(getCommand(payload), "commit");
  if (commits.length === 0) return isCompanyRepo(session);
  return commits.every((inv) => isCompanyRepo(path.resolve(session, invocationCwd(inv, session) || "")));
}

// 새 폴더에 만드는 파일은 폴더가 아직 없어 git을 못 돌린다. 있는 폴더까지 올라간다.
function existingDir(dir) {
  let current = dir;
  while (!fs.existsSync(current) && path.dirname(current) !== current) current = path.dirname(current);
  return current;
}

export function getCommand(payload) {
  return payload.tool_input && typeof payload.tool_input.command === "string" ? payload.tool_input.command : "";
}

export function getToolName(payload) {
  return typeof payload.tool_name === "string" ? payload.tool_name : "";
}

export function getCwd(payload) {
  return typeof payload.cwd === "string" ? payload.cwd : "";
}

export function getSessionId(payload) {
  return typeof payload.session_id === "string" ? payload.session_id : "";
}

function decide(permissionDecision, reason) {
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision,
        permissionDecisionReason: reason,
      },
    }),
  );
  process.exit(0);
}

export function deny(reason) {
  decide("deny", reason);
}

// 주의: allowlist에 괄호 없는 도구 이름("Bash")이 있으면 이 ask는 "이미 승인됨"으로 흡수되어 권한
// 프롬프트가 뜨지 않는다. 괄호형("Bash(*)"·"Bash(git:*)")은 흡수하지 않으므로 ask가 정상 발동한다
// (2026-08-05 실측). allowlist를 손볼 때 이 형태를 깨뜨리지 말 것.
//
// 땜빵(anthropics/claude-code#69482): 서브에이전트(agent_id)의 승인 창이 사용자 화면에 뜨지 않아,
// ask를 내면 결과 없이 무기한 멈춘다. 공식 문서는 메인에 뜬다고 적는다 — 고쳐지면 이 분기를 걷는다.
export function ask(reason) {
  if (lastPayload?.agent_id) {
    deny(
      "서브에이전트에는 승인 창이 전달되지 않아 거부했습니다. 다른 방법으로 우회하지 말고, " +
        `이 사유를 메인에 보고해 메인이 실행하게 하세요. 원래 사유: ${reason}`,
    );
  }
  decide("ask", reason);
}

// md 편집을 보는 훅들이 공유하는 발동 조건. 프롬프트·스킬 문서만 보고, 인용된 코드는 걷어낸 뒤
// 본문만 본다. 두 훅이 각자 갖고 있으면 한쪽만 넓혀도 다른 쪽이 조용히 안 걸린다.

// 프롬프트·스킬 문서만 본다. 일반 문서까지 걸면 소음이 된다.
export function isPromptDoc(file) {
  const posix = file.replace(/\\/g, "/");
  if (/\/(skills|rules|contexts)\//.test(posix)) return true;
  return /^(CLAUDE|AGENTS|GEMINI)\.md$/i.test(path.basename(posix));
}

// 위로 올라가며 `.git`을 만나는 첫 폴더가 그 파일의 레포다.
export function repoNameOf(file) {
  let dir = path.dirname(path.resolve(file));
  for (;;) {
    if (fs.existsSync(path.join(dir, ".git"))) return path.basename(dir);
    const up = path.dirname(dir);
    if (up === dir) return "";
    dir = up;
  }
}

// 코드블록·인라인코드는 걷어낸 뒤 본다. 금지 예시로 명령어·규칙을 인용하는 자리가 많아,
// 안 걷어내면 인용만 있는 편집에도 뜬다.
export function prose(src) {
  return src
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/~~~[\s\S]*?~~~/g, " ")
    .replace(/`[^`\n]*`/g, " ");
}

// 커밋이 남에게 보이는 자리(보호 브랜치 머지·PR 생성) 직전에, 들어갈 커밋을 주제별로 정리했다는 한 줄을
// description에 요구한다. 두 훅이 같은 줄·같은 기준을 써야 한쪽에서 통과한 설명이 다른 쪽에서 안 막힌다.
// 정리가 됐는지는 훅이 판정하지 못한다 — 막는 것은 커밋 목록을 안 보고 내는 것까지라, 돌려보낼 때 목록을 보여 준다.
// description 키가 없어도 빈 문자열로 보고 요구한다 — 모델이 생략하면 키가 빠져 들어온다.
const TIDY_LINE = /^\s*커밋 정리:/m;
export function lacksTidyLine(payload) {
  const input = payload.tool_input ?? {};
  if (!["Bash", "PowerShell"].includes(payload.tool_name)) return false;
  return !TIDY_LINE.test(typeof input.description === "string" ? input.description : "");
}
export function tidyRequest(what, lists) {
  return (
    `${what} 전에 들어갈 커밋을 정리하고, description에 \`커밋 정리:\`로 시작하는 줄로 그 결과를 적어 같은 명령을 다시 내세요. ` +
    "기준 — 주제 하나에 커밋 하나, 앞 커밋을 고치는 커밋이 없을 것, 중간 시행착오가 이력에 안 보일 것. " +
    "합쳤으면 무엇을 무엇으로 합쳤는지, 이미 정리돼 있으면 그렇다고 적습니다.\n" +
    lists.join("\n")
  );
}

export function addContext(context, hookEventName = "UserPromptSubmit") {
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName,
        additionalContext: context,
      },
    }),
  );
  process.exit(0);
}
