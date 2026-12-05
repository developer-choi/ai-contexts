// ask-llm.mjs가 띄우는 상주 프로세스. 직접 실행하지 않는다.
//
// `agy -p`를 호출마다 띄우면 짧은 답에도 전체 9초 중 6초 넘게 기동에 든다(2026-11-15 실측).
// 그래서 `agy acp`(ACP stdio 서버)를 한 번 띄워 두고, session 필드가 없는 요청은 새 세션을 열어 묻고 닫는다.
// 세션이 매번 새것이라 앞 요청의 대화가 섞이지 않는다(비밀 단어를 다음 세션이 모르는 것을 확인).
//
// 이어 묻기(session 필드): "new"면 세션을 닫지 않고 남겨 id를 돌려주고, id면 그 세션에 이어 묻는다.
// 이어 물을 세션 id는 SESSION_REGISTRY_PATH에 적어, 데몬이 내려갔다 다시 떠도 session/load로 되살린다.
// 목록에 없는 id는 거절한다. agy는 session/close한 세션도 load로 되살려서(2026-12-06 실측), 닫힘은 이 목록이 정한다.
//
// 요청: named pipe에 JSON 한 줄 {prompt, family?, defaultFamily, effort, timeoutMs, session?, tools?, readPaths?} 또는 {closeSession}
//   tools는 "read"·"web" 중 하나이고 없으면 도구를 모두 막는다. readPaths는 tools가 read일 때 읽어도 되는 절대 경로다.
//   family는 호출한 쪽이 --model을 줬을 때만 온다. 이어 묻는 세션은 만들 때의 모델을 목록에 적어 두고 그것을 쓴다.
// 응답: JSON 한 줄 {ok: true, text, model, sessionId?} 또는 {ok: false, reason}
//
// 함정(2026-11-15 실측):
//   - 모델을 지정하지 않으면 agy 기본 모델로 돈다(2026-11-15에는 Argon, 2026-12 agy 1.5.20에서는 Neon High). 세션마다 session/set_model로 지정한다.
//   - ACP에는 --json-schema에 해당하는 것이 없다. 스키마는 ask-llm.mjs가 프롬프트에 붙이고 직접 검사한다.
//   - 도구 차단은 -p와 같이 작업 폴더 .agents/hooks.json의 PreToolUse 훅으로 걸린다(run_command 거부 확인).
//     훅 파일은 데몬이 뜰 때 한 번 쓰고, 요청마다 다른 도구 범위는 훅이 읽는 정책 파일로 바꾼다.
//   - 훅이 허용한 run_command에도 agy는 session/request_permission을 보낸다(read_file·search_web은 안 보낸다, 2026-12-06 실측).
//   - agy를 끈 직후 작업 폴더를 지우면 아직 잡고 있어 EPERM이 난다. 종료를 기다린 뒤 지운다.
//   - 다시 띄운 agy에서 session/load한 세션은 모델이 agy 기본 모델로 돌아간다(2026-12-06 실측). 그래서 이어 물을 때도 매번 세션 목록의 모델로 다시 지정한다.
//   - session/load는 앞 회차 답을 session/update로 다시 흘린다. 답 조각은 load가 끝난 뒤부터 모은다.
//   - 다른 작업 폴더로 띄운 agy에서도 load가 된다(2026-12-06 실측). 데몬마다 작업 폴더가 새것이어도 되살릴 수 있다.
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { decideToolCall, readPolicy, recordDenial } from "./ask-llm-tool-gate.mjs";

const [, , PIPE_PATH, LOG_PATH] = process.argv;
const AGY_EXECUTABLE_PATH = path.join(process.env.LOCALAPPDATA ?? "", "agy", "bin", "agy.exe");
// 이만큼 요청이 없으면 내려간다. 다음 호출이 다시 띄운다.
const IDLE_EXIT_MS = 30 * 60 * 1000;
// 이어 물을 수 있는 세션 id 목록. 데몬 해시가 바뀌어도(데몬을 고쳐도) 이어지게 데몬마다 나누지 않는다.
const SESSION_REGISTRY_PATH = path.join(os.tmpdir(), "ask-llm-sessions.json");
// 닫지 않고 이만큼 안 쓴 세션은 목록에서 걷는다. 핑퐁 사이에 사람이 피드백을 쓰는 시간을 넉넉히 덮는다.
const SESSION_REGISTRY_TTL_MS = 7 * 24 * 60 * 60 * 1000;

// 로그는 데몬이 뜰 때마다 덧붙여 쌓이므로, 1MB를 넘으면 비우고 시작한다.
try { if (fs.statSync(LOG_PATH).size > 1024 * 1024) fs.truncateSync(LOG_PATH); } catch { /* 로그가 없으면 그대로 */ }

function log(message) {
  try { fs.appendFileSync(LOG_PATH, `${new Date().toISOString()} [${process.pid}] ${message}\n`); } catch { /* 로그를 못 써도 계속한다 */ }
}

// matcher "*"로 모든 도구 호출에 ask-llm-tool-gate.mjs의 판정을 건다. 요청마다 POLICY_DIR에 적은 도구 범위가 없으면 모두 막는다.
const TOOL_GATE_PATH = path.join(import.meta.dirname, "ask-llm-tool-gate.mjs");
const TOOL_GATE_HOOKS = {
  "ask-llm-tool-gate": {
    PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: `"${process.execPath}" "${TOOL_GATE_PATH}"`, timeout: 10 }] }],
  },
};

// 작업 폴더는 빈 임시 폴더다. 호출한 쪽 레포가 워크스페이스로 잡히지 않고, 위 훅도 여기 둔다.
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "ask-llm-"));
// 훅은 .agents/를 cwd로 돌아 policies/<세션 id>.json을 읽는다. 경로를 바꾸면 ask-llm-tool-gate.mjs의 POLICY_DIR도 같이 고친다.
const POLICY_DIR = path.join(workDir, ".agents", "policies");
fs.mkdirSync(POLICY_DIR, { recursive: true });
fs.writeFileSync(path.join(workDir, ".agents", "hooks.json"), JSON.stringify(TOOL_GATE_HOOKS));

const agy = spawn(AGY_EXECUTABLE_PATH, ["acp"], { cwd: workDir, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
let server;
let exiting = false;

// 이어 묻기 세션의 agy 쪽 자원을 닫는다. 세션 목록에서는 지우지 않아 다음 데몬이 load로 되살린다.
// agy가 답하지 않아도 종료가 막히지 않게 한도를 둔다.
async function closeOpenSessionsForShutdown() {
  if (agy.exitCode !== null || openSessions.size === 0) return;
  const closing = [...openSessions.keys()].map((sessionId) =>
    call("session/close", { sessionId })
      .then(() => log(`세션을 닫았다(데몬 종료, 목록에 남겨 다시 이어 물을 수 있다): ${sessionId}`))
      .catch((error) => log(`세션을 못 닫았다: ${sessionId} ${error.message}`)));
  await Promise.race([Promise.all(closing), new Promise((resolve) => setTimeout(resolve, 3_000))]);
}

async function shutdown(reason) {
  if (exiting) return;
  exiting = true;
  log(`종료: ${reason}`);
  server?.close();
  await closeOpenSessionsForShutdown();
  if (agy.exitCode === null) agy.kill();
  // agy가 exit한 뒤에도 몇 초 동안 폴더를 잡고 있어 바로 지우면 EPERM이 난다(2026-12-06 실측: 1초 재시도로는 매번 실패하고, 나중에는 지워진다).
  // 그래서 10초까지 다시 시도한다.
  const removeWorkDir = async () => {
    for (let attempt = 1; ; attempt++) {
      try {
        fs.rmSync(workDir, { recursive: true, force: true });
        log(`작업 폴더를 지웠다 (${attempt}번째 시도)`);
        break;
      } catch (error) {
        if (attempt >= 20) { log(`작업 폴더를 못 지웠다: ${error.message}`); break; }
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
    process.exit(0);
  };
  if (agy.exitCode === null) agy.once("exit", removeWorkDir);
  else removeWorkDir();
}

agy.on("error", (error) => shutdown(`agy를 실행하지 못했다: ${error.message}`));
agy.on("exit", (code) => shutdown(`agy acp가 끝났다 (종료코드 ${code})`));
agy.stderr.on("data", (data) => log(`agy stderr: ${data.toString().trim().slice(0, 500)}`));
// agy가 먼저 죽은 뒤 쓰면 EPIPE가 난다. 잡지 않으면 데몬이 shutdown 없이 죽어 작업 폴더가 남는다. 종료는 exit 처리가 맡는다.
agy.stdin.on("error", (error) => log(`agy stdin: ${error.message}`));
// 한글 한 글자가 두 조각에 걸쳐 와도 깨지지 않게 스트림에서 디코딩한다.
agy.stdout.setEncoding("utf8");

// ---- ACP(JSON-RPC 2.0, 줄 단위) ----
let nextId = 1;
const pendingCalls = new Map();
const sessions = new Map(); // sessionId → 답 조각 배열
let stdoutBuffer = "";

agy.stdout.on("data", (data) => {
  stdoutBuffer += data;
  let newline;
  while ((newline = stdoutBuffer.indexOf("\n")) >= 0) {
    const line = stdoutBuffer.slice(0, newline);
    stdoutBuffer = stdoutBuffer.slice(newline + 1);
    if (line.trim()) handleMessage(line);
  }
});

function handleMessage(line) {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (message.id !== undefined && pendingCalls.has(message.id) && !message.method) {
    pendingCalls.get(message.id)(message);
    pendingCalls.delete(message.id);
    return;
  }
  if (message.method === "session/update") {
    const { sessionId, update } = message.params ?? {};
    // 도구를 연 회차가 무엇을 시도했는지 남긴다(막힌 호출은 턴이 끝난 뒤 "도구 거절" 줄로 따로 남는다). 보낸 파일만으로는 받은 입력이 다 재현되지 않는다(bench 스킬이 이 줄을 본다).
    if (update?.sessionUpdate === "tool_call") log(`도구 호출 ${sessionId}: ${update.name} ${JSON.stringify(update.args ?? {}).slice(0, 500)}`);
    if (update?.sessionUpdate === "agent_message_chunk" && sessions.has(sessionId)) sessions.get(sessionId).push(update.content?.text ?? "");
    return;
  }
  // 도구 실행 허가 요청은 훅과 같은 판정으로 답한다. 허용 범위 밖은 훅이 먼저 막지만, 여기서도 거절한다.
  // agy는 훅이 허용한 run_command에도 이 요청을 보낸다(2026-12-06 실측). 거절하면 턴이 빈 답으로 끝난다.
  if (message.method === "session/request_permission") {
    const { sessionId, toolCall, options } = message.params ?? {};
    const allowOption = options?.find((option) => option.kind === "allow_once");
    const verdict = decideToolCall(readPolicy(POLICY_DIR, sessionId), toolCall);
    if (!verdict.allow) recordDenial(POLICY_DIR, sessionId, toolCall, verdict.reason);
    const outcome = verdict.allow && allowOption ? { outcome: "selected", optionId: allowOption.optionId } : { outcome: "cancelled" };
    send({ jsonrpc: "2.0", id: message.id, result: { outcome } });
  }
}

function readDenied(deniedPath) {
  try {
    return fs.readFileSync(deniedPath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

function send(message) {
  agy.stdin.write(JSON.stringify(message) + "\n");
}

function call(method, params) {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    pendingCalls.set(id, (message) => (message.error ? reject(new Error(`${method}: ${JSON.stringify(message.error)}`)) : resolve(message.result)));
    send({ jsonrpc: "2.0", id, method, params });
  });
}

// session/new가 주는 모델 이름 꼴: "Gemini 4 Hydrogen (Medium)".
// 버전은 점으로 나눠 숫자로 비교한다. 문자열로 비교하면 4.10이 4.9보다 낮게 나온다.
function pickLatestModel(availableModels, family, effort) {
  const namePattern = new RegExp(`^Gemini (\\d+(?:\\.\\d+)*) ${family} \\(${effort}\\)$`);
  const candidates = availableModels
    .map((model) => ({ id: model.modelId, match: model.name?.match(namePattern) }))
    .filter(({ match }) => match)
    .map(({ id, match }) => ({ id, version: match[1].split(".").map(Number) }));
  const compare = (a, b) => {
    for (let index = 0; index < Math.max(a.length, b.length); index++) {
      const diff = (a[index] ?? 0) - (b[index] ?? 0);
      if (diff) return diff;
    }
    return 0;
  };
  return candidates.sort((a, b) => compare(b.version, a.version))[0]?.id;
}

// ---- 이어 묻기 세션 ----
// 이 데몬의 agy에 열려 있는 이어 묻기 세션. sessionId → {busy, availableModels}
const openSessions = new Map();

function readRegistry() {
  try { return JSON.parse(fs.readFileSync(SESSION_REGISTRY_PATH, "utf8")); } catch { return {}; }
}

function writeRegistry(registry) {
  const now = Date.now();
  for (const [sessionId, entry] of Object.entries(registry)) {
    if (now - entry.lastUsedAt > SESSION_REGISTRY_TTL_MS) delete registry[sessionId];
  }
  try { fs.writeFileSync(SESSION_REGISTRY_PATH, JSON.stringify(registry)); } catch (error) { log(`세션 목록을 못 썼다: ${error.message}`); }
}

// family는 세션을 만들 때 고른 모델 이름이다. 이어 묻는 회차는 이 값으로 모델을 다시 지정한다.
// tools는 이 세션 첫 회차의 도구 범위(none 포함)다. 앞 회차에 보내거나 읽은 내용이 대화에 남아 있어,
// 다른 범위(none·read 뒤 web)를 열면 그 내용이 웹으로 샐 수 있다. 뒤 회차는 같은 범위나 none만 받는다.
function touchRegistry(sessionId, family, tools) {
  const registry = readRegistry();
  registry[sessionId] = { lastUsedAt: Date.now(), family, tools };
  writeRegistry(registry);
}

function dropFromRegistry(sessionId) {
  const registry = readRegistry();
  delete registry[sessionId];
  writeRegistry(registry);
}

// 이어 물을 세션을 잡는다. 같은 세션에 두 요청이 겹치지 않게, await 전에 busy를 건다.
async function acquireSession(sessionId, requestedFamily, requestedTools) {
  const entry = readRegistry()[sessionId];
  if (!entry || Date.now() - entry.lastUsedAt > SESSION_REGISTRY_TTL_MS) {
    return { reason: `이어 물을 세션이 없다: ${sessionId}\n닫았거나, 오래 사용하지 않아 정리됐거나, 모르는 id다.` };
  }
  if (requestedFamily && requestedFamily !== entry.family) {
    return { reason: `세션 ${sessionId}는 ${entry.family}로 만들었다. 이어 물을 때 다른 모델(${requestedFamily})을 주지 않는다.` };
  }
  // 첫 회차 범위가 없는 세션(이 기능 전에 만든 것)은 none으로 시작한 것으로 본다.
  const sessionTools = entry.tools ?? "none";
  if (requestedTools && requestedTools !== sessionTools) {
    return { reason: `세션 ${sessionId}는 첫 회차를 --tools ${sessionTools}로 연 세션이다. 뒤 회차에는 같은 범위나 none만 준다. 다른 범위(${requestedTools})는 새 세션으로 묻는다.` };
  }
  const open = openSessions.get(sessionId);
  if (open?.busy) return { reason: `세션 ${sessionId}에 앞 요청이 아직 돌고 있다. 그 답을 받은 뒤 다시 묻는다.` };
  if (open) {
    open.busy = true;
    return { availableModels: open.availableModels, family: entry.family, tools: entry.tools };
  }
  // 데몬이 다시 떠서 이 agy에는 없는 세션이다. load로 되살린다.
  const reserved = { busy: true, availableModels: [] };
  openSessions.set(sessionId, reserved);
  try {
    const loaded = await call("session/load", { sessionId, cwd: workDir, mcpServers: [] });
    reserved.availableModels = loaded.models?.availableModels ?? [];
    log(`세션을 되살렸다: ${sessionId}`);
    return { availableModels: reserved.availableModels, family: entry.family, tools: entry.tools };
  } catch (error) {
    openSessions.delete(sessionId);
    return { reason: `이어 물을 세션을 되살리지 못했다: ${sessionId}\n${error.message}` };
  }
}

async function closeSession(sessionId) {
  const open = openSessions.get(sessionId);
  if (!readRegistry()[sessionId] && !open) return { ok: false, reason: `닫을 세션이 없다: ${sessionId}` };
  if (open?.busy) return { ok: false, reason: `세션 ${sessionId}에 요청이 아직 돌고 있다. 그 답을 받은 뒤 닫는다.` };
  dropFromRegistry(sessionId);
  if (open) {
    openSessions.delete(sessionId);
    await call("session/close", { sessionId }).catch((error) => log(`세션을 못 닫았다: ${error.message}`));
  }
  log(`세션을 닫았다: ${sessionId}`);
  return { ok: true, text: "", sessionId };
}

// session: 없으면 한 번 묻고 닫는 세션, "new"면 남겨 둘 새 세션, 그 밖이면 이어 물을 세션 id
// family: 이어 묻는 요청은 호출한 쪽이 --model을 안 줬으면 비어 오고, 세션을 만들 때의 모델을 쓴다.
async function ask({ prompt, family: requestedFamily, defaultFamily, effort, timeoutMs, session: sessionRequest, tools, readPaths }) {
  const keepSession = sessionRequest !== undefined;
  let family = requestedFamily ?? defaultFamily;
  let sessionId;
  let availableModels;
  // 세션 목록에 남길 첫 회차 도구 범위. 이어 묻는 회차는 앞에 적힌 것을 그대로 이어 적는다.
  let sessionTools = tools ?? "none";
  if (keepSession && sessionRequest !== "new") {
    const acquired = await acquireSession(sessionRequest, requestedFamily, tools);
    if (acquired.reason) return { ok: false, reason: acquired.reason };
    sessionId = sessionRequest;
    availableModels = acquired.availableModels;
    family = acquired.family;
    sessionTools = acquired.tools ?? "none";
  } else {
    const session = await call("session/new", { cwd: workDir, mcpServers: [] });
    sessionId = session.sessionId;
    availableModels = session.models?.availableModels ?? [];
    if (keepSession) openSessions.set(sessionId, { busy: true, availableModels });
  }
  const isNewSession = !keepSession || sessionRequest === "new";
  let succeeded = false;
  let pendingTurnEnd = null;
  sessions.set(sessionId, []);
  // 이 요청 동안만 도구 범위를 연다. finally에서 지우므로, 시간 초과로 취소한 턴이 뒤늦게 부르는 도구는 막힌다.
  const policyPath = path.join(POLICY_DIR, `${sessionId}.json`);
  const deniedPath = path.join(POLICY_DIR, `${sessionId}.denied.jsonl`);
  fs.rmSync(deniedPath, { force: true });
  if (tools) fs.writeFileSync(policyPath, JSON.stringify({ tools, readPaths: readPaths ?? [] }));
  try {
    const model = pickLatestModel(availableModels, family, effort);
    // 요청받은 이름이 없으면 다른 이름(Flash 등)으로 조용히 넘어가지 않는다. 이름이 바뀌었으면 사람이 ask-llm.mjs의 VENDORS를 고친다.
    if (!model) {
      return { ok: false, reason: `agy 모델 목록에 "Gemini <버전> ${family} (${effort})"가 없다.\n${availableModels.map((m) => m.name).join("\n")}` };
    }
    await call("session/set_model", { sessionId, modelId: model });

    let timer;
    const timedOut = new Promise((resolve) => { timer = setTimeout(() => resolve("timeout"), timeoutMs); });
    const prompting = call("session/prompt", { sessionId, prompt: [{ type: "text", text: prompt }] });
    let outcome;
    try {
      outcome = await Promise.race([prompting, timedOut]);
    } finally {
      clearTimeout(timer);
    }
    if (outcome === "timeout") {
      send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
      // 취소한 턴이 agy에서 끝나기 전에 다음 회차가 같은 세션에 들어가지 않게, 끝날 때까지 세션을 잡아 둔다.
      pendingTurnEnd = prompting.catch(() => {});
      return { ok: false, reason: "timeout", model };
    }
    if (outcome.usage) log(`사용량 ${sessionId}: ${JSON.stringify(outcome.usage)}`);
    // 막힌 도구 호출은 턴을 실패시키지 않는다. 받는 모델이 못 읽은 채 답했을 수 있으니 호출한 쪽에 넘긴다.
    const denied = readDenied(deniedPath);
    for (const entry of denied) log(`도구 거절 ${sessionId}: ${entry.name} ${JSON.stringify(entry.args).slice(0, 500)} (${entry.reason})`);
    if (outcome.stopReason !== "end_turn") return { ok: false, reason: `답이 정상 종료가 아니다 (stopReason: ${outcome.stopReason})`, model };
    // 빈 답도 실패로 돌려, 새로 연 세션이 id 없이 목록에만 남지 않게 한다.
    if (!sessions.get(sessionId).join("").trim()) return { ok: false, reason: "빈 답을 보냈다", model };
    succeeded = true;
    return { ok: true, text: sessions.get(sessionId).join(""), model, denied, ...(keepSession && { sessionId }) };
  } finally {
    fs.rmSync(policyPath, { force: true });
    fs.rmSync(deniedPath, { force: true });
    sessions.delete(sessionId);
    // 새로 연 세션은 첫 답을 못 받으면 남기지 않는다. 호출한 쪽은 그 id를 받지 못했다.
    // 이어 묻던 세션은 한 회차가 실패해도 남겨, 같은 id로 다시 물을 수 있게 한다.
    if (keepSession && (succeeded || !isNewSession)) {
      touchRegistry(sessionId, family, sessionTools);
      const release = () => { const open = openSessions.get(sessionId); if (open) open.busy = false; };
      if (pendingTurnEnd) pendingTurnEnd.then(release);
      else release();
    } else {
      openSessions.delete(sessionId);
      call("session/close", { sessionId }).catch((error) => log(`세션을 못 닫았다: ${error.message}`));
    }
  }
}

// ---- 유휴 종료 ----
let activeRequests = 0;
let idleTimer;
function armIdleTimer() {
  clearTimeout(idleTimer);
  if (activeRequests === 0) idleTimer = setTimeout(() => shutdown("유휴 한도"), IDLE_EXIT_MS);
}

// ---- 기동: initialize가 성공한 뒤에야 pipe를 연다. 연결되면 바로 물을 수 있는 상태라는 뜻이다 ----
// 한도는 ask-llm.mjs의 DAEMON_START_TIMEOUT_MS보다 짧게 둔다. 평소 0.2초쯤 걸린다(2026-11-15 실측).
let initTimer;
try {
  const initialized = await Promise.race([
    call("initialize", { protocolVersion: 1, clientCapabilities: {} }),
    new Promise((_, reject) => { initTimer = setTimeout(() => reject(new Error("initialize가 10초 안에 끝나지 않았다")), 10_000); }),
  ]);
  log(`agy acp 준비됨 (${initialized.agentInfo?.name} ${initialized.agentInfo?.version})`);
} catch (error) {
  shutdown(error.message);
} finally {
  clearTimeout(initTimer);
}

if (!exiting) startServer();

function startServer() {
  server = net.createServer((socket) => {
    activeRequests++;
    clearTimeout(idleTimer);
    let requestBuffer = "";
    let started = false;
    let answered = false;
    const reply = (response) => {
      if (answered) return;
      answered = true;
      socket.end(JSON.stringify(response) + "\n");
      activeRequests--;
      armIdleTimer();
    };
    socket.on("error", () => reply({ ok: false, reason: "연결이 끊겼다" }));
    socket.on("close", () => reply({ ok: false, reason: "연결이 끊겼다" }));
    socket.on("data", async (data) => {
      if (started) return;
      requestBuffer += data.toString("utf8");
      const newline = requestBuffer.indexOf("\n");
      if (newline < 0) return;
      started = true;
      let request;
      try { request = JSON.parse(requestBuffer.slice(0, newline)); } catch { return reply({ ok: false, reason: "요청을 읽지 못했다" }); }
      try {
        const response = await (request.closeSession ? closeSession(request.closeSession) : ask(request));
        // 호출한 쪽이 먼저 끊겨(한도 초과 등) 새 세션 id를 받지 못했으면, 아무도 이어 묻지 못하는 세션이라 닫는다.
        if (answered && request.session === "new" && response.sessionId) await closeSession(response.sessionId);
        reply(response);
      } catch (error) {
        log(`요청 실패: ${error.message}`);
        reply({ ok: false, reason: error.message });
      }
    });
  });
  // 두 호출이 동시에 데몬을 띄우면 나중 것은 pipe를 못 잡는다. 먼저 뜬 데몬을 쓰면 되므로 조용히 내려간다.
  server.on("error", (error) => shutdown(`pipe를 열지 못했다: ${error.code ?? error.message}`));
  server.listen(PIPE_PATH, () => {
    log(`대기: ${PIPE_PATH}`);
    armIdleTimer();
  });
}
