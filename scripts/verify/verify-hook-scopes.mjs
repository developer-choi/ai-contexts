#!/usr/bin/env node
// 전역 훅마다 적용 범위(plugins/ac/hooks/hook-scopes.mjs)가 적혀 있는지 본다. AC pre-commit이 커밋마다 돌린다.
//
// 안 적은 훅은 회사 레포에서도 조용히 돌아, 회사 커밋이 막힌 뒤에야 드러난다.
import fs from 'node:fs';
import path from 'node:path';
import { HOOK_SCOPES } from '../../plugins/ac/hooks/hook-scopes.mjs';
import { PRECOMMIT_HOOKS } from '../environment/precommit-hooks.mjs';

const hooksDir = path.join(import.meta.dirname, '..', '..', 'plugins', 'ac', 'hooks');
const SCOPES = ['ALL', 'PERSONAL', 'MAIN', 'RECRUITMENT'];

const registry = JSON.parse(fs.readFileSync(path.join(hooksDir, 'hooks.json'), 'utf8')).hooks;
const claudeHooks = new Set(
  Object.values(registry)
    .flat()
    .flatMap((group) => group.hooks)
    .map((hook) => hook.command.match(/([^/"]+\.mjs)"?$/)?.[1])
    .filter(Boolean),
);
const gitHooks = new Set(PRECOMMIT_HOOKS.map((hook) => hook.file));
const registered = new Set([...claudeHooks, ...gitHooks]);

const problems = [];
for (const file of registered) {
  if (!Object.hasOwn(HOOK_SCOPES, file)) problems.push(`${file}: 적용 범위가 없다`);
}
for (const [file, scope] of Object.entries(HOOK_SCOPES)) {
  if (!registered.has(file)) problems.push(`${file}: 등록되지 않은 훅이다. 이름을 고치거나 줄을 지운다`);
  if (!SCOPES.includes(scope)) problems.push(`${file}: 모르는 종류 ${scope}`);
  // main/ 아래로 좁히는 코드는 git 훅의 등록 명령에만 있다.
  if (scope === 'MAIN' && claudeHooks.has(file)) problems.push(`${file}: MAIN은 git 훅에만 쓴다`);
  // 회사 레포를 거르는 곳이 readPayload라, 거치지 않는 훅은 PERSONAL이라고 적어도 회사에서 돈다.
  if (scope === 'PERSONAL' && claudeHooks.has(file) && !/\breadPayload\(\)/.test(fs.readFileSync(path.join(hooksDir, file), 'utf8'))) {
    problems.push(`${file}: PERSONAL 훅은 hook-utils.mjs의 readPayload()로 입력을 읽어야 회사 레포에서 빠진다`);
  }
}

if (problems.length > 0) {
  console.error(`[훅 적용 범위] plugins/ac/hooks/hook-scopes.mjs를 고친다:\n  ${problems.join('\n  ')}`);
  console.error(
    '종류: ALL 모든 레포(사고 방지·대화와 작업 도움) / PERSONAL 회사 레포 제외(개인 문체·문서 형식) / MAIN main/ 아래 레포만(git 훅) / RECRUITMENT 채용 레포만\n' +
      '애매하면 사용자에게 "회사 레포에서도 돌릴까요?"라고 묻는다.',
  );
  process.exit(1);
}
console.log(`훅 ${registered.size}개 모두 적용 범위 있음`);
