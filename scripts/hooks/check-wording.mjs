#!/usr/bin/env node
// 사용법: check-wording.md (같은 폴더)
//
// 전역 git pre-commit 훅. 이 커밋이 건드린 md를 통째로 훑는다.
// - 모든 md: 금지 표현(사용자가 반려한 말). 레인이 ALWAYS_BANNED면 커밋을 막고, NEEDS_REVIEW면 경고한다.
// - 프롬프트 md: 강조 라벨·약한 어휘·군더더기·영어 먼저 한글 풀이 헤딩·긴 줄도 경고한다.
// ~/.ai-contexts/에 그대로 복사돼 어느 레포에서든 돌므로 AC의 다른 모듈을 import하지 않는다.
// 경로 판정·staged 읽기는 check-count-hardcoding.mjs와 같은 모양이다.
//
// 낱말 목록과 처방은 문서가 아니라 이 메시지가 정본이다. 문서에도 두면 두 곳을 함께 고쳐야 하고,
// 처방은 줄을 짚는 이 자리에서 쓰인다.
//
// 낱말은 실측(2026-09-28, AC·PP·BL 전 프롬프트 md 291개)에서 정탐이 대부분인 것만 켠다.
// `필요하면`(27건)은 거의 다 정상 조건문이고, `옵션`(12건)은 명사, `항상`·`절대`는
// "항상 실리는 자리"·"절대 경로" 같은 비강조 쓰임이 많아 뺐다.
//
// `[CRITICAL]`은 AC가 아닌 레포에서만 강조 라벨로 경고한다. AC에서는 레포 훅
// (`scripts/check-critical-marker.mjs`)이 새로 넣는 줄을 막고, 그 훅은 AC `.githooks`에만 걸려
// 있어 다른 레포에서는 이 경고가 유일한 표면이다.
//
// `--report <md 또는 폴더>`로 지목해 물을 수도 있다. 커밋 없이 문서를 훑는 회차는 훅이 안 뜨는데
// 낱말 목록은 이 스크립트에만 있어서, 이 출구가 없으면 대조할 재료가 없다.
//
// 「금지 표현」 범주만은 낱말이 이 파일이 아니라 옆의 `blocked-expressions.json`에 있다. 사용자가 반려한
// 말을 세션이 그때그때 등재하는 목록이라 코드 수정 없이 늘어나야 하고, 행의 꼴은
// `blocked-expressions.mjs`가 검사한다. 같은 목록을 write-doc 채점과 커밋 메시지 훅도 읽는다(행의 `scope`로
// 가른다). 그쪽들과 겹침 찾기(`blocked-expressions.mjs --find`)가 이 파일의 매칭을 그대로 가져다
// 쓰므로 매칭·판별 함수를 export한다 — 겹침 찾기의 판정, 훅이 짚는 결과, 채점 결과가 같은 코드에서
// 나와야 한다.
import { execFileSync, spawnSync } from "node:child_process";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

// 금지 표현 말고는 프롬프트 문서만 본다 — 일반 문서까지 걸면 소음이 된다.
const PROMPT_DOC = /\/(skills|rules|contexts|meta\/guides)\//;
const CLAUDE_LIKE = /^(CLAUDE|AGENTS|GEMINI)\.md$/i;

// 남의 본문을 예시로 인용하는 자리.
const EXCLUDE = /\/writing-guide\/types\/pr-body\/recruitment\/library\//;

// backlog 레포의 백로그 데이터는 경로에 `/rules/`가 들어가도 프롬프트 문서가 아니다.
const BACKLOG_REPO = "backlog";
const BACKLOG_DATA = /^\/(projects|articles|roadmaps|archives|side-income|finance)\//;

// 한글 낱말 경계. `무조건`이 `근무조건`에, `즉`이 `즉시`에 걸리지 않게 앞뒤를 막는다.
const H = "(?<![가-힣])";
const E = "(?![가-힣])";

const AC_REPO = "ai-contexts";
const CRITICAL = /\[CRITICAL\]/gi;

const CATEGORIES = [
  {
    kind: "EMPHASIS",
    tag: "[강조 라벨 의심]",
    noun: "강조 라벨이",
    patterns: [/\(필수\)/g, /반드시/g, new RegExp(`${H}무조건`, "g")],
    advice: [
      "판단: 라벨을 떼고 문장만 남긴다 (예: `반드시 X한다` → `X한다`, `확인 (필수)` → `확인한다`).",
      "      라벨은 붙은 문장을 세게 만들지 못하고 안 붙은 문장을 약하게 만든다.",
      "      순서가 중요하면 절차 안의 위치로, 조건이 중요하면 조건 문장으로 적는다.",
      "      표 칸 값으로 쓰인 필수/금지면 그대로 둔다.",
    ],
  },
  {
    kind: "WEAK",
    tag: "[약한 어휘 의심]",
    noun: "약한 어휘가",
    patterns: [/\(선택\)/g, new RegExp(`필요\\s?시${E}`, "g"), /선택적으로/g, /여부와 무관하게/g],
    advice: [
      "판단: 고를 여지만 남기는 게이트는 걷어 평범한 단언문으로 만든다 (예: `(선택) X한다` → `X한다`).",
      "      정말 경우에 따라 갈리면 무엇이 오면 하고 무엇이 오면 안 하는지를 조건 문장으로 적는다.",
      '      산출물 정의에 쓰면 그 산출물을 받는 다음 단계가 "쓸 수도 안 쓸 수도"로 읽고, 압박이 오면 줄인다.',
      "      디폴트(작성 필수/금지)를 명시한다.",
    ],
  },
  {
    kind: "FILLER",
    tag: "[군더더기 낱말 의심]",
    noun: "뜻을 더하지 않는 낱말이",
    patterns: [
      /기본적으로/g,
      /사실상/g,
      new RegExp(`${H}즉${E}`, "g"),
      new RegExp(`${H}또한${E}`, "g"),
      /이러한/g,
      /의 경우/g,
      /[을를] 통해/g,
      /미리 사전에/g,
      /에 대한 [가-힣]+[을를] 수행/g,
    ],
    advice: [
      "판단: 지워도 뜻이 같으면 지운다 (`기본적으로`·`사실상`·`즉`·`또한`·`이러한`).",
      "      늘어진 꼴은 줄인다: `A의 경우 B한다` → `A면 B한다`, `X를 통해 Y한다` → `X로 Y한다`,",
      "      `~에 대한 검증을 수행한다` → `~를 검증한다`, `미리 사전에` → `미리`.",
      '      지우면 뜻이 달라지는 자리면 그대로 둔다 (예: `사실상`이 "공식은 아니지만 실제로는"을 뜻할 때).',
    ],
  },
];

// 엔터 없이 한 줄로 길게 몰아 쓴 문단·리스트 항목. 낱말이 아니라 줄 길이를 재서 패턴 범주와 따로 둔다.
// 셈법은 write-doc 채점기(`plugins/ac/skills/write-doc/scripts/score.mjs` `checkLongLines`)와 같다 —
// 링크 URL·HTML 태그는 읽히지 않으니 빼고, 리스트 기호도 뺀다. 이 파일은 홀로 복사돼 돌아 사본으로 둔다.
//
// 문턱 200자: AC 프롬프트 md의 실제 줄 표본(154~412자)을 사용자가 보고 정했다. 채점기(180자)보다
// 높은 것은 프롬프트 md가 조건 하나를 한 줄에 다 적는 일이 많아서다.
// 실측(2026-10-17, AC deploy skills·rules·contexts md 176개): 136줄(3.2%), 54개 파일.
// 그래서 원래 있던 긴 줄까지 이 커밋에서 나누라고 하면 손댄 파일마다 긴 줄을 전부 끌고 온다 —
// 아래 공통 꼬리말을 이 범주에는 걸지 않고, 처방이 별도 커밋을 따로 말한다.
const LONG_LINE = 200;
const LONG = {
  kind: "LONG",
  tag: `[긴 한 줄 문단 의심 — ${LONG_LINE}자 이상]`,
  noun: "줄바꿈 없이 이어진 긴 줄이",
  advice: [
    "판단: 단계·조건·나열을 한 줄에 몰았으면 불릿으로, 주제가 둘 이상이면 헤딩으로 나눈다.",
    "      한 논지를 편 문단이면 문장 사이에서 줄을 끊는다.",
    "      이 커밋에서 쓰거나 고친 줄이면 이 커밋에서 나눈다. 원래 있던 줄이면 이 커밋에 섞지 말고 별도 커밋으로 나눈다.",
  ],
};

export function lineLength(line) {
  return line
    .trim()
    .replace(/^(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, "")
    .replace(/\]\((?:[^()]|\([^)]*\))*\)/g, "]")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/<[^>]+>/g, "").length;
}

// 헤딩·표는 줄을 못 나누고, 인용·`[//]: #` 주석은 남의 글이라 고칠 자리가 아니다.
const LONG_SKIP = /^(?:#|\||>|\[\/\/\]: #)/;

// frontmatter 줄 번호의 끝. `description:`은 한 줄 YAML이라 나눌 수 없어 긴 줄 범주에서 뺀다.
function frontmatterEnd(content) {
  const lines = content.split("\n");
  if (lines[0]?.trim() !== "---") return 0;
  const close = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
  return close === -1 ? 0 : close + 1;
}

// 영어 용어를 먼저 쓰고 괄호로 한글 풀이를 단 헤딩(`## Gap Analysis (계획 ↔ 실제 차이 검사)`).
// 사용자가 이 꼴을 싫어해 짚었다. 헤딩만 본다 — 실측(2026-10-29, AC·PP·BL 프롬프트 md)에서 헤딩은
// 3건 모두 이 꼴이었고, 본문은 62건 중 대부분이 `API(export, props, 타입)`처럼 괄호가 풀이가 아니라
// 내용을 덧붙이는 정상 쓰임이었다. 앞을 막아 `page.md (페이지마다)` 같은 파일 이름은 뺀다.
const GLOSS_HEADING = /(?<![\w./-])[A-Za-z][A-Za-z -]*[A-Za-z]\s*\([^)]*[가-힣][^)]*\)/g;
const GLOSS = {
  kind: "GLOSS",
  tag: "[영어 먼저 한글 풀이 헤딩 의심]",
  noun: "영어 용어 뒤에 괄호로 한글 풀이를 단 헤딩이",
  advice: [
    "판단: 한글 이름만 남긴다 (예: `## Gap Analysis (계획 ↔ 실제 차이 검사)` → `## 계획 ↔ 실제 차이 검사`).",
    "      영어가 코드·파일·명령 이름이면 백틱으로 감싼다 — 백틱 안은 보지 않는다.",
    "      괄호가 풀이가 아니라 범위·조건을 덧붙이는 자리면 그대로 둔다.",
  ],
};

// 사용자가 반려한 말. 낱말은 금지 표현 목록 행에서 오고, 처방도 행마다 다르다(걸린 줄 아래에 찍힌다).
// 레인이 ALWAYS_BANNED인 행은 건드린 파일 전체에서 찾아 커밋을 막는다.
const BANNED = {
  kind: "BANNED",
  tag: "[금지 표현]",
  noun: "사용자가 반려한 말이",
  advice: [
    "판단: 걸린 말을 줄 아래 「대신」의 말로 바꾼다. 바로 옆에 이미 풀려 있으면 그 말만 지운다.",
    "      전체 목록: node ~/.ai-contexts/check-wording.mjs --report <파일>",
    "      정상 쓰임인데 걸렸으면 사용자에게 확인받고 금지 표현 목록에서 그 행의 exclusions에 꼴을 넣는다",
    "      (고치는 순서: ~/WebstormProjects/main/ai-contexts/scripts/hooks/blocked-expressions.md).",
  ],
};

// 레인이 NEEDS_REVIEW인 행은 쓰임에 따라 맞기도 한 말이라 이번 커밋에서 추가·수정한 줄에서 경고만 한다.
// 파일 전체에서 짚으면 원래 있던 정상 쓰임까지 매 커밋 끌려 나온다.
const REVIEW = {
  kind: "REVIEW",
  tag: "[금지 표현 의심]",
  noun: "쓰임에 따라 사용자가 반려한 말이",
  advice: [
    "판단: 쓰임을 보고 걸린 말을 줄 아래 「대신」의 말로 바꾼다. 다른 뜻으로 멀쩡히 쓴 자리면 그대로 둔다.",
    "      같은 꼴이 또 걸릴 것 같으면 금지 표현 목록에서 그 행의 exclusions에 꼴을 넣는다",
    "      (고치는 순서: ~/WebstormProjects/main/ai-contexts/scripts/hooks/blocked-expressions.md).",
  ],
};

const ALL_CATEGORIES = [...CATEGORIES, GLOSS, REVIEW, LONG, BANNED];

// 원본(AC `scripts/hooks/`)에서 돌든 사본(`~/.ai-contexts/`)에서 돌든 금지 표현 목록은 바로 옆에 있다.
export const LIST_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "blocked-expressions.json");

export const MATCH_TYPES = ["PREFIX", "SUBSTRING", "SENTENCE_START", "REGEX"];
export const SCOPES = ["PROMPT", "BOTH", "DOC"];
export const LANES = ["ALWAYS_BANNED", "NEEDS_REVIEW"];

// 행이 그 글 종류에 걸리는지. 이 훅은 md 커밋이라 "PROMPT", write-doc 채점·커밋 메시지는 "DOC"으로 묻는다.
export function inScope(row, kind) {
  return row.scope === "BOTH" || row.scope === kind;
}

// 파일이 없으면(sync 전·unsync 뒤) 이 범주만 건너뛴다 — 나머지 범주는 계속 돌아야 한다.
// 깨졌으면 조용히 넘기지 않고 한 줄 알린다. 조용히 넘기면 경고가 사라진 것을 아무도 모른다.
export function loadBlockedRows(file = LIST_FILE) {
  if (!fs.existsSync(file)) return [];
  try {
    const rows = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!Array.isArray(rows)) throw new Error("배열이 아니다");
    return rows;
  } catch (error) {
    console.log(`[금지 표현 목록을 못 읽어 그 범주만 건너뜀] ${file}: ${error.message}`);
    return [];
  }
}

// 문장 첫머리: 줄 맨 앞(목록 번호 `1.`·`1)`는 건너뛴다), 문장을 끝낸 `.!?` 뒤, 뒤에 공백·닫는 따옴표·괄호가 오는 `…` 뒤.
// 그 사이에 낀 공백·따옴표·괄호·목록 기호도 건너뛴다. 「버전 2.사실은」(숫자 뒤 마침표)과 「그 일이…사실은」(문장 안
// 말줄임표)은 경계로 보지 않는다. PP 채용 검사(cringe-corpus의 `^` 낱말)와 같은 경계다.
const SENTENCE_START_BOUNDARY = String.raw`(?:^(?:\d+[.)])?|(?<!\d)[.!?]|…(?=[\s"'“”‘’)\]]))[\s"'“”‘’()\[\]\-–*]*`;

// `PREFIX`는 낱말 앞만 막는다 — 뒤를 막으면 「눈금이」·「팔의」처럼 조사가 붙은 꼴을 다 놓친다.
// `SUBSTRING`은 앞도 안 막아 「실행오라클」처럼 붙여 쓴 꼴까지 잡는다.
// `SENTENCE_START`는 문장 첫머리에서만 잡는다. 「사실은」·「거기에」처럼 문장 한복판에서는 멀쩡한 말을 첫머리에서만 거른다.
// `REGEX`는 낱말을 정규식 원문으로 쓴다. 「⚠·✅·❌ 말고 이모지 전부」처럼 글자를 하나하나 적을 수 없는 규칙을 위해서다.
// 유니코드 속성(`\p{…}`)을 쓰도록 `u` 플래그를 건다.
export function wordPattern(type, word) {
  if (type === "REGEX") return new RegExp(word, "giu");
  const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (type === "SUBSTRING") return new RegExp(escaped, "gi");
  if (type === "SENTENCE_START") return new RegExp(`(?<=${SENTENCE_START_BOUNDARY})${escaped}`, "gi");
  // 영어 낱말은 `_`·숫자 뒤도 막는다 — `[EMPATHY_SEAM]` 같은 식별자 조각이 `seam`으로 걸렸다.
  const before = /^[가-힣]/.test(word) ? H : /^[A-Za-z]/.test(word) ? "(?<![A-Za-z0-9_])" : "";
  return new RegExp(`${before}${escaped}`, "gi");
}

// 한 줄에서 행들이 걸린 자리. 예외 꼴 안에 들어간 적중은 뺀다.
export function blockedHits(rows, line) {
  const hits = [];
  for (const row of rows) {
    const excluded = (row.exclusions ?? []).flatMap((phrase) =>
      [...line.matchAll(wordPattern("SUBSTRING", phrase))].map((match) => [match.index, match.index + match[0].length]),
    );
    for (const word of row.words ?? []) {
      for (const m of line.matchAll(wordPattern(row.match, word))) {
        const end = m.index + m[0].length;
        if (excluded.some(([from, to]) => from <= m.index && end <= to)) continue;
        hits.push({ row, word: m[0] });
      }
    }
  }
  return hits;
}

// 파일 하나가 옛 위반을 많이 안고 있어도 출력이 화면을 덮지 않게 자른다.
const MAX_REPORTS = 20;

// 커밋을 막아야 하면 1, 아니면 0.
async function main() {
  if (isCompanyRepo()) return 0;
  const { blockGuide, stagedAddedLines } = await import("./commit-block.mjs");
  const reports = new Map(ALL_CATEGORIES.map((category) => [category.kind, []]));
  const rows = loadBlockedRows().filter((row) => inScope(row, "PROMPT"));

  for (const file of stagedMarkdownFiles()) {
    const content = stagedContent(file);
    if (content === null) continue;
    for (const report of detectInFile(file, content, rows, stagedAddedLines(file))) {
      if (![BANNED.kind, REVIEW.kind].includes(report.kind) && !isPromptDoc(file)) continue;
      reports.get(report.kind).push(report);
    }
  }

  const warned = ALL_CATEGORIES.filter((category) => category !== BANNED && reports.get(category.kind).length > 0);
  if (warned.length > 0) printWarnings(warned, reports);

  const banned = reports.get(BANNED.kind);
  if (banned.length === 0) return 0;
  printReports(BANNED, banned, "이 커밋이 건드린 md");
  for (const line of blockGuide(banned)) console.log(line);
  return 1;
}

function printWarnings(found, reports) {
  for (const category of found) {
    printReports(category, reports.get(category.kind), "이 커밋이 건드린 md");
  }

  // 긴 줄 범주는 처방이 커밋을 나누는 법을 따로 말한다 — 그것만 걸렸으면 꼬리말을 찍지 않는다.
  if (found.every((category) => category.kind === LONG.kind)) return;

  // 안내는 "정리해도 된다"가 아니라 "지금 정리한다"로 적는다 — 고를 여지를 남기면 읽고도
  // 사용자에게 되넘긴다(check-count-hardcoding.mjs의 같은 문구 참고).
  console.log("이 커밋에서 쓰거나 고친 줄은 이 커밋에서 고친다. 원래 있던 줄도 지금 고치되, 이 커밋에 섞지 말고 별도 커밋으로 나눈다.");
  console.log('      "따로 다룰까요"로 사용자에게 넘기지 않는다. 줄마다 위 판단으로 고칠 것은 고치고,');
  console.log("      그대로 둘 것은 둔 뒤 몇 건을 어떤 사유로 뒀는지만 보고에 한 줄로 적는다.");
  console.log("");
}

function printReports({ tag, noun, advice }, reports, where, max = MAX_REPORTS) {
  console.log(`${tag} ${where}에서 ${noun} 감지됐다:`);
  for (const { file, lineNo, line, hits, notes = [] } of reports.slice(0, max)) {
    console.log(`  ${file}:${lineNo}: ${line}  (${hits.join(", ")})`);
    for (const note of notes) console.log(`      ${note}`);
  }
  if (reports.length > max) {
    console.log(`  ... 그 밖에 ${reports.length - max}건 더`);
  }
  for (const line of advice) console.log(line);
  console.log("");
}

// 삭제(D)는 제외한다 — 사라진 파일에 경고할 자리가 없다. 내용 변경 없이 이름만 바뀐 파일(R100)도
// 뺀다 — 재구성처럼 대량 이동하는 커밋에서 경고가 쏟아지고, "함께 정리한다"는 지시가 이동만
// 담아야 하는 커밋과 부딪힌다. 내용도 바뀐 rename(R100 미만)은 검사한다.
function stagedMarkdownFiles() {
  const out = execFileSync(
    "git",
    ["diff", "--cached", "--name-status", "-M", "--diff-filter=ACMR", "-z", "--", "*.md"],
    { encoding: "utf8", maxBuffer: 1024 * 1024 * 32 }
  );
  const fields = out.split("\0").filter(Boolean);
  const files = [];
  for (let i = 0; i < fields.length; ) {
    const status = fields[i];
    // R·C는 옛 경로와 새 경로 두 칸이 따라온다.
    if (status.startsWith("R") || status.startsWith("C")) {
      if (status !== "R100") files.push(fields[i + 2]);
      i += 3;
    } else {
      files.push(fields[i + 1]);
      i += 2;
    }
  }
  return files;
}

// 작업 트리가 아니라 스테이징된 내용을 본다 — 커밋될 것이 판정 대상이다.
function stagedContent(file) {
  try {
    return execFileSync("git", ["show", `:${file}`], {
      encoding: "utf8",
      maxBuffer: 1024 * 1024 * 32,
    });
  } catch {
    return null;
  }
}

export function isPromptDoc(file) {
  // 앞에 슬래시를 붙여, 레포 루트 바로 아래(`meta/guides/...`)도 `/meta/guides/`로 잡히게 한다.
  const posix = `/${file.replace(/\\/g, "/").replace(/^\/+/, "")}`;
  if (EXCLUDE.test(posix)) return false;
  if (BACKLOG_DATA.test(posix) && repoName() === BACKLOG_REPO) return false;
  if (PROMPT_DOC.test(posix)) return true;
  return CLAUDE_LIKE.test(posix.split("/").pop());
}

// 레포 루트. 워크트리에서도 원본 레포 경로가 나오도록 `--git-common-dir`을 쓴다.
let cachedRepoRoot;
function repoRoot() {
  if (cachedRepoRoot !== undefined) return cachedRepoRoot;
  try {
    // 레포 밖이면 git이 stderr에 fatal을 찍는다 — `--report`가 레포 밖 파일을 받을 수 있어 숨긴다.
    const commonDir = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    cachedRepoRoot = commonDir.replace(/\\/g, "/").replace(/\/\.git\/?$/, "");
  } catch {
    cachedRepoRoot = "";
  }
  return cachedRepoRoot;
}

function repoName() {
  return repoRoot().split("/").pop();
}

// 회사 레포는 팀이 함께 작성하는 문서라 사용자의 문체 규칙을 걸지 않는다. 걸면 원래 있던 줄까지
// 고치라고 해서, 수정 하나짜리 PR에 팀 문서 문체 수정이 쏟아진다.
const COMPANY_DIR = /\/WebstormProjects\/company\//i;
function isCompanyRepo() {
  return COMPANY_DIR.test(`${repoRoot()}/`);
}

// 코드블록·인라인코드는 걷어낸 뒤 본다 — 규칙 문서가 낱말 자체를 호명하는 자리다.
export function proseLines(content) {
  const lines = [];
  let fence = null;

  content.split("\n").forEach((raw, index) => {
    const fenceMark = raw.match(/^\s*(```|~~~)/);
    if (fenceMark) {
      if (fence === null) fence = fenceMark[1];
      else if (fenceMark[1] === fence) fence = null;
      return;
    }
    if (fence !== null) return;
    lines.push({ lineNo: index + 1, raw, clean: raw.replace(/`[^`\n]*`/g, " ") });
  });

  return lines;
}

// `addedLines`는 이 커밋에서 추가·수정한 줄 번호다. null이면(`--report`) 모든 줄을 이 커밋 것으로 본다.
function detectInFile(file, content, rows, addedLines = null) {
  const bannedRows = rows.filter((row) => row.lane !== "NEEDS_REVIEW");
  const found = [];
  const bodyStart = frontmatterEnd(content);

  for (const { lineNo, raw, clean } of proseLines(content)) {
    const trimmed = raw.trim();
    if (lineNo > bodyStart && !LONG_SKIP.test(trimmed)) {
      const length = lineLength(raw);
      if (length >= LONG_LINE) {
        found.push({ kind: LONG.kind, file, lineNo, line: `${trimmed.slice(0, 60)}…`, hits: [`${length}자`] });
      }
    }

    for (const category of CATEGORIES) {
      const hits = patternsOf(category).flatMap((pattern) => [...clean.matchAll(pattern)].map((match) => match[0]));
      if (hits.length > 0) found.push({ kind: category.kind, file, lineNo, line: raw.trim(), hits });
    }

    if (lineNo > bodyStart && trimmed.startsWith("#")) {
      const hits = [...clean.matchAll(GLOSS_HEADING)].map((match) => match[0]);
      if (hits.length > 0) found.push({ kind: GLOSS.kind, file, lineNo, line: trimmed, hits });
    }

    const lineRows = addedLines === null || addedLines.has(lineNo) ? rows : bannedRows;
    const blocked = blockedHits(lineRows, clean);
    for (const { kind, review } of [{ kind: BANNED.kind, review: false }, { kind: REVIEW.kind, review: true }]) {
      const laneHits = blocked.filter((hit) => (hit.row.lane === "NEEDS_REVIEW") === review);
      if (laneHits.length === 0) continue;
      found.push({
        kind,
        file,
        lineNo,
        line: trimmed,
        hits: laneHits.map((hit) => hit.word),
        notes: [...new Set(laneHits.map((hit) => hit.row))].map((row) => {
          const instead = Array.isArray(row.instead) ? row.instead.join("·") : row.instead;
          // REGEX 행의 낱말은 정규식 원문이라 읽는 사람에게 뜻이 없다. 이 줄에서 실제로 걸린 글자를 보인다.
          const label = row.match === "REGEX" ? [...new Set(laneHits.filter((hit) => hit.row === row).map((hit) => hit.word))] : row.words;
          return `「${label.join("·")}」 대신: ${instead} / 까닭: ${row.why}`;
        }),
      });
    }
  }

  return found;
}

function patternsOf({ kind, patterns }) {
  return kind === "EMPHASIS" && repoName() !== AC_REPO ? [...patterns, CRITICAL] : patterns;
}

// 파일 하나를 지목해 낱말을 묻는다. 작업 트리의 내용을 보고, 프롬프트 문서 범위 밖이어도 지목한
// 파일이면 본다 — 부른 쪽이 이미 대상을 골랐다. 그 파일이 있는 레포 기준으로 판정한다.
function reportFile(target) {
  if (!target) {
    console.error("--report 뒤에 md 또는 폴더 경로가 없다\n사용법: ai-contexts 레포 scripts/hooks/check-wording.md");
    process.exitCode = 1;
    return;
  }
  const abs = path.resolve(target);
  if (!fs.existsSync(abs)) {
    console.error(`파일이 없다: ${abs}`);
    process.exitCode = 1;
    return;
  }
  process.chdir(path.dirname(abs));

  const rows = loadBlockedRows().filter((row) => inScope(row, "PROMPT"));
  const found = detectInFile(target, fs.readFileSync(abs, "utf8"), rows);
  const where = target;
  for (const category of ALL_CATEGORIES) {
    const reports = found.filter((report) => report.kind === category.kind);
    if (reports.length > 0) printReports(category, reports, where, category === BANNED ? Infinity : MAX_REPORTS);
  }
  if (found.length === 0) console.log(`${where} — 적중 없음.`);
}

// 폴더를 받으면 그 아래 md를 하나씩 본다. 파일만 받던 때는 폴더째 리뷰하는 회차에서 EISDIR로
// 「건너뜀」 한 줄만 남기고 검사가 통째로 빠졌다. 경로는 절대로 넘긴다 — reportFile이 chdir한다.
function reportTarget(target) {
  for (const file of mdFilesUnder(target)) reportFile(file);
  if (process.exitCode) return;
  console.log(
    "한계: 정탐이 대부분인 대표 낱말만 본다. 정상 쓰임이 많은 낱말(조건문으로 더 자주 쓰이는 `필요하면`, " +
      "명사로 쓰이는 `옵션` 등)과 목록에 없는 모양은 안 잡히므로 스스로 살핀다. " +
      `긴 줄은 줄바꿈 없이 ${LONG_LINE}자 이상 이어진 줄만 본다 — 짧은 줄로 끊었어도 한 문단에 조건이 몰린 꼴은 못 잡는다.`,
  );
}

function mdFilesUnder(target) {
  const abs = target && path.resolve(target);
  if (!abs || !fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) return [target];
  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".md")) files.push(full);
    }
  };
  walk(abs);
  if (files.length === 0) {
    console.error(`md가 없다: ${abs}`);
    process.exitCode = 1;
  }
  return files.sort();
}

// 다른 스크립트가 함수만 가져다 쓸 때는 검사를 돌리지 않는다. 실제 경로로 견준다 — `import.meta.url`은
// 정션·링크를 푼 경로라, 부른 경로 그대로 견주면 훅 폴더가 링크 뒤에 있을 때 검사가 말없이 꺼진다.
// Windows는 드라이브 문자 대소문자가 호출마다 달라질 수 있어 소문자로 맞춘다.
const realLower = (file) => {
  try {
    return fs.realpathSync(file).toLowerCase();
  } catch {
    return "";
  }
};
const invokedDirectly =
  Boolean(process.argv[1]) && realLower(process.argv[1]) === realLower(fileURLToPath(import.meta.url));
// 지목한 대상이 ai-contexts 체크아웃(워크트리 포함) 안이면 그 체크아웃의 같은 스크립트로 넘겨 돌린다.
// `~/.ai-contexts/`는 기본 브랜치에서 복사한 사본이라, 브랜치에서 고친 낱말로 보려면 부르는 쪽이
// 경로를 손으로 바꿔야 했고, 빠뜨리면 사본 기준으로 돌아도 출력에 티가 안 났다.
// 커밋 훅(대상 없이 부름)은 넘기지 않는다 — 브랜치에서 깨진 스크립트가 전역 훅으로 돌면 안 된다.
// 체크아웃 판정은 prompt-review `build-review-request.mjs`와 같다(레포 루트에 prompt-review SKILL.md).
// check-md-size.mjs에 같은 함수가 있다(meta/coupling.json 짝꿍) — 이 파일은 홀로 복사돼 돌아 import하지 않는다.
function delegateToCheckout(target) {
  if (!target || process.env.AC_HOOK_DELEGATED === "1") return;
  let root = path.resolve(target);
  while (!fs.existsSync(path.join(root, ".git"))) {
    if (path.dirname(root) === root) return;
    root = path.dirname(root);
  }
  if (!fs.existsSync(path.join(root, "plugins", "ac", "skills", "prompt-review", "SKILL.md"))) return;
  const self = fileURLToPath(import.meta.url);
  const own = path.join(root, "scripts", "hooks", path.basename(self));
  if (!fs.existsSync(own) || realLower(own) === realLower(self)) return;
  const result = spawnSync(process.execPath, [own, ...process.argv.slice(2)], {
    stdio: "inherit",
    env: { ...process.env, AC_HOOK_DELEGATED: "1" },
  });
  if (result.error) console.error(`체크아웃의 ${own}를 실행하지 못했다: ${result.error.message}`);
  process.exit(result.status ?? 1);
}

if (invokedDirectly) {
  try {
    const reportAt = process.argv.indexOf("--report");
    if (reportAt !== -1) {
      delegateToCheckout(process.argv[reportAt + 1]);
      reportTarget(process.argv[reportAt + 1]);
    } else process.exitCode = await main();
  } catch (error) {
    console.error(`[낱말 검사 훅 내부 오류, 건너뜀] ${error.message}`);
  }
  // 커밋 훅은 ALWAYS_BANNED 금지 표현이 있을 때만 1이다. 나머지 범주는 문자열만으로 정탐이 안 갈려 경고만 하고,
  // 검사기 고장은 모든 레포의 커밋을 막으므로 통과시킨다. `--report`는 파일을 못 찾았을 때만 1이다.
}
