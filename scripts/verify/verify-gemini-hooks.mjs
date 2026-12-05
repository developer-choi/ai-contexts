#!/usr/bin/env node
// plugins/ac/hooks/hooks.json의 모든 훅이 Gemini 투영 또는 명시적 제외 목록에 분류되었는지와
// Gemini 전역 배포(훅·MCP·규칙)의 멱등성·안전 제거를 검증한다.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { spawnSync } from 'node:child_process';

import {
  agyHookAdapterPath,
  buildGeminiHooksObject,
  collectGeminiHookCommandPaths,
  deployGeminiTarget,
  findUnclassifiedGeminiHooks,
  uninstallGeminiTarget,
  verifyGeminiTarget,
} from '../lib/gemini-deploy.mjs';
import { readJson, removePath, repoDir } from '../lib/deploy-lib.mjs';

const quiet = () => {};

// 무시되는 폴더에 둔 파일은 그 기기에만 있어서, 다른 기기에서 배포한 훅이 없는 파일을 호출한다.
function isTracked(file) {
  const rel = path.relative(repoDir, file);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return false;
  return spawnSync('git', ['-C', repoDir, 'ls-files', '--error-unmatch', '--', rel], { stdio: 'ignore' }).status === 0;
}

// AC 로컬 .agents/hooks.json의 command가 호출하는 .mjs. agy는 로컬 훅을 .agents/를 cwd로 실행한다.
function localAgyHookPaths() {
  const agentsDir = path.join(repoDir, '.agents');
  const paths = new Set();
  for (const group of Object.values(readJson(path.join(agentsDir, 'hooks.json')))) {
    for (const entries of Object.values(group)) {
      for (const entry of entries) {
        for (const h of entry.hooks ?? []) {
          for (const token of (h.command ?? '').split(/\s+/)) {
            if (token.endsWith('.mjs')) paths.add(path.resolve(agentsDir, token));
          }
        }
      }
    }
  }
  return [...paths];
}

function main() {
  const failures = [];
  const check = (cond, msg) => {
    if (cond) console.log(`  PASS  ${msg}`);
    else {
      console.error(`  FAIL  ${msg}`);
      failures.push(msg);
    }
  };

  console.log('Gemini 전역 훅 분류 및 배포 계약 검증 중...');

  const unclassified = findUnclassifiedGeminiHooks();
  check(
    unclassified.length === 0,
    `plugins/ac/hooks/hooks.json의 모든 훅이 Gemini 매핑 또는 제외 목록에 분류됨 (미분류: ${unclassified.join(', ') || '없음'})`,
  );

  const projected = buildGeminiHooksObject();
  const preCount = (projected['ac-global-shell-policy']?.PreToolUse ?? [])
    .reduce((sum, g) => sum + g.hooks.length, 0);
  const postCount = (projected['ac-global-shell-policy']?.PostToolUse ?? [])
    .reduce((sum, g) => sum + g.hooks.length, 0);
  check(preCount > 0 && postCount > 0, `Gemini 전역 훅 투영 수 확인 (PreToolUse ${preCount}개, PostToolUse ${postCount}개)`);

  const globalPaths = collectGeminiHookCommandPaths(buildGeminiHooksObject(repoDir));
  check(globalPaths.includes(agyHookAdapterPath(repoDir).split(path.sep).join('/')), '전역 훅 command가 plugins/ac/hooks/agy의 어댑터를 호출함');
  const untrackedGlobal = globalPaths.filter((p) => !isTracked(path.resolve(p)));
  check(untrackedGlobal.length === 0, `전역 agy 훅이 호출하는 파일이 모두 git 추적 중 (미추적: ${untrackedGlobal.join(', ') || '없음'})`);

  const localPaths = localAgyHookPaths();
  const untrackedLocal = localPaths.filter((p) => !isTracked(p));
  check(localPaths.length > 0 && untrackedLocal.length === 0,
    `.agents/hooks.json이 호출하는 파일이 모두 git 추적 중 (${localPaths.length}개, 미추적: ${untrackedLocal.join(', ') || '없음'})`);
  check(isTracked(path.join(repoDir, '.agents', 'hooks.json')), '.agents/hooks.json이 git 추적 중');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-gemini-deploy-'));
  try {
    const configDir = path.join(tmpRoot, 'config');
    const cliDir = path.join(tmpRoot, 'antigravity-cli');
    fs.mkdirSync(configDir, { recursive: true });
    fs.mkdirSync(cliDir, { recursive: true });

    // 사용자 기존 설정이 보존되는지 확인하기 위해 시드 파일 작성
    fs.writeFileSync(path.join(configDir, 'hooks.json'), JSON.stringify({ 'user-custom-hook': { PreToolUse: [] } }, null, 2));
    fs.writeFileSync(path.join(configDir, 'mcp_config.json'), JSON.stringify({ mcpServers: { 'user-mcp': { command: 'echo' } } }, null, 2));
    fs.writeFileSync(path.join(cliDir, 'settings.json'), JSON.stringify({ colorScheme: 'light', model: 'Gemini 4 Neon (Medium)' }, null, 2));

    // 실배포는 메인 체크아웃 경로를 쓰지만, 계약 검증은 지금 체크아웃의 파일로 한다(워크트리에서 돌려도 맞게).
    const first = deployGeminiTarget(configDir, quiet, repoDir);
    check(first === 4, `첫 배포 시 4개 파일 기록 (hooks.json, mcp_config.json, GEMINI.md, settings.json) (실제: ${first})`);

    const second = deployGeminiTarget(configDir, quiet, repoDir);
    check(second === 0, `재실행 시 변경 없음 (실제: ${second})`);

    const verifyFailures = verifyGeminiTarget(configDir, repoDir);
    check(verifyFailures.length === 0, `verifyGeminiTarget 통과 (${verifyFailures.join(', ') || '없음'})`);

    uninstallGeminiTarget(configDir, quiet);
    const remainingHooks = JSON.parse(fs.readFileSync(path.join(configDir, 'hooks.json'), 'utf8'));
    const remainingMcp = JSON.parse(fs.readFileSync(path.join(configDir, 'mcp_config.json'), 'utf8'));
    const remainingSettings = JSON.parse(fs.readFileSync(path.join(cliDir, 'settings.json'), 'utf8'));
    check('user-custom-hook' in remainingHooks && !('ac-global-shell-policy' in remainingHooks), 'unsync 시 사용자 hooks.json 항목 보존 및 AC 훅 제거');
    check('user-mcp' in (remainingMcp.mcpServers ?? {}) && !('chrome-devtools' in (remainingMcp.mcpServers ?? {})), 'unsync 시 사용자 MCP 보존 및 AC MCP 제거');
    check(!fs.existsSync(path.join(configDir, 'GEMINI.md')), 'unsync 시 AC GEMINI.md 제거');
    check(
      remainingSettings.colorScheme === 'light'
      && !('permissions' in remainingSettings)
      && !('agentMode' in remainingSettings)
      && !('allowNonWorkspaceAccess' in remainingSettings),
      'unsync 시 사용자 settings.json 키 보존 및 AC 설정 키 제거',
    );
  } finally {
    removePath(tmpRoot);
  }

  if (failures.length > 0) {
    process.exit(1);
  }
}

main();
