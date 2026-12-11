#!/usr/bin/env node
// 사용법: collect-commits.md (같은 폴더)
//
// 기간·작성자·브랜치 조건을 AI가 매번 git 명령으로 옮기면, 하나를 빠뜨려도 리포트만 봐서는 알 수 없다.
//
// - 레포 경로는 전역 규칙의 「프로젝트 약어」 절을 읽어 얻는다. 여기 사본을 두면 약어가 바뀌어도 안 따라간다.
// - 다른 사람의 커밋이 섞이는 레포가 있어 작성자로 거르고, 기본 브랜치에 아직 안 들어간 커밋도 사용자가 한 일이라
//   로컬 브랜치를 모두 본다.
// - 기간은 author date로 가른다. `git log --since`는 committer date를 봐서, rebase만 다시 해도 예전 커밋이
//   오늘 한 일로 잡힌다. committer date는 author date보다 앞서지 않으므로 --since는 후보를 줄이는 데만 사용한다.
// - rebase하고 안 지운 브랜치에는 같은 커밋이 다른 해시로 남는다. 작성 시각과 제목이 같으면 하나로 센다.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TARGETS = ['AC', 'DP', 'KA', 'MP', 'DC', 'PP', 'CW', 'TD', 'backlog'];
const SKILL_FOLDER = /^((?:plugins\/ac|\.claude)\/skills\/[^/]+)\//;
const TOOL_PATHS = [
  SKILL_FOLDER,
  /^deploy\/rules\//,
  /^plugins\/ac\/contexts\//,
  /^(?:plugins\/ac\/hooks|\.claude\/hooks|scripts\/hooks|\.githooks)\//,
];

const here = path.dirname(fileURLToPath(import.meta.url));
const USAGE = path.join(here, 'collect-commits.md');
const RULES = path.resolve(here, '../../../../../deploy/rules/global.md');

/** @returns {never} */
function fail(reason) {
  console.error(`${reason}\n사용법: ${USAGE}`);
  process.exit(1);
}

const pad = (value) => String(value).padStart(2, '0');
const dayText = (date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
const timeText = (date) => `${pad(date.getHours())}:${pad(date.getMinutes())}`;
const addDays = (date, days) => new Date(date.getFullYear(), date.getMonth(), date.getDate() + days);

function parseDay(text) {
  const [year, month, day] = text.split('-').map(Number);
  const date = new Date(year, month - 1, day);
  if (dayText(date) !== text) fail(`없는 날짜다: ${text}`);
  return date;
}

/** 시작 시각과 끝일(포함)의 0시. 시작 시각은 daily에 시각을 줬을 때만 0시가 아니다. */
function parsePeriod(text) {
  const today = addDays(new Date(), 0);
  if (text === '') {
    const start = addDays(today, -((today.getDay() + 1) % 7));
    return [start, addDays(start, 6)];
  }
  const daily = text.match(/^(?:daily|오늘)(?:\s+(\d{1,2}):(\d{2}))?$/);
  if (daily) {
    const [hour, minute] = [Number(daily[1] ?? 0), Number(daily[2] ?? 0)];
    if (hour > 23 || minute > 59) fail(`시각이 범위를 벗어났다: ${text}`);
    return [new Date(today.getFullYear(), today.getMonth(), today.getDate(), hour, minute), today];
  }
  const weeks = text.match(/^(\d+)\s*(?:주|weeks?)$/);
  if (weeks) return [addDays(today, -7 * Number(weeks[1])), today];
  const days = text.match(/^(\d{4}-\d{2}-\d{2})(?:\s*~\s*(\d{4}-\d{2}-\d{2}))?$/);
  if (!days) fail(`기간을 읽지 못했다: ${text}`);
  const start = parseDay(days[1]);
  const end = parseDay(days[2] ?? days[1]);
  if (start > end) fail(`시작일이 끝일보다 늦다: ${text}`);
  return [start, end];
}

const expandHome = (target) => target.replace(/^~/, os.homedir());

function repoPaths() {
  if (!fs.existsSync(RULES)) fail(`레포 약어를 읽을 파일이 없다: ${RULES}`);
  const section = fs.readFileSync(RULES, 'utf8').split(/^### 프로젝트 약어\s*$/m)[1]?.split(/^#{1,3} /m)[0] ?? '';
  const base = section.match(/기본 경로: `([^`]+)`/)?.[1];
  if (!base) fail(`「프로젝트 약어」 절에서 기본 경로를 찾지 못했다: ${RULES}`);
  const found = new Map([['backlog', path.join(expandHome(base), 'backlog')]]);
  for (const [, alias, folder, rest] of section.matchAll(/^\s*- ([A-Z]+) = (\S+)(.*)$/gm)) {
    const explicit = rest.match(/`(~[^`]+)`/)?.[1];
    found.set(alias, path.normalize(expandHome(explicit ?? `${base}/${folder}`)));
  }
  const missing = TARGETS.filter((name) => !found.has(name));
  if (missing.length) fail(`「프로젝트 약어」 절에 없는 대상 레포다: ${missing.join(', ')} (${RULES})`);
  return found;
}

function git(repo, gitArgs) {
  return execFileSync('git', ['-C', repo, '-c', 'core.quotepath=false', ...gitArgs], {
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function collect(repo, start, endExclusive) {
  const email = git(repo, ['config', '--default', '', '--get', 'user.email']).trim().toLowerCase();
  if (!email) throw new Error('git user.email이 비어 있음');
  const out = git(repo, [
    'log', '--branches', '--no-merges', '-M', '--name-status',
    `--since=${dayText(start)}T00:00:00`,
    '--format=%x1e%h%x1f%ae%x1f%at%x1f%s%x1f',
  ]);
  const seen = new Set();
  const commits = [];
  for (const record of out.split('\x1e').slice(1)) {
    const [hash, author, seconds, subject, files] = record.split('\x1f');
    const at = new Date(Number(seconds) * 1000);
    if (author.toLowerCase() !== email || at < start || at >= endExclusive) continue;
    const key = `${seconds} ${subject}`;
    if (seen.has(key)) continue;
    seen.add(key);
    commits.push({ hash, at, subject, files: files.trim().split('\n').filter(Boolean) });
  }
  return commits.sort((earlier, later) => earlier.at.getTime() - later.at.getTime());
}

/** @typedef {{ kind: 'ADDED' | 'CHANGED' | 'RENAMED' | 'REMOVED', from?: string }} ToolChange */
const KIND_TEXT = { ADDED: '신규', CHANGED: '개선', RENAMED: '이름 변경', REMOVED: '삭제' };

/** 오래된 커밋부터 훑어, 기간이 끝난 시점에 각 도구가 어떤 변경으로 남는지 정한다. */
function toolChanges(commits) {
  const isTool = (file) => TOOL_PATHS.some((pattern) => pattern.test(file));
  /** @type {Map<string, ToolChange>} */
  const state = new Map();
  const add = (file) => state.set(file, { kind: state.get(file)?.kind === 'REMOVED' ? 'CHANGED' : 'ADDED' });
  const remove = (file) => {
    const before = state.get(file);
    state.delete(file);
    if (before?.kind !== 'ADDED') state.set(before?.from ?? file, { kind: 'REMOVED' });
  };
  for (const commit of commits) {
    for (const line of commit.files) {
      const [status, from, to] = line.split('\t');
      if (status.startsWith('R')) {
        const before = state.get(from);
        if (!isTool(to)) {
          if (isTool(from)) remove(from);
        } else if (!isTool(from) || before?.kind === 'ADDED') {
          state.delete(from);
          add(to);
        } else {
          state.delete(from);
          const origin = before?.from ?? from;
          state.set(to, origin === to ? { kind: 'CHANGED' } : { kind: 'RENAMED', from: origin });
        }
        continue;
      }
      const file = to ?? from;
      if (!isTool(file)) continue;
      if (status === 'D') remove(file);
      else if (status === 'A' || status.startsWith('C')) add(file);
      else if (!state.has(file)) state.set(file, { kind: 'CHANGED' });
    }
  }
  return groupSkills(state);
}

/**
 * 스킬은 폴더 하나를 한 줄로 묶는다. 스킬이 생기고 없어진 것은 SKILL.md가 정하고, 나머지 파일의 변경은 개선이다.
 * @param {Map<string, ToolChange>} state
 */
function groupSkills(state) {
  const folderOf = (file) => file.match(SKILL_FOLDER)?.[1];
  const tools = new Map();
  for (const [file, change] of state) {
    const folder = folderOf(file);
    if (!folder) tools.set(file, change);
    else if (file === `${folder}/SKILL.md`) {
      const from = change.from && folderOf(change.from);
      tools.set(folder, change.kind === 'RENAMED' && !from ? { kind: 'ADDED' } : { kind: change.kind, from });
    } else if (!tools.has(folder)) tools.set(folder, { kind: 'CHANGED' });
  }
  return [...tools].map(([file, change]) => ({ file, ...change }));
}

const [start, end] = parsePeriod(process.argv.slice(2).join(' ').trim());
const paths = repoPaths();
const skipped = [];
const collected = [];
for (const name of TARGETS) {
  const repo = paths.get(name);
  if (!fs.existsSync(path.join(repo, '.git'))) {
    skipped.push(`${name} (${repo}: 경로나 .git 없음)`);
    continue;
  }
  try {
    collected.push({ name, commits: collect(repo, start, addDays(end, 1)) });
  } catch (error) {
    skipped.push(`${name} (${repo}: ${String(error.stderr || error.message).trim()})`);
  }
}
if (!collected.length) fail(`커밋을 읽은 레포가 하나도 없다: ${skipped.join(', ')}`);

const oneDay = dayText(start) === dayText(end);
const startTime = timeText(start) === '00:00' ? '' : ` ${timeText(start)}부터`;
const total = collected.reduce((sum, { commits }) => sum + commits.length, 0);
console.log(`기간: ${dayText(start)}${oneDay ? startTime : ` ~ ${dayText(end)}`}`);
console.log(`커밋: ${total}개 (${collected.map(({ name, commits }) => `${name} ${commits.length}`).join(', ')})`);

for (const { name, commits } of collected) {
  if (!commits.length) continue;
  console.log(`\n=== ${name}`);
  for (const { hash, at, subject } of commits) {
    console.log(`${oneDay ? '' : `${dayText(at)} `}${timeText(at)} ${hash} ${subject}`);
  }
}

console.log('\n=== 도구');
const tools = collected.flatMap(({ name, commits }) => toolChanges(commits).map((tool) => ({ name, ...tool })));
for (const { name, kind, file, from } of tools) {
  console.log(`${KIND_TEXT[kind]} · ${name} ${file}${from ? ` (이전 ${from})` : ''}`);
}
if (!tools.length) console.log('없음');

if (skipped.length) console.log(`\n건너뛴 레포: ${skipped.join(', ')}`);
