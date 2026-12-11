import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readPayload, addContext, getSessionId } from "./hook-utils.mjs";

// 크롬 도구를 처음 부를 때 contexts/screen-operation.md 본문을 그대로 주입한다.
//
// 전역 규칙 표에 "브라우저로 화면을 조작할 때 이 문서를 본다"는 한 줄이 있지만, 그 안내만으로는 읽히지 않는다.
// 2026-12-09 test-cards 세션(sonnet)은 크롬을 내내 조작하면서 이 문서를 한 번도 열지 않았고, 그 사이 문서가
// 막으려던 일(넘길 필요 없는 확인을 사용자에게 되묻기)을 두 번 했다. 그래서 안내가 아니라 본문을 넣는다.
//
// 주입은 컨텍스트마다 한 번이다. 크롬 호출은 한 세션에 수십 번이라 매번 넣으면 같은 문서가 쌓인다.
// 서브에이전트는 메인과 session_id를 공유하지만 컨텍스트가 따로라 agent_id까지 묶어 따로 센다.
// adb(Bash)와 도구 없이 넘기려는 상황은 이 훅이 못 잡으므로 전역 규칙 표의 줄은 그대로 둔다.

const payload = readPayload();
if (typeof payload?.tool_name !== "string" || !payload.tool_name.startsWith("mcp__claude-in-chrome__")) process.exit(0);

const sessionId = getSessionId(payload);
if (!sessionId) process.exit(0);
const key = [sessionId, payload.agent_id].filter(Boolean).join("_").replace(/[^\w-]/g, "_");
const markerDir = path.join(os.tmpdir(), "ac-screen-operation-injected");
const marker = path.join(markerDir, key);
if (fs.existsSync(marker)) process.exit(0);

const doc = path.join(import.meta.dirname, "..", "contexts", "screen-operation.md");
let body;
try {
  body = fs.readFileSync(doc, "utf8");
} catch {
  process.exit(0);
}

fs.mkdirSync(markerDir, { recursive: true });
fs.writeFileSync(marker, "");

addContext(
  "[화면 조작 문서] 크롬으로 화면을 조작하는 동안 아래 문서(plugins/ac/contexts/screen-operation.md)를 따른다. " +
    "이 세션에는 이번 한 번만 넣으니 다시 읽으러 열 필요는 없다. " +
    `문서의 <plugins/ac/contexts 폴더>는 ${path.resolve(path.dirname(doc)).replaceAll("\\", "/")}이다.\n\n` +
    body,
  "PreToolUse",
);
