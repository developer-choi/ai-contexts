#!/usr/bin/env node
// 사용법: check-md-size.md (같은 폴더)
//
// 전역 git pre-commit 훅. 프롬프트·스킬 md가 「무엇을 한 파일로 묶을지는 크기가 정한다」
// ([바탕 정의](../../plugins/ac/contexts/prompt-standards/file-layout.md#바탕-정의))의 선을 넘었는지
// 커밋마다 전수로 재서 경고한다(차단하지 않는다).
// ~/.ai-contexts/에 그대로 복사돼 어느 레포에서든 돌므로 AC의 다른 모듈을 import하지 않는다.
//
// 왜 전수인가: 크기는 이번 세션이 무엇을 건드렸는지와 무관한 사실이라, 고친 파일만 보면 아무도
// 안 고치는 큰 파일이 영영 안 걸린다. 실제로 PP `all-paragraphs.md`는 세 세션이 같은 폴더의
// 이웃 파일을 쪼개고 지나가는 동안 한 번도 안 걸렸다.
//
// 왜 선이 둘인가: 같은 크기여도 여러 곳에서 열리는 문서가 비싸다(`prompt-standards/file-layout.md` 「문서의
// 비용은 크기가 아니라 크기 × 불려가는 자리 수」). 그래서 닿는 곳이 많으면 더 낮은 선을 쓴다.
//
// 왜 「닿는 곳」을 재귀로 세는가: A가 B만 가리켜도 그 A가 넷에서 열리면 B도 결국 네 경로에서
// 열린다. 직접 참조만 세면 그 넷이 안 보인다. 최상단만 세는 방식은 못 쓴다 — 문서끼리 서로
// 가리키는 것이 정상이라 서로 물린 쌍은
// 양쪽 다 「불려지는 쪽」이 되어 최상단이 0개가 된다.
//
// 무엇을 출력하는가: 기준선에 없던 파일이 새로 선을 넘거나, 등재된 파일이 더 커졌을 때만 낸다.
// 이미 등재된 초과분은 조용하다 — 첫날 수십 건을 매 커밋 쏟으면 그 경고를 안 보게 되고, 그러면
// 새로 넘는 파일도 같이 묻힌다.
//
// 설정은 어디 사는가: 검사받는 레포가 아니라 private 레포 `backlog` 한 곳이다. 등재 목록도
// 제외 목록도 개인 도구의 상태라, 남이 클론할 수 있는 레포에 두면 그 사람 클론에 남의 설정이
// 얹힌다. **backlog가 없는 기기에서는 통째로 no-op 한다** — 설정 없이 도는 것은 이 검사가
// 아니라 아무 레포에나 경고를 뿌리는 다른 물건이다. (같은 판단을 surface-backlog.mjs가 먼저 했다.)
//
// 왜 「이미 알렸다」를 따로 기억하는가: 등재 목록은 사람이 `--write-baseline`을 부를 때만 바뀌는데
// 검사는 커밋마다 다시 재므로, 한 번 커진 파일은 사람이 등재를 갱신하기 전까지 **똑같은 숫자 한
// 줄을 매 커밋 영원히** 찍는다(실측: AC 당시 step-4.md(지금 realize-plan.md) 한 줄이 24커밋 연속). 그 반복은 새로 넘는 파일을
// 묻는다 — 첫날 수십 건을 쏟지 않으려고 등재를 둔 것과 같은 이유로 막아야 한다.
// 기억을 등재 목록에 합치지 않고 `~/.ai-contexts/`에 따로 두는 이유: 등재는 사람이 관리하는
// 문서 전체를 고칠 대상 목록이고 이 기억은 기계 상태다. 합치면 커밋마다 도는 검사가 backlog에 사용자가
// 낸 적 없는 diff를 쌓게 되고(그 레포는 커밋마다 자동 push한다), 그건 아래 settleBaseline 주석이
// 이미 거부한 설계다. 기기별로 따로 기억하고, 파일이 없어지면 한 번 더 찍고 마는 것이 전부다.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const BACKLOG_ROOT = path.join(os.homedir(), "WebstormProjects", "main", "backlog");
const CONFIG_FILE = path.join(BACKLOG_ROOT, "meta", "md-size.json");
// 「이 크기는 이미 알렸다」는 기계 상태. 기기별이고 커밋되지 않는다 — 그래서 등재 목록과 다른 곳에 산다.
const SEEN_FILE = path.join(hookHome(), "md-size-seen.json");

// 선. 닿는 곳이 FANOUT 이상이면 낮은 선(BUSY), 아니면 높은 선(LONE)을 쓴다.
const LONE_LIMIT = 20000;
const BUSY_LIMIT = 15000;
const FANOUT = 4;
// SKILL.md는 닿는 곳과 무관하게 이 선을 쓴다. 스킬을 부르면 통째로 실리는 진입점이라, 두꺼우면 불러 놓고서야
// 필요 없는 스킬인 줄 알게 되고 한눈에 무슨 스킬인지도 안 보인다. 세부는 하위 파일로 보낸다.
const SKILL_LIMIT = 10000;

// 한 레포가 무너져도 출력이 화면을 덮지 않게 자른다.
const MAX_REPORTS = 20;

// 검사 대상 = 프롬프트·스킬 md. 지식 글·백로그 항목은 뺀다 — 그쪽은 한 주제를 길게 쓰는 것이
// 정상이라 같은 선을 대면 전부 걸리고, 그러면 이 검사가 통째로 무시된다.
//
// 규격 폴더 안에 산출물이 함께 사는 레포가 있어(PP `recruit/applications/` =
// 서류지원 회차가 떠온 회사 분석·공고 원문) 폴더 이름만으로는 못 가른다. 그런 자리는 설정의 `exclude`에 경로 접두사로
// 적는다 — 어느 폴더가 산출물인지는 사람만 아는 사실이라 검사가 못 알아낸다.
//
// 하위 폴더의 `CLAUDE.md`도 잰다. 루트가 무거워 규격을 하위 폴더 규칙 파일로 떼어내면(backlog
// `projects/CLAUDE.md`), 루트만 재는 검사에서는 뗀 만큼이 통째로 감시 밖으로 빠진다.
//
// 같은 이유로 위 자리의 md가 가리키는 md도 위치와 무관하게 잰다(가리켜진 md가 또 가리키는 것까지).
// 폴더·이름 규칙만 두면 규격을 그 밖으로 떼는 순간 같은 구멍이 다시 열린다 — 실측: backlog
// `item-processing.md`, PP `routine/docs/design.md`(선을 넘은 채)가 그렇게 빠져 있었다. 가리켜지지만
// 규격이 아닌 md(보관 글·지식 글 예시)는 `exclude`로 뺀다. 빠진 자리는 가리키는 것도 세지 않는다.
// `roots`는 설정의 레포별 `roots`(경로 접두사)다. 규격 폴더 이름이 `local/`이 아닌 레포(KA는 CLAUDE.md가 가리켜 닿지만
// PP `recruit/`는 가리키는 뿌리가 없다)가 그 폴더를 뿌리로 올린다.
function isRoot(rel, roots = []) {
  const isRuleFile = rel === "CLAUDE.md" || rel.endsWith("/CLAUDE.md");
  return (
    isRuleFile ||
    rel.startsWith("local/") ||
    rel.startsWith("deploy/") ||
    rel.startsWith("plugins/") ||
    roots.some((prefix) => rel.startsWith(prefix))
  );
}

// 잴 후보 = exclude 밖의 md 전부. 실제로 잴지는 measure가 참조를 따라가 정한다.
function isCandidate(rel, exclude) {
  if (!rel.endsWith(".md")) return false;
  return !exclude.some((prefix) => rel === prefix || rel.startsWith(prefix));
}

// 스캔 한 벌. 검사·등재·해제가 같은 계산을 쓴다 — 두 벌이 되면 선 해석이 갈린다.
function measure(config) {
  const entries = effectiveMd(config.exclude); // [{ sha, rel }]
  const sizes = objectSizes(entries.map((entry) => entry.sha));
  const bodies = objectBodies(entries.map((entry) => entry.sha));
  const candidates = entries.map((entry, index) => ({ rel: entry.rel, size: sizes[index], body: bodies[index] }));
  // 참조는 후보 전체로 한 번만 푼다 — 범위와 닿는 곳을 다른 집합으로 따로 풀면, 파일명만 적힌
  // 참조가 한쪽에서는 유일해 이어지고 다른 쪽에서는 겹쳐 끊겨 「재는가」와 「누가 여는가」가 갈린다.
  const allParents = directParents(candidates);
  const scoped = reachableFromRoots(candidates, allParents, config.roots);
  const files = candidates.filter((candidate) => scoped.has(candidate.rel));

  // 닿는 곳은 잴 대상끼리만 센다 — 후보 전체로 세면 규격도 아닌 지식 글이 여는 곳까지 선을 낮춘다.
  const parents = new Map(files.map((file) => [file.rel, new Set([...allParents.get(file.rel)].filter((parent) => scoped.has(parent)))]));
  const ancestors = ancestorsOf(files, parents);
  const reach = new Map([...ancestors].map(([rel, set]) => [rel, set.size]));
  const limitFor = (rel) =>
    path.basename(rel) === "SKILL.md" ? SKILL_LIMIT : reach.get(rel) >= FANOUT ? BUSY_LIMIT : LONE_LIMIT;
  // 잴 내용에는 있는데 아무 뿌리에서도 안 닿은 md — `--report`가 「인덱스에 없다」와 가르는 데 쓴다.
  const unreached = new Set(candidates.filter((candidate) => !scoped.has(candidate.rel)).map((candidate) => candidate.rel));
  return { files, unreached, parents, ancestors, reach, limitFor, over: files.filter((file) => file.size >= limitFor(file.rel)) };
}

// 선 아래로 내려온 등재분. 파일이 지워졌을 때도 걷을 자리다.
function settledOf(baseline, files, limitFor) {
  return Object.keys(baseline).filter((rel) => {
    const f = files.find((file) => file.rel === rel);
    return !f || f.size < limitFor(rel);
  });
}

function main() {
  const repo = repoName();
  if (!repo) return;

  const config = readConfig(repo);
  if (!config) return; // backlog가 없거나 파싱이 깨졌다 — 조용히 통과한다

  const { files, reach, limitFor, over } = measure(config);
  if (!files.length) return;

  const baseline = config.files;
  const seenWhole = readSeen();
  const seen = seenOf(seenWhole, repo);
  // 알린 적 없거나, 알린 크기보다 더 커졌을 때만 낸다. 같은 크기 그대로면 새 사실이 아니다.
  const untold = (file) => seen.notified[file.rel] === undefined || file.size > seen.notified[file.rel];

  // 미등재 = 선을 넘었는데 기준선에 없는 것. 레포 등재가 통째로 없을 때도 같은 집합이다.
  const unregistered = over.filter((file) => !baseline || baseline[file.rel] === undefined);
  const fresh = unregistered.filter(untold);
  const grown = baseline
    ? over
        .filter((file) => baseline[file.rel] !== undefined && file.size > baseline[file.rel] && untold(file))
        .map((file) => ({ ...file, was: baseline[file.rel] }))
    : [];
  // 선 아래로 내려온 등재분은 기준선에서 걷을 자리다. 안 걷으면 다시 커져도 「등재분」으로 조용하다.
  const settledAll = baseline ? settledOf(baseline, files, limitFor) : [];
  const settled = settledAll.filter((rel) => seen.settled[rel] !== baseline[rel]);

  saveSeen(seenWhole, repo, {
    // `over`에서 다시 만들므로 선 아래로 내려온 파일의 기억은 저절로 걷힌다.
    notified: Object.fromEntries(over.map((file) => [file.rel, Math.max(file.size, seen.notified[file.rel] ?? 0)])),
    settled: Object.fromEntries(settledAll.map((rel) => [rel, baseline[rel]])),
  });

  if (fresh.length) {
    report(
      baseline
        ? "[문서 크기] 선을 새로 넘은 프롬프트·스킬 md:"
        : `[문서 크기] 선을 넘은 md가 있는데 이 레포("${repo}")의 등재가 ${CONFIG_FILE}에 없다:`,
      fresh.map((file) => `${file.rel} — ${file.size}B (닿는 곳 ${reach.get(file.rel)}, 선 ${limitFor(file.rel)}B)`),
      baseline
        ? [
            "지금 하던 작업을 여기서 멈추지 않는다. 하던 것을 마무리한 뒤 사용자에게 이 파일과 크기를 알린다.",
            "사실로 증명된 잘못은 바로 고치고, 나머지 후보는 갈래 가리지 않고 전량 모아 크기와 잃는 것을 함께 낸 뒤 사용자와 정한다.",
            "판정 기준은 plugins/ac/contexts/prompt-standards/file-layout.md에, 줄일 꼴은 plugins/ac/contexts/prompt-standards/trimming.md, plugins/ac/contexts/prompt-standards/sources-and-links.md(다른 곳과 겹치는 것), plugins/ac/contexts/rules-as-code.md(스크립트·데이터로 옮길 것)에 있다.",
          ]
        : [
            `기존 초과분을 등재해 조용히 시키려면: node "${path.join(hookHome(), "check-md-size.mjs")}" --write-baseline`,
            "등재 목록이 곧 문서 전체를 고칠 대상 목록이다 — 지우는 파일이 아니라 이어서 볼 목록이다.",
          ],
    );
  } else if (unregistered.length) {
    // 이미 알린 미등재분까지 통째로 침묵시키면, 등재도 안 된 초과 파일이 어느 목록에도 안 남는다.
    // 블록은 한 번만 내고, 그 다음부터는 「아직 등재를 안 했다」만 한 줄로 남긴다.
    console.log(
      `[문서 크기] 미등재 초과 ${unregistered.length}건 (알림 완료) — 등재: ` +
        `node "${path.join(hookHome(), "check-md-size.mjs")}" --write-baseline\n`,
    );
  }

  if (grown.length) {
    report(
      "[문서 크기] 이미 선을 넘은 md가 더 커졌다:",
      grown.map((file) => `${file.rel} — ${file.was}B → ${file.size}B (선 ${limitFor(file.rel)}B)`),
      [
        "등재된 초과분에 더 얹는 중이다. 하던 작업은 마무리하고, 끝난 뒤 사용자에게 알린다.",
        "이 파일을 줄이기로 했다면 기준선 등재를 함께 걷는다.",
      ],
    );
  }

  if (settled.length) {
    report(
      "[문서 크기] 기준선에 등재된 파일이 선 아래로 내려왔거나 검사 대상에서 빠졌다 — 등재를 걷을 자리다:",
      settled,
      [
        `걷으려면: node "${path.join(hookHome(), "check-md-size.mjs")}" --settle`,
        "남겨두면 다시 커져도 「등재분」으로 조용히 통과한다.",
      ],
    );
  }
}

function report(heading, lines, advice) {
  console.log(heading);
  for (const line of lines.slice(0, MAX_REPORTS)) console.log(`  ${line}`);
  if (lines.length > MAX_REPORTS) console.log(`  ... 그 밖에 ${lines.length - MAX_REPORTS}건 더`);
  for (const line of advice) console.log(line);
  console.log("");
}

// --- 참조 그래프 ---------------------------------------------------------

// `](경로.md)` 형태의 링크와, 백틱·따옴표·공백에 둘러싸인 평문 경로를 함께 본다.
// 확장자 없이 산문으로 부르는 참조(「bench-operations 「…」가 정한다」)는 안 잡힌다 — 닿는 곳이
// 실제보다 **적게** 세어지므로 놓치는 쪽이고, 없는 참조를 만들어내지는 않는다.
const LINK_RE = /\]\(([^)\s]+\.md(?:#[^)\s]*)?)\)/g;
const PATH_RE = /[`'"(\s]((?:\.{1,2}\/)?[A-Za-z0-9_\-./ㄱ-힣]+\.md)(?=[`'")\s,.:]|$)/g;

// 파일마다 직접 가리키는 쪽(parents)을 거슬러 닿는 쪽 전부(ancestors)를 낸다.
// 역방향 도달 — 서로 물고 도는 참조가 있어도 멈추도록 방문 표시를 둔다.
function ancestorsOf(files, parents) {
  const ancestors = new Map();
  for (const f of files) {
    const seen = new Set();
    const stack = [...parents.get(f.rel)];
    while (stack.length) {
      const n = stack.pop();
      if (n === f.rel || seen.has(n)) continue;
      seen.add(n);
      for (const p of parents.get(n)) if (!seen.has(p)) stack.push(p);
    }
    ancestors.set(f.rel, seen);
  }
  return ancestors;
}

// 잴 대상 = 뿌리 자리(isRoot)의 md와, 거기서 참조를 따라 정방향으로 닿는 md 전부.
function reachableFromRoots(candidates, parents, roots) {
  const children = new Map(candidates.map((candidate) => [candidate.rel, []]));
  for (const [child, ps] of parents) for (const p of ps) children.get(p).push(child);

  const scoped = new Set();
  const stack = candidates.filter((candidate) => isRoot(candidate.rel, roots)).map((candidate) => candidate.rel);
  while (stack.length) {
    const n = stack.pop();
    if (scoped.has(n)) continue;
    scoped.add(n);
    for (const c of children.get(n)) if (!scoped.has(c)) stack.push(c);
  }
  return scoped;
}

// 파일마다 그 파일을 직접 가리키는 파일 집합.
function directParents(files) {
  const set = new Set(files.map((file) => file.rel));
  const byBase = new Map();
  for (const f of files) {
    const b = path.posix.basename(f.rel);
    if (!byBase.has(b)) byBase.set(b, []);
    byBase.get(b).push(f.rel);
  }

  const resolve = (from, ref) => {
    const target = ref.split("#")[0].trim();
    if (!target.endsWith(".md")) return null;
    const rel = path.posix.normalize(path.posix.join(path.posix.dirname(from), target)).replace(/^\.\//, "");
    if (set.has(rel)) return rel;
    const abs = path.posix.normalize(target).replace(/^\.\//, "");
    if (set.has(abs)) return abs;
    // 파일명만 적힌 참조는 그 이름이 레포에서 유일할 때만 해석한다. SKILL.md처럼 여럿이면
    // 아무 데나 잇는 것이 안 세는 것보다 나쁘다.
    const cands = byBase.get(path.posix.basename(target));
    if (target.indexOf("/") === -1 && cands && cands.length === 1) return cands[0];
    return null;
  };

  const parents = new Map(files.map((file) => [file.rel, new Set()]));
  for (const f of files) {
    for (const re of [LINK_RE, PATH_RE]) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(f.body))) {
        const t = resolve(f.rel, m[1]);
        if (t && t !== f.rel) parents.get(t).add(f.rel);
      }
    }
  }
  return parents;
}

// --- git ------------------------------------------------------------------

// 워크트리는 폴더명이 원본과 달라 `--show-toplevel`로는 같은 레포로 안 갈린다.
// `--git-common-dir`은 링크된 워크트리에서도 원본의 `.git`을 가리키므로 그것으로 이름을 구한다
// (repo-tiers.mjs가 같은 이유로 같은 방식을 쓴다).
function repoName() {
  try {
    const common = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
      encoding: "utf8",
    }).trim();
    return common.replace(/\\/g, "/").replace(/\/\.git\/?$/, "").split("/").pop() || null;
  } catch {
    return null;
  }
}

function hookHome() {
  return path.join(process.env.HOME || process.env.USERPROFILE || "~", ".ai-contexts");
}

// 잴 내용 한 벌. 이 브랜치가 고친 파일은 인덱스(= 이번 커밋 이후의 내용)로, 안 건드린 파일은
// 기본 브랜치 끝의 내용으로 잰다.
//
// 왜 인덱스만 보지 않는가: 워크트리는 만든 시점의 기본 브랜치에 멈춰 있어, 그사이 다른 세션이
// 기본 브랜치에서 줄인 파일을 옛 크기로 잰다. 실측: refresh-projects SKILL.md를 다이어트(26767B → 8225B)해
// 등재에서 걷은 뒤, 그보다 먼저 만든 워크트리의 커밋이 26767B로 「선을 새로 넘었다」를 냈다. 알림 이력도
// 레포 이름 단위로 워크트리끼리 같이 쓰므로, 옛 기준으로 잰 값이 그 이력까지 덮는다.
// 기본 브랜치를 못 찾거나(원격도 main·master도 없음) 갈라진 지점이 없으면 인덱스만 본다.
function effectiveMd(exclude) {
  const indexed = indexedMd(exclude);
  const tip = defaultTip();
  const fork = tip && gitOut(["merge-base", "HEAD", tip]);
  if (!fork) return indexed;

  const forkBlobs = treeMd(fork, exclude);
  const tipBlobs = treeMd(tip, exclude);
  const entries = [];
  for (const e of indexed) {
    // 갈라진 지점과 내용이 다르면 이 브랜치가 고친 것이라 이번 커밋의 크기가 사실이다.
    if (forkBlobs.get(e.rel) !== e.sha) entries.push(e);
    // 안 건드렸으면 기본 브랜치 쪽이 사실이다. 거기서 지워졌으면 이 브랜치 몫이 아니라 뺀다.
    else if (tipBlobs.has(e.rel)) entries.push({ rel: e.rel, sha: tipBlobs.get(e.rel) });
  }
  // 갈라진 뒤 기본 브랜치에 새로 생긴 파일. 갈라진 지점에 있었는데 인덱스에 없으면 이 브랜치가 지운 것이다.
  const inIndex = new Set(indexed.map((entry) => entry.rel));
  for (const [rel, sha] of tipBlobs) if (!inIndex.has(rel) && !forkBlobs.has(rel)) entries.push({ rel, sha });
  return entries;
}

// 머지가 들어가는 쪽. 승인 등급 레포는 로컬 기본 브랜치가 origin보다 앞서 있으므로(push는 사용자 승인을 거친다)
// 로컬 브랜치를 먼저 보고, 로컬에 없을 때만 원격 참조를 쓴다.
function defaultTip() {
  const remote = gitOut(["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]); // origin/main
  const names = [...(remote ? [remote.replace(/^origin\//, "")] : []), "main", "master"];
  for (const name of names) {
    if (gitOut(["rev-parse", "--verify", "--quiet", `refs/heads/${name}^{commit}`])) return `refs/heads/${name}`;
  }
  return remote ? `refs/remotes/${remote}` : null;
}

// 커밋 하나의 잴 후보 md → blob sha.
function treeMd(commit, exclude) {
  const out = execFileSync("git", ["ls-tree", "-r", "-z", "--full-tree", commit], {
    encoding: "utf8",
    maxBuffer: 1024 * 1024 * 64,
  });
  const blobs = new Map();
  for (const line of out.split("\0")) {
    const tab = line.indexOf("\t");
    if (tab === -1) continue;
    const [, type, sha] = line.slice(0, tab).split(" ");
    const rel = line.slice(tab + 1);
    if (type === "blob" && isCandidate(rel, exclude)) blobs.set(rel, sha);
  }
  return blobs;
}

// 실패를 null로 받는 git 호출. 기본 브랜치·갈라진 지점이 없는 레포(첫 커밋 전 등)가 정상 경로라 던지지 않는다.
function gitOut(args) {
  try {
    return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || null;
  } catch {
    return null;
  }
}

// 인덱스(= 이번 커밋 이후의 내용)를 본다. 작업 트리를 읽으면 아직 스테이징 안 한 편집까지 세어,
// 커밋되지 않을 크기로 경고가 난다.
//
// `--full-name :/`로 레포 전체를 루트 기준 경로로 받는다. 빼면 부른 폴더 아래만 그 폴더 기준 경로로
// 나와, 하위 폴더에서 부른 `--settle`이 루트 기준으로 적힌 등재분을 전부 「검사 대상에 없음」으로 걷는다.
function indexedMd(exclude) {
  const out = execFileSync("git", ["ls-files", "-s", "-z", "--full-name", ":/"], {
    encoding: "utf8",
    maxBuffer: 1024 * 1024 * 64,
  });
  const entries = [];
  for (const line of out.split("\0")) {
    if (!line) continue;
    const tab = line.indexOf("\t");
    if (tab === -1) continue;
    const rel = line.slice(tab + 1);
    if (!isCandidate(rel, exclude)) continue;
    entries.push({ sha: line.slice(0, tab).split(" ")[1], rel });
  }
  return entries;
}

function objectSizes(shas) {
  if (!shas.length) return [];
  const out = execFileSync("git", ["cat-file", "--batch-check=%(objectsize)"], {
    input: shas.join("\n") + "\n",
    encoding: "utf8",
    maxBuffer: 1024 * 1024 * 16,
  });
  return out.trim().split("\n").map(Number);
}

// `git cat-file --batch` 출력은 `<sha> <type> <size>\n<내용>\n`의 연속이라 바이트로 잘라 읽는다.
function objectBodies(shas) {
  if (!shas.length) return [];
  const buf = execFileSync("git", ["cat-file", "--batch"], {
    input: shas.join("\n") + "\n",
    maxBuffer: 1024 * 1024 * 256,
  });
  const bodies = [];
  let at = 0;
  while (at < buf.length && bodies.length < shas.length) {
    const nl = buf.indexOf(0x0a, at);
    if (nl === -1) break;
    const size = Number(buf.toString("utf8", at, nl).split(" ")[2]);
    const start = nl + 1;
    bodies.push(buf.toString("utf8", start, start + size));
    at = start + size + 1;
  }
  while (bodies.length < shas.length) bodies.push("");
  return bodies;
}

// --- 알림 이력 -------------------------------------------------------------

// 깨졌거나 없으면 빈 것으로 본다. 이력이 없다는 것은 "한 번 더 찍는다"일 뿐이라, 이 파일 때문에
// 검사를 건너뛰거나 커밋을 멈출 이유가 없다.
function readSeen() {
  try {
    const data = JSON.parse(fs.readFileSync(SEEN_FILE, "utf8"));
    return data && typeof data.repos === "object" && data.repos ? data : { repos: {} };
  } catch {
    return { repos: {} };
  }
}

function seenOf(whole, repo) {
  const entry = whole.repos[repo];
  const map = (value) => (value && typeof value === "object" ? value : {});
  return { notified: map(entry?.notified), settled: map(entry?.settled) };
}

// 바뀐 것이 없으면 안 쓴다 — 커밋마다 도는 검사라 같은 내용을 다시 쓰면 디스크만 두드린다.
// 쓰기 실패는 삼킨다. 못 써도 다음 커밋에 한 번 더 찍힐 뿐이고, 그것 때문에 커밋이 막히면 안 된다.
function saveSeen(whole, repo, entry) {
  const next = { ...whole, repos: { ...whole.repos, [repo]: entry } };
  const body = JSON.stringify(next, null, 2) + "\n";
  try {
    if (fs.existsSync(SEEN_FILE) && fs.readFileSync(SEEN_FILE, "utf8") === body) return;
    fs.mkdirSync(path.dirname(SEEN_FILE), { recursive: true });
    fs.writeFileSync(SEEN_FILE, body, "utf8");
  } catch {
    /* 이력을 못 남겼다 = 다음에 한 번 더 알린다 */
  }
}

// --- 기준선 ---------------------------------------------------------------

// 설정 파일 전체를 읽는다. backlog가 없는 기기면 null — 호출부가 조용히 끝낸다.
function readWhole() {
  if (!fs.existsSync(CONFIG_FILE)) return null;
  try {
    const data = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
    return data && typeof data.repos === "object" && data.repos ? data : { repos: {} };
  } catch (error) {
    console.log(`[문서 크기] ${CONFIG_FILE} 파싱 실패 — 검사를 건너뛴다: ${error.message}`);
    return null;
  }
}

// `files`가 null이면 이 레포의 등재가 아직 없다는 뜻이고, 반환 자체가 null이면 설정을 못 읽어
// 검사를 건너뛴다는 뜻이다. `exclude`는 등재가 없어도 쓰이므로 두 경우를 갈라 둔다.
function configOf(whole, repo) {
  const entry = whole.repos[repo];
  return {
    files: entry && typeof entry.files === "object" && entry.files ? entry.files : null,
    exclude: Array.isArray(entry?.exclude) ? entry.exclude.filter((item) => typeof item === "string") : [],
    roots: Array.isArray(entry?.roots) ? entry.roots.filter((item) => typeof item === "string") : [],
  };
}

function readConfig(repo) {
  const whole = readWhole();
  return whole ? configOf(whole, repo) : null;
}

// 등재 추가·해제가 공통으로 필요한 것. 못 열면 사유를 내고 null을 준다.
function openForWrite() {
  const repo = repoName();
  if (!repo) {
    console.error("git 레포가 아니다.");
    process.exitCode = 1;
    return null;
  }
  const whole = readWhole();
  if (!whole) {
    console.error(`설정 파일이 없다: ${CONFIG_FILE}`);
    console.error("backlog 레포가 클론된 기기에서만 등재를 고칠 수 있다.");
    process.exitCode = 1;
    return null;
  }
  return { repo, whole, config: configOf(whole, repo) };
}

function saveWhole(whole) {
  fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(whole, null, 2) + "\n", "utf8");
}

function writeBaseline() {
  const opened = openForWrite();
  if (!opened) return;
  const { repo, whole, config } = opened;
  const { reach, over: unsorted } = measure(config);

  // 큰 것부터가 아니라 「크기 × 닿는 곳」이 큰 것부터 적는다 — 그 순서가 곧 손댈 순서다.
  const over = [...unsorted].sort(
    (left, right) => right.size * Math.max(reach.get(right.rel), 1) - left.size * Math.max(reach.get(left.rel), 1),
  );

  // `exclude`는 사람이 적은 것이라 다시 쓸 때 그대로 들고 간다 — 안 그러면 등재를 갱신할 때마다
  // 산출물 폴더가 검사 대상으로 되살아난다. 다른 레포의 항목도 건드리지 않는다.
  const entry = {};
  if (config.exclude.length) entry.exclude = config.exclude;
  if (config.roots.length) entry.roots = config.roots;
  entry.files = {};
  for (const f of over) entry.files[f.rel] = f.size;
  whole.repos[repo] = entry;

  saveWhole(whole);

  console.log(`${CONFIG_FILE}의 "${repo}"에 ${over.length}건 등재했다 (크기 × 닿는 곳 순):`);
  for (const f of over) console.log(`  ${String(f.size).padStart(6)}B x ${reach.get(f.rel)}곳  ${f.rel}`);
}

// 선 아래로 내려온 등재분을 걷는다. 커밋마다 도는 검사가 말없이 고치면 사용자가 낸 적 없는 diff가
// backlog에 쌓이므로(그 레포는 커밋마다 자동 push한다), 자동이 아니라 사람이 부르는 명령으로 둔다.
function settleBaseline() {
  const opened = openForWrite();
  if (!opened) return;
  const { repo, whole, config } = opened;
  if (!config.files) {
    console.log(`${CONFIG_FILE}에 "${repo}"의 등재가 없다 — 걷을 것이 없다.`);
    return;
  }

  const { files, limitFor } = measure(config);
  const settled = settledOf(config.files, files, limitFor);
  if (!settled.length) {
    console.log(`"${repo}"의 등재분 중 선 아래로 내려온 것이 없다 — 그대로 둔다.`);
    return;
  }

  console.log(`${CONFIG_FILE}의 "${repo}"에서 ${settled.length}건을 걷었다:`);
  for (const rel of settled) {
    const f = files.find((file) => file.rel === rel);
    const now = f ? `${f.size}B (선 ${limitFor(rel)}B)` : "검사 대상에 없음 (삭제·이름 변경·제외·아무 규칙 파일도 안 가리킴)";
    console.log(`  ${rel} — 등재 ${config.files[rel]}B → ${now}`);
    delete whole.repos[repo].files[rel];
  }

  saveWhole(whole);
}

// 파일 하나를 지목해 크기·닿는 곳·선을 묻는다. 커밋 경고와 `--write-baseline`은 선을 넘은 파일만
// 내므로, 손대기 전에 무게를 재려는 세션은 이것이 없으면 같은 계산을 grep으로 다시 하게 된다.
// 그 파일이 있는 레포에서 잰다 — 부른 폴더가 다른 레포여도 경로만 맞으면 된다.
function reportFile(target) {
  if (!target) {
    console.error("--report 뒤에 md 또는 폴더 경로가 없다\n사용법: ai-contexts 레포 scripts/hooks/check-md-size.md");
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
  const repo = repoName();
  if (!repo) {
    console.error(`git 레포 안의 파일이 아니다: ${abs}`);
    process.exitCode = 1;
    return;
  }
  const top = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
  const rel = path.relative(top, abs).replace(/\\/g, "/");

  // 설정이 없어도 재는 데는 지장이 없다 — 제외 목록만 비는 것이라 그 사실을 함께 낸다.
  const config = readConfig(repo);
  const exclude = config?.exclude ?? [];
  const roots = config?.roots ?? [];
  const outOfScope = `${rel} — 검사 대상 밖이다 (CLAUDE.md·local/·deploy/·plugins/·설정의 roots 하위 md와 그 md들이 가리키는 md만 재고, 설정의 exclude는 뺀다).`;
  if (!isCandidate(rel, exclude)) {
    console.log(outOfScope);
    return;
  }

  const { files, unreached, parents, ancestors, limitFor } = measure({ exclude, roots });
  const f = files.find((file) => file.rel === rel);
  if (unreached.has(rel)) {
    console.log(outOfScope);
    return;
  }
  if (!f) {
    console.log(
      `${rel} — 잴 내용에 없다. git 인덱스에 안 올라갔으면 git add 뒤에 다시 부른다. ` +
        "이 브랜치가 안 건드린 파일이면 기본 브랜치에서 지워진 것이다.",
    );
    return;
  }

  const direct = parents.get(rel);
  const openers = [...ancestors.get(rel)].sort();
  // 크기는 작업 트리에서 잰다. 리뷰 회차는 스테이징 전에 부르는 일이 많아, 인덱스로 재면 고친 만큼이
  // 안 잡혀 고치기 전후가 같은 숫자로 나왔다. 닿는 곳은 커밋 검사와 같은 계산(인덱스·기본 브랜치 끝)을 쓴다.
  const size = fs.statSync(abs).size;
  console.log(`${rel} (레포 "${repo}", 크기는 작업 트리, 닿는 곳은 이 브랜치가 고친 파일은 git 인덱스·안 건드린 파일은 기본 브랜치 끝 기준)`);
  console.log(`  크기     ${size}B${size === f.size ? "" : ` (커밋 검사가 재는 내용은 ${f.size}B — 스테이징 안 한 수정이 있거나, 기본 브랜치에서 바뀐 파일이다)`}`);
  const why = path.basename(rel) === "SKILL.md" ? "SKILL.md 선" : `닿는 곳 ${FANOUT} 이상이면 ${BUSY_LIMIT}B, 아니면 ${LONE_LIMIT}B`;
  console.log(`  선       ${limitFor(rel)}B (${why})`);
  console.log(`  닿는 곳  ${openers.length}`);
  for (const o of openers) console.log(`    ${direct.has(o) ? "직접  " : "거쳐서"} ${o}`);
  const auto = autoLoadNote(top, rel);
  if (auto) console.log(`  자동 로드 ${auto}`);
  if (!config) console.log(`  (설정 ${CONFIG_FILE}을 못 읽어 exclude 없이 셌다)`);
}

// 폴더를 받으면 그 아래 md를 하나씩 잰다. 파일만 받던 때는 폴더째 리뷰하는 회차에서 「검사 대상 밖」
// 한 줄로 끝나 크기 검사가 통째로 빠졌다. 경로는 절대로 넘긴다 — reportFile이 chdir한다.
function reportTarget(target) {
  for (const file of mdFilesUnder(target)) reportFile(file);
  if (process.exitCode) return;
  console.log(
    "한계: 이 레포 안의 잴 대상 md가 링크나 .md 경로로 가리키는 것만 센다. " +
      "다른 레포의 스킬·문서가 여는 것, 훅 주입, 확장자 없이 이름으로만 부르는 참조는 안 잡힌다 — " +
      "그런 진입점은 따로 찾아 더한다.",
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

// CLAUDE.md는 아무도 링크하지 않아도 Claude Code가 스스로 싣는다 — 루트 것은 세션 시작부터, 하위 폴더 것은
// 그 폴더 파일을 Read하는 순간. 리뷰어가 「명시적으로 열 때만 읽힌다」고 가정하면 크기가 선 아래라는 이유로
// 거의 모든 세션에 실리는 덩어리를 그냥 둔다(실측: backlog projects/CLAUDE.md 14.7KB가 항목 하나만 열어도 실렸다).
function autoLoadNote(top, rel) {
  if (path.basename(rel) !== "CLAUDE.md") return "";
  const dir = path.posix.dirname(rel);
  if (dir === ".") return "레포 루트 CLAUDE.md — 이 레포에서 여는 모든 세션에 처음부터 통째로 실린다";
  const count = execFileSync("git", ["-C", top, "ls-files", "--", dir], { encoding: "utf8" }).split("\n").filter(Boolean).length;
  return `하위 폴더 CLAUDE.md — \`${dir}/\` 아래 파일(${count}개) 중 하나라도 Read하면 통째로 실린다`;
}

// --- 세션 적재 재료 --------------------------------------------------------
//
// 파일 크기만으로는 그 문서를 따르는 세션이 무엇을 언제까지 짊어지는지 안 보인다
// ([머무는 시간이 비용이다](../../plugins/ac/contexts/prompt-standards/file-layout.md#한-세션-안에서도-머무는-시간이-비용이다)). 아래 둘은 그 표를 채울 재료만 낸다 —
// 어느 절이 어느 시점에 쓰이는지, 링크가 읽으라는 지시인지 참고인지는 사람이 가른다.
// 링크를 기계로 따라가면 안 읽히는 참고 링크까지 세고, 산문으로만 부르는 두 단계 적재는 놓친다.
// 둘 다 디스크의 파일을 읽는다 — 옛 커밋을 풀어놓은 폴더에도 돌리려는 것이다.

function readTarget(target, usage) {
  if (!target) {
    console.error(`${usage} 뒤에 md 경로가 없다\n사용법: ai-contexts 레포 scripts/hooks/check-md-size.md`);
    process.exitCode = 1;
    return null;
  }
  const abs = path.resolve(target);
  if (!fs.existsSync(abs)) {
    console.error(`파일이 없다: ${abs}`);
    process.exitCode = 1;
    return null;
  }
  return { abs, lines: fs.readFileSync(abs, "utf8").split("\n") };
}

// 닫는 `#` 줄은 앞에 공백이 있어야 닫는 표시다 — `## C#`의 `#`은 제목의 일부다.
const HEADING_RE = /^(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/;
// 마지막 조각은 개행 뒤의 빈 꼬리라 개행을 더하지 않는다. 더하면 파일 크기보다 1바이트 커진다.
const lineBytes = (lines, index) => Buffer.byteLength(index < lines.length - 1 ? lines[index] + "\n" : lines[index], "utf8");

// 줄마다 코드 펜스·frontmatter 안인지 낸다. 그 안의 `#`은 헤딩이 아니다.
// 펜스는 같은 기호가 여는 것보다 짧지 않게 와야 닫힌다 — 4백틱 안의 3백틱 예시가 펜스를 닫지 않게.
function fencedOf(lines) {
  const inside = new Array(lines.length).fill(false);
  let i = 0;
  if (lines[0]?.trim() === "---") {
    const end = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
    if (end !== -1) for (; i <= end; i++) inside[i] = true;
  }
  let open = null; // { ch, len }
  for (; i < lines.length; i++) {
    const m = /^\s*(`{3,}|~{3,})/.exec(lines[i]);
    if (open) {
      inside[i] = true;
      if (m && m[1][0] === open.ch && m[1].length >= open.len && lines[i].trim() === m[1]) open = null;
    } else if (m) {
      inside[i] = true;
      open = { ch: m[1][0], len: m[1].length };
    }
  }
  return inside;
}

function headingsOf(lines, fenced) {
  return lines.map((line, index) => {
    if (fenced[index]) return null;
    const m = HEADING_RE.exec(line);
    return m ? { level: m[1].length, title: m[2] } : null;
  });
}

// 절마다 제 몫(다음 헤딩 직전까지)과 하위 절 포함 크기를 낸다. 메인이 본문을 통째로 들지 않고
// 이 목차만으로 「절 × 여는 주체 × 시점 × 체류」 표의 행을 세우게 하려는 것이다.
function sectionsReport(t) {
  const heads = headingsOf(t.lines, fencedOf(t.lines));
  const sections = [{ line: 0, level: 0, title: "(첫 헤딩 앞)", own: 0 }];
  t.lines.forEach((line, index) => {
    if (heads[index]) sections.push({ line: index + 1, level: heads[index].level, title: heads[index].title, own: 0 });
    sections[sections.length - 1].own += lineBytes(t.lines, index);
  });
  const total = sections.reduce((sum, section) => sum + section.own, 0);
  console.log(`${t.abs} — ${total}B, 절 ${sections.length - 1}개 (제 몫 = 다음 헤딩 직전까지, 하위 포함 = 같은 급 이상 헤딩 직전까지)`);
  sections.forEach((section, index) => {
    if (index === 0 && section.own === 0) return;
    let sub = section.own;
    for (let j = index + 1; j < sections.length && sections[j].level > section.level && section.level > 0; j++) sub += sections[j].own;
    const indent = "  ".repeat(Math.max(section.level - 1, 0));
    const where = section.line ? `L${section.line}` : "L1";
    console.log(`  ${where.padEnd(6)} ${String(section.own).padStart(6)}B  하위 포함 ${String(sub).padStart(6)}B  ${indent}${section.title}`);
  });
}

// 여는 지시로 보이는 낱말. 붙으면 「지시?」로 표시할 뿐 판정은 사람 몫이다 — 「참고」는 일부러 뺐다.
const DIRECTIVE_RE = /연다|열고|열어|열기|\bRead\b|읽는다|읽고|읽어|읽힌|로드|실행|적용|호출|부른다|불러/;
// `/스킬명` 호출. 뒤에 `/`가 이어지면 URL·경로 조각이라 뺀다.
const SKILL_RE = /(?:^|[\s`'"(])\/([a-z][a-z0-9-]*)(?=[`'")\s,.:]|$)/g;
const SKILL_DIRS = [".claude/skills", "deploy/skills", "plugins/ac/skills"];

// AC 전역 스킬은 Claude Code plugin `ac`(directory marketplace)로 설치돼 `~/.claude/skills`에 없다.
// 등록 정보(known_marketplaces.json)가 가리키는 AC 원본 폴더를 돌려준다. 없으면 null.
function acMarketplaceRoot(home) {
  try {
    const configDir = process.env.CLAUDE_CONFIG_DIR ?? path.join(home, ".claude");
    const file = path.join(configDir, "plugins", "known_marketplaces.json");
    return JSON.parse(fs.readFileSync(file, "utf8")).ac?.installLocation ?? null;
  } catch {
    return null;
  }
}

// 레포 루트. `.git`이 없는 폴더(옛 커밋을 풀어놓은 곳)는 스킬·문서 폴더(`local/`·`deploy/`)가
// 있는 가장 가까운 위 폴더를 루트로 친다(`.claude/`는 홈 폴더에도 있어 뺀다). 못 찾으면 null이고, 그때는 대상 파일의 폴더 밖으로 안 나간다 —
// 드라이브 끝까지 올라가면 트리 밖의 같은 이름 파일이 옛 트리의 것처럼 크기를 달고 나온다.
function repoRootOf(dir) {
  for (let d = dir; ; d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, ".git"))) return d;
    if (path.dirname(d) === d) break;
  }
  for (let d = dir; ; d = path.dirname(d)) {
    // 이름을 글자 그대로 대조한다 — Windows의 existsSync는 대소문자를 안 가려 `AppData/Local`도 잡는다.
    if (entriesOf(d).some((name) => name === "local" || name === "deploy")) return d;
    if (path.dirname(d) === d) return null;
  }
}

function entriesOf(dir) {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

function sizeOf(abs) {
  try {
    const stat = fs.statSync(abs);
    return stat.isFile() ? stat.size : null;
  } catch {
    return null;
  }
}

// 이 md가 여는 문서 후보를 줄마다 낸다. 스킬은 같은 레포의 스킬 폴더를 먼저, 없으면 설치본을 본다 —
// 설치본은 지금 크기라 옛 트리를 잴 때는 「설치본」 표시를 보고 가른다.
// 못 푼 스킬 이름은 안 낸다 — `/compact` 같은 내장 명령과 경로 조각이 대부분이라 잡음만 된다.
function traceReport(t) {
  const dir = path.dirname(t.abs);
  const root = repoRootOf(dir);
  const home = process.env.HOME || process.env.USERPROFILE || "";

  // 레포 루트 기준으로 적힌 경로(`recruit/…`·`meta/conventions/…`)도 있어 루트까지 거슬러 본다.
  const bases = [];
  for (let d = dir; ; d = path.dirname(d)) {
    bases.push(d);
    if (!root || d === root || path.dirname(d) === d) break;
  }
  const resolveMd = (ref) => {
    const clean = ref.split("#")[0].trim();
    if (/^[a-z]+:\/\//i.test(clean)) return null; // URL은 세션이 여는 문서가 아니다
    for (const base of bases) {
      const abs = path.resolve(base, clean);
      const size = sizeOf(abs);
      if (size !== null) return { shown: path.relative(dir, abs).replace(/\\/g, "/"), size };
    }
    return { shown: clean, size: null };
  };
  const resolveSkill = (name) => {
    const acRoot = acMarketplaceRoot(home);
    const cands = [
      ...(root ? SKILL_DIRS.map((skillDir) => [path.join(root, skillDir), ""]) : []),
      ...(acRoot ? [[path.join(acRoot, "plugins", "ac", "skills"), " (plugin ac)"]] : []),
      [path.join(home, ".claude", "skills"), " (설치본)"],
    ];
    for (const [base, note] of cands) {
      const abs = path.join(base, name, "SKILL.md");
      const size = sizeOf(abs);
      if (size !== null) return { shown: `/${name} → ${abs.replace(/\\/g, "/")}${note}`, size };
    }
    return null;
  };

  const fenced = fencedOf(t.lines);
  const heads = headingsOf(t.lines, fenced);
  let section = "(첫 헤딩 앞)";
  const rows = [];
  t.lines.forEach((line, index) => {
    if (heads[index]) section = heads[index].title;
    const seen = new Set();
    // 코드 블록 안의 경로도 명령으로 여는 것일 수 있어 빼지 않고 표시만 단다.
    const kind = (label) => (fenced[index] ? `${label}(코드 블록)` : label);
    const add = (label, hit) => {
      if (!hit || seen.has(hit.shown)) return;
      seen.add(hit.shown);
      rows.push({ line: index + 1, section, kind: kind(label), directive: DIRECTIVE_RE.test(line), ...hit });
    };
    for (const [re, kind] of [[LINK_RE, "링크"], [PATH_RE, "경로"]]) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(line))) add(kind, resolveMd(m[1]));
    }
    SKILL_RE.lastIndex = 0;
    let m;
    while ((m = SKILL_RE.exec(line))) add("스킬", resolveSkill(m[1]));
  });

  const fmt = (size) => (size === null ? "해석 못 함" : `${size}B`);
  console.log(`${t.abs} — 여는 문서 후보 ${rows.length}건 (「지시?」 = 그 줄에 읽기·실행 낱말이 있다. 참고 링크인지는 사람이 가른다)`);
  if (!root) console.log("  (레포 루트를 못 찾아 대상 파일의 폴더 기준으로만 풀었다)");
  for (const r of rows) {
    console.log(`  L${String(r.line).padEnd(5)} ${r.kind} ${r.directive ? "지시?" : "     "} [${r.section}] ${r.shown} — ${fmt(r.size)}`);
  }
  // 같은 문서가 여러 절에서 불리면 그 문서가 실리는 시점은 처음 부르는 절이다.
  const byTarget = new Map();
  for (const r of rows) {
    if (!byTarget.has(r.shown)) byTarget.set(r.shown, { ...r, count: 0, directives: 0 });
    const e = byTarget.get(r.shown);
    e.count += 1;
    if (r.directive) e.directives += 1;
  }
  console.log("대상별 (처음 나오는 줄 순):");
  for (const e of byTarget.values()) {
    console.log(`  ${fmt(e.size).padStart(10)}  ${e.count}회(지시? ${e.directives})  처음 L${e.line} [${e.section}]  ${e.shown}`);
  }
  console.log(
    "한계: 확장자 없이 이름으로만 부르는 문서, 열린 문서가 다시 여는 문서는 안 나온다 — 지시로 여는 문서에 --trace를 다시 돌려 따라간다.",
  );
}

// 플래그 뒤 인자가 다른 플래그면 값이 생략된 것이다 — `--sections --trace x.md`처럼 한 파일에
// 여럿을 붙여 쓰면 첫 번째 플래그 아닌 인자를 함께 쓴다. 플래그가 없으면 undefined.
function argOf(flag) {
  const at = process.argv.indexOf(flag);
  if (at === -1) return undefined;
  const next = process.argv[at + 1];
  if (next !== undefined && !next.startsWith("--")) return next;
  return process.argv.slice(2).find((arg) => !arg.startsWith("--")) ?? null;
}

// 지목한 대상이 ai-contexts 체크아웃(워크트리 포함) 안이면 그 체크아웃의 같은 스크립트로 넘겨 돌린다.
// `~/.ai-contexts/`는 기본 브랜치에서 복사한 사본이라, 브랜치에서 고친 선·낱말로 재려면 부르는 쪽이
// 경로를 손으로 바꿔야 했고, 빠뜨리면 사본 기준으로 돌아도 출력에 티가 안 났다.
// 커밋 훅(대상 없이 부름)은 넘기지 않는다 — 브랜치에서 깨진 스크립트가 전역 훅으로 돌면 안 된다.
// 체크아웃 판정은 prompt-review `build-review-request.mjs`와 같다(레포 루트에 prompt-review SKILL.md).
// check-wording.mjs에 같은 함수가 있다(meta/coupling.json 짝꿍) — 이 파일은 홀로 복사돼 돌아 import하지 않는다.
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
  const real = (file) => fs.realpathSync(file).toLowerCase();
  if (!fs.existsSync(own) || real(own) === real(self)) return;
  const result = spawnSync(process.execPath, [own, ...process.argv.slice(2)], {
    stdio: "inherit",
    env: { ...process.env, AC_HOOK_DELEGATED: "1" },
  });
  if (result.error) console.error(`체크아웃의 ${own}를 실행하지 못했다: ${result.error.message}`);
  process.exit(result.status ?? 1);
}

try {
  const sections = argOf("--sections");
  const trace = argOf("--trace");
  const report = argOf("--report");
  delegateToCheckout(report ?? sections ?? trace);
  if (sections !== undefined || trace !== undefined) {
    // 파일을 먼저 읽는다 — `--report`가 잰 파일의 폴더로 chdir해 뒤의 상대경로가 어긋난다.
    const s = sections !== undefined ? readTarget(sections, "--sections") : null;
    const t = trace !== undefined ? readTarget(trace, "--trace") : null;
    if (report !== undefined) reportTarget(report);
    if (s) sectionsReport(s);
    if (t) traceReport(t);
  } else if (report !== undefined) reportTarget(report);
  else if (process.argv.includes("--write-baseline")) writeBaseline();
  else if (process.argv.includes("--settle")) settleBaseline();
  else main();
} catch (error) {
  console.error(`[문서 크기 훅 내부 오류, 건너뜀] ${error.message}`);
}
// 문서가 큰 것이 사람의 커밋을 막을 일은 아니다 — 검사(main)는 exitCode를 안 세우므로 늘 0이다.
// 사람이 부른 `--write-baseline`·`--settle`이 설정을 못 열었을 때, `--report`·`--sections`·`--trace`가 잴 파일을 못 찾았을 때만
// 그 실패가 그대로 나간다.
process.exit(process.exitCode ?? 0);
