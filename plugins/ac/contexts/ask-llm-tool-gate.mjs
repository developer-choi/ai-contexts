// ask-llm-daemon.mjs가 작업 폴더의 .agents/hooks.json에 matcher "*"로 거는 agy PreToolUse 훅. 직접 실행하지 않는다.
//
// agy는 이 훅을 .agents/를 cwd로 실행하고, 입력의 conversationId는 ACP sessionId와 같다(2026-12-06 실측).
// 데몬이 요청마다 .agents/policies/<세션 id>.json에 도구 범위를 적고, 이 훅은 그 파일을 보고 판정한다.
// 훅이 허용해도 agy는 run_command마다 session/request_permission을 따로 보낸다(2026-12-06 실측). 데몬이 같은 판정(decideToolCall)으로 답한다.
// 정책 파일이 없으면(범위 none이거나 요청이 끝난 뒤) 모든 도구를 막는다.
//
// 범위([도구 범위](ask-llm.md#도구-범위)):
//   - read: read_file만, 호출한 쪽이 준 경로 안의 파일만 통과시킨다. agy에는 폴더 목록 도구가 없다(2026-12-06 실측).
//   - web: search_web과, ask-llm-fetch-page.mjs를 실행하는 run_command 한 꼴만 통과시킨다.
//     agy에는 페이지를 받아 오는 도구가 없고 search_web은 검색 요약만 준다(2026-12-06 실측). 원문 인용을 받으려면 페이지를 받아야 한다.
//   어느 범위든 쓰기·그 밖의 명령·call_mcp_tool·invoke_subagent 등은 막는다.
import fs from "node:fs";
import path from "node:path";

const FETCH_SCRIPT_PATH = path.join(import.meta.dirname, "ask-llm-fetch-page.mjs");
const IGNORE_CASE = process.platform === "win32";

function normalize(target) {
  let resolved = path.resolve(target);
  try { resolved = fs.realpathSync.native(resolved); } catch { /* 없는 파일이면 그대로 비교한다 */ }
  return IGNORE_CASE ? resolved.toLowerCase() : resolved;
}

function isInside(target, root) {
  const relative = path.relative(normalize(root), normalize(target));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

// PowerShell 큰따옴표 안에서는 $와 `만 특별하다. 따옴표 없는 URL에는 셸 구분 문자를 받지 않는다.
const FETCH_ARGUMENTS_PATTERN = /^("https?:\/\/[^"$`\s]+"|https?:\/\/[^\s"'$`;&|<>(){}]+)(\s+--find\s+"[^"$`\r\n]*")?\s*$/;
function isFetchCommand(commandLine) {
  const match = /^node(?:\.exe)?\s+"([^"$`]+)"\s+(.+)$/s.exec(commandLine.trim());
  return Boolean(match) && normalize(match[1]) === normalize(FETCH_SCRIPT_PATH) && FETCH_ARGUMENTS_PATTERN.test(match[2]);
}

// 데몬도 agy의 session/request_permission(명령 실행마다 온다)에 답할 때 이 판정을 쓴다.
export function decideToolCall(policy, toolCall) {
  const toolName = toolCall?.name ?? "";
  const args = toolCall?.args ?? {};
  if (!policy) return { allow: false, reason: "tools are disabled for this request" };
  if (policy.tools === "read") {
    if (toolName === "read_file" && typeof args.Path === "string" && policy.readPaths.some((root) => isInside(args.Path, root))) return { allow: true };
    return { allow: false, reason: `only read_file inside these paths is allowed for this request: ${policy.readPaths.join(", ")}` };
  }
  if (policy.tools === "web") {
    if (toolName === "search_web") return { allow: true };
    if (toolName === "run_command" && isFetchCommand(String(args.CommandLine ?? ""))) return { allow: true };
    return { allow: false, reason: `only search_web and the command node "${FETCH_SCRIPT_PATH}" <url> [--find "<phrase>"] are allowed for this request` };
  }
  return { allow: false, reason: "tools are disabled for this request" };
}

// 막은 호출을 세션별 파일에 한 줄씩 남긴다. 막혀도 받는 모델은 그냥 답하므로, 데몬이 이 파일을 읽어 호출한 쪽에 알린다.
export function recordDenial(policyDir, sessionId, toolCall, reason) {
  if (!sessionId) return;
  const line = JSON.stringify({ name: toolCall?.name ?? "", args: toolCall?.args ?? {}, reason });
  try { fs.appendFileSync(path.join(policyDir, `${path.basename(String(sessionId))}.denied.jsonl`), line + "\n"); } catch { /* 기록 실패로 판정을 바꾸지 않는다 */ }
}

export function readPolicy(policyDir, sessionId) {
  try {
    return JSON.parse(fs.readFileSync(path.join(policyDir, `${path.basename(String(sessionId))}.json`), "utf8"));
  } catch {
    return undefined;
  }
}

// 훅으로 실행됐을 때만 판정을 출력한다. 데몬이 import할 때는 함수만 쓴다.
if (process.argv[1] && normalize(process.argv[1]) === normalize(import.meta.filename)) {
  let verdict;
  try {
    const input = JSON.parse(fs.readFileSync(0, "utf8") || "{}");
    const policyDir = path.join(process.cwd(), "policies");
    verdict = decideToolCall(readPolicy(policyDir, input.conversationId), input.toolCall);
    if (!verdict.allow) recordDenial(policyDir, input.conversationId, input.toolCall, verdict.reason);
  } catch (error) {
    verdict = { allow: false, reason: `tool gate failed: ${error.message}` };
  }
  process.stdout.write(JSON.stringify(verdict.allow ? { decision: "allow" } : { decision: "deny", reason: verdict.reason }));
}
