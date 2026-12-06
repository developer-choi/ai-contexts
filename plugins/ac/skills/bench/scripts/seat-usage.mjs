#!/usr/bin/env node
// 사용법: seat-usage.md (같은 폴더)
// 이 기기의 Claude Code 세션 로그에서 한 스킬의 실행 구간을 찾아, 그 안의 Claude 토큰을 자리(메인 도구·서브에이전트)별로 나눈다.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isUserTurn, readEntries, textOf } from './session-log.mjs';

const DOC = path.join(import.meta.dirname, 'seat-usage.md');
const ROOT = path.join(os.homedir(), '.claude', 'projects');

function fail(message) {
  process.stderr.write(`${message}\n사용법: ${DOC}\n`);
  process.exit(1);
}

function parseArgs(argv) {
  const options = { skill: null, since: null, require: null, groups: [] };  const valueAfter = (index, name) => {
    const value = argv[index];
    if (value === undefined || value.startsWith('--')) fail(`${name} 뒤에 값이 없다`);
    return value;
  };
  const regex = (source, name) => {
    try { return new RegExp(source, 'i'); } catch { return fail(`${name}의 정규식이 틀렸다: ${source}`); }
  };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--skill') options.skill = valueAfter(++index, arg);
    else if (arg === '--since') {
      options.since = Date.parse(valueAfter(++index, arg));
      if (!Number.isFinite(options.since)) fail(`--since 날짜가 틀렸다: ${argv[index]}`);
    } else if (arg === '--require') options.require = regex(valueAfter(++index, arg), arg);
    else if (arg === '--group') {
      const spec = valueAfter(++index, arg);
      const at = spec.indexOf('=');
      if (at < 1) fail(`--group은 <라벨>=<정규식> 꼴이다: ${spec}`);
      options.groups.push({ label: spec.slice(0, at), pattern: regex(spec.slice(at + 1), arg) });
    } else fail(`모르는 인자: ${arg}`);
  }
  if (!options.skill) fail('--skill이 없다');
  return options;
}

const options = parseArgs(process.argv.slice(2));
const escaped = options.skill.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const commandPattern = new RegExp(`<command-name>/(?:[\\w-]+:)?${escaped}</command-name>`);
const skillPattern = new RegExp(`^(?:[\\w-]+:)?${escaped}$`);
const toolUses = (entry) => (entry.message?.content || []).filter((block) => block.type === 'tool_use');

function isInvocation(entry) {
  if (entry.type === 'user') return commandPattern.test(textOf(entry));
  if (entry.type !== 'assistant') return false;
  return toolUses(entry).some((block) => block.name === 'Skill' && skillPattern.test(String(block.input?.skill || '')));
}

// 한 API 호출이 부른 도구로 메인 자리를 정한다. 여러 도구를 부르면 위에 있는 쪽으로 센다.
function mainSeat(tools) {
  if (tools.length === 0) return '메인: 도구 없음(판단·출력)';
  const names = tools.map((block) => block.name);
  if (names.some((name) => ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(name))) return '메인: 파일 고치기';
  const command = tools.filter((block) => block.name === 'Bash' || block.name === 'PowerShell').map((block) => String(block.input?.command || ''))[0];
  if (command !== undefined) {
    const script = command.match(/([\w.-]+)\.(?:mjs|js|py|sh|ps1)\b/);
    if (script) return `메인: 셸 ${script[1]}`;
    return /(^|[\s;&|(])git\s/.test(command) ? '메인: 셸 git' : '메인: 셸 그 밖';
  }
  if (names.some((name) => ['Agent', 'Task', 'SendMessage', 'TeamCreate', 'ListAgents'].includes(name))) return '메인: 에이전트 띄우기·중계';
  if (names.some((name) => ['Read', 'Grep', 'Glob'].includes(name))) return '메인: 읽기·찾기';
  return `메인: 도구 ${names[0]}`;
}

function subSeat(meta, file) {
  const haystack = `${meta?.name || ''} ${meta?.agentType || ''} ${meta?.description || ''}`;
  const group = options.groups.find(({ pattern }) => pattern.test(haystack));
  if (group) return `서브: ${group.label}`;
  const name = (meta?.name || meta?.agentType || file.replace(/\.jsonl$/, '')).replace(/(-\d+)+$/, '');
  return `서브: ${name}`;
}

// Opus 단가 비율(입력 1, 캐시 쓰기 1.25, 캐시 읽기 0.1, 출력 5)로 무게를 준 토큰. 사용 한도에 가까운 값으로 본다.
const weighted = (usage) => (usage.input_tokens || 0) + 1.25 * (usage.cache_creation_input_tokens || 0)
  + 0.1 * (usage.cache_read_input_tokens || 0) + 5 * (usage.output_tokens || 0);
const raw = (usage) => (usage.input_tokens || 0) + (usage.cache_creation_input_tokens || 0)
  + (usage.cache_read_input_tokens || 0) + (usage.output_tokens || 0);

const seats = new Map();
function add(seat, usage) {
  const total = seats.get(seat) || { weighted: 0, raw: 0, calls: 0 };
  total.weighted += weighted(usage);
  total.raw += raw(usage);
  total.calls++;
  seats.set(seat, total);
}

function spansOf(entries) {
  const userTurns = entries.filter(isUserTurn).map((entry) => Date.parse(entry.timestamp));
  const spans = [];
  for (const entry of entries.filter(isInvocation)) {
    const start = Date.parse(entry.timestamp);
    if (options.since !== null && start < options.since) continue;
    if (spans.some(([from, to]) => start >= from && start < to)) continue;
    spans.push([start, userTurns.find((time) => time > start) ?? Infinity]);
  }
  if (!options.require) return spans;
  const required = entries.filter((entry) => entry.type === 'assistant'
    && toolUses(entry).some((block) => options.require.test(JSON.stringify(block.input ?? '')))).map((entry) => Date.parse(entry.timestamp));
  return spans.filter(([from, to]) => required.some((time) => time >= from && time < to));
}

const logs = fs.existsSync(ROOT) ? fs.readdirSync(ROOT).flatMap((directory) => {
  const folder = path.join(ROOT, directory);
  if (!fs.statSync(folder).isDirectory()) return [];
  return fs.readdirSync(folder).filter((file) => file.endsWith('.jsonl')).map((file) => path.join(folder, file));
}) : [];

let runs = 0;
let sessions = 0;
for (const log of logs) {
  const text = fs.readFileSync(log, 'utf8');
  if (!text.includes(options.skill)) continue;
  const entries = readEntries(log);
  const spans = spansOf(entries);
  if (spans.length === 0) continue;
  runs += spans.length;
  sessions++;
  const inSpan = (time) => spans.some(([from, to]) => time >= from && time < to);

  // 같은 API 호출이 content 블록마다 줄로 나뉘므로 message.id로 묶는다.
  const calls = new Map();
  for (const entry of entries) {
    if (entry.type !== 'assistant' || !entry.message?.usage || !inSpan(Date.parse(entry.timestamp))) continue;
    const call = calls.get(entry.message.id) || { usage: entry.message.usage, tools: [] };
    call.tools.push(...toolUses(entry));
    calls.set(entry.message.id, call);
  }
  for (const { usage, tools } of calls.values()) add(mainSeat(tools), usage);

  const subagentDir = path.join(log.replace(/\.jsonl$/, ''), 'subagents');
  if (!fs.existsSync(subagentDir)) continue;
  for (const file of fs.readdirSync(subagentDir).filter((name) => name.endsWith('.jsonl'))) {
    let meta = null;
    try { meta = JSON.parse(fs.readFileSync(path.join(subagentDir, file.replace(/\.jsonl$/, '.meta.json')), 'utf8')); } catch { /* meta 없는 옛 로그 */ }
    const seen = new Set();
    for (const entry of readEntries(path.join(subagentDir, file))) {
      if (entry.type !== 'assistant' || !entry.message?.usage || seen.has(entry.message.id)) continue;
      if (!inSpan(Date.parse(entry.timestamp))) continue;
      seen.add(entry.message.id);
      add(subSeat(meta, file), entry.message.usage);
    }
  }
}

if (runs === 0) fail(`조건에 맞는 ${options.skill} 실행 구간이 없다`);
const totalWeighted = [...seats.values()].reduce((sum, seat) => sum + seat.weighted, 0);
const totalRaw = [...seats.values()].reduce((sum, seat) => sum + seat.raw, 0);
const millions = (value) => `${(value / 1e6).toFixed(1)}M`;
const lines = [
  `세션 ${sessions}개, 실행 구간 ${runs}개, 가중 ${millions(totalWeighted)}, raw ${millions(totalRaw)}`,
  '자리\t가중\t가중%\traw\tAPI 호출',
  ...[...seats].sort((left, right) => right[1].weighted - left[1].weighted).map(([seat, total]) =>
    `${seat}\t${millions(total.weighted)}\t${(100 * total.weighted / totalWeighted).toFixed(1)}%\t${millions(total.raw)}\t${total.calls}`),
];
process.stdout.write(`${lines.join('\n')}\n`);
