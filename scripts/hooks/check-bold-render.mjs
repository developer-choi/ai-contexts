#!/usr/bin/env node
// 사용법: check-bold-render.md (같은 폴더)
//
// 전역 git pre-commit 훅. 이 커밋이 건드린 md에 굵게로 안 바뀌고 글자로 남는 `**`가 있으면 커밋을 막는다.
// ~/.ai-contexts/에 복사돼 어느 레포에서든 돌므로 함께 복사되는 commit-block.mjs 말고는 import하지 않는다.
//
// 왜 깨지는가: CommonMark는 닫는 `**` 앞이 문장부호(백틱·괄호·따옴표·마침표)면 뒤에 공백이나 문장부호가
// 와야 닫는 기호로 친다. 한국어는 그 자리에 조사가 붙어 안 닫힌다. 여는 쪽도 좌우만 바뀐 같은 규칙이다.
//
// 꼴을 정규식으로 열거하지 않고 CommonMark의 강조 짝짓기를 그대로 돌려, 짝을 못 찾고 남은 `**`를 본다.
// 열거로는 한 줄에 여럿이 있을 때 어느 것이 여는 쪽인지 틀린다. GitHub가 실제로 렌더한 결과와의 대조
// (2026-12-07)를 scripts/verify/verify-bold-render.mjs에 고정해 두었다.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MAX_REPORTS = 20;

const isSpace = (ch) => ch === "" || /[\t\n\f\r\p{Zs}]/u.test(ch);
// cmark-gfm은 유니코드 P 부류와 ASCII 기호만 문장부호로 본다. `→`·`★`·이모지(S 부류)는 글자 취급이다.
const isPunct = (ch) => /[\p{P}$+<=>^`|~]/u.test(ch);

const INLINE_HTML = /<!--[\s\S]*?-->|<[a-z][a-z0-9+.-]{1,31}:[^\s<>]*>|<\/?[a-z][a-z0-9-]*(?:\s+[a-z_:][\w.:-]*(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*\s*\/?>/iy;
const LINK_DEST = /\]\(\s*(?:<[^<>\n]*>|[^\s()]*(?:\([^\s()]*\)[^\s()]*)*)(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/y;

// 강조 기호로 읽히는 `*` 묶음만 뽑는다. 코드·HTML·링크 주소·이스케이프 안의 것은 건너뛴다.
function delimiterRuns(text) {
  const runs = [];
  const sticky = (re, at) => {
    re.lastIndex = at;
    return re.exec(text)?.[0].length ?? 0;
  };
  for (let i = 0; i < text.length; ) {
    const ch = text[i];
    if (ch === "\\") {
      i += 2;
    } else if (ch === "`") {
      const tick = text.slice(i).match(/^`+/)[0];
      const close = [...text.slice(i + tick.length).matchAll(/`+/g)].find((m) => m[0].length === tick.length);
      i += tick.length + (close ? close.index + tick.length : 0);
    } else if (ch === "<") {
      i += sticky(INLINE_HTML, i) || 1;
    } else if (ch === "]") {
      i += sticky(LINK_DEST, i) || 1;
    } else if (ch === "*") {
      const length = text.slice(i).match(/^\*+/)[0].length;
      runs.push(classify(text, i, length));
      i += length;
    } else {
      i += 1;
    }
  }
  return runs;
}

function classify(text, index, length) {
  // cmark-gfm은 앞뒤 글자를 볼 때 취소선 기호 `~`를 건너뛴다.
  let b = index - 1;
  while (text[b] === "~") b -= 1;
  let a = index + length;
  while (text[a] === "~") a += 1;
  const before = text[b] ?? "";
  const after = text[a] ?? "";
  const left = !isSpace(after) && (!isPunct(after) || isSpace(before) || isPunct(before));
  const right = !isSpace(before) && (!isPunct(before) || isSpace(after) || isPunct(after));
  return { index, length, left, right, count: length, before: text[index - 1] ?? "", after: text[index + length] ?? "" };
}

// CommonMark 「process emphasis」. 짝을 찾은 만큼 count를 줄인다.
function matchEmphasis(runs) {
  const stack = [];
  for (const run of runs) {
    if (run.right) {
      for (let k = stack.length - 1; k >= 0 && run.count > 0; ) {
        const opener = stack[k];
        const oddMatch =
          (opener.right || run.left) && (opener.length + run.length) % 3 === 0 && !(opener.length % 3 === 0 && run.length % 3 === 0);
        if (oddMatch) {
          k -= 1;
          continue;
        }
        const used = opener.count >= 2 && run.count >= 2 ? 2 : 1;
        opener.count -= used;
        run.count -= used;
        stack.length = k + (opener.count > 0 ? 1 : 0);
        if (opener.count === 0) k -= 1;
      }
    }
    if (run.left && run.count > 0) stack.push(run);
  }
}

// 문단 하나에서 글자로 남는 `**`의 위치.
function brokenInBlock({ text, html }) {
  if (!text.includes("**")) return [];
  const runs = delimiterRuns(text);
  if (!html) matchEmphasis(runs);
  // 경로 글롭(`src/**/*.ts`)은 애초에 굵게 하려던 것이 아니다.
  const left = runs.filter((r) => r.count >= 2 && r.before !== "/" && r.after !== "/");
  // 양옆이 빈 `**` 하나뿐이면 거듭제곱(`2 ** 3`)이다. 둘 이상이면 `** 굵게 **`다.
  if (left.length === 1 && !left[0].left && !left[0].right) return [];
  return left.map((r) => r.index);
}

const LIST_MARKER = /^\s*(?:[-*+]|\d{1,9}[.)])(?:\s+|$)/;
// 이 태그로 시작한 줄부터 빈 줄까지는 md로 읽히지 않아 `**`가 전부 글자로 남는다.
const HTML_BLOCK = /^\s{0,3}<\/?(?:details|summary|div|p|table|thead|tbody|tr|td|th|ul|ol|li|h[1-6]|center|section|article|blockquote|dl|dt|dd|figure|figcaption)(?:\s|\/?>|$)/i;
const HR = /^\s{0,3}(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,}|=+\s*)$/;

// 강조는 문단을 넘어 짝지어지지 않으므로, md를 문단(목록 항목·제목·표 칸 포함)으로 가른다.
function splitBlocks(content) {
  const lines = content.replace(/^﻿/, "").split(/\r?\n/);
  const blocks = [];
  let current = null;
  let fence = null;
  let skipUntil = null;
  let listIndent = 0; // 마지막 목록 항목의 본문이 시작하는 칸. 목록 밖이면 0
  let quoted = false;
  let prevBlank = true;
  const flush = () => {
    if (current) blocks.push(current);
    current = null;
  };

  let start = 0;
  if (lines[0] === "---") {
    const end = lines.indexOf("---", 1);
    if (end !== -1) start = end + 1;
  }

  for (let i = start; i < lines.length; i++) {
    const quote = lines[i].match(/^\s{0,3}(?:>\s?)+/)?.[0] ?? "";
    let line = lines[i].slice(quote.length);

    if (fence) {
      const close = line.match(/^\s*(`{3,}|~{3,})\s*$/);
      // 인용 안에서 연 펜스는 인용이 끝나면 함께 끝난다.
      if (close && close[1][0] === fence.mark[0] && close[1].length >= fence.mark.length) {
        fence = null;
        prevBlank = true;
        continue;
      }
      if (!(fence.quoted && !quote)) continue;
      fence = null;
    }
    if (skipUntil) {
      if (skipUntil.test(line)) skipUntil = null;
      continue;
    }
    if (line.trim() === "") {
      flush();
      prevBlank = true;
      continue;
    }
    if (Boolean(quote) !== quoted) {
      if (quote) flush();
      quoted = Boolean(quote);
    }
    const listItem = LIST_MARKER.test(line) && !HR.test(line);
    if (prevBlank && !listItem && /^\S/.test(line)) listIndent = 0;
    const indent = line.match(/^\s*/)[0].replace(/\t/g, "    ").length;
    if (prevBlank && !(listItem && listIndent) && indent >= listIndent + 4) continue; // 들여쓴 코드
    prevBlank = false;

    if (listItem) {
      flush();
      const full = line.length;
      while (LIST_MARKER.test(line)) line = line.replace(LIST_MARKER, "");
      listIndent = full - line.length;
    }
    const open = line.match(/^\s*(`{3,}(?=[^`]*$)|~{3,})/);
    if (open) {
      flush();
      fence = { mark: open[1], quoted: Boolean(quote) };
      continue;
    }
    const raw = line.match(/^\s*<(!--|pre\b|script\b|style\b)/i)?.[1].toLowerCase();
    if (raw) {
      flush();
      const end = raw === "!--" ? /-->/ : new RegExp(`</${raw}>`, "i");
      if (!end.test(line)) skipUntil = end;
      continue;
    }
    if (!current && HTML_BLOCK.test(line)) {
      current = { text: "", lineNos: [], html: true };
    }
    if (current?.html) {
      current.text += (current.lineNos.length ? "\n" : "") + line.trim();
      current.lineNos.push(i + 1);
      continue;
    }
    if (HR.test(line)) {
      flush();
      continue;
    }
    if (/^\s*\|/.test(line)) {
      flush();
      for (const cell of line.split(/(?<!\\)\|/)) blocks.push({ text: cell.trim(), lineNos: [i + 1] });
      continue;
    }
    if (/^\s{0,3}#{1,6}\s/.test(line)) {
      flush();
      blocks.push({ text: line.trim().replace(/^#+\s+/, ""), lineNos: [i + 1] });
      continue;
    }
    current ??= { text: "", lineNos: [] };
    current.text += (current.lineNos.length ? "\n" : "") + line.trim();
    current.lineNos.push(i + 1);
  }
  flush();
  return blocks;
}

export function detectBrokenBold(content) {
  const lines = content.split(/\r?\n/);
  const found = new Map();
  for (const block of splitBlocks(content)) {
    const { text, lineNos } = block;
    for (const index of brokenInBlock(block)) {
      const lineNo = lineNos[text.slice(0, index).split("\n").length - 1];
      found.set(lineNo, lines[lineNo - 1].trim());
    }
  }
  return [...found].sort((x, y) => x[0] - y[0]).map(([lineNo, line]) => ({ lineNo, line }));
}

function printReports(heading, reports, max) {
  console.error(heading);
  for (const { file, lineNo, line } of reports.slice(0, max)) console.error(`  ${file}:${lineNo}: ${line}`);
  if (reports.length > max) console.error(`  ... 그 밖에 ${reports.length - max}건 더 (전체: node ~/.ai-contexts/check-bold-render.mjs --report <파일>)`);
  console.error(
    [
      "",
      "왜: `**` 안쪽 끝이 문장부호(백틱·괄호·따옴표·마침표 등)인데 바깥에 글자가 바로 붙으면 md 뷰어가 굵게로 안 바꾼다.",
      "    `**` 안쪽에 공백이 있거나 짝이 없어도 같다.",
      "고치는 법:",
      "  - 붙은 조사까지 굵게 안에 넣는다: **`코드`**를 → **`코드`를**",
      "  - 문장부호를 굵게 밖으로 뺀다: **가격(원)**은 → **가격**(원)은",
      "  - 코드는 백틱만 남긴다: **`코드`**를 → `코드`를",
      "  - HTML 태그로 시작한 덩어리 안이면 <b>를 쓴다",
      "  - 굵게 하려던 것이 아니면 백틱으로 감싸거나 \\*\\*로 적는다",
      "",
    ].join("\n"),
  );
}

// 삭제된 파일과 내용 그대로 이름만 바뀐 파일(R100)은 뺀다.
function stagedMarkdownFiles() {
  const out = execFileSync("git", ["diff", "--cached", "--name-status", "-M", "--diff-filter=ACMR", "-z", "--", "*.md"], {
    encoding: "utf8",
    maxBuffer: 1024 * 1024 * 32,
  });
  const fields = out.split("\0").filter(Boolean);
  const files = [];
  for (let i = 0; i < fields.length; ) {
    const moved = /^[RC]/.test(fields[i]);
    if (fields[i] !== "R100") files.push(fields[i + (moved ? 2 : 1)]);
    i += moved ? 3 : 2;
  }
  return files;
}

async function runHook() {
  const { blockGuide } = await import("./commit-block.mjs");
  const reports = [];
  for (const file of stagedMarkdownFiles()) {
    // 작업 트리가 아니라 커밋될 내용을 본다.
    const content = execFileSync("git", ["show", `:${file}`], { encoding: "utf8", maxBuffer: 1024 * 1024 * 32 });
    for (const hit of detectBrokenBold(content)) reports.push({ file, ...hit });
  }
  if (reports.length === 0) return 0;
  printReports("[굵게 깨짐] 커밋을 막았다. 이 커밋이 건드린 md에 굵게로 안 보이고 글자로 남는 `**`가 있다:", reports, MAX_REPORTS);
  for (const line of blockGuide(reports)) console.error(line);
  return 1;
}

function runReport(targets) {
  const missing = targets.find((t) => !fs.existsSync(t));
  if (targets.length === 0 || missing) {
    console.error(`${missing ? `파일이 없다: ${missing}` : "--report 뒤에 md 경로가 없다"}\n사용법: ai-contexts 레포 scripts/hooks/check-bold-render.md`);
    return 2;
  }
  const reports = targets.flatMap((file) => detectBrokenBold(fs.readFileSync(file, "utf8")).map((hit) => ({ file, ...hit })));
  if (reports.length === 0) {
    console.log("적중 없음.");
    return 0;
  }
  printReports("[굵게 깨짐] 굵게로 안 보이고 글자로 남는 `**`:", reports, Infinity);
  return 1;
}

if (process.argv[1] && path.relative(fs.realpathSync(process.argv[1]), fs.realpathSync(fileURLToPath(import.meta.url))) === "") {
  if (process.argv[2] === "--report") {
    process.exitCode = runReport(process.argv.slice(3));
  } else {
    // 검사기 고장으로 기기의 모든 커밋이 막히면 안 되므로, 위반이 아닌 오류는 통과시킨다.
    try {
      process.exitCode = await runHook();
    } catch (error) {
      console.error(`[굵게 깨짐 훅 내부 오류, 건너뜀] ${error.message}`);
    }
  }
}
