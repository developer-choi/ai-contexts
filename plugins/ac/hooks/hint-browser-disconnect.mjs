import { readPayload, addContext } from "./hook-utils.mjs";

// claude-in-chrome 도구가 "Browser extension is not connected"를 돌려주면 AI가 크롬을 직접 띄워 연결을 되살리게 한다.
//
// 에러 원문만 받은 AI는 크롬을 켜 달라고 사용자에게 전하고 멈춘다. 크롬이 꺼진 것은 AI가 풀 수 있고(프로필을
// 띄우면 몇 초 안에 연결된다), 사용자만 풀 수 있는 것은 확장 로그인이다. 순서는 contexts/screen-operation.md에 있다.
//
// 연결을 되살리는 것이 할 일이라고 못 박지 않으면 AI가 다른 수단(헤드리스 크롬·Playwright 등)으로 화면을 보려
// 든다(2026-10-10 실제 세션에서 Playwright로 캡처까지 했다). 그래서 문구는 크롬이 유일한 확인 수단이고 연결
// 복구가 지금 할 일이라고 강조한다. 우회 수단은 이름으로 들지 않는다 — 이름을 들면 그 수단을 떠올리게 한다.
// 이 강조와 실을 자리는 벤치로 정했다(2026-10-10, 뒷부분이 사용자에게 확인을 부탁하던 때의 문구. opus, 화면 대조
// 요청 중 끊김 응답, 변형당 5회, 끊김 뒤 크롬 아닌 수단으로 페이지를 찌르거나 대체 브라우저를 찾은 run 수):
// 강조 없는 문구 4/5, 강조한 문구를 additionalContext로 0/5, 같은 문구를 updatedToolOutput으로 결과 앞에 붙임
// 2/5, 둘 다 5/5. 결과 안에 넣은 지시는 따르는 비율이 오히려 낮아 additionalContext 하나만 쓴다. sonnet은 강조
// 없는 문구로도 우회가 재현되지 않았다.
//
// 이 에러는 실패가 아니라 정상 응답으로 온다 — PostToolUseFailure가 아니라 PostToolUse가 불린다(2026-09-26 실측).

const DISCONNECTED = "Browser extension is not connected";

const payload = readPayload();
if (typeof payload?.tool_name !== "string" || !payload.tool_name.startsWith("mcp__claude-in-chrome__")) process.exit(0);
// 응답 모양이 도구마다 달라(문자열·{content:[…]}·배열) 통째로 문자열로 만들어 찾는다. 찾는 문구에 따옴표가 없어
// 이스케이프에 안 걸린다.
if (!JSON.stringify(payload.tool_response ?? payload.tool_result ?? "").includes(DISCONNECTED)) process.exit(0);

// 서브에이전트가 직접 다시 선택하면 맡긴 쪽이 해 둔 선택이 바뀐다.
const recovery = payload.agent_id
  ? "크롬을 띄우고 선택하는 것은 이 작업을 맡긴 쪽이 한다. 직접 띄우거나 선택하지 말고, 크롬 연결이 끊겨 멈췄다는 것과 어디까지 했는지를 맡긴 쪽에 보고한다."
  : "사용자에게 크롬을 켜 달라고 하지 말고, 화면 조작 문서(screen-operation.md)의 '크롬을 사용하기 전에' 순서대로 직접 띄워 선택한 뒤 하던 작업을 이어 간다. " +
    "그 순서대로 해도 연결되지 않을 때만 사용자에게 확인을 부탁하고, 브라우저가 필요한 확인은 다시 연결했다고 알려 줄 때까지 기다린다. 브라우저와 무관한 작업은 그동안 이어가도 된다.";

addContext(
  "[크롬 연결 끊김] 이 작업에서 화면을 확인하는 수단은 사용자의 크롬 하나뿐이다. 지금 할 일은 연결을 되살리는 것이다 — " + recovery,
  "PostToolUse",
);
