// 사용법: review-round.md (같은 폴더)
//
// prompt-review 리뷰 회차 하나(기계 검사 둘, 리뷰어별 요청 묶기, Gemini 호출)를 한 명령으로 돌린다.
// 메인이 이 넷을 따로 실행하면 API 호출마다 대화 전체를 다시 읽어, 회차마다 호출 수만큼 토큰이 든다.
// 답 본문도 stdout에 내서, 메인이 답 파일을 따로 열지 않아도 지적을 처리할 수 있게 한다.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const USAGE_DOC = path.join(import.meta.dirname, "review-round.md").replace(/\\/g, "/");
const BUILD_SCRIPT = path.join(import.meta.dirname, "build-review-request.mjs");
const ASK_LLM = path.resolve(import.meta.dirname, "../../../contexts/ask-llm.mjs");
// 모델·한도는 review-round.md 첫 목록에도 적혀 있다. 바꾸면 그쪽도 같이 고친다.
const ASK_ARGS = ["--vendor", "gemini", "--model", "Neon", "--timeout", "480"];

function usageFail(message) {
  console.error(`${message}\n사용법: ${USAGE_DOC}`);
  process.exit(1);
}

function readOption(argv, name) {
  const index = argv.indexOf(name);
  if (index === -1) return undefined;
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("--")) usageFail(`${name} 뒤에 값이 없다.`);
  argv.splice(index, 2);
  return value;
}

function run(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

const argv = process.argv.slice(2);
const reviewersArgument = readOption(argv, "--reviewers");
const workDir = readOption(argv, "--work");
const findingsPath = readOption(argv, "--findings");
const askPath = readOption(argv, "--ask");
const skipChecks = argv.includes("--no-checks");
if (skipChecks) argv.splice(argv.indexOf("--no-checks"), 1);
const targetArgument = argv[0];
if (!reviewersArgument) usageFail("--reviewers가 없다.");
if (!workDir) usageFail("--work가 없다.");
if (!targetArgument) usageFail("리뷰 대상 경로가 없다.");
if (argv.length > 1) usageFail(`모르는 인자: ${argv.slice(1).join(" ")}`);
const reviewers = reviewersArgument.split(",").map((name) => name.trim()).filter(Boolean);
const targetPath = path.resolve(targetArgument);
if (!fs.existsSync(targetPath)) usageFail(`대상이 없다: ${targetPath}`);

// 대상이 ai-contexts 체크아웃 안이면 검사기가 스스로 그 체크아웃의 같은 스크립트로 넘긴다(delegateToCheckout).
const checkScriptDir = path.join(os.homedir(), ".ai-contexts");

fs.mkdirSync(workDir, { recursive: true });
// 회차마다 파일 이름이 겹치지 않게 번호를 붙인다. 앞 회차 답을 덮으면 지적 비교 재료가 사라진다.
// 리뷰어 하나만 다시 맡긴 회차도 있어, 폴더의 가장 큰 번호 다음으로 정한다.
const round = 1 + Math.max(0, ...fs.readdirSync(workDir).map((name) => Number(name.match(/^r(\d+)-/)?.[1] ?? 0)));
const fileOf = (reviewer, kind) => path.join(workDir, `r${round}-${reviewer}.${kind}`).replace(/\\/g, "/");

// --ask는 리뷰 대신 따로 묻는 호출이라 검사 결과가 쓰이지 않는다.
const checks = skipChecks || askPath ? [] : [
  ["크기 검사", run([path.join(checkScriptDir, "check-md-size.mjs"), "--report", targetPath])],
  ["낱말·긴 줄 검사", run([path.join(checkScriptDir, "check-wording.mjs"), "--report", targetPath])],
];

const extra = [...(findingsPath ? ["--findings", findingsPath] : []), ...(askPath ? ["--ask", askPath] : [])];
const reviews = reviewers.map(async (reviewer) => {
  const requestPath = fileOf(reviewer, "req.md");
  const build = await run([BUILD_SCRIPT, "--reviewer", reviewer, "--out", requestPath, ...extra, targetPath]);
  if (build.code !== 0) return { reviewer, stage: "요청 묶기", ...build };
  const answer = await run([ASK_LLM, ...ASK_ARGS, requestPath]);
  fs.writeFileSync(fileOf(reviewer, "ans.md"), answer.stdout);
  return { reviewer, stage: "ask-llm", request: build.stdout.trim(), ...answer };
});

const sections = [];
for (const [title, pending] of checks) {
  const { stdout, stderr } = await pending;
  sections.push(`=== ${title}\n${`${stdout}${stderr}`.trim() || "(출력 없음)"}`);
}
const results = await Promise.all(reviews);
const failed = results.filter((result) => result.code !== 0);
for (const result of results) {
  if (result.code !== 0) {
    sections.push(`=== ${result.reviewer}: ${result.stage} 실패 (exit ${result.code})\n${`${result.stdout}${result.stderr}`.trim()}`);
    continue;
  }
  sections.push(`=== ${result.reviewer} 답 (${fileOf(result.reviewer, "ans.md")})\n요청: ${result.request}\n${result.stderr.trim()}\n\n${result.stdout.trim()}`);
}
console.log(sections.join("\n\n"));
if (failed.length) {
  console.error(`실패한 리뷰어: ${failed.map((result) => result.reviewer).join(", ")}. 다른 모델로 바꾸거나 대신 리뷰하지 않는다. 할 일은 stdout의 그 리뷰어 구획에 있다(${USAGE_DOC}#출력).`);
  process.exit(1);
}
