import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

import { HOOK_SCOPES } from '../../plugins/ac/hooks/hook-scopes.mjs';
import { COMPANY_PATH, MAIN_PATH } from '../../plugins/ac/hooks/repo-tiers.mjs';

// AC가 기기 전역에 얹는 커밋 검사 훅 목록. 원본은 AC `scripts/hooks/`에 두고
// `~/.ai-contexts/`에 그대로 복사한다 — 도구 중립적인 폴더라 Claude Code 설치 여부와 무관하게
// 살아 있어야 하는 git 훅에 맞다.
//
// 목록을 sync·unsync 어느 쪽도 아닌 제3의 파일에 두는 이유: 훅을 하나 더 얹을 때 양쪽에 같은
// 상수와 같은 모양의 함수를 각각 더하게 되고, 한쪽만 더하면 `unsync:environment`가 그 훅을
// 안 걷어 등록이 남는다. 표 하나를 양쪽이 함께 읽으면 그 어긋남이 원리적으로 안 생긴다.
//
// `alias`·`stateKey`는 이미 배포된 기기의 등록·상태 파일과 맞물려 있으므로 바꾸지 않는다 —
// 바꾸면 옛 이름으로 등록된 훅이 unsync 대상에서 빠져 영영 남는다.
//
// 훅을 추가하면 어느 레포에서 도는지를 plugins/ac/hooks/hook-scopes.mjs에 적는다.
export const PRECOMMIT_HOOKS = [
  {
    alias: 'count-hardcode',
    file: 'check-count-hardcoding.mjs',
    label: '개수 하드코딩 검사 훅',
    stateKey: 'countHardcodingHookSetByAiContexts',
  },
  {
    alias: 'wording',
    file: 'check-wording.mjs',
    label: '낱말 검사 훅',
    stateKey: 'wordingHookSetByAiContexts',
    // 훅이 바로 옆에서 읽는 데이터. 훅 파일과 함께 복사하고 함께 걷는다. 원본 목록은 sync
    // 사이에도 자주 고쳐져 사본과 달라질 수 있어, unsync는 동일성 비교 없이 `stateFiles`처럼 지운다.
    companions: ['blocked-expressions.json', 'commit-block.mjs'],
    blocking: 'ALL',
  },
  {
    alias: 'coupling-patterns',
    file: 'check-coupling-patterns.mjs',
    label: '짝꿍 등록부 검사 훅',
    stateKey: 'couplingPatternsHookSetByAiContexts',
  },
  {
    alias: 'md-size',
    file: 'check-md-size.mjs',
    label: '문서 크기 검사 훅',
    stateKey: 'mdSizeHookSetByAiContexts',
    // 훅이 돌면서 스스로 만드는 상태 파일. sync가 만드는 것이 아니라 첫 실행 때 생기므로,
    // 여기 적어 두지 않으면 unsync가 훅만 걷고 이 파일은 기기에 영영 남는다.
    stateFiles: ['md-size-seen.json'],
  },
  {
    alias: 'orphan-md',
    file: 'check-orphan-md.mjs',
    label: '고아 md 검사 훅',
    stateKey: 'orphanMdHookSetByAiContexts',
  },
  {
    alias: 'guide-post-pair',
    file: 'check-guide-post-pair.mjs',
    label: '가이드-포스트 짝 검사 훅',
    stateKey: 'guidePostPairHookSetByAiContexts',
  },
  {
    alias: 'cli-usage',
    file: 'verify-cli-usage.mjs',
    label: 'CLI 사용법 짝 md 검사 훅',
    stateKey: 'cliUsageHookSetByAiContexts',
  },
  {
    alias: 'bold-render',
    file: 'check-bold-render.mjs',
    companions: ['commit-block.mjs'],
    blocking: 'ALL',
    label: '굵게 깨짐 검사 훅',
    stateKey: 'boldRenderHookSetByAiContexts',
  },
  {
    alias: 'skill-purpose',
    file: 'check-skill-purpose.mjs',
    blocking: 'ALL',
    label: '스킬 목적 헤딩 검사 훅',
    stateKey: 'skillPurposeHookSetByAiContexts',
  },
  {
    alias: 'korean-subject',
    file: 'check-korean-subject.mjs',
    event: 'commit-msg',
    blocking: 'ALL',
    label: '커밋 제목 한글 검사 훅',
    stateKey: 'koreanSubjectHookSetByAiContexts',
  },
  // 채용 레포 커밋 검사. 한 파일을 두 이벤트에 건다 — 인자(메시지 파일)가 있으면 메시지를, 없으면
  // staged 변경을 본다. 판정을 Claude 훅(check-git-commit-policy.mjs)도 import하므로 원본은
  // plugins/ac/hooks/에 있다. 알림이 아니라 차단이 목적이라 `blocking`이고, 막는 범위는 채용 레포뿐이다.
  {
    alias: 'recruitment-guard-msg',
    file: 'recruitment-commit-guard.mjs',
    srcDir: 'plugin',
    event: 'commit-msg',
    blocking: 'RECRUITMENT',
    label: '채용 레포 커밋 메시지 검사 훅',
    stateKey: 'recruitmentGuardMsgHookSetByAiContexts',
  },
  {
    alias: 'recruitment-guard-staged',
    file: 'recruitment-commit-guard.mjs',
    srcDir: 'plugin',
    blocking: 'RECRUITMENT',
    label: '채용 레포 staged 변경 검사 훅',
    stateKey: 'recruitmentGuardStagedHookSetByAiContexts',
  },
];

const hooksDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'hooks');
const pluginHooksDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'plugins', 'ac', 'hooks');
const stateDir = path.join(os.homedir(), '.ai-contexts');

export function precommitHookSrc(hook) {
  return path.join(hook.srcDir === 'plugin' ? pluginHooksDir : hooksDir, hook.file);
}

// 이벤트를 안 적은 훅은 pre-commit이다.
export function precommitHookEvent(hook) {
  return hook.event ?? 'pre-commit';
}

export function precommitHookDest(hook) {
  return path.join(stateDir, hook.file);
}

// 전역 설정에 등록할 셸 명령.
//
// `|| true`로 감싸는 이유: 전역 훅이라 실패하면 모든 레포의 모든 커밋이 막힌다. 스크립트 내부
// 오류는 스크립트가 스스로 삼키지만(항상 exit 0), 파일 자체가 없거나 node가 없으면 그 앞에서
// non-zero로 죽어 커밋이 차단된다. 정탐률이 낮은 알림 때문에 전체 작업이 멈추면 안 되므로 셸
// 수준에서도 통과시킨다. 실측: `|| true`가 없으면 스크립트 경로가 사라졌을 때 커밋이 실제로 거부된다.
//
// `blocking` 훅은 차단이 목적이라 `|| true`를 못 붙인다. 대신 사본이 사라지거나 node가 없을 때
// 막히는 범위를 셸에서 먼저 좁힌다: `RECRUITMENT`는 채용 레포로 한정하고, `ALL`은 어느 레포에서든
// 그냥 통과시킨다. `case`·`if`는 못 쓴다 — git이 명령 뒤에 `"$@"`를 붙여 `esac "$@"`가 되어
// 문법 오류로 죽는다. 이 형태면 `"$@"`가 node 뒤에 붙어 메시지 파일 경로가 전달된다.
// 채용 레포인지의 정확한 판정은 스크립트가 다시 한다.
//
// 적용 범위가 PERSONAL인 훅은 맨 앞에서 회사 레포인지 보고, 맞으면 뒤를 실행하지 않고 통과한다. 원본 `.git`의 위치로
// 보므로 회사 폴더 밖에 만든 워크트리도 걸러진다. MAIN인 훅은 반대로 main/ 아래 레포가 아니면 통과한다.
export function precommitHookCommand(hook, dest = precommitHookDest(hook)) {
  const command = checkCommand(hook, dest);
  const repoIsUnder = (folder) => `git rev-parse --path-format=absolute --git-common-dir | grep -qi ${folder}`;
  if (HOOK_SCOPES[hook.file] === 'PERSONAL') return `${repoIsUnder(COMPANY_PATH)} || ${command}`;
  if (HOOK_SCOPES[hook.file] === 'MAIN') return `! (${repoIsUnder(MAIN_PATH)}) || ${command}`;
  return command;
}

function checkCommand(hook, dest) {
  if (hook.blocking === 'ALL') return `! command -v node >/dev/null || [ ! -f "${dest}" ] || node "${dest}"`;
  if (hook.blocking === 'RECRUITMENT') return `! (git rev-parse --show-toplevel | grep -q /recruitment/) || node "${dest}"`;
  return `node "${dest}" || true`;
}

// 훅과 같은 폴더에 두는 데이터 파일: [원본, 사본] 쌍.
export function precommitHookCompanions(hook) {
  const srcDir = path.dirname(precommitHookSrc(hook));
  return (hook.companions ?? []).map((name) => [path.join(srcDir, name), path.join(stateDir, name)]);
}
