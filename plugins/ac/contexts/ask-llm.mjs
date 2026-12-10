// 사용법: ask-llm.md (같은 폴더)
//
// gemini는 Antigravity CLI(agy)로 보낸다. gemini CLI의 Google 계정 경로는 서버가
// "This client is no longer supported ... migrate to the Antigravity suite"로 거절한다(2026-11-14 실측).
// Gemini API 키 경로는 Google AI 구독과 별도 과금이고 무료 등급은 보낸 내용이 학습에 쓰여, 구독 계정으로 도는 agy를 쓴다.
//
// 호출마다 `agy -p`를 띄우면 짧은 답에도 9초 중 6초 넘게 기동에 들어(2026-11-15 실측),
// `agy acp`를 상주시키는 ask-llm-daemon.mjs에 named pipe로 묻는다. 데몬이 없으면 띄운다.
// 데몬은 30분 동안 요청이 없으면 내려간다. 도구 차단·세션 분리·모델 선택은 데몬 쪽 주석에 있다.
//
// agy 함정(실측):
//   - agy는 PATH에 안 잡힌다. 설치 위치 %LOCALAPPDATA%\agy\bin\agy.exe를 직접 실행한다.
//   - 받는 모델이 도구를 사용하면 보낸 내용(웹 문서 원문 등)에 섞인 지시대로 명령을 실행하거나
//     파일을 쓴다. 사용자 settings.json이 write_file(*)을 허용하고 있다.
//     --settings의 permissions.deny는 search_web을 못 막아서, 작업 폴더의 .agents/hooks.json에 도구를 판정하는 훅을 둔다.
//     --tools로 연 범위만 그 훅(ask-llm-tool-gate.mjs)이 통과시킨다. 쓰기·명령은 어느 범위에서도 막는다.
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const USAGE_DOC = path.join(import.meta.dirname, "ask-llm.md");
const USAGE_HINT = `사용법: ${USAGE_DOC.replace(/\\/g, "/")}`;
const DAEMON_SCRIPT_PATH = path.join(import.meta.dirname, "ask-llm-daemon.mjs");
const DAEMON_LOG_PATH = path.join(os.tmpdir(), "ask-llm-daemon.log");

// 실패를 받은 호출 쪽 AI가 직접 대신 해 버리지 않게, 인자 오류(usageFail)가 아닌 실패마다 stderr 끝에 붙인다.
const FAILURE_INSTRUCTION = "이 사유를 사용자에게 보이고 멈춘다. 이 일을 직접 대신하면 사용자는 다른 회사 모델이 사용되지 않은 것을 모른다.";

// 모델은 버전 없이 이름과 effort만 적고, 데몬이 요청마다 agy 모델 목록에서 그 이름의 가장 높은 버전을 선택한다.
// agy에는 Claude의 sonnet처럼 최신 버전을 가리키는 별칭이 없다(--model flash는 "not recognized").
// families의 첫 값이 --model을 안 줬을 때의 기본값이다. [인자](ask-llm.md#인자)의 모델 목록·기본값과 같은 값이다. 바꾸면 그 문서도 같이 고친다.
const VENDORS = {
  gemini: { families: ["Hydrogen", "Neon"], effort: "Medium" },
};

const AGY_EXECUTABLE_PATH = path.join(process.env.LOCALAPPDATA ?? "", "agy", "bin", "agy.exe");

// --timeout을 안 줬을 때 답을 기다리는 한도(초). [인자](ask-llm.md#인자)의 기본값과 같은 값이다. 바꾸면 그 문서도 같이 고친다.
const DEFAULT_ANSWER_TIMEOUT_SECONDS = 240;
// --timeout 상한(초). 셸 도구 timeout 최대 600초 안에 데몬 기동까지 끝나게 잡았다. [인자](ask-llm.md#인자)의 상한과 같은 값이다. 바꾸면 그 문서도 같이 고친다.
const MAX_ANSWER_TIMEOUT_SECONDS = 580;
// 데몬 기동에 따로 잡아 두는 시간. 답 한도와 합쳐 전체 한도가 된다. 기동이 길어지면 답 한도를 그만큼 줄인다.
const DAEMON_START_ALLOWANCE_MS = 12_000;
// 데몬이 없을 때 띄워서 pipe가 열리기까지 기다리는 한도. 데몬의 initialize 한도(10초)보다 조금 길게 둔다.
// 보통은 1초 안에 열린다(2026-11-15 실측: 데몬을 띄우는 첫 호출 전체 4~5초).
const DAEMON_START_TIMEOUT_MS = 12_000;
const startedAt = Date.now();

function fail(message) {
  console.error(`${message}\n${FAILURE_INSTRUCTION}`);
  process.exit(1);
}

// 호출 쪽이 인자를 잘못 준 실패. 다른 회사 모델에 아직 보내지 않았으니 FAILURE_INSTRUCTION(멈춘다)을 붙이지 않는다.
// 붙이면 모델 이름 대소문자 하나 틀린 것에 작업이 선다.
function usageFail(message) {
  console.error(`${message}\n${USAGE_HINT}\n인자를 고쳐 다시 호출한다.`);
  process.exit(1);
}

const VALUE_OPTIONS = ["--vendor", "--model", "--schema", "--timeout", "--session", "--close-session", "--tools", "--read-path"];

function readOption(argv, name) {
  const optionIndex = argv.indexOf(name);
  if (optionIndex === -1) return undefined;
  const value = argv[optionIndex + 1];
  if (value === undefined || value.startsWith("--")) usageFail(`${name} 뒤에 값이 없다.`);
  argv.splice(optionIndex, 2);
  return value;
}

// 여러 번 줄 수 있는 옵션(--read-path)의 값을 모두 꺼낸다.
function readRepeatedOption(argv, name) {
  const values = [];
  for (let value = readOption(argv, name); value !== undefined; value = readOption(argv, name)) values.push(value);
  return values;
}

function typeOf(value) {
  if (Array.isArray(value)) return "array";
  if (value === null) return "null";
  if (typeof value === "number" && Number.isInteger(value)) return "integer";
  return typeof value;
}

// 스키마의 type·enum·required·properties·additionalProperties(false)·items만 본다. 답의 필드를 꺼내 쓰는 쪽이 깨지는 것은 이 범위에서 난다.
function schemaMismatch(value, schema, jsonPath = "$") {
  const actual = typeOf(value);
  if (schema.type) {
    const allowed = [schema.type].flat();
    // integer는 number의 한 갈래라, number를 허용하는 스키마에 정수가 와도 맞다.
    const matches = allowed.includes(actual) || (actual === "integer" && allowed.includes("number"));
    if (!matches) return `${jsonPath}: ${allowed.join("|")}여야 하는데 ${actual}다`;
  }
  if (schema.enum && !schema.enum.some((option) => JSON.stringify(option) === JSON.stringify(value))) {
    return `${jsonPath}: ${JSON.stringify(schema.enum)} 중 하나여야 하는데 ${JSON.stringify(value)}다`;
  }
  if (actual === "object") {
    for (const key of schema.required ?? []) if (!(key in value)) return `${jsonPath}.${key}: 필수 필드가 없다`;
    if (schema.additionalProperties === false) {
      const extraKey = Object.keys(value).find((key) => !(key in (schema.properties ?? {})));
      if (extraKey) return `${jsonPath}.${extraKey}: 스키마에 없는 필드다`;
    }
    for (const [key, child] of Object.entries(schema.properties ?? {})) {
      if (key in value) {
        const childMismatch = schemaMismatch(value[key], child, `${jsonPath}.${key}`);
        if (childMismatch) return childMismatch;
      }
    }
  }
  if (actual === "array" && schema.items) {
    for (const [index, item] of value.entries()) {
      const childMismatch = schemaMismatch(item, schema.items, `${jsonPath}[${index}]`);
      if (childMismatch) return childMismatch;
    }
  }
  return null;
}

const argv = process.argv.slice(2);
// 옵션 값 자리의 "-h"(예: --schema -h)는 도움말 요청이 아니다. 도움말로 읽으면 exit 0으로 끝나 답처럼 보인다.
const wantsHelp = argv.some((token, index) => (token === "--help" || token === "-h") && !VALUE_OPTIONS.includes(argv[index - 1]));
if (wantsHelp) {
  process.stdout.write(fs.readFileSync(USAGE_DOC, "utf8"));
  process.exit(0);
}

const vendorName = readOption(argv, "--vendor");
const modelArgument = readOption(argv, "--model");
const schemaArgument = readOption(argv, "--schema");
const timeoutArgument = readOption(argv, "--timeout");
const sessionArgument = readOption(argv, "--session");
const closeSessionArgument = readOption(argv, "--close-session");
const toolsArgument = readOption(argv, "--tools");
const readPathArguments = readRepeatedOption(argv, "--read-path");
const promptSource = argv[0];

// 범위 이름은 [도구 범위](ask-llm.md#도구-범위)와 ask-llm-tool-gate.mjs의 판정과 같다. 범위를 더하면 둘도 같이 고친다.
const TOOL_SCOPES = ["none", "read", "web"];
const toolScope = toolsArgument ?? "none";
if (!TOOL_SCOPES.includes(toolScope)) usageFail(`--tools는 ${TOOL_SCOPES.join("·")} 중 하나여야 한다: ${toolsArgument}`);
if (toolScope === "read" && readPathArguments.length === 0) usageFail(`--tools read에는 읽어도 되는 경로를 --read-path로 하나 이상 준다.`);
if (toolScope !== "read" && readPathArguments.length > 0) usageFail(`--read-path는 --tools read와 함께만 준다.`);
const readPaths = readPathArguments.map((readPath) => path.resolve(readPath));
// 넓게 열면 비밀값이 든 파일(.env·~/.ssh 등)까지 읽힌다. 따라갈 문서가 든 폴더만 받도록, 흔히 넓게 주는 꼴을 거절한다.
// 모든 넓은 경로를 잡지는 못한다. [인자](ask-llm.md#인자)가 나머지는 호출하는 쪽이 판단한다고 적는다.
const homeDirectory = path.resolve(os.homedir());
const comparablePath = (value) => (process.platform === "win32" ? value.toLowerCase() : value);
const isInsideOrSame = (inner, outer) => {
  const relative = path.relative(comparablePath(outer), comparablePath(inner));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
};
function tooBroadReason(readPath) {
  if (readPath === path.parse(readPath).root) return "드라이브 루트다";
  if (isInsideOrSame(homeDirectory, readPath)) return "홈 폴더이거나 홈을 품는다";
  const relativeToHome = path.relative(comparablePath(homeDirectory), comparablePath(readPath));
  if (isInsideOrSame(readPath, homeDirectory) && relativeToHome.split(path.sep)[0].startsWith(".")) return "홈 아래 점 폴더(설정·비밀값 폴더) 안이다";
  if (fs.existsSync(path.join(readPath, ".git"))) return "레포 루트다";
  if (fs.statSync(readPath).isDirectory() && fs.readdirSync(readPath).some((child) => fs.existsSync(path.join(readPath, child, ".git")))) return "바로 아래에 레포가 있는 폴더다";
  return null;
}
for (const readPath of readPaths) {
  if (!fs.existsSync(readPath)) usageFail(`--read-path가 없다: ${readPath}`);
  const reason = tooBroadReason(readPath);
  if (reason) usageFail(`--read-path가 너무 넓다(${reason}): ${readPath}\n따라갈 문서가 든 폴더만 준다.`);
}

// agy 세션 id는 UUID다. 다른 값(stderr 줄을 통째로 넘긴 것 등)은 데몬까지 보내지 않고 인자 오류로 돌린다.
const SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
if (sessionArgument !== undefined && sessionArgument !== "new" && !SESSION_ID_PATTERN.test(sessionArgument)) {
  usageFail(`--session은 new나 세션 id여야 한다: ${sessionArgument}`);
}
if (closeSessionArgument !== undefined) {
  if (!SESSION_ID_PATTERN.test(closeSessionArgument)) usageFail(`--close-session은 세션 id여야 한다: ${closeSessionArgument}`);
  const extra = [sessionArgument && "--session", schemaArgument && "--schema", timeoutArgument && "--timeout", modelArgument && "--model", toolsArgument && "--tools", promptSource].filter(Boolean);
  if (extra.length) usageFail(`--close-session은 --vendor 말고 다른 인자와 함께 주지 않는다: ${extra.join(" ")}`);
}

let answerTimeoutSeconds = DEFAULT_ANSWER_TIMEOUT_SECONDS;
if (timeoutArgument !== undefined) {
  answerTimeoutSeconds = Number(timeoutArgument);
  if (!Number.isInteger(answerTimeoutSeconds) || answerTimeoutSeconds <= 0 || answerTimeoutSeconds > MAX_ANSWER_TIMEOUT_SECONDS) {
    usageFail(`--timeout은 1~${MAX_ANSWER_TIMEOUT_SECONDS} 사이의 정수(초)여야 한다: ${timeoutArgument}`);
  }
}
const ANSWER_TIMEOUT_MS = answerTimeoutSeconds * 1000;
const TOTAL_TIMEOUT_MS = ANSWER_TIMEOUT_MS + DAEMON_START_ALLOWANCE_MS;

if (!vendorName) usageFail(`--vendor가 없다.`);
const vendor = VENDORS[vendorName];
if (!vendor) usageFail(`모르는 벤더: ${vendorName} (지원: ${Object.keys(VENDORS).join(", ")})`);
const family = modelArgument ?? vendor.families[0];
if (!vendor.families.includes(family)) usageFail(`${vendorName}에 없는 모델: ${family} (지원: ${vendor.families.join(", ")})`);
const closingSession = closeSessionArgument !== undefined;
if (!promptSource && !closingSession) usageFail(`보낼 내용이 없다. 파일 경로나 -(stdin)를 준다.`);
if (argv.length > 1) usageFail(`모르는 인자: ${argv.slice(1).join(" ")}`);

let prompt;
if (!closingSession) {
  try {
    prompt = (promptSource === "-" ? fs.readFileSync(0, "utf8") : fs.readFileSync(promptSource, "utf8")).replace(/^﻿/, "");
  } catch (error) {
    usageFail(`보낼 내용을 읽지 못했다: ${promptSource}\n${error.message}`);
  }
  if (!prompt.trim()) usageFail(`보낼 내용이 비어 있다.`);
}

let schema;
if (schemaArgument) {
  const schemaPath = path.resolve(schemaArgument);
  try {
    schema = JSON.parse(fs.readFileSync(schemaPath, "utf8"));
  } catch (error) {
    usageFail(`스키마 파일을 읽지 못했다: ${schemaPath}\n${error.message}`);
  }
}

// [임시] Gemini 토큰이 다 떨어져서 --vendor·--model과 무관하게 모든 요청을 claude -p --model sonnet으로 보낸다.
// Gemini가 돌아오면 이 상수와 아래 runClaudeSonnet 분기를 지운다.
const TEMP_FORCE_SONNET = true;

if (!TEMP_FORCE_SONNET && !fs.existsSync(AGY_EXECUTABLE_PATH)) {
  fail(`Antigravity CLI가 없다: ${AGY_EXECUTABLE_PATH}\nhttps://antigravity.google 에서 설치하고 agy로 Google 계정에 로그인한다.`);
}

// ACP에는 agy -p의 --json-schema에 해당하는 것이 없다. 스키마를 프롬프트에 붙여 JSON만 답하게 하고,
// 강제가 아니라 부탁이므로 아래 schemaMismatch 검사가 어긴 답을 실패로 걸러 낸다.
const schemaPrompt = schema
  ? `${prompt}\n\n---\nReply with ONLY a single JSON value that conforms to the JSON Schema below. No code fence, no prose before or after.\n${JSON.stringify(schema)}`
  : prompt;

// 도구를 연 요청은 쓸 수 있는 도구를 앞에 알린다. 알리지 않으면 모델이 막힌 도구(명령·MCP)부터 시도하다 돌아간다(2026-12-06 실측).
// 판정은 이 안내가 아니라 ask-llm-tool-gate.mjs가 한다. 안내를 바꾸면 그 판정과 맞는지 본다.
const FETCH_PAGE_SCRIPT_PATH = path.join(import.meta.dirname, "ask-llm-fetch-page.mjs");
const TOOL_PREAMBLES = {
  none: "",
  read: `[Tools for this request]\nYou can read files with read_file, but only files inside these paths:\n${readPaths.map((readPath) => `- ${readPath}`).join("\n")}\nThere is no tool to list folders: follow the paths written in this prompt and in the files you read. Every other tool (commands, writing files, web) is blocked.\n\n---\n\n`,
  web: `[Tools for this request]\nYou can search the web with search_web. To read a web page, the only allowed command is:\nnode "${FETCH_PAGE_SCRIPT_PATH}" <url>\nor, to show only the parts of the page around a phrase:\nnode "${FETCH_PAGE_SCRIPT_PATH}" <url> --find "<phrase>"\nEvery other tool and command (reading or writing files, other commands) is blocked.\n\n---\n\n`,
};
const requestPrompt = TOOL_PREAMBLES[toolScope] + schemaPrompt;

// [임시] TEMP_FORCE_SONNET 분기. 데몬·agy를 거치지 않고 claude -p를 바로 실행한다.
// --safe-mode로 사용자 hook·CLAUDE.md·plugin을 끄고, --restricted로 파일 도구를 빈 작업 폴더와 --read-path 안에 가둔다.
function printResult(text) {
  if (!text?.trim()) fail(`sonnet이 빈 답을 보냈다.`);
  if (!schema) { process.stdout.write(text); process.exit(0); }
  const jsonText = text.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/, "$1");
  let structured;
  try { structured = JSON.parse(jsonText); } catch { fail(`스키마를 줬지만 답이 JSON이 아니다.\n응답: ${text.slice(0, 2000)}`); }
  const mismatch = schemaMismatch(structured, schema);
  if (mismatch) fail(`응답이 스키마에 맞지 않는다: ${mismatch}\n응답: ${JSON.stringify(structured).slice(0, 2000)}`);
  process.stdout.write(JSON.stringify(structured) + "\n");
  process.exit(0);
}

async function runClaudeSonnet() {
  // claude 세션은 디스크에 남고 따로 닫을 것이 없다.
  if (closingSession) process.exit(0);
  const preambles = {
    none: "",
    read: `[Tools for this request]\nYou can read files with the Read tool, but only files inside these paths:\n${readPaths.map((readPath) => `- ${readPath}`).join("\n")}\nEvery other tool is blocked.\n\n---\n\n`,
    web: `[Tools for this request]\nYou can use WebSearch and WebFetch. Every other tool is blocked.\n\n---\n\n`,
  };
  const toolList = { none: "", read: "Read", web: "WebSearch,WebFetch" }[toolScope];
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "ask-llm-sonnet-"));
  const args = ["-p", "--model", "sonnet", "--output-format", "json", "--safe-mode", "--restricted", "--permission-mode", "dontAsk", "--tools", toolList];
  if (toolScope !== "none") args.push("--allowedTools", toolList);
  for (const readPath of readPaths) args.push("--add-dir", readPath);
  if (sessionArgument === "new") args.push("--session-id", crypto.randomUUID());
  else if (sessionArgument) args.push("--resume", sessionArgument);
  else args.push("--no-session-persistence");

  console.error(`ask-llm: [임시] ${vendorName} 대신 claude sonnet으로 보낸다 (TEMP_FORCE_SONNET)`);
  const child = spawn("claude", args, { cwd: workDir, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (data) => { stdout += data; });
  child.stderr.setEncoding("utf8").on("data", (data) => { stderr += data; });
  child.stdin.end(preambles[toolScope] + schemaPrompt);
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; child.kill(); }, ANSWER_TIMEOUT_MS);
  const exitCode = await new Promise((resolve) => {
    child.once("error", (error) => { stderr += error.message; resolve(-1); });
    child.once("close", resolve);
  });
  clearTimeout(timer);
  fs.rmSync(workDir, { recursive: true, force: true });
  if (timedOut) fail(`sonnet이 ${answerTimeoutSeconds}초 안에 답하지 않았다.`);
  let result;
  try { result = JSON.parse(stdout); } catch { fail(`claude -p 실패(exit ${exitCode}).\n${(stderr || stdout).slice(0, 2000)}`); }
  if (result.is_error) fail(`sonnet 응답 실패: ${result.result ?? result.subtype}`);
  if (sessionArgument) console.error(`ask-llm: session ${result.session_id}`);
  printResult(result.result);
}

if (TEMP_FORCE_SONNET) await runClaudeSonnet();

// pipe 이름에 데몬 스크립트와 데몬이 import하는 도구 판정 스크립트 내용의 해시를 넣는다.
// 둘 중 하나를 고치면 새 이름으로 새 데몬이 뜨고, 옛 데몬은 유휴 한도에 내려간다.
const daemonHash = crypto.createHash("sha256")
  .update(fs.readFileSync(DAEMON_SCRIPT_PATH))
  .update(fs.readFileSync(path.join(import.meta.dirname, "ask-llm-tool-gate.mjs")))
  .digest("hex").slice(0, 12);
const pipePath = `\\\\.\\pipe\\ask-llm-agy-${os.userInfo().username}-${daemonHash}`;

function connect() {
  return new Promise((resolve) => {
    const socket = net.connect(pipePath);
    socket.once("connect", () => resolve(socket));
    socket.once("error", () => resolve(null));
  });
}

function readDaemonLogTail() {
  try { return fs.readFileSync(DAEMON_LOG_PATH, "utf8").trim().split("\n").slice(-10).join("\n"); } catch { return "(로그 없음)"; }
}

async function connectOrStartDaemon() {
  const existing = await connect();
  if (existing) return existing;
  const daemon = spawn(process.execPath, [DAEMON_SCRIPT_PATH, pipePath, DAEMON_LOG_PATH], { detached: true, stdio: "ignore", windowsHide: true });
  // 띄운 데몬이 끝나면(agy 실패, 또는 동시에 뜬 다른 데몬에 pipe를 뺏김) 한 번만 더 붙어 보고 한도를 다 기다리지 않는다.
  let daemonExited = false;
  daemon.once("exit", () => { daemonExited = true; });
  daemon.unref();
  const deadline = Date.now() + DAEMON_START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 150));
    const exitedBeforeTry = daemonExited;
    const socket = await connect();
    if (socket) return socket;
    if (exitedBeforeTry) break;
  }
  fail(`agy 상주 프로세스를 띄우지 못했다.\n${DAEMON_LOG_PATH} 끝부분:\n${readDaemonLogTail()}`);
}

function request(socket, payload) {
  return new Promise((resolve) => {
    let buffer = "";
    // 데몬이 멈춰 답을 영영 안 주는 경우를 대비한 한도. 데몬 쪽 시간 한도가 먼저 걸리게 조금 길게 둔다.
    const timer = setTimeout(() => { socket.destroy(); resolve({ ok: false, reason: "상주 프로세스가 답을 돌려주지 않았다" }); }, payload.timeoutMs + 3_000);
    // 한글 한 글자가 두 조각에 걸쳐 와도 깨지지 않게 스트림에서 디코딩한다.
    socket.setEncoding("utf8");
    socket.on("data", (data) => { buffer += data; });
    socket.on("close", () => {
      clearTimeout(timer);
      try { resolve(JSON.parse(buffer)); } catch { resolve({ ok: false, reason: `상주 프로세스와의 연결이 답 없이 끊겼다.\n${DAEMON_LOG_PATH} 끝부분:\n${readDaemonLogTail()}` }); }
    });
    socket.on("error", () => {});
    socket.write(JSON.stringify(payload) + "\n");
  });
}

const socket = await connectOrStartDaemon();

if (closingSession) {
  const closed = await request(socket, { closeSession: closeSessionArgument, timeoutMs: 10_000 });
  if (!closed.ok) fail(`세션을 닫지 못했다: ${closed.reason}`);
  process.exit(0);
}

const answerTimeoutMs = Math.min(ANSWER_TIMEOUT_MS, TOTAL_TIMEOUT_MS - (Date.now() - startedAt));
const response = await request(socket, { prompt: requestPrompt, family: modelArgument, defaultFamily: vendor.families[0], effort: vendor.effort, timeoutMs: answerTimeoutMs, session: sessionArgument, ...(toolScope !== "none" && { tools: toolScope, readPaths }) });

// 선택한 모델을 사람이 볼 수 있게 남긴다. stdout은 호출한 쪽이 답으로 읽으므로 stderr에 출력한다.
if (response.model) console.error(`ask-llm: ${vendorName} 모델 ${response.model}`);
if (!response.ok) {
  if (response.reason === "timeout") fail(`${vendorName}가 ${Math.round(answerTimeoutMs / 1000)}초 안에 답하지 않았다.`);
  fail(`${vendorName} 응답 실패: ${response.reason}`);
}
if (!response.text?.trim()) fail(`${vendorName}가 빈 답을 보냈다.`);
// 이어 물을 때 줄 id. 호출한 쪽이 stderr에서 이 줄을 찾아 다음 호출의 --session에 넘긴다.
if (response.sessionId) console.error(`ask-llm: session ${response.sessionId}`);
// 막힌 도구 호출이 있어도 답은 받는다. 받는 모델이 그 파일·페이지를 못 읽고 답했다는 것을 호출한 쪽이 알게 한다.
for (const entry of response.denied ?? []) console.error(`ask-llm: blocked tool call ${entry.name} ${JSON.stringify(entry.args).slice(0, 300)}`);

if (schema) {
  // 부탁을 어기고 코드 펜스로 감싸 오는 경우만 벗긴다. 그 밖의 군더더기는 JSON 파싱에서 실패로 걸린다.
  const jsonText = response.text.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/, "$1");
  let structured;
  try {
    structured = JSON.parse(jsonText);
  } catch {
    fail(`스키마를 줬지만 답이 JSON이 아니다.\n응답: ${response.text.slice(0, 2000)}`);
  }
  const mismatch = schemaMismatch(structured, schema);
  if (mismatch) fail(`응답이 스키마에 맞지 않는다: ${mismatch}\n응답: ${JSON.stringify(structured).slice(0, 2000)}`);
  process.stdout.write(JSON.stringify(structured) + "\n");
} else {
  process.stdout.write(response.text);
}
