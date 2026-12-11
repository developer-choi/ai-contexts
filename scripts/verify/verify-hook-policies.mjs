#!/usr/bin/env node
// 정책 hook(git 계열 + 삭제 가드)의 판정을 회귀 검증한다.
//
// 이 훅들은 실패해도 아무 소리를 내지 않는다 — 등록은 정상이고 명령도 정상 실행되며,
// 다만 특정 형태만 검사를 빠져나간다(`git commit`은 잡는데 `git -C <path> commit`은 놓치는 식).
// 사람이 눈으로 볼 방법이 없으므로 대표 명령을 실제 payload로 흘려 판정을 고정한다.
// sync:system이 배포 전 fail-fast로 돌려, 구멍 난 훅이 배포되는 것을 막는다.

import childProcess from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import { HOOK_SCOPES } from '../../plugins/ac/hooks/hook-scopes.mjs';
import { PRECOMMIT_HOOKS, precommitHookCommand } from '../environment/precommit-hooks.mjs';
import { repoLocalEnvVars } from '../lib/git-env.mjs';

// `GIT_DIR` 등이 걸린 채로 돌면 판정이 환경 탓으로도 실패한다(lib/git-env.mjs). pre-push 게이트가 이미
// 걷어 넘기지만, 게이트를 거치지 않고 직접 불려도 안전해야 하므로 여기서도 걷는다. 모든 스폰이
// process.env를 물려받으므로 시작할 때 한 번이면 된다.
for (const name of repoLocalEnvVars()) delete process.env[name];

const hooksDir = path.join(import.meta.dirname, '..', '..', 'plugins', 'ac', 'hooks');
const hookScriptsDir = path.join(import.meta.dirname, '..', 'hooks');

// 케이스마다 node를 새로 띄우는 검증이라 스폰 개수가 곧 실행시간이다(173건 × 45~105ms ≈ 18초).
// 서로 독립인 케이스를 겹쳐 돌리되, 훅은 그대로 별도 프로세스로 띄운다 — 훅을 import해서
// 부르면 빨라지지만 "실제 payload를 프로세스 경계로 흘린다"는 이 검증의 전제가 사라진다.
const DEFAULT_CONCURRENCY = Math.min(12, Math.max(4, os.cpus().length - 1));
// 실패가 떴을 때 병렬 탓인지 진짜 회귀인지 가르는 수단. 1로 두면 직렬로 재현된다.
const CONCURRENCY = Number(process.env.VERIFY_HOOK_CONCURRENCY) || DEFAULT_CONCURRENCY;
// 절 참조 훅은 케이스 하나가 git을 여러 번 더 스폰한다(rev-parse·diff·ls-files·파일마다 show).
// 같은 한도를 주면 실제 프로세스가 몇 배로 불어나고, 포화로 git이 실패하면 그 훅은 fail-open이라
// deny 기대가 조용히 pass로 뒤집힌다.
const SECTION_REF_CONCURRENCY = Math.max(1, Math.min(6, CONCURRENCY));
// 병렬 실행은 직렬에 없던 교착 모드가 생긴다. 게이트가 소리 없이 매달리는 것보다 FAIL이 낫다.
const HOOK_TIMEOUT_MS = 60_000;

const execFileAsync = promisify(childProcess.execFile);

// fixture 준비용 git. 동기 실행(execSync)은 스레드를 통째로 멈춰 이미 떠 있는 훅들의 완료
// 콜백까지 같이 세운다 — 준비 한 번이 곧 전 그룹의 정지 구간이 되므로 비동기로만 부른다.
// 시험 레포는 기기의 전역 git 설정을 읽지 않는다. 전역에 등록된 커밋 검사 훅이 시험 재료로 쓰는
// 금지 표현 md의 커밋을 막는다.
function runGit(args, cwd, env) {
  return execFileAsync('git', args, {
    cwd,
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', ...env },
    windowsHide: true,
  });
}

const COMMIT_AS = ['-c', 'user.email=verify@local', '-c', 'user.name=verify'];

function makeTempDir(prefix) {
  return fsp.mkdtemp(path.join(os.tmpdir(), prefix));
}

// Windows에서는 방금까지 git.exe가 cwd로 잡고 있던 디렉토리가 바로 안 지워진다(EBUSY).
function removeTempDir(dir) {
  return fsp.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// [hook 파일, 명령, 기대 판정, 설명]
// 기대 판정: 'deny' | 'ask' | 'pass'(훅이 아무 결정도 내지 않음)
const CASES = [
  // --- git -C 우회 (이 검증의 존재 이유) ---
  ['check-git-commit-policy.mjs', 'git -C ~/repo commit -m "x"', 'deny', 'git -C가 껴도 bare commit을 잡는다'],
  ['check-git-staging-policy.mjs', 'git -C ~/repo add .', 'deny', 'git -C가 껴도 add .를 잡는다'],
  ['check-git-staging-policy.mjs', 'git -C ~/repo commit -am "x"', 'deny', 'git -C가 껴도 commit -a를 잡는다'],
  ['check-git-reset-policy.mjs', 'git -C ~/repo reset --hard', 'deny', 'reset은 원래 파서라 회귀 없음'],

  // --- 인접 형태 (기존 동작 유지) ---
  ['check-git-commit-policy.mjs', 'git commit -m "x"', 'deny', 'bare commit'],
  ['check-git-commit-policy.mjs', 'git commit --no-verify -m "x" a.txt', 'deny', '--no-verify 금지'],
  // 짧은 옵션을 묶거나 값을 붙이면 토큰이 통짜가 아니게 된다 — 정확 일치로 보던 때는
  // 아래 형태들이 --no-verify·auto-stage 금지를 그대로 빠져나갔다.
  ['check-git-commit-policy.mjs', 'git commit a.txt -sn -m "x"', 'deny', '묶어 쓴 -n도 --no-verify다'],
  ['check-git-commit-policy.mjs', 'git commit a.txt -nm "x"', 'deny', '메시지와 묶인 -n도 잡는다'],
  ['check-git-staging-policy.mjs', "git commit a.txt -aF- <<'MSG'\nfix: x\nMSG", 'deny', '값이 붙은 묶음의 -a도 잡는다'],
  ['check-git-staging-policy.mjs', 'git commit a.txt -am"여러 단어"', 'deny', '메시지를 붙여 쓴 -am도 잡는다'],
  ['check-git-staging-policy.mjs', 'git commit a.txt -uall -m "x"', 'pass', '-uall(--untracked-files=all)의 값 글자는 옵션이 아니다'],
  ['check-git-staging-policy.mjs', 'git add .', 'deny', 'add .'],
  ['check-git-staging-policy.mjs', 'git add -A', 'deny', 'add -A'],

  // --- 새로 막히는 형태 ---
  ['check-git-staging-policy.mjs', 'git add -f .', 'deny', '플래그가 앞에 와도 add .를 잡는다'],
  ['check-git-staging-policy.mjs', 'git add --all', 'deny', 'add --all'],

  // --- 경로 필수: 메시지를 넘기는 형태와 무관하게 (2026-08-05 PP 사고) ---
  ['check-git-commit-policy.mjs', "git commit -F - <<'MSG'\nfix: x\nMSG", 'deny', 'heredoc 표식이 경로로 오인되지 않는다'],
  ['check-git-commit-policy.mjs', 'git commit -F msg.txt', 'deny', '-F 파일로 넘겨도 경로는 필수'],
  ['check-git-commit-policy.mjs', 'git commit -m "x" > out.txt', 'deny', '리다이렉션 대상이 경로로 오인되지 않는다'],
  ['check-git-commit-policy.mjs', 'git commit --amend --no-edit', 'deny', 'amend도 staging 전체를 커밋하므로 경로 필수'],
  ['check-git-commit-policy.mjs', 'git commit --squash HEAD~1', 'deny', '--squash도 경로 필수'],
  ['check-git-commit-policy.mjs', 'git commit -C HEAD~1', 'deny', '-C(메시지 재사용)도 경로 필수'],
  ['check-git-commit-policy.mjs', 'git commit a.txt', 'deny', '메시지 없는 커밋은 에디터를 띄운다'],
  // PowerShell here-string. 여러 줄 커밋 메시지가 이 형태로 들어오는데, 본문 단어가 경로로
  // 세어져 경로 필수 검사가 통째로 새고 있었다 (2026-08-09 백로그 레포 사고).
  ['check-git-commit-policy.mjs', "git commit -m @'\nfix: 여러 줄 메시지\n'@", 'deny', 'here-string 본문이 경로로 오인되지 않는다'],
  ['check-git-commit-policy.mjs', 'git commit -m @"\nfix: 확장 here-string\n"@', 'deny', '큰따옴표 here-string도 같다'],
  ['check-git-commit-policy.mjs', "git commit -m @'\n한단어\n'@", 'deny', '한 단어짜리 here-string도 경로가 아니다'],
  // 값을 붙여 쓴 짧은 옵션(`-m"..."`). 붙어 있는 조각을 한 토큰으로 이어 붙이지 않으면
  // 메시지 본문 단어가 경로로 세어져 here-string과 같은 구멍이 난다.
  ['check-git-commit-policy.mjs', 'git commit -m"여러 단어 메시지"', 'deny', '붙여 쓴 메시지 본문이 경로로 오인되지 않는다'],
  ['check-git-commit-policy.mjs', "git commit -F- <<'MSG'\nfix: x\nMSG", 'deny', '-F를 붙여 써도 경로는 필수'],
  ['check-git-commit-policy.mjs', 'git commit a.txt -uno', 'deny', '-uno는 --untracked-files=no라 메시지가 아니다'],

  // --- 통과해야 하는 형태 (오탐 방지) ---
  ['check-git-commit-policy.mjs', 'git commit a.txt -m "x"', 'pass', '파일 지정 커밋'],
  ['check-git-commit-policy.mjs', 'git commit -m "x" a.txt', 'pass', '파일이 -m 뒤에 와도 지정된 것'],
  ['check-git-commit-policy.mjs', "git commit a.txt -F - <<'MSG'\nfix: x\nMSG", 'pass', '-F도 경로만 있으면 통과'],
  ['check-git-commit-policy.mjs', 'git commit --amend --no-edit a.txt', 'pass', '경로를 준 amend는 통과'],
  ['check-git-commit-policy.mjs', 'git commit --allow-empty -m "x"', 'pass', '빈 커밋은 경로가 없는 게 정상'],
  ['check-git-commit-policy.mjs', "git commit a.txt -m @'\nfix: 여러 줄 메시지\n'@", 'pass', 'here-string이어도 경로를 주면 통과'],
  // 값을 붙여 쓴·묶어 쓴 짧은 메시지 옵션. 정확 일치로 보던 때는 메시지를 넘겼는데도
  // "메시지 없음"으로 거부됐다 (2026-08-29 실측).
  ['check-git-commit-policy.mjs', "git commit a.txt -F- <<'MSG'\nfix: x\nMSG", 'pass', '-F에 값을 붙여 써도 메시지로 본다'],
  ['check-git-commit-policy.mjs', "git commit a.txt -m'x'", 'pass', "-m'msg'도 메시지로 본다"],
  ['check-git-commit-policy.mjs', "git commit a.txt -sF- <<'MSG'\nfix: x\nMSG", 'pass', '짧은 옵션 묶음(-sF-)도 메시지로 본다'],

  // --- 금지 표현 목록(scripts/hooks/blocked-expressions.json의 DOC·BOTH 행): 두 레인 다 막는다. 낱말은 지금 목록의 행이다 ---
  ['check-git-commit-policy.mjs', 'git commit a.txt -m "docs: 두 안을 견줬다"', 'deny', 'ALWAYS_BANNED 레인 표현을 막는다'],
  ['check-git-commit-policy.mjs', 'git commit a.txt -m "fix: 스크립트를 불러 쓴다"', 'deny', 'NEEDS_REVIEW 레인 표현도 막는다'],
  ['check-git-commit-policy.mjs', 'git commit a.txt -m "fix: 목록 — 대시"', 'deny', '대시도 막는다'],
  ['check-git-commit-policy.mjs', 'git commit a.txt -m "fix: API 게이트웨이 주소를 고친다"', 'pass', '행의 exclusions에 든 꼴은 통과'],
  ['check-git-commit-policy.mjs', 'git commit a.txt -m "docs: 1~3단계를 고친다"', 'deny', 'scope가 DOC인 행(물결표)도 커밋 메시지에 건다'],
  ['check-git-commit-policy.mjs', "git commit a.txt -F - <<'MSG'\nfix: x\n\n본문의 갈래\nMSG", 'deny', 'heredoc 본문도 본다'],
  ['check-git-commit-policy.mjs', "git commit a.txt -m @'\nfix: 갈래\n'@", 'deny', 'here-string 본문도 본다'],
  ['check-git-commit-policy.mjs', 'git commit 갈래.md -m "docs: x"', 'pass', '경로 인자의 낱말은 메시지가 아니다'],
  ['check-git-commit-policy.mjs', 'git add 갈래.md && git commit a.txt -m "docs: x"', 'pass', '커밋 앞 명령의 낱말은 메시지가 아니다'],
  ['check-git-commit-policy.mjs', "git commit a.txt -m \"docs: x\" && git show HEAD~1", 'pass', '&& 뒤 명령의 글자는 메시지가 아니다'],
  ['check-git-commit-policy.mjs', "git commit a.txt -m \"docs: x\"; git show HEAD~1", 'pass', '; 뒤 명령도 같다'],
  ['check-git-commit-policy.mjs', "git commit a.txt -m \"docs: x\"\ngit show HEAD~1", 'pass', '다음 줄 명령도 같다'],
  ['check-git-commit-policy.mjs', "git commit a.txt -m \"docs: x\" | grep HEAD~1", 'pass', '파이프 뒤 명령도 같다'],
  ['check-git-commit-policy.mjs', "git commit a.txt -F - <<'MSG'\nfix: it's x\n\n본문\nMSG\ngit show HEAD~1", 'pass', '홑따옴표가 든 heredoc 뒤 명령도 같다'],
  ['check-git-commit-policy.mjs', "git commit a.txt -F - <<'MSG' && git show HEAD~1\nfix: x\nMSG", 'pass', 'heredoc을 연 줄의 뒤 명령도 같다'],
  ['check-git-commit-policy.mjs', "git commit a.txt -m @'\nfix: x\n'@\ngit show HEAD~1", 'pass', 'here-string 뒤 명령도 같다'],
  ['check-git-commit-policy.mjs', "git commit a.txt -m \"docs: x\" && cat <<'BODY'\nHEAD~1\nBODY", 'pass', '뒤 명령이 받는 heredoc도 같다'],
  ['check-git-commit-policy.mjs', "git commit a.txt -m \"docs: a; b && 1~2단계\"", 'deny', '메시지 안의 구분자 뒤도 본다'],
  ['check-git-commit-policy.mjs', "git commit a.txt -m \"docs: x\n\n1~2단계\"", 'deny', '여러 줄 -m의 뒷줄도 본다'],
  ['check-git-commit-policy.mjs', "git commit a.txt -m \"docs: x\" -m \"1~2단계\"", 'deny', '둘째 -m도 본다'],
  ['check-git-commit-policy.mjs', "git commit a.txt -m \"docs: \\\"a; b\\\" 1~2단계\"", 'deny', '이스케이프한 큰따옴표 뒤도 본다'],
  ['check-git-commit-policy.mjs', "git commit a.txt -F - <<'MSG'\nfix: it's x\n\n- a && b; 1~2단계\nMSG", 'deny', '구분자가 든 heredoc 본문도 본다'],
  ['check-git-commit-policy.mjs', "git commit a.txt -F - <<-MSG\n\tfix: x\n\t1~2단계\n\tMSG", 'deny', '<<- heredoc도 본다'],
  ['check-git-commit-policy.mjs', "git commit a.txt -m \"$(cat <<'EOF'\nfix: it's x; y\n\n1~2단계\nEOF\n)\"", 'deny', '명령 치환 안의 heredoc도 본다'],
  ['check-git-commit-policy.mjs', "cat <<'MSG' | git commit a.txt -F -\nfix: x\n\n1~2단계\nMSG", 'deny', '파이프로 받은 heredoc도 본다'],
  ['check-git-commit-policy.mjs', "cat > b.txt <<'BODY'\nHEAD~1\nBODY\ngit commit a.txt -m \"docs: x\"", 'pass', '앞 명령이 파일에 쓴 heredoc은 메시지가 아니다'],
  ['check-git-commit-policy.mjs', "cat <<'MSG' | git commit a.txt -F-\nfix: x\n\n1~2단계\nMSG", 'deny', '붙여 쓴 -F-도 파이프로 받은 본문을 본다'],
  ['check-git-commit-policy.mjs', "git commit a.txt -m @'\nfix: it's x; y\n\n1~2단계\n'@", 'deny', '홑따옴표가 든 here-string도 본다'],
  ['check-git-commit-policy.mjs', "git commit a.txt -m \"docs: x\" && git commit b.txt -m \"docs: 1~2단계\"", 'deny', '둘째 커밋의 메시지도 본다'],
  ['check-git-commit-policy.mjs', "git commit a.txt -m \"docs: x\" \\\n  -m \"1~2단계\"", 'deny', 'Bash 이어쓰기 다음 줄의 -m도 본다'],
  ['check-git-commit-policy.mjs', "git commit a.txt -m \"docs: x\" `\r\n  -m \"1~2단계\"", 'deny', 'PowerShell 이어쓰기 다음 줄의 -m도 본다'],
  ['check-git-commit-policy.mjs', "git commit a.txt -m \"docs: x\" \\\n  -m \"y\" && git show HEAD~1", 'pass', '이어쓴 커밋 뒤 명령은 메시지가 아니다'],
  ['check-git-commit-policy.mjs', "git commit a.txt -F - <<'END-MSG'\nfix: x\n\n1~2단계\nEND-MSG", 'deny', '하이픈이 든 heredoc 끝 표시도 본다'],
  ['check-git-staging-policy.mjs', "git commit a.txt -m @'\ngit add . 를 금지\n'@", 'pass', 'here-string 본문의 문구는 옵션이 아니다'],
  ['check-git-staging-policy.mjs', 'git commit a.txt -m "git add . 를 금지"', 'pass', '메시지 안의 문구는 옵션이 아니다'],
  ['check-git-staging-policy.mjs', 'git commit a.txt -m "-a 옵션 관련 수정"', 'pass', '메시지 값이 옵션으로 오인되지 않는다'],
  ['check-git-staging-policy.mjs', 'git commit --amend --allow-empty a.txt', 'pass', '--amend/--allow-empty는 -a가 아니다'],
  ['check-git-staging-policy.mjs', 'git add src/a.ts', 'pass', '개별 파일 staging'],
  ['check-git-reset-policy.mjs', 'git reset --soft HEAD~1', 'pass', '--soft는 허용'],

  // --- push·merge: 파서를 공용 모듈로 뺀 뒤의 회귀 확인 ---
  // git 상태를 조회하지 않고 판정이 끝나는 케이스만 고른다(검증이 실행 환경에 의존하지 않게).
  ['check-git-push-policy.mjs', 'git push --no-verify', 'deny', 'push --no-verify 금지'],
  ['check-git-push-policy.mjs', 'git reset --soft HEAD~1 && git push --force', 'deny', 'rewrite+force push chain 금지'],
  // 보호 브랜치 push는 레포 등급과 원격 상태(첫 push)를 봐야 판정되므로 여기 두지 않는다 — 등급 fixture
  // (`freeRepoCases`)가 보호 브랜치 넷 × 등급 셋으로 잰다.
  ['check-git-merge-policy.mjs', 'git -C ~/repo branch -f master', 'deny', '보호 브랜치 포인터 강제 이동'],
  ['check-git-merge-policy.mjs', 'git rebase --abort', 'pass', '진행 중 작업 중단은 허용'],
  // 폴더가 실존하면 브랜치 조회 실패는 그대로 fail-open이다(비-git 디렉터리·detached HEAD 오차단 방지).
  // 아래 「폴더를 못 정한 경우」의 차단과 갈리는 지점이라 함께 고정한다.
  [
    'check-git-merge-policy.mjs',
    `git -C "${os.tmpdir().replace(/\\/g, '/')}" merge feature`,
    'pass',
    '실존하는 비-git 폴더는 fail-open 유지',
  ],

  // --- chain ---
  ['check-git-staging-policy.mjs', 'git status && git -C ~/repo add -A', 'deny', 'chain 뒷단의 위반도 잡는다'],

  // --- 폴더 이동 + git (사유는 check-shell-policy.mjs의 해당 룰 주석) ---
  ['check-shell-policy.mjs', 'cd C:/x && git status', 'deny', 'cd 뒤 git 금지'],
  ['check-shell-policy.mjs', 'pushd C:/x && git push origin main', 'deny', 'pushd도 폴더 이동이다'],
  ['check-shell-policy.mjs', 'Set-Location C:/x; git push origin main', 'deny', 'Set-Location도 폴더 이동이다'],
  ['check-shell-policy.mjs', 'set-location -LiteralPath "C:/x y"; git status', 'deny', '대소문자를 가리지 않는다'],
  ['check-shell-policy.mjs', 'Set-Location C:/x\ngit push origin main', 'deny', '줄바꿈으로 나눈 git도 잡는다'],
  ['check-shell-policy.mjs', 'Set-Location C:/x; & git push origin main', 'deny', 'PowerShell 호출 연산자 뒤 git도 잡는다'],
  ['check-shell-policy.mjs', 'cd - && git push origin main', 'deny', '대상 없는 폴더 이동도 폴더 이동이다'],
  ['check-shell-policy.mjs', 'cd && git status', 'deny', '인자 없는 cd도 폴더 이동이다'],
  ['check-shell-policy.mjs', 'Set-Location C:/x; npm test', 'pass', 'git이 없으면 폴더 이동은 통과'],
  ['check-shell-policy.mjs', 'git commit a.md -m "Set-Location; git 금지 추가"', 'pass', '메시지 안의 인용은 폴더 이동이 아니다'],

  // --- git -C 경로의 홈 약어 (사유는 check-shell-policy.mjs의 해당 룰 주석) ---
  ['check-shell-policy.mjs', 'git -C ~/repo status', 'deny', '~ 경로를 잡는다'],
  ['check-shell-policy.mjs', 'git -C $HOME/repo status', 'deny', '$HOME도 같은 표기다'],
  ['check-shell-policy.mjs', 'git -C "${HOME}/repo" status', 'deny', '따옴표로 감싸도 잡는다'],
  ['check-shell-policy.mjs', 'git --no-pager -C ~/repo log', 'deny', '전역 옵션이 앞에 껴도 잡는다'],
  ['check-shell-policy.mjs', 'git status && git -C ~/repo status', 'deny', 'chain 뒷단의 -C도 잡는다'],
  ['check-shell-policy.mjs', 'git -C C:/Users/x/repo status', 'pass', '절대 경로는 통과'],
  // git 호출에만 거는 것이 이 룰의 핵심 제약이다 — 전역으로 막으면 오탐이 쌓여 훅이 통째로 무시된다.
  ['check-shell-policy.mjs', 'ls ~/repo/', 'pass', 'git이 아닌 명령의 ~는 통과'],
  ['check-shell-policy.mjs', 'node ~/scripts/a.mjs', 'pass', 'node도 마찬가지'],
  ['check-shell-policy.mjs', 'git commit a.md -m "git -C ~/repo 금지 훅 추가"', 'pass', '메시지 안의 인용은 실행이 아니다'],

  // --- 배포 가드: sync 계열만 끊고 읽기 전용은 통과 ---
  ['check-deploy-script-policy.mjs', 'npm run sync:system', 'deny', '전역 배포'],
  ['check-deploy-script-policy.mjs', 'npm run unsync:system', 'deny', '제거도 배포 조작이다'],
  ['check-deploy-script-policy.mjs', 'npm run --prefix ~/ac sync:system', 'deny', '--prefix로 다른 레포에서 돌려도 잡는다'],
  ['check-deploy-script-policy.mjs', 'yarn sync:environment', 'deny', '패키지 매니저를 바꿔도 잡는다'],
  ['check-deploy-script-policy.mjs', 'node scripts/system/sync-system.mjs', 'deny', 'npm을 우회한 직접 호출'],
  ['check-deploy-script-policy.mjs', 'git status && npm run sync:system', 'deny', 'chain 뒷단의 배포도 잡는다'],
  ['check-deploy-script-policy.mjs', 'npm run sync:something-new', 'deny', '나중에 생길 sync 타겟도 접두사로 잡는다'],
  ['check-deploy-script-policy.mjs', 'echo x && $(npm run sync:system)', 'deny', '명령 치환으로 감싸도 잡는다'],
  ['check-deploy-script-policy.mjs', 'npm run verify:hook-policies', 'pass', '읽기 전용 검증은 통과'],
  ['check-deploy-script-policy.mjs', 'node scripts/verify/verify-hook-policies.mjs', 'pass', '직접 호출도 verify면 통과'],
  ['check-deploy-script-policy.mjs', 'git commit a.md -m "npm run sync:system 금지 훅 추가"', 'pass', '메시지 안의 명령은 실행이 아니다'],

  // --- 새 브랜치·워크트리 이름의 한글 (check-git-ref-slug) ---
  ['check-git-ref-slug.mjs', 'git branch 맹점-기록', 'deny', 'branch로 만드는 한글 이름'],
  ['check-git-ref-slug.mjs', 'git -C ~/repo checkout -b backlog-prompt-review-6회차', 'deny', 'git -C가 껴도 checkout -b를 잡는다'],
  ['check-git-ref-slug.mjs', 'git switch -c 기록', 'deny', 'switch -c'],
  ['check-git-ref-slug.mjs', 'git switch --orphan=기록', 'deny', '값을 붙여 쓴 꼴'],
  ['check-git-ref-slug.mjs', 'git branch -m old 새이름', 'deny', '이름 바꾸기는 마지막 이름을 본다'],
  ['check-git-ref-slug.mjs', 'git worktree add .claude/worktrees/x -b 기록', 'deny', 'worktree add -b'],
  ['check-git-ref-slug.mjs', 'git worktree add .claude/worktrees/기록 -b record', 'deny', '워크트리 디렉토리 이름'],
  ['check-git-ref-slug.mjs', 'git status && git branch 기록', 'deny', 'chain 뒷단도 잡는다'],
  ['check-git-ref-slug.mjs', 'git branch -D 맹점-기록', 'pass', '옛 한글 브랜치 삭제는 통과'],
  ['check-git-ref-slug.mjs', 'git checkout 맹점-기록', 'pass', '이미 있는 브랜치로 옮기기는 통과'],
  ['check-git-ref-slug.mjs', 'git branch -m 맹점-기록 blind-spot-log', 'pass', '한글 이름을 영문으로 바꾸기는 통과'],
  ['check-git-ref-slug.mjs', 'git checkout -b prompt-review-file-layout', 'pass', '영문 슬러그는 통과'],
  ['check-git-ref-slug.mjs', 'git commit a.md -m "브랜치 정리"', 'pass', '메시지 안의 한글은 관여하지 않는다'],

  // --- PR 본문의 생성 표기 줄 (check-pr-attribution-policy). 본문 파일 케이스는 prAttributionGroup ---
  ['check-pr-attribution-policy.mjs', "gh pr create --draft --body \"$(cat <<'EOF'\n## 요약\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\nEOF\n)\"", 'deny', 'heredoc 본문 끝의 표기 줄'],
  ['check-pr-attribution-policy.mjs', 'gh pr edit 12 --body "요약\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)" --title x', 'deny', '따옴표 본문 끝의 표기 뒤에 옵션이 이어진다'],
  ['check-pr-attribution-policy.mjs', 'gh pr edit 12 --body "요약\\n\\n🤖 Generated with [Claude Code](https://claude.com/claude-code)" --title x', 'deny', '한 줄 명령의 글자 그대로 \\n 뒤 표기'],
  ['check-pr-attribution-policy.mjs', 'gh pr create --body "요약\\n\\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\\n"', 'deny', '표기 뒤에 글자 그대로 \\n이 붙어도 잡는다'],
  ['check-pr-attribution-policy.mjs', 'gh pr create --body "요약`n`n🤖 Generated with [Claude Code](https://claude.com/claude-code)"', 'deny', 'PowerShell 백틱-n 뒤 표기'],
  ['check-pr-attribution-policy.mjs', 'gh pr new --body "요약\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)"', 'deny', 'pr new는 pr create의 별칭이다'],
  ['check-pr-attribution-policy.mjs', 'gh -R o/r pr create --body "요약\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)"', 'deny', 'pr 앞의 -R 값을 서브커맨드로 세지 않는다'],
  ['check-pr-attribution-policy.mjs', "git commit a.md -F - <<'MSG'\nfeat: x\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\nMSG\ngh pr create --fill", 'pass', '같은 체인 앞쪽 커밋 메시지의 표기는 보지 않는다'],
  ['check-pr-attribution-policy.mjs', "gh pr create -F - <<'EOF'\n요약\n\nGenerated with Claude Code\nEOF", 'deny', '이모지·링크 없는 표기도 잡는다'],
  ['check-pr-attribution-policy.mjs', "gh pr edit 12 --body @'\n요약\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\n'@", 'deny', 'PowerShell here-string 본문'],
  ['check-pr-attribution-policy.mjs', 'cd ~/repo && gh pr create --body "요약\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)"', 'deny', 'chain 뒷단의 gh도 잡는다'],
  ['check-pr-attribution-policy.mjs', 'gh pr create --draft --body "## 요약\n\n본문만 있다"', 'pass', '표기 없는 본문은 통과'],
  ['check-pr-attribution-policy.mjs', 'gh pr create --body "PR 본문에서 Generated with Claude Code 줄을 막는 훅을 더한다"', 'pass', '표기를 설명하는 문장은 줄 전체가 아니라 통과'],
  ['check-pr-attribution-policy.mjs', 'gh pr create --title x --body "이 훅은 \'Generated with Claude Code\' 줄을 막는다"', 'pass', '표기 문구를 따옴표로 인용한 설명도 통과'],
  ['check-pr-attribution-policy.mjs', 'gh pr view 12 --json body', 'pass', '본문을 쓰지 않는 gh pr 명령은 보지 않는다'],
  ['check-pr-attribution-policy.mjs', "git commit a.md -F - <<'MSG'\nfeat: x\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\nMSG", 'pass', '커밋 메시지는 대상이 아니다'],
];

// 쓰기 시점 정책 hook은 Bash 명령이 아니라 Write/Edit payload를 본다.
// [hook 파일, {tool_name, tool_input}, 기대 판정, 설명]
const PKG = '---\ntype: pr-body\nkey_message: 한 문장\n---\n\n# 제목\n';

const WRITE_CASES = [
  [
    'check-package-frontmatter.mjs',
    { tool_name: 'Write', tool_input: { file_path: 'C:/tmp/pkg.md', content: PKG } },
    'pass',
    '필수 필드가 채워진 패키지는 통과',
  ],
  [
    'check-package-frontmatter.mjs',
    {
      tool_name: 'Write',
      tool_input: { file_path: 'C:/tmp/pkg.md', content: '---\ntype: pr-body\nkey_message: \n---\n\n# 제목\n' },
    },
    'deny',
    '빈 값·누락 필드가 있으면 막는다',
  ],
  [
    'check-package-frontmatter.mjs',
    {
      tool_name: 'Write',
      tool_input: { file_path: 'C:/tmp/pkg.md', content: '---\ntype: pr-body\naudience_knowledge: 모름\nkey_message: 한 문장\n---\n\n# 제목\n' },
    },
    'pass',
    '걷어낸 audience_knowledge 칸이 남은 예전 패키지도 통과 — 필수 목록 밖의 필드는 막지 않는다',
  ],
  [
    'check-package-frontmatter.mjs',
    {
      tool_name: 'Write',
      tool_input: {
        file_path: 'C:/tmp/pkg.md',
        content: '---\ntype: pr-body\npurpose: 어필\nkey_message: 한 문장\n---\n\n# 제목\n',
      },
    },
    'pass',
    '걷어낸 purpose 칸이 남은 예전 패키지도 통과 — 필수 목록 밖의 필드는 막지 않는다',
  ],
  [
    'check-package-frontmatter.mjs',
    {
      tool_name: 'Write',
      tool_input: { file_path: 'C:/tmp/pkg.md', content: '---\ntype: pr-body\nkey_message: ""\n---\n\n# 제목\n' },
    },
    'deny',
    '따옴표만 있는 빈 값도 빈 값으로 막는다',
  ],
  [
    'check-package-frontmatter.mjs',
    {
      tool_name: 'Write',
      tool_input: {
        file_path: 'C:/tmp/pkg.md',
        content: '---\ntype: case-study\nkey_message: 한 문장\n---\n\n# 제목\n',
      },
    },
    'pass',
    'case-study도 패키지 어휘다 — 필수 필드가 채워지면 통과',
  ],
  [
    'check-package-frontmatter.mjs',
    {
      tool_name: 'Write',
      tool_input: { file_path: 'C:/tmp/pkg.md', content: '---\ntype: case-study\n---\n\n# 제목\n' },
    },
    'deny',
    'case-study도 필수 필드 검사를 받는다 — 어휘에서 빠지면 이 케이스가 통과로 바뀐다',
  ],
  [
    'check-package-frontmatter.mjs',
    {
      tool_name: 'Write',
      tool_input: {
        file_path: 'C:/tmp/pkg.md',
        content: '---\ntype: note\nkey_message: 한 문장\n---\n\n# 제목\n',
      },
    },
    'deny',
    '걷어낸 note는 어휘 밖이라 오타와 같이 막는다 — 어휘에 되살아나면 이 케이스가 통과로 바뀐다',
  ],
  [
    'check-package-frontmatter.mjs',
    {
      tool_name: 'Write',
      tool_input: { file_path: 'C:/tmp/pkg.md', content: '---\ntype: approach-ladder\n---\n\n# 제목\n' },
    },
    'deny',
    'approach-ladder도 필수 필드 검사를 받는다 — 어휘에서 빠지면 이 케이스가 통과로 바뀐다',
  ],
  [
    'check-package-frontmatter.mjs',
    {
      tool_name: 'Write',
      tool_input: { file_path: 'C:/tmp/pkg.md', content: '---\ntype: general\n---\n\n# 제목\n' },
    },
    'deny',
    'type 없이 부른 글의 general도 필수 필드 검사를 받는다 — 어휘에서 빠지면 이 케이스가 통과로 바뀐다',
  ],
  [
    'check-package-frontmatter.mjs',
    {
      tool_name: 'Write',
      tool_input: { file_path: 'C:/tmp/note.md', content: '---\ntype: guide\n---\n\n# 제목\n' },
    },
    'pass',
    '패키지 어휘 밖 type이라도 다른 필수 필드가 없으면 무관한 문서라 통과',
  ],
  [
    'check-package-frontmatter.mjs',
    {
      tool_name: 'Write',
      tool_input: {
        file_path: 'C:/tmp/pkg.md',
        content: '---\ntype: pr_body\nkey_message: 한 문장\n---\n\n# 제목\n',
      },
    },
    'deny',
    'type 오타는 self-filter를 빠져나가 아무 검사도 안 받으므로, 나머지 필수 필드가 있으면 막는다',
  ],
  [
    'check-package-frontmatter.mjs',
    {
      tool_name: 'Write',
      tool_input: {
        file_path: 'C:/tmp/pkg.md',
        content: '---\ntype: resume-item\nkey_message: 한 문장\n---\n\n# 제목\n',
      },
    },
    'deny',
    '걷어낸 resume-item은 어휘 밖이라 오타와 같이 막는다 — 어휘에 되살아나면 이 케이스가 통과로 바뀐다',
  ],
  [
    'check-package-frontmatter.mjs',
    {
      tool_name: 'Write',
      tool_input: { file_path: 'C:/tmp/doc.md', content: '# 설명\n\n```markdown\n---\ntype: pr-body\n---\n```\n' },
    },
    'pass',
    '코드펜스 안의 예시 frontmatter는 잡지 않는다',
  ],
  [
    'check-package-frontmatter.mjs',
    {
      tool_name: 'Write',
      tool_input: { file_path: 'C:/tmp/pkg.txt', content: '---\ntype: pr-body\n---\n\n# 제목\n' },
    },
    'pass',
    '.md가 아니면 검사 대상이 아니다',
  ],
];

const mdWrite = (content, file = 'C:/tmp/doc.md') => ({
  tool_name: 'Write',
  tool_input: { file_path: file, content },
});

WRITE_CASES.push(
  [
    'check-md-code-labels.mjs',
    mdWrite('린터(K10)가 본다. E1 커버리지 누락도 같이 본다.\n'),
    'context',
    '뜻 없이 홀로 놓인 코드를 알린다',
  ],
  [
    'check-md-code-labels.mjs',
    mdWrite('## TC-A1. 드래그로 닫기\n\n- **TC-A1-1** dismiss 확인\n'),
    'context',
    '항목에 지어 붙인 번호도 알린다',
  ],
  [
    'check-md-code-labels.mjs',
    mdWrite('V8 엔진은 L3 스위치와 무관하다. explained H1을 S3에 올린다. ES6 문법.\n'),
    'pass',
    '실존 기술 용어만 있으면 조용하다',
  ],
  [
    'check-md-code-labels.mjs',
    mdWrite('설명은 이렇다.\n\n```js\nconst K10 = 1; // E1\n```\n\n인라인은 `TC-A1` 형태다.\n'),
    'pass',
    '코드블록·인라인코드 안은 보지 않는다',
  ],
  [
    'check-md-code-labels.mjs',
    mdWrite('[강의](https://www.inflearn.com/course/3%EC%9D%BC) 와 [img]: <data:image/png;base64,A0B0B8>\n'),
    'pass',
    'URL·인코딩된 문자열은 보지 않는다',
  ],
  [
    'check-md-code-labels.mjs',
    mdWrite('PR1이 만든 산출물을 PR3에서 쓴다. NEW3 변형도 마찬가지.\n'),
    'pass',
    '대문자가 여럿 붙어 접두사가 뜻을 알려주면 조용하다',
  ],
  [
    'check-md-code-labels.mjs',
    mdWrite('## TC_A1. 드래그로 닫기\n'),
    'context',
    '밑줄로 이은 것도 하이픈과 같게 잡는다',
  ],
  [
    'check-md-code-labels.mjs',
    mdWrite('R3이 만든 산출물을 R4에서 쓴다.\n'),
    'context',
    '같은 모양이라도 접두사가 아무것도 안 알려주면 알린다',
  ],
  [
    'check-md-code-labels.mjs',
    mdWrite('린터(K10)가 본다.\n', 'C:/tmp/doc.txt'),
    'pass',
    '.md가 아니면 검사 대상이 아니다',
  ],
);

const skillDoc = 'C:/tmp/skills/study-report/SKILL.md';

WRITE_CASES.push(
  [
    'check-md-hook-restatement.mjs',
    mdWrite('## 산출물 저장·커밋\n\n리포트 파일 하나만 커밋한다.\n', skillDoc),
    'context',
    '커밋 규약을 쓰려 하면 훅이 이미 막는 목록을 보여준다',
  ],
  [
    'check-md-hook-restatement.mjs',
    mdWrite('## 산출물 저장·커밋\n\n리포트 파일 하나만 커밋한다.\n', skillDoc),
    'context',
    '긴 거부 문구도 자르지 않고 끝까지 싣는다 — 머지 정책의 승인 등급 안내는 문구 뒷부분에 있다',
    { reasonIncludes: ['merge --ff-only <branch>', 'PR 전용 레포면 작업 브랜치를 push해 PR을 엽니다.'] },
  ],
  [
    'check-md-hook-restatement.mjs',
    mdWrite('## 리포트 형식\n\n한 일과 새로 생긴 도구를 나눠 적는다.\n', skillDoc),
    'pass',
    '커밋·staging 이야기가 없으면 조용하다',
  ],
  [
    'check-md-hook-restatement.mjs',
    mdWrite('금지 예시다.\n\n```sh\ngit add .\n```\n\n인라인 `git commit -a` 도 마찬가지.\n', skillDoc),
    'pass',
    '코드블록·인라인코드 안의 인용은 보지 않는다',
  ],
  [
    'check-md-hook-restatement.mjs',
    mdWrite('커밋은 이렇게 나눈다.\n', 'C:/tmp/docs/design.md'),
    'pass',
    '프롬프트·스킬 문서가 아니면 보지 않는다',
  ],
  [
    'check-md-hook-restatement.mjs',
    mdWrite('커밋은 이렇게 나눈다.\n', 'C:/tmp/CLAUDE.md'),
    'context',
    'CLAUDE.md도 대상이다',
  ],
);

WRITE_CASES.push(
  [
    'check-md-rule-as-code.mjs',
    mdWrite('## 다른 파일의 단계는 번호로 가리키지 않는다\n\n번호로 부르면 단계가 끼는 순간 낡는다.\n', skillDoc),
    'context',
    '규칙 절을 새로 세우면 도구로 내릴 수 있는지 묻는다',
  ],
  [
    'check-md-rule-as-code.mjs',
    mdWrite('## 리포트 형식\n\n한 일과 새로 생긴 도구를 나눠 적는다.\n', skillDoc),
    'pass',
    '절을 세워도 금지 어미가 없으면 조용하다',
  ],
  [
    'check-md-rule-as-code.mjs',
    mdWrite('이 표현은 쓰지 않는다.\n', skillDoc),
    'pass',
    '절 신설 없이 산문만 다듬으면 조용하다',
  ],
  [
    'check-md-rule-as-code.mjs',
    mdWrite('금지 예시다.\n\n```md\n## 값을 옮겨 적지 않는다\n```\n', skillDoc),
    'pass',
    '코드블록 안의 인용은 보지 않는다',
  ],
  [
    'check-md-rule-as-code.mjs',
    mdWrite('## 값을 옮겨 적지 않는다\n\n사본을 두지 않는다.\n', 'C:/tmp/docs/design.md'),
    'pass',
    '프롬프트·스킬 문서가 아니면 보지 않는다',
  ],
);

WRITE_CASES.push(
  [
    'check-skill-purpose-section.mjs',
    mdWrite('# 스킬\n\n## 목적\n\n한 줄로 끝낸다.\n\n안 하면 이런 일이 벌어진다.\n\n## 절차\n\n돈다.\n', skillDoc),
    'context',
    '목적 아래 이유 단락이 붙으면 알린다',
  ],
  [
    'check-skill-purpose-section.mjs',
    mdWrite('# 스킬\n\n## 목적\n\n한 줄로 끝낸다. 두 문장이어도 한 문단이다.\n\n## 절차\n\n돈다.\n', skillDoc),
    'pass',
    '한 문단이면 문장이 여럿이어도 조용하다',
  ],
  [
    'check-skill-purpose-section.mjs',
    {
      tool_name: 'Edit',
      tool_input: { file_path: skillDoc, new_string: '## 목적\n\n한 줄로 끝낸다.\n' },
    },
    'pass',
    '조각이 다음 헤딩 전에 끝나고 문단이 하나면 판단을 미룬다',
  ],
  [
    'check-skill-purpose-section.mjs',
    {
      tool_name: 'Edit',
      tool_input: { file_path: skillDoc, new_string: '## 목적\n\n한 줄로 끝낸다.\n\n안 하면 이런 일이 벌어진다.\n' },
    },
    'context',
    '조각이 안 끝나도 이미 문단이 둘이면 확정이다',
  ],
  [
    'check-skill-purpose-section.mjs',
    mdWrite('# 문서\n\n## 목적\n\n한 줄.\n\n둘째 문단.\n', 'C:/tmp/docs/design.md'),
    'pass',
    'SKILL.md가 아니면 보지 않는다',
  ],
  [
    'check-skill-purpose-section.mjs',
    mdWrite('# 스킬\n\n## 목적\n\n예시는 이렇다.\n\n```sh\nnpm run x\n\nnpm run y\n```\n\n## 절차\n\n돈다.\n', skillDoc),
    'context',
    '코드블록 안 빈 줄은 문단을 가르지 않는다 (블록 앞뒤 두 덩어리라 알린다)',
  ],
);

// 툴 프로토콜 잔재 태그. 정상 콘텐츠에 홀로 있을 수 없는 줄이라 차단이고, 그 태그를 *설명하는*
// 문서는 막히면 안 된다 — 이 둘이 갈리는 지점이 「줄 전체가 태그인가」다.
WRITE_CASES.push(
  [
    'check-artifact-tag-policy.mjs',
    mdWrite('본문 마지막 문단.\n</content>\n'),
    'deny',
    'EOF에 홀로 남은 닫는 태그',
  ],
  [
    'check-artifact-tag-policy.mjs',
    mdWrite('<parameter name="target">\n본문.\n'),
    'deny',
    '속성이 붙은 여는 태그도 줄 전체면 잡는다',
  ],
  [
    'check-artifact-tag-policy.mjs',
    mdWrite('  </invoke>  \n본문.\n'),
    'deny',
    '앞뒤 공백이 붙은 antml 네임스페이스도 잡는다',
  ],
  [
    'check-artifact-tag-policy.mjs',
    { tool_name: 'Edit', tool_input: { file_path: 'C:/tmp/doc.md', new_string: '본문.\n</result>\n' } },
    'deny',
    'Edit으로 새로 넣는 잔재도 잡는다',
  ],
  [
    'check-artifact-tag-policy.mjs',
    mdWrite('`</content>` 는 도구 래퍼가 샌 흔적이다.\n'),
    'pass',
    '백틱으로 감싼 언급은 통과 — 아티팩트를 설명하는 문서가 막히면 안 된다',
  ],
  [
    'check-artifact-tag-policy.mjs',
    mdWrite('문장 중간에 </invoke> 가 나오는 경우는 잔재가 아니다.\n'),
    'pass',
    '줄 전체가 아니면 잡지 않는다',
  ],
  [
    'check-artifact-tag-policy.mjs',
    { tool_name: 'MultiEdit', tool_input: { file_path: 'C:/tmp/doc.md', new_string: '</content>\n' } },
    'pass',
    'MultiEdit은 edit 어댑터가 라우팅하지 않아 대상이 아니다',
  ],
);

// 배포 산출물 직접 수정. ask라서 사용자가 승인하면 통과하는 자리이고, 오차단이 나면 워크트리
// 작업이 통째로 막힌다 — 아래 worktree 케이스가 그 경계다.
const homeDeploy = (...segs) => path.join(os.homedir(), ...segs);

WRITE_CASES.push(
  [
    'check-artifact-write-policy.mjs',
    mdWrite('{}', homeDeploy('.claude', 'settings.json')),
    'ask',
    '홈 배포 루트 하위',
  ],
  [
    'check-artifact-write-policy.mjs',
    mdWrite('{}', homeDeploy('.gemini', 'config', 'hooks.json')),
    'ask',
    'Gemini 전역 config 하위 산출물',
  ],
  [
    'check-artifact-write-policy.mjs',
    mdWrite('{}', homeDeploy('.gemini', 'antigravity-cli', 'settings.json')),
    'ask',
    'Gemini CLI settings.json 산출물',
  ],
  [
    'check-artifact-write-policy.mjs',
    mdWrite('# 스크래치\n', homeDeploy('.gemini', 'antigravity-cli', 'brain', 'conv', 'scratch', 'x.md')),
    'pass',
    'Gemini brain/scratch 하위는 배포 산출물이 아니다',
  ],
  [
    'check-artifact-write-policy.mjs',
    mdWrite('# 계획\n', homeDeploy('.claude', 'plans', 'x.md')),
    'pass',
    'plan mode 계획 파일은 산출물이 아니다',
  ],
  [
    'check-artifact-write-policy.mjs',
    mdWrite('# 계획\n', homeDeploy('.claude', 'plansX', 'a.md')),
    'ask',
    'plans 접두어만 같은 형제 폴더는 막는다',
  ],
  [
    'check-artifact-write-policy.mjs',
    mdWrite('# 스킬\n', 'C:/repo/.claude/skills/a/SKILL.md'),
    'pass',
    '레포의 .claude/skills는 커밋된 원본이다',
  ],
  [
    'check-artifact-write-policy.mjs',
    mdWrite('{}', 'C:/repo/.claude/settings.json'),
    'pass',
    '레포의 .claude/settings.json은 커밋된 원본이다',
  ],
  [
    'check-artifact-write-policy.mjs',
    mdWrite('// hook\n', 'C:/repo/.claude/hooks/a.mjs'),
    'pass',
    '레포의 .claude/hooks는 커밋된 원본이다',
  ],
  [
    'check-artifact-write-policy.mjs',
    mdWrite('# 에이전트\n', 'C:/repo/.claude/agents/a.md'),
    'pass',
    '레포의 .claude/agents는 커밋된 원본이다',
  ],
  [
    'check-artifact-write-policy.mjs',
    mdWrite('# 문서\n', 'C:/repo/.claude/contexts/a.md'),
    'pass',
    '레포의 .claude/contexts는 더 이상 배포하지 않아 산출물이 아니다',
  ],
  [
    'check-artifact-write-policy.mjs',
    mdWrite('# 규칙\n', 'C:/repo/AGENTS.md'),
    'pass',
    'AGENTS.md는 더 이상 배포 산출물이 아니다(레포가 손수 쓴 파일일 수 있다)',
  ],
  // AC 워크트리는 `…/ai-contexts/.claude/worktrees/<name>/…` 라, `.claude`가 경로에 있다는
  // 이유로 막으면 워크트리 작업 전체가 막힌다. 다음 세그먼트로 갈리는 것을 고정한다.
  [
    'check-artifact-write-policy.mjs',
    mdWrite('# 문서\n', homeDeploy('WebstormProjects', 'main', 'ai-contexts', '.claude', 'worktrees', 'wt', 'deploy', 'x.md')),
    'pass',
    '.claude 다음이 worktrees면 산출물이 아니다',
  ],
  [
    'check-artifact-write-policy.mjs',
    mdWrite('# 규칙\n', 'C:/repo/CLAUDE.md'),
    'pass',
    'CLAUDE.md는 원본이라 통과',
  ],
  [
    'check-artifact-write-policy.mjs',
    mdWrite('# 문서\n', 'C:/repo/plugins/ac/contexts/x.md'),
    'pass',
    '원본 경로는 통과',
  ],
);

// 규칙 옆 예시. 차단이 아니라 알림이라 'context'가 기대값이고, 발동 범위가 안 좁혀져 있으면
// 무관한 편집마다 뜬다 — 통과 케이스 쪽이 이 훅의 값어치를 지킨다.
WRITE_CASES.push(
  [
    'check-md-rule-example.mjs',
    mdWrite('**before** — 옛 문장\n\n**after** — 새 문장\n', skillDoc),
    'context',
    'before/after 쌍',
  ],
  [
    'check-md-rule-example.mjs',
    mdWrite('❌ 위반 (백로그 레포, 2026-08-14)\n', skillDoc),
    'context',
    '날짜가 붙은 위반 사례 블록',
  ],
  [
    'check-md-rule-example.mjs',
    mdWrite('**2026-08-15 개정.** 그전에는 달랐다.\n', skillDoc),
    'context',
    '날짜로 여는 개정 이력',
  ],
  [
    'check-md-rule-example.mjs',
    mdWrite('사용자 교정: 이렇게 쓰지 말 것.\n', skillDoc),
    'context',
    '사용자 발화를 되짚는 서술',
  ],
  [
    'check-md-rule-example.mjs',
    mdWrite('## 규칙\n\n조건을 문장에 담고 사례는 적지 않는다.\n', skillDoc),
    'pass',
    '사건 서술이 없으면 조용하다',
  ],
  [
    'check-md-rule-example.mjs',
    mdWrite('금지 예시다.\n\n```md\n**before** — 옛 문장\n```\n', skillDoc),
    'pass',
    '코드블록 안의 인용은 보지 않는다',
  ],
  [
    'check-md-rule-example.mjs',
    mdWrite('**before** — 옛 문장\n', 'C:/tmp/docs/design.md'),
    'pass',
    '프롬프트·스킬 문서가 아니면 보지 않는다',
  ],
  [
    'check-md-rule-example.mjs',
    mdWrite('**before** — 옛 문장\n', 'C:/tmp/skills/a/note.txt'),
    'pass',
    '.md가 아니면 검사 대상이 아니다',
  ],
);

// 레포 제외는 파일 경로 위쪽에 `.git`이 있어야 판정되므로 실제 폴더를 만들어 검증한다.
const repoCases = (dir) => [
  [
    'check-md-code-labels.mjs',
    mdWrite('린터(K10)가 본다.\n', path.join(dir, 'backlog', 'note.md')),
    'pass',
    '제외 목록에 든 레포는 검사하지 않는다',
  ],
  [
    'check-md-code-labels.mjs',
    mdWrite('린터(K10)가 본다.\n', path.join(dir, 'other-repo', 'note.md')),
    'context',
    '제외 목록 밖 레포는 그대로 검사한다',
  ],
  [
    'check-md-hook-restatement.mjs',
    mdWrite('리포트 파일 하나만 커밋한다.\n', path.join(dir, 'backlog', 'skills', 'a', 'SKILL.md')),
    'pass',
    '제외 목록에 든 레포는 검사하지 않는다',
  ],
  [
    'check-md-hook-restatement.mjs',
    mdWrite('리포트 파일 하나만 커밋한다.\n', path.join(dir, 'other-repo', 'skills', 'a', 'SKILL.md')),
    'context',
    '제외 목록 밖 레포는 그대로 검사한다',
  ],
];

async function withRepoFixture(fn) {
  const dir = await makeTempDir('hook-repo-fixture-');
  try {
    for (const name of ['backlog', 'other-repo']) {
      fs.mkdirSync(path.join(dir, name, '.git'), { recursive: true });
    }
    return await fn(dir);
  } finally {
    await removeTempDir(dir);
  }
}

// Edit은 new_string이 본문 조각일 수 있어 디스크 내용에 치환을 적용해야 판정이 선다.
const editCases = (dir) => [
  [
    'check-md-code-labels.mjs',
    {
      tool_name: 'Edit',
      tool_input: { file_path: path.join(dir, 'pkg.md'), old_string: '# 제목', new_string: '# 제목\n\n순서 불일치는 E6가 잡는다.' },
    },
    'context',
    'Edit으로 새로 넣는 코드도 잡는다',
  ],
  [
    'check-package-frontmatter.mjs',
    {
      tool_name: 'Edit',
      tool_input: { file_path: path.join(dir, 'pkg.md'), old_string: 'key_message: 한 문장', new_string: 'key_message:' },
    },
    'deny',
    '필수 필드 값을 지우는 Edit도 잡는다',
  ],
  [
    'check-package-frontmatter.mjs',
    {
      tool_name: 'Edit',
      tool_input: { file_path: path.join(dir, 'pkg.md'), old_string: '# 제목', new_string: '# 새 제목' },
    },
    'pass',
    '필수 필드를 건드리지 않는 본문 Edit은 통과',
  ],
];

async function withPackageFixture(fn) {
  const dir = await makeTempDir('hook-package-fixture-');
  try {
    fs.writeFileSync(path.join(dir, 'pkg.md'), PKG);
    return await fn(dir);
  } finally {
    await removeTempDir(dir);
  }
}

// [명령, agent_id(없으면 메인), 서브에이전트 안내를 기대하는가(null이면 통과 기대), 설명]
const WAIT_CASES = [
  ['sleep 30', null, false, '메인의 빈 대기는 턴을 끝내라고 안내한다'],
  ['sleep 30', 'a1b2c3', true, '서브에이전트의 빈 대기는 턴을 끝내지 말라고 안내한다'],
  ['Start-Sleep -Seconds 60', 'a1b2c3', true, 'PowerShell 대기도 서브에이전트 안내'],
  ['until [ -f out.txt ]; do sleep 5; done', 'a1b2c3', null, '조건을 확인하는 루프는 서브에이전트에서도 통과'],
];

// cd && git 차단 문구의 EnterWorktree 안내(사유는 check-shell-policy.mjs의 worktreeOutsideSession 주석).
// 판정은 모두 deny라 판정만 보면 안내가 빠지거나 엉뚱한 곳에 붙어도 통과하므로, 안내 유무와 짚은 루트까지 본다.
// 경로는 글자로만 판정되므로 실존하지 않아도 된다.
// [명령, 세션 폴더(페이로드 cwd), 안내에 짚혀야 할 워크트리 루트(null이면 안내 없음 기대), 설명]
const WT_MAIN = 'C:/Users/u/WebstormProjects/main';
const WT_ROOT = `${WT_MAIN}/plan-for-myself/.claude/worktrees/pr2`;
const WT_ROOT_MSYS = '/c/Users/u/WebstormProjects/main/plan-for-myself/.claude/worktrees/pr2';
const WORKTREE_HINT_CASES = [
  [`cd ${WT_ROOT} && git status`, WT_MAIN, WT_ROOT, '워크트리 밖 세션이 워크트리로 옮겨 git → 안내'],
  [`cd ${WT_ROOT}/apps/web && git status`, WT_MAIN, WT_ROOT, '워크트리 하위 폴더로 옮겨도 루트를 짚는다'],
  [`cd ${WT_MAIN}/backlog && git status`, WT_MAIN, null, '워크트리가 아닌 폴더로 옮기면 안내 없음'],
  [`cd ${WT_ROOT}/apps/web && git status`, WT_ROOT, null, '세션이 이미 그 워크트리 안이면 안내 없음'],
  [`cd ${WT_ROOT}/apps/web && git status`, `${WT_ROOT}/apps/web/src`, null, '세션이 그 워크트리 하위 폴더여도 안내 없음'],
  [`cd ${WT_ROOT} && git status`, `${WT_MAIN}/plan-for-myself/.claude/worktrees/pr1`, WT_ROOT, '다른 워크트리 안의 세션 → 안내'],
  [`cd ${WT_ROOT} && git status`, `${WT_ROOT}2`, WT_ROOT, '이름이 앞부분만 같은 워크트리는 그 워크트리가 아니다'],
  ['cd plan-for-myself/.claude/worktrees/pr2 && git status', WT_MAIN, WT_ROOT, '상대 경로는 세션 폴더 기준으로 푼다'],
  [`cd ${WT_ROOT_MSYS} && git status`, WT_MAIN, WT_ROOT, 'Git Bash 경로 표기도 잡는다'],
  [`W=${WT_ROOT_MSYS}/apps/web; ls $W; cd $W; git status`, WT_MAIN, WT_ROOT, '같은 명령에서 대입한 변수 경로를 따라간다'],
  [`cd ${WT_ROOT}; cd ${WT_MAIN}/backlog; git status`, WT_MAIN, WT_ROOT, '앞의 이동이 워크트리면 뒤에 다른 곳으로 옮겨도 안내'],
  [`cd $UNSET && git status`, WT_MAIN, null, '못 푼 변수는 안내 없음'],
  [`Set-Location ${WT_ROOT}; git status`, WT_MAIN, WT_ROOT, 'Set-Location도 같다'],
  [`cd ${WT_MAIN}/plan-for-myself/.Claude/Worktrees/pr2 && git status`, WT_MAIN, `${WT_MAIN}/plan-for-myself/.Claude/Worktrees/pr2`, '대소문자만 다른 표기도 잡는다'],
  ['cd .claude/worktrees/inner && git status', WT_ROOT, `${WT_ROOT}/.claude/worktrees/inner`, '워크트리 안의 워크트리는 가장 안쪽 루트를 짚는다'],
];

// 파일도 명령도 아닌 payload를 보는 hook들. 도구 이름과 인자 모양만으로 판정이 끝난다.
// [hook 파일, payload, 기대 판정, 설명]
const TOOL_CASES = [
  ['check-git-ref-slug.mjs', { tool_name: 'EnterWorktree', tool_input: { name: '파일-정리' } }, 'deny', 'EnterWorktree 한글 이름'],
  ['check-git-ref-slug.mjs', { tool_name: 'EnterWorktree', tool_input: { name: 'file-layout' } }, 'pass', 'EnterWorktree 영문 슬러그'],
  // code-review는 메인만 돈다. 서브에이전트의 도구 호출에만 agent_id가 실려 온다.
  ['check-code-review-caller.mjs', { tool_name: 'Skill', tool_input: { skill: 'ac:code-review' }, agent_id: 'a4bec0644659e5080', agent_type: 'general-purpose' }, 'deny', '서브에이전트가 ac:code-review → 차단'],
  ['check-code-review-caller.mjs', { tool_name: 'Skill', tool_input: { skill: '/ac:code-review' }, agent_id: 'areviewer-e97f90164e618f3d' }, 'deny', '앞에 슬래시가 붙어도 차단'],
  ['check-code-review-caller.mjs', { tool_name: 'Skill', tool_input: { skill: 'apps/web:code-review' }, agent_id: 'a4bec0644659e5080' }, 'pass', '접두가 붙은 다른 code-review는 통과'],
  ['check-code-review-caller.mjs', { tool_name: 'Skill', tool_input: { skill: 'ac:code-review' } }, 'pass', '메인이 ac:code-review → 통과'],
  ['check-code-review-caller.mjs', { tool_name: 'Skill', tool_input: { skill: 'code-review' }, agent_id: 'a4bec0644659e5080' }, 'pass', '접두 없는 code-review(Claude Code 내장)는 통과'],
  ['check-code-review-caller.mjs', { tool_name: 'Skill', tool_input: { skill: 'prompt-review' }, agent_id: 'a4bec0644659e5080' }, 'pass', '서브에이전트의 다른 스킬 → 통과'],
  // added-comments.mjs는 code-review 리뷰어만 돌린다. 레포 원본을 시험하는 실행은 통과.
  ['check-added-comments-caller.mjs', { tool_name: 'Bash', tool_input: { command: 'git diff main...HEAD | node /home/u/.claude/skills/code-review/scripts/added-comments.mjs' } }, 'deny', '메인이 배포된 스크립트 실행 → 차단'],
  ['check-added-comments-caller.mjs', { tool_name: 'PowerShell', tool_input: { command: 'git diff main...HEAD | node "C:\\Users\\u\\.claude\\skills\\code-review\\scripts\\added-comments.mjs"' } }, 'deny', '메인이 PowerShell로 실행 → 차단'],
  ['check-added-comments-caller.mjs', { tool_name: 'Bash', tool_input: { command: 'git diff main...HEAD | node --no-warnings /home/u/.claude/skills/code-review/scripts/added-comments.mjs' } }, 'deny', 'node 옵션이 끼어도 차단'],
  ['check-added-comments-caller.mjs', { tool_name: 'PowerShell', tool_input: { command: 'git diff main...HEAD | node "C:\\Users\\John Doe\\.claude\\skills\\code-review\\scripts\\added-comments.mjs"' } }, 'deny', '따옴표 안 경로에 공백이 있어도 차단'],
  ['check-added-comments-caller.mjs', { tool_name: 'Bash', tool_input: { command: 'git diff main...HEAD | node /home/u/.claude/skills/code-review/scripts/added-comments.mjs' }, agent_id: 'areviewer-e97f90164e618f3d' }, 'pass', '리뷰어 팀원의 실행 → 통과'],
  ['check-added-comments-caller.mjs', { tool_name: 'Bash', tool_input: { command: 'git diff HEAD~1 | node plugins/ac/skills/code-review/scripts/added-comments.mjs' } }, 'pass', '레포 원본 시험 실행 → 통과'],
  ['check-added-comments-caller.mjs', { tool_name: 'Bash', tool_input: { command: 'git log --oneline -- plugins/ac/skills/code-review/scripts/added-comments.mjs' } }, 'pass', '스크립트 이름만 든 git 명령 → 통과'],
  ['check-added-comments-caller.mjs', { tool_name: 'Bash', tool_input: { command: 'git commit a.md -m "메인은 node {{skill_dir}}/scripts/added-comments.mjs 를 돌리지 않는다"' } }, 'pass', '커밋 메시지 안의 인용은 실행이 아니다'],
  ['check-added-comments-caller.mjs', { tool_name: 'Bash', tool_input: { command: 'rg -n "node .*added-comments.mjs" deploy' } }, 'pass', '검색어 안의 인용은 실행이 아니다'],
  ['check-added-comments-caller.mjs', { tool_name: 'Bash', tool_input: { command: 'git diff | node /home/u/.claude/skills/code-review/scripts/added-comments.mjs; ls plugins/ac/skills/code-review/scripts/added-comments.mjs' } }, 'deny', '원본 경로를 곁들여 적어도 배포본 실행은 차단'],
  ['check-added-comments-caller.mjs', { tool_name: 'Monitor', tool_input: { command: 'git diff | node /home/u/.claude/skills/code-review/scripts/added-comments.mjs' } }, 'deny', 'Monitor로 실행해도 차단'],
  ['check-added-comments-caller.mjs', { tool_name: 'PowerShell', tool_input: { command: 'git diff | & node "C:\\Users\\u\\.claude\\skills\\code-review\\scripts\\added-comments.mjs"' } }, 'deny', 'PowerShell 호출 연산자를 붙여도 차단'],
  ['check-added-comments-caller.mjs', { tool_name: 'Bash', tool_input: { command: 'git diff | NODE_NO_WARNINGS=1 node /home/u/.claude/skills/code-review/scripts/added-comments.mjs' } }, 'deny', '환경변수를 앞에 붙여도 차단'],
  ['check-added-comments-caller.mjs', { tool_name: 'Bash', tool_input: { command: 'git diff | node --require ./x.cjs /home/u/.claude/skills/code-review/scripts/added-comments.mjs' } }, 'deny', '값을 먹는 node 옵션이 있어도 차단'],
  ['check-added-comments-caller.mjs', { tool_name: 'Bash', tool_input: { command: 'env FOO=1 node /home/u/.claude/skills/code-review/scripts/added-comments.mjs' } }, 'deny', 'env로 감싸도 차단'],
  ['check-added-comments-caller.mjs', { tool_name: 'Bash', tool_input: { command: '(git diff | node /home/u/.claude/skills/code-review/scripts/added-comments.mjs)' } }, 'deny', '서브셸 괄호 안이어도 차단'],
  ['check-added-comments-caller.mjs', { tool_name: 'Bash', tool_input: { command: 'git diff | time node /home/u/.claude/skills/code-review/scripts/added-comments.mjs' } }, 'deny', 'time으로 감싸도 차단'],
  ['check-added-comments-caller.mjs', { tool_name: 'Bash', tool_input: { command: '(git diff | node plugins/ac/skills/code-review/scripts/added-comments.mjs)' } }, 'pass', '서브셸 안의 레포 원본 시험 실행 → 통과'],
  ['check-added-comments-caller.mjs', { tool_name: 'Bash', tool_input: { command: 'git diff | node /c/Users/u/WebstormProjects/main/ai-contexts/plugins/ac/skills/code-review/scripts/added-comments.mjs' } }, 'deny', 'plugin 원본을 절대 경로로(스킬이 내는 꼴) 실행 → 차단'],
  ['check-added-comments-caller.mjs', { tool_name: 'PowerShell', tool_input: { command: 'git diff | node "C:\\Users\\u\\WebstormProjects\\main\\ai-contexts\\plugins\\ac\\skills\\code-review\\scripts\\added-comments.mjs"' } }, 'deny', 'plugin 원본 절대 경로를 PowerShell로 실행 → 차단'],
  ['check-added-comments-caller.mjs', { tool_name: 'Bash', tool_input: { command: 'git diff | node ./plugins/ac/skills/code-review/scripts/added-comments.mjs' } }, 'pass', './로 시작하는 레포 상대 경로 시험 실행 → 통과'],

  // 측정 에이전트에 기대가 새는 것을 막는다. 「측정 지시서」로 여는 프롬프트는 표만 담아야 한다.
  [
    'check-blind-measure-prompt.mjs',
    { tool_name: 'Agent', tool_input: { prompt: '측정 지시서\n| 대상 | 입력 |\n| --- | --- |\n| a.md | x |' } },
    'pass',
    '표만 있으면 통과',
  ],
  [
    'check-blind-measure-prompt.mjs',
    { tool_name: 'Agent', tool_input: { prompt: '측정 지시서\n| 대상 | 입력 |\n문서는 A가 맞다고 주장한다.' } },
    'deny',
    '산문 한 줄이 곧 누출 경로다',
  ],
  [
    'check-blind-measure-prompt.mjs',
    { tool_name: 'Agent', tool_input: { prompt: '측정 지시서\n\n| 대상 | 입력 |\n\n| --- | --- |\n' } },
    'pass',
    '빈 줄은 산문으로 세지 않는다',
  ],
  [
    'check-blind-measure-prompt.mjs',
    { tool_name: 'Agent', tool_input: { prompt: '일반 조사 지시\n무엇이든 산문으로 적는다.' } },
    'pass',
    '첫 줄이 마커가 아니면 보지 않는다',
  ],
];

// --- 브라우저 쓰기 차단 ---
// 이 훅은 "지금 이 탭이 어느 사이트인가"를 상태 파일로만 판정한다. 기록의 신선도·배치 안의
// 이동까지 판정에 걸리므로, 명령 문자열 대신 상태 파일을 깔아두고 payload를 흘린다.
const BROWSER_HOOK = 'check-browser-write-policy.mjs';
const BLOCKED_TAB = 100; // 차단 도메인, 방금 기록됨
const FREE_TAB = 200; // 허용 도메인, 방금 기록됨
const STALE_TAB = 300; // 차단 도메인이지만 기록이 낡음
const LOOPBACK_TAB = 400; // 사용자 dev 서버(localhost)
const BLOCKED_URL = 'https://securities.miraeasset.com/';
const SUBAGENT = { agent_id: 'a-test-subagent' };

const chrome = (name, input) => ({ tool_name: `mcp__claude-in-chrome__${name}`, tool_input: input });
const batch = (...actions) => chrome('browser_batch', { actions });

// [payload, 기대 판정, 설명]
const BROWSER_CASES = [
  [chrome('computer', { action: 'left_click', coordinate: [10, 10], tabId: BLOCKED_TAB }), 'deny', '차단 도메인의 클릭'],
  [chrome('computer', { action: 'type', text: '100', tabId: BLOCKED_TAB }), 'deny', '차단 도메인의 입력'],
  [chrome('computer', { action: 'key', text: 'Return', tabId: BLOCKED_TAB }), 'deny', '차단 도메인의 키 입력'],
  [chrome('form_input', { tabId: BLOCKED_TAB, ref: 'ref_1', value: 'x' }), 'deny', '차단 도메인의 폼 입력'],
  [chrome('javascript_tool', { tabId: BLOCKED_TAB, code: '1' }), 'deny', '차단 도메인의 스크립트 실행'],
  [chrome('file_upload', { tabId: BLOCKED_TAB, ref: 'ref_1', paths: ['a.txt'] }), 'deny', '차단 도메인의 파일 업로드'],
  [chrome('upload_image', { tabId: BLOCKED_TAB, ref: 'ref_1', imageId: 'img_1' }), 'deny', '차단 도메인의 이미지 업로드'],
  [chrome('shortcuts_execute', { tabId: BLOCKED_TAB, command: 'summarize' }), 'deny', '차단 도메인의 단축 실행'],

  // 읽기는 그대로 통과해야 한다 — 막히면 "같이 보며 해설"이라는 목적 자체가 없어진다.
  [chrome('computer', { action: 'screenshot', tabId: BLOCKED_TAB }), 'pass', '차단 도메인도 스크린샷은 통과'],
  [chrome('computer', { action: 'scroll', scroll_direction: 'down', coordinate: [10, 10], tabId: BLOCKED_TAB }), 'pass', '스크롤은 읽기'],
  [chrome('computer', { action: 'hover', coordinate: [10, 10], tabId: BLOCKED_TAB }), 'pass', 'hover는 읽기'],
  [chrome('read_page', { tabId: BLOCKED_TAB }), 'pass', 'read_page는 통과'],
  [chrome('navigate', { url: BLOCKED_URL, tabId: BLOCKED_TAB }), 'pass', '차단 도메인으로의 이동 자체는 통과'],

  // 판정 기준이 tabId가 아니라 URL임을 고정한다.
  [chrome('computer', { action: 'left_click', coordinate: [10, 10], tabId: FREE_TAB }), 'pass', '허용 도메인의 클릭'],

  // 기록을 못 믿는 경우는 통과가 아니라 거부다.
  [chrome('computer', { action: 'left_click', coordinate: [10, 10], tabId: STALE_TAB }), 'deny', '기록이 낡으면 거부'],
  [chrome('computer', { action: 'left_click', coordinate: [10, 10], tabId: 999 }), 'deny', '기록 없는 탭은 거부'],
  [chrome('computer', { action: 'left_click', coordinate: [10, 10] }), 'deny', 'tabId가 없으면 거부'],

  // 배치는 다른 도구를 담는 그릇이라 그 안까지 본다.
  [batch({ name: 'computer', input: { action: 'left_click', coordinate: [10, 10], tabId: BLOCKED_TAB } }), 'deny', '배치에 담은 클릭도 거부'],
  [batch({ name: 'computer', input: { action: 'screenshot', tabId: BLOCKED_TAB } }), 'pass', '배치에 담은 읽기는 통과'],
  [
    batch(
      { name: 'navigate', input: { url: BLOCKED_URL, tabId: FREE_TAB } },
      { name: 'computer', input: { action: 'left_click', coordinate: [10, 10], tabId: FREE_TAB } },
    ),
    'deny',
    '배치 안에서 차단 도메인으로 옮긴 뒤의 클릭도 거부',
  ],
  [
    batch(
      { name: 'navigate', input: { url: 'https://www.google.com/', tabId: BLOCKED_TAB } },
      { name: 'computer', input: { action: 'left_click', coordinate: [10, 10], tabId: BLOCKED_TAB } },
    ),
    'pass',
    '배치 안에서 다른 도메인으로 옮기면 그 뒤 클릭은 통과',
  ],

  // 서브에이전트도 localhost 탭을 메인과 똑같이 다룬다 — 이 훅은 차단 도메인만 막는다.
  [{ ...chrome('computer', { action: 'left_click', coordinate: [10, 10], tabId: LOOPBACK_TAB }), ...SUBAGENT }, 'pass', '서브에이전트의 localhost 클릭은 통과'],
  [{ ...chrome('computer', { action: 'screenshot', tabId: LOOPBACK_TAB }), ...SUBAGENT }, 'pass', '서브에이전트의 localhost 스크린샷은 통과'],
  [{ ...chrome('get_page_text', { tabId: LOOPBACK_TAB }), ...SUBAGENT }, 'pass', '서브에이전트의 localhost 페이지 읽기는 통과'],
  [{ ...chrome('navigate', { url: 'http://localhost:3917/', tabId: FREE_TAB }), ...SUBAGENT }, 'pass', '서브에이전트의 localhost 이동은 통과'],
  [
    { ...batch(
      { name: 'navigate', input: { url: 'http://127.0.0.1:3000/', tabId: FREE_TAB } },
      { name: 'computer', input: { action: 'left_click', coordinate: [10, 10], tabId: FREE_TAB } },
    ), ...SUBAGENT },
    'pass',
    '서브에이전트가 배치 안에서 127.0.0.1로 옮긴 뒤의 클릭도 통과',
  ],
  [chrome('computer', { action: 'left_click', coordinate: [10, 10], tabId: LOOPBACK_TAB }), 'pass', '메인의 localhost 클릭은 통과'],
  [
    batch(
      { name: 'navigate', input: { url: 'back', tabId: FREE_TAB } },
      { name: 'computer', input: { action: 'left_click', coordinate: [10, 10], tabId: FREE_TAB } },
    ),
    'deny',
    '배치 안 뒤로가기 뒤의 클릭은 주소를 몰라 거부',
  ],
];

// 상태 파일을 임시 경로에 깔고 환경변수로 훅에 물린다(실제 기록을 건드리지 않는다).
//
// 이 변수는 process.env에 심지 않고 스폰마다 넘긴다. 전역에 심으면 함께 도는 다른 그룹의 훅까지
// 이 파일을 보게 되고, 반대로 넘기는 것을 빠뜨리면 훅이 사용자의 진짜 탭 기록을 읽어 판정한다.
// 그래서 fn에 파일 경로가 아니라 env 객체를 넘긴다 — 빠뜨리면 사용처에서 바로 눈에 띈다.
//
// 받아 적는 쪽(record-browser-tab-url) 검증은 상태 파일을 통째로 덮어쓰므로 별도 파일을 준다.
// 같은 파일을 쓰면 판정 케이스가 다 끝난 뒤에만 돌 수 있어 그룹 안에서 직렬 구간이 된다.
async function withBrowserStateFixture(fn) {
  const dir = await makeTempDir('browser-tab-state-');
  const file = path.join(dir, 'browser-tab-urls.json');
  const recordFile = path.join(dir, 'recorded-tab-urls.json');
  const now = Date.now();
  fs.writeFileSync(
    file,
    JSON.stringify({
      [BLOCKED_TAB]: { url: BLOCKED_URL, at: now },
      [FREE_TAB]: { url: 'https://www.google.com/', at: now },
      [STALE_TAB]: { url: BLOCKED_URL, at: now - 10 * 60 * 1000 },
      [LOOPBACK_TAB]: { url: 'http://localhost:3917/study-records/2026/10', at: now },
    }),
  );
  fs.writeFileSync(recordFile, '{}');
  try {
    return await fn({
      caseEnv: { CLAUDE_BROWSER_TAB_URLS_FILE: file },
      recordEnv: { CLAUDE_BROWSER_TAB_URLS_FILE: recordFile },
      recordFile,
    });
  } finally {
    await removeTempDir(dir);
  }
}

// 받아 적는 쪽이 깨지면 판정 쪽은 전부 거부로 흐른다(조용한 통과는 없지만 브라우저 작업이
// 통째로 막힌다). 실제 응답 원문 꼴로 기록이 남는지 고정한다.
const TAB_CONTEXT_RESPONSE = [
  'Navigated to https://example.com/',
  '',
  'Tab Context:',
  '- Executed on tabId: 2031789807',
  '- Available tabs:',
  '  • tabId 2031789807: "example.com" ("https://example.com/")',
  '  • tabId 555: "미래에셋증권" ("https://securities.miraeasset.com/main")',
].join('\n');

function runHook(file, command, options) {
  return runHookPayload(file, { tool_name: 'Bash', tool_input: { command } }, options);
}

// plugin ac의 hooks.json이 훅을 부르는 꼴(`node "<파일>"`)과 같게 띄운다. 꼴이 다르면 argv[1]로 직접 실행을 가르는
// 훅이 실제로는 꺼져 있어도 여기서는 돈다(check-table-render가 그렇게 배포 뒤 한 번도 판정을 안 냈다).
function hookImportArgs(file) {
  return [path.join(hooksDir, file)];
}

function runHookPayload(file, payload, { env } = {}) {
  return new Promise((resolve, reject) => {
    const child = childProcess.spawn(process.execPath, hookImportArgs(file), {
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
      // 셸 폴더를 물려받으면 payload에 cwd가 없는 사례의 레포 등급이 검증을 돌린 폴더로 정해진다.
      // FREE 레포(backlog 등)에서는 push 정책이 통째로 빠져 결과가 갈리므로 비-git 폴더로 고정한다.
      cwd: os.tmpdir(),
      // 반드시 merge한다. 치환하면 PATH·SystemRoot·USERPROFILE이 사라져 훅 안의 git 호출이 전부
      // 실패하는데, 그 실패를 삼키고 통과시키는 훅이 있어(check-md-section-refs) 증상이 FAIL이
      // 아니라 '조용한 pass'로 나타난다.
      env: env ? { ...process.env, ...env } : process.env,
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;

    // 청크 경계가 한글 UTF-8 3바이트를 가르면 판정 JSON이 깨진다 — 훅 사유는 전부 한글이고
    // 길다. setEncoding은 StringDecoder를 물려 경계를 이어 붙인다.
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    // 두 스트림 다 비워야 한다. 파이프로 열어 놓고 안 읽으면 버퍼가 차는 순간 자식이 멈춰 close가
    // 오지 않는다 — 병렬로 돌릴 때 실제로 걸린다.
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, HOOK_TIMEOUT_MS);

    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    // exit이 아니라 close다 — exit은 파이프가 비워지기 전에 오므로 판정 본문을 놓친다.
    child.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) {
        resolve({ decision: `<시간 초과: ${HOOK_TIMEOUT_MS}ms>`, stderr });
        return;
      }
      resolve({ ...decisionOf(stdout, code), stderr });
    });

    // 훅이 payload를 다 읽기 전에 끝나면 이 write가 EPIPE로 깨진다. spawnSync는 삼켜주던 것이라
    // 그냥 두면 정상 판정에서도 예외가 난다.
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(payload));
  });
}

function decisionOf(stdout, code) {
  // 훅이 죽어도 stdout이 비면 아래에서 'pass'가 되어 통과 기대 케이스와 구분되지 않는다.
  // 절반 가까운 케이스가 pass 기대라 그대로 두면 아무 증상 없이 검증이 비어버린다.
  if (code !== 0) return { decision: `<훅 비정상 종료: exit ${code}>` };

  const out = stdout.trim();
  if (!out) return { decision: 'pass' };
  let parsed;
  try {
    parsed = JSON.parse(out);
  } catch {
    // 앞뒤를 함께 보여준다 — 출력이 잘린 것인지 애초에 JSON이 아닌 것인지 여기서 갈린다.
    return { decision: `<파싱 불가(${out.length}자): ${out.slice(0, 80)} … ${out.slice(-40)}>` };
  }
  const decided = parsed.hookSpecificOutput?.permissionDecision;
  if (decided) return { decision: decided, reason: parsed.hookSpecificOutput.permissionDecisionReason || '' };
  // 차단하지 않고 컨텍스트만 주입하는 hook은 permissionDecision을 내지 않는다. 그대로 두면
  // '조용히 통과'와 구분되지 않아 발동 여부를 검증할 수 없으므로 별도 판정으로 뽑는다.
  if (parsed.hookSpecificOutput?.additionalContext) {
    return { decision: 'context', reason: parsed.hookSpecificOutput.additionalContext };
  }
  return { decision: 'pass' };
}

// 케이스를 겹쳐 돌리되 결과는 입력 순서대로 담는다. 출력 줄과 순서가 직렬일 때와 같아야
// 리팩토링 전후를 그대로 대조할 수 있다.
async function runCases(cases, run, { concurrency = CONCURRENCY } = {}) {
  const results = new Array(cases.length);
  let cursor = 0;

  const worker = async () => {
    while (cursor < cases.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await run(cases[index], index);
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, cases.length) }, worker));
  return toReport(results);
}

// 판정 하나를 결과 객체로. failLine은 사유 문구까지 보는 케이스처럼 FAIL 줄 형식이 다른 곳용이다.
function judge(label, decision, expected, stderr, { ok = decision === expected, failLine } = {}) {
  return { ok, label, decision, stderr, failLine };
}

function toReport(results) {
  const lines = [];
  const failures = [];
  for (const { ok, label, decision, stderr, failLine } of results) {
    if (ok) {
      lines.push({ text: `  PASS  ${label}` });
      continue;
    }
    lines.push({ text: failLine || `  FAIL  ${label} — 실제: ${decision}`, error: true });
    if (stderr) lines.push({ text: `        stderr: ${stderr.trim().split('\n')[0]}`, error: true });
    failures.push(label);
  }
  return { lines, failures };
}

// 미등록 파일 경고는 명령 문자열만으로 판정되지 않는다 — 실제 레포 상태를 봐야 한다.
// tracked 하나, untracked 하나를 가진 임시 레포를 만들어 판정을 고정한다.
async function withUntrackedFixture(fn) {
  const dir = await makeTempDir('hook-policy-fixture-');
  try {
    await runGit(['init', '-q'], dir);
    fs.writeFileSync(path.join(dir, 'tracked.txt'), 'a\n');
    await runGit(['add', 'tracked.txt'], dir);
    await runGit([...COMMIT_AS, 'commit', '-q', '-m', 'init', 'tracked.txt'], dir);
    fs.writeFileSync(path.join(dir, 'new.txt'), 'b\n');
    return await fn(dir.replace(/\\/g, '/'));
  } finally {
    await removeTempDir(dir);
  }
}

const untrackedCases = (dir) => [
  ['check-git-commit-policy.mjs', `git -C ${dir} commit . -m "x"`, 'ask', '경로 안의 미등록 파일을 알린다'],
  ['check-git-commit-policy.mjs', `git -C ${dir} commit tracked.txt -m "x"`, 'pass', '미등록 파일이 없는 경로는 조용하다'],
];

// 레포 등급(`repo-tiers.mjs`)은 `--git-common-dir`로 레포 이름을 구하므로 진짜 git 레포가 있어야
// 판정된다. 등급마다 이름을 하나씩 만들어 — FREE `backlog`, 승인 `ai-contexts`, PR 전용 `some-client` —
// 같은 명령이 레포에 따라 갈리는지를 고정한다. 보호 브랜치로 체크아웃된 상태여야 하므로 커밋까지 만든다.
// `knowledge-archive`는 같은 재료를 detached HEAD로 떼어둔 것이다 — 머지 훅이 "폴더를 못 정한 경우"를
// 차단하면서 detached HEAD를 오차단하지 않는지 가르려면 진짜 detached 레포가 필요하다.
// `client-fresh`·`client-seeded`는 bare 원격을 단 PR 전용 레포다 — 원격에 master가 없으면(첫 push)
// 통과, 있으면 차단인지 가른다. 케이스가 병렬로 돌아 한 레포에서 순서를 만들 수 없어 둘로 나눴다.
// 머지 훅은 현재 브랜치로 보호 여부를 보므로, 보호 브랜치 넷을 다 재려고 등급마다 master·develop·release
// 워크트리를 더 뜬다(main은 레포 자신). 워크트리도 `--git-common-dir`로 원본 이름을 받는다.
const PROTECTED_BRANCHES = ['master', 'main', 'develop', 'release'];

async function withFreeRepoFixture(fn) {
  const root = await makeTempDir('hook-free-repo-');
  try {
    const names = ['backlog', 'ai-contexts', 'knowledge-archive', 'some-client', 'client-fresh', 'client-seeded'];
    const made = {};
    // 레포는 서로 독립이라 함께 세운다 — 순서대로 세우면 git 스폰이 그대로 직렬이 된다.
    await Promise.all(names.map(async (name) => {
      const dir = path.join(root, name);
      fs.mkdirSync(dir);
      await runGit(['init', '-q', '-b', 'main'], dir);
      fs.writeFileSync(path.join(dir, 'a.txt'), 'a\n');
      await runGit(['add', 'a.txt'], dir);
      await runGit([...COMMIT_AS, 'commit', '-q', '-m', 'init', 'a.txt'], dir);
      if (name === 'knowledge-archive') await runGit(['checkout', '-q', '--detach', 'HEAD'], dir);
      if (name === 'client-fresh' || name === 'client-seeded') {
        const bare = path.join(root, `${name}-origin.git`);
        await runGit(['init', '-q', '--bare', bare], root);
        await runGit(['remote', 'add', 'origin', bare], dir);
        if (name === 'client-seeded') await runGit(['push', '-q', 'origin', 'main:master'], dir);
      }
      if (['backlog', 'ai-contexts', 'some-client'].includes(name)) {
        made[`${name}@main`] = dir.replace(/\\/g, '/');
        for (const branch of PROTECTED_BRANCHES.filter((b) => b !== 'main')) {
          const wt = path.join(root, `${name}-wt-${branch}`);
          await runGit(['worktree', 'add', '-q', '-b', branch, wt], dir);
          made[`${name}@${branch}`] = wt.replace(/\\/g, '/');
        }
      }
      // 머지를 돌려보낼 때 훅이 뽑는 「들어갈 커밋 목록」을 재려고 feature 브랜치에 커밋 하나를 둔다.
      if (name === 'ai-contexts') {
        await runGit(['checkout', '-q', '-b', 'feature'], dir);
        fs.writeFileSync(path.join(dir, 'b.txt'), 'b\n');
        await runGit(['add', 'b.txt'], dir);
        await runGit([...COMMIT_AS, 'commit', '-q', '-m', 'tidy-probe', 'b.txt'], dir);
        await runGit(['checkout', '-q', 'main'], dir);
        // 프롬프트 md를 더하는 브랜치(요구 줄 없음)와, 그 md가 낱말 검사에 걸리는 브랜치(경고 정리 줄 요구).
        // docs-warn-synced는 같은 경고를 담았지만 이미 origin/main에 들어간 커밋이다(다른 기기에서 머지·푸시한 경우).
        for (const [branch, body] of [['docs-clean', '# 문서\n\n깨끗한 문장이다.\n'], ['docs-warn', '# 문서\n\n대시 — 가 걸린다.\n'], ['docs-warn-synced', '# 문서\n\n대시 — 가 걸린다.\n']]) {
          await runGit(['checkout', '-q', '-b', branch, 'main'], dir);
          fs.mkdirSync(path.join(dir, 'plugins', 'ac', 'contexts'), { recursive: true });
          fs.writeFileSync(path.join(dir, 'plugins', 'ac', 'contexts', 'probe.md'), body);
          await runGit(['add', 'plugins/ac/contexts/probe.md'], dir);
          await runGit([...COMMIT_AS, 'commit', '-q', '-m', `${branch}-probe`, 'plugins/ac/contexts/probe.md'], dir);
          await runGit(['checkout', '-q', 'main'], dir);
        }
        await runGit(['update-ref', 'refs/remotes/origin/main', 'docs-warn-synced'], dir);
      }
      made[name] = dir.replace(/\\/g, '/');
    }));
    const notRepo = path.join(root, 'not-a-repo');
    fs.mkdirSync(notRepo);
    made['not-a-repo'] = notRepo.replace(/\\/g, '/');
    return await fn(made);
  } finally {
    await removeTempDir(root);
  }
}

// 등급마다 보호 브랜치 넷에 같은 push·merge를 돌린다. push는 refspec으로 대상을 정하므로 레포 자신에서,
// merge는 대상이 현재 브랜치라 그 브랜치의 워크트리에서 낸다.
const tierBranchCases = (repos) => PROTECTED_BRANCHES.flatMap((b) => [
  ['check-git-push-policy.mjs', `git -C ${repos.backlog} push origin unit/x:${b}`, 'pass', `FREE는 ${b} push 통과`],
  ['check-git-merge-policy.mjs', `git -C ${repos[`backlog@${b}`]} merge feature`, 'pass', `FREE는 ${b} merge 통과`],
  [
    'check-git-push-policy.mjs',
    `git -C ${repos['ai-contexts']} push origin unit/x:${b}`,
    'ask',
    `승인 등급은 ${b} push 승인 창`,
    { reasonIncludes: ['ai-contexts', `${b} 보호 브랜치`, 'unit/x'] },
  ],
  [
    'check-git-merge-policy.mjs',
    `git -C ${repos[`ai-contexts@${b}`]} merge feature`,
    'ask',
    `승인 등급은 ${b} merge 승인 창`,
    { reasonIncludes: ['ai-contexts', `${b} 보호 브랜치`, 'feature'] },
  ],
  [
    'check-git-push-policy.mjs',
    `git -C ${repos['some-client']} push origin unit/x:${b}`,
    'deny',
    `PR 전용은 ${b} push 차단`,
    { reasonIncludes: ['some-client', `${b} 보호 브랜치`, 'unit/x', 'PR'] },
  ],
  [
    'check-git-merge-policy.mjs',
    `git -C ${repos[`some-client@${b}`]} merge feature`,
    'deny',
    `PR 전용은 ${b} merge 차단`,
    { reasonIncludes: ['some-client', `${b} 보호 브랜치`, 'feature', 'PR'] },
  ],
]);

const freeRepoCases = (repos) => {
  const { backlog: free, 'ai-contexts': gated, 'knowledge-archive': detached, 'some-client': prOnly } = repos;
  return [
  ...tierBranchCases(repos),

  // FREE 레포 — 세 정책이 통째로 걷힌다.
  ['check-git-merge-policy.mjs', `git -C ${free} merge feature`, 'pass', 'FREE 레포는 보호 브랜치 머지도 통과'],
  ['check-git-merge-policy.mjs', `git -C ${free} cherry-pick abc123`, 'pass', 'FREE 레포는 체리픽도 통과'],
  ['check-git-merge-policy.mjs', `git -C ${free} branch -f main abc123`, 'pass', 'FREE 레포는 포인터 강제 이동도 통과'],
  ['check-git-push-policy.mjs', `git -C ${free} push origin main`, 'pass', 'FREE 레포는 보호 브랜치 push도 통과'],
  ['check-git-reset-policy.mjs', `git -C ${free} reset --hard`, 'pass', 'FREE 레포는 reset --hard도 통과'],
  ['check-git-push-policy.mjs', `cd ${free} && gh pr merge 3 --squash`, 'pass', 'FREE 레포는 gh pr merge도 통과'],

  // 승인·PR 전용 — 작업 브랜치 push는 통과, 보호 브랜치 push는 refspec 모양과 무관하게 승인 창(승인)·차단(PR 전용).
  ['check-git-push-policy.mjs', `git -C ${gated} push origin unit/x`, 'pass', '승인 등급도 작업 브랜치 push는 통과'],
  ['check-git-push-policy.mjs', `git -C ${prOnly} push -u origin unit/x`, 'pass', 'PR 전용도 작업 브랜치 push는 통과'],
  ['check-git-push-policy.mjs', `git -C ${gated} push`, 'ask', 'refspec 없으면 현재 브랜치(main)가 대상이라 승인 창'],
  [
    'check-git-push-policy.mjs',
    `git -C ${gated} push origin main`,
    'ask',
    '콜론 없는 refspec은 같은 이름의 로컬 브랜치가 들어간다',
    { reasonIncludes: ['main 보호 브랜치에 main을(를)'] },
  ],
  ['check-git-push-policy.mjs', `git -C ${gated} push -o ci.skip origin unit/x:master`, 'ask', '-o의 값을 원격 이름으로 읽지 않는다'],
  ['check-git-push-policy.mjs', `git -C ${gated} push origin +unit/x:master`, 'deny', '강제 표시 +가 붙어도 보호 브랜치로 읽는다'],
  ['check-git-push-policy.mjs', `git -C ${prOnly} push origin +master`, 'deny', '콜론 없는 refspec의 +도 벗긴다'],
  ['check-git-push-policy.mjs', `git -C ${gated} push --all origin`, 'deny', '--all은 보호 브랜치까지 함께 민다'],
  ['check-git-push-policy.mjs', `git -C ${gated} push --mirror origin`, 'deny', '승인 등급도 보호 브랜치 --mirror는 차단'],
  ['check-git-push-policy.mjs', `git -C ${gated} push --force origin main`, 'deny', '승인 등급도 보호 브랜치 --force는 차단'],
  ['check-git-push-policy.mjs', `git -C ${gated} push --force-with-lease origin main`, 'deny', '승인 등급도 보호 브랜치 --force-with-lease는 차단'],
  ['check-git-push-policy.mjs', `git -C ${gated} push -uf origin main`, 'deny', '승인 등급도 보호 브랜치 묶은 -f는 차단'],
  ['check-git-push-policy.mjs', `git -C ${gated} push origin --delete main`, 'deny', '승인 등급도 보호 브랜치 --delete는 차단'],
  ['check-git-push-policy.mjs', `git -C ${gated} push -d origin main`, 'deny', '승인 등급도 보호 브랜치 -d는 차단'],
  ['check-git-push-policy.mjs', `git -C ${gated} push origin :main`, 'deny', '승인 등급도 보호 브랜치 빈 소스 refspec 삭제는 차단'],
  ['check-git-push-policy.mjs', `git -C ${gated} push -u origin main`, 'ask', '-u는 강제·삭제가 아니라 승인 창'],
  ['check-git-push-policy.mjs', `git -C ${gated} push origin main`, 'deny', '서브에이전트의 보호 브랜치 push는 승인 창 대신 거부', { agentId: 'zz-probe', reasonIncludes: ['메인에 보고'] }],
  ['check-git-push-policy.mjs', `git -C ${gated} push origin main && git -C ${prOnly} push origin main`, 'deny', '승인 대상 뒤에 차단 대상이 섞이면 차단이 이긴다'],

  // 첫 push 예외 — 원격에 그 브랜치가 없을 때만. 빈 레포에는 PR을 받을 base가 없다.
  ['check-git-push-policy.mjs', `git -C ${repos['client-fresh']} push -u origin master`, 'pass', 'PR 전용이어도 원격에 master가 없으면 첫 push 통과'],
  ['check-git-push-policy.mjs', `git -C ${repos['client-seeded']} push -u origin master`, 'deny', '원격에 master가 있으면 같은 명령도 차단'],
  ['check-git-push-policy.mjs', `git -C ${repos['client-seeded']} push origin unit/x:release`, 'deny', '원격에 다른 브랜치가 있으면 없는 보호 브랜치를 새로 만들지 못한다'],
  ['check-git-push-policy.mjs', `git -C ${prOnly} push -u origin master`, 'deny', '원격을 조회 못 하면 첫 push로 보지 않는다'],

  // gh로 원격 PR 머지 — FREE가 아니면 차단한다.
  ['check-git-push-policy.mjs', `cd ${gated} && gh pr merge 3 --squash`, 'deny', '승인 등급은 gh pr merge 차단', { reasonIncludes: ['ai-contexts', 'gh'] }],
  ['check-git-push-policy.mjs', `cd ${prOnly} && gh pr merge 3`, 'deny', 'PR 전용은 gh pr merge 차단', { reasonIncludes: ['some-client'] }],
  ['check-git-push-policy.mjs', `gh pr merge 3 -R developer-choi/ai-contexts`, 'deny', '-R로 레포를 적으면 그 이름으로 판정'],
  [
    'check-git-push-policy.mjs',
    `cd ${free} && gh pr merge https://github.com/developer-choi/ai-contexts/pull/3 --squash`,
    'deny',
    'PR 링크를 넘기면 작업 폴더가 아니라 링크의 레포로 판정',
  ],
  ['check-git-push-policy.mjs', `cd ${gated} && gh pr merge 3 --repo developer-choi/backlog`, 'pass', '-R이 FREE 레포면 작업 폴더와 무관하게 통과'],
  // `pr` 앞에 레포 지정을 두는 순서도 gh가 받는다 — 그 값을 서브커맨드로 세면 호출이 통째로 빠진다.
  ['check-git-push-policy.mjs', `cd ${free} && gh -R developer-choi/ai-contexts pr merge 3`, 'deny', 'pr 앞의 -R 값으로 판정'],
  ['check-git-push-policy.mjs', `cd ${free} && gh --repo developer-choi/ai-contexts pr merge 3`, 'deny', 'pr 앞의 --repo 값으로 판정'],
  ['check-git-push-policy.mjs', `cd ${free} && gh --repo=developer-choi/ai-contexts pr merge 3`, 'deny', 'pr 앞의 --repo= 값으로 판정(원래 잡히던 꼴 — 회귀 방지)'],
  ['check-git-push-policy.mjs', `cd ${gated} && gh -R developer-choi/backlog pr merge 3`, 'pass', 'pr 앞의 -R이 FREE 레포면 통과'],
  ['check-git-push-policy.mjs', `gh api -X PUT repos/developer-choi/some-client/pulls/3/merge`, 'deny', 'gh api로 머지 엔드포인트를 불러도 차단'],
  ['check-git-push-policy.mjs', `cd ${gated} && gh api graphql -f query='mutation { mergePullRequest(input: {}) { clientMutationId } }'`, 'deny', 'GraphQL mergePullRequest도 차단'],
  // PR을 여는 호출은 등급과 무관하게, 「커밋 정리:」 줄이 없으면 들어갈 커밋 목록과 함께 돌려보낸다.
  [
    'check-git-push-policy.mjs',
    `cd ${gated} && gh pr create --title t --body b`,
    'deny',
    '「커밋 정리:」 줄 없는 gh pr create는 돌려보낸다',
    { description: 'PR을 연다', reasonIncludes: ['PR 생성', '커밋 정리:'] },
  ],
  ['check-git-push-policy.mjs', `cd ${gated} && gh pr create --title t --body b`, 'pass', '「커밋 정리:」 줄이 있으면 gh pr create 통과'],
  ...[
    ['gh pr new --title t --body b', 'pr new는 pr create의 별칭이다'],
    ['gh -R developer-choi/ai-contexts pr create --title t --body b', 'pr 앞의 -R'],
    ['gh --repo developer-choi/ai-contexts pr create --title t --body b', 'pr 앞의 --repo'],
    ['gh --repo=developer-choi/ai-contexts pr create --title t --body b', 'pr 앞의 --repo=(원래 잡히던 꼴 — 회귀 방지)'],
  ].map(([gh, note]) => [
    'check-git-push-policy.mjs',
    `cd ${gated} && ${gh}`,
    'deny',
    `${note}도 「커밋 정리:」 줄이 없으면 돌려보낸다`,
    { description: 'PR을 연다', reasonIncludes: ['PR 생성', '커밋 정리:'] },
  ]),
  ['check-git-push-policy.mjs', `cd ${gated} && gh -R developer-choi/ai-contexts pr new --title t --body b`, 'pass', 'pr 앞의 -R·pr new도 「커밋 정리:」 줄이 있으면 통과'],
  [
    'check-git-push-policy.mjs',
    `cd ${free} && gh pr create --title t --body b`,
    'deny',
    'FREE 레포도 PR 생성은 커밋 정리를 요구한다',
    { description: 'PR을 연다', reasonIncludes: ['커밋 정리:'] },
  ],
  [
    'check-git-push-policy.mjs',
    `cd ${repos['client-seeded']} && gh pr create -B master --title t --body b`,
    'deny',
    '-B로 적은 기준 브랜치로 커밋 목록을 뽑는다',
    { description: 'PR을 연다', reasonIncludes: ['origin/master..HEAD'] },
  ],
  [
    'check-git-push-policy.mjs',
    `gh api repos/developer-choi/some-client/pulls -f title=t -f head=x -f base=main`,
    'deny',
    'gh api로 PR을 만들어도 돌려보낸다',
    { description: 'PR을 연다', reasonIncludes: ['커밋 정리:', 'origin/main..x'] },
  ],
  ['check-git-push-policy.mjs', `gh api repos/developer-choi/some-client/pulls`, 'pass', 'PR 목록 조회(GET)는 통과', { description: 'PR 목록' }],
  [
    'check-git-push-policy.mjs',
    `cd ${gated} && gh api graphql -f query='mutation { createPullRequest(input: {}) { clientMutationId } }'`,
    'deny',
    'GraphQL createPullRequest도 돌려보낸다',
    { description: 'PR을 연다', reasonIncludes: ['커밋 정리:'] },
  ],
  [
    'check-git-push-policy.mjs',
    `cd ${gated} && gh pr create --title t`,
    'deny',
    'description 키가 없어도 「커밋 정리:」 줄을 요구한다',
    { description: null, reasonIncludes: ['커밋 정리:'] },
  ],
  ['check-git-push-policy.mjs', `cd ${gated} && gh pr list`, 'pass', 'PR을 안 여는 gh pr은 요구하지 않는다', { description: 'PR 목록' }],
  ['check-git-push-policy.mjs', `cd ${gated} && gh pr view 3`, 'pass', 'PR 조회는 막지 않는다'],
  [
    'check-git-push-policy.mjs',
    `cd ${repos['not-a-repo']} && gh pr merge 3`,
    'deny',
    '레포를 못 정하면 PR 전용으로 본다',
    { reasonIncludes: ['레포 이름 미확인'] },
  ],

  // 한 명령에 merge와 push가 섞이면 두 훅이 각각 승인을 요구한다.
  ['check-git-push-policy.mjs', `git -C ${gated} merge feature && git -C ${gated} push origin main`, 'ask', 'merge 승인 대상과 섞인 push도 승인 창'],

  // reset은 승인·PR 전용 모두 --soft만.
  ['check-git-reset-policy.mjs', `git -C ${prOnly} reset --hard`, 'deny', 'PR 전용은 reset --hard 차단'],
  ['check-git-reset-policy.mjs', `git -C ${gated} reset --soft HEAD~1`, 'pass', '승인 등급도 reset --soft는 통과'],
  ['check-git-reset-policy.mjs', `git -C ${prOnly} reset --soft HEAD~1`, 'pass', 'PR 전용도 reset --soft는 통과'],

  // 폴더를 옮긴 뒤의 git — 호출마다 그 시점의 폴더로 판정한다(사유는 git-command-parser.mjs의 trackFolder 주석).
  ['check-git-push-policy.mjs', `pushd ${gated} && git push origin unit/x:master`, 'ask', 'pushd로 옮긴 승인 레포의 보호 브랜치 push는 승인 창', { sessionCwd: free }],
  ['check-git-push-policy.mjs', `Set-Location ${gated}; git push origin unit/x:master`, 'ask', 'Set-Location으로 옮겨도 승인 창', { sessionCwd: free }],
  ['check-git-push-policy.mjs', `Set-Location -Path "${prOnly}"; git push origin unit/x:master`, 'deny', '-Path·따옴표로 넘겨도 차단', { sessionCwd: free }],
  ['check-git-push-policy.mjs', `sl ${gated}; git push origin unit/x:master`, 'ask', 'sl 별칭도 승인 창', { sessionCwd: free }],
  ['check-git-push-policy.mjs', `pushd ${gated} && gh pr merge 3 --squash`, 'deny', 'pushd 뒤 gh pr merge도 옮긴 레포로 판정', { sessionCwd: free }],
  ['check-git-reset-policy.mjs', `pushd ${prOnly} && git reset --hard`, 'deny', 'pushd로 옮긴 PR 전용 레포의 reset --hard 차단', { sessionCwd: free }],
  ['check-git-reset-policy.mjs', `Set-Location ${gated}; git reset --hard`, 'deny', 'Set-Location으로 옮긴 승인 레포의 reset --hard 차단', { sessionCwd: free }],
  ['check-git-merge-policy.mjs', `Set-Location ${prOnly}; git merge feature`, 'deny', '머지 훅도 Set-Location을 읽는다', { sessionCwd: free }],
  ['check-git-push-policy.mjs', 'cd ../ai-contexts && git push origin unit/x:master', 'ask', '상대 경로는 세션 폴더 기준으로 푼다', { sessionCwd: free }],
  // git 뒤의 이동·되돌아온 이동은 그 git의 폴더가 아니다 — 명령 전체에서 폴더 하나만 뽑으면 FREE 면제를 탄다.
  ['check-git-push-policy.mjs', `git push origin unit/x:master\nSet-Location ${free}`, 'ask', 'git 뒤의 이동은 그 git의 폴더가 아니다', { sessionCwd: gated }],
  ['check-git-push-policy.mjs', `pushd ${free}\npopd\ngit push origin unit/x:master`, 'ask', 'popd로 돌아온 뒤의 git은 세션 폴더', { sessionCwd: gated }],
  ['check-git-reset-policy.mjs', `git reset --hard; Set-Location ${free}`, 'deny', 'reset 뒤의 이동도 면제 근거가 아니다', { sessionCwd: gated }],
  ['check-git-reset-policy.mjs', 'cd - && git reset --hard', 'deny', '옮긴 폴더를 못 정하면 면제하지 않는다', { sessionCwd: free }],  // 반대 방향 — 과차단이 없는지. 승인 레포 세션에서 FREE 레포로 옮기면 면제된다.
  ['check-git-push-policy.mjs', `Set-Location ${free}; git push origin unit/x:main`, 'pass', 'FREE 레포로 옮긴 push는 통과', { sessionCwd: gated }],
  ['check-git-reset-policy.mjs', `pushd ${free} && git reset --hard`, 'pass', 'FREE 레포로 옮긴 reset --hard는 통과', { sessionCwd: gated }],

  // 승인 등급 — 머지는 승인 창, rebase 등 나머지는 차단 유지. 승인 창 사유에 레포·대상 브랜치·들어갈 브랜치가 보여야 한다.
  [
    'check-git-merge-policy.mjs',
    `git -C ${gated} merge feature`,
    'ask',
    '승인 등급 보호 브랜치 머지는 승인 창',
    { reasonIncludes: ['ai-contexts', 'main', 'feature'] },
  ],
  [
    'check-git-merge-policy.mjs',
    `git -C ${gated} merge feature`,
    'deny',
    '서브에이전트의 보호 브랜치 머지는 승인 창 대신 거부',
    { agentId: 'zz-probe', reasonIncludes: ['메인에 보고', 'feature'] },
  ],
  // 승인 창에는 명령과 설명만 보이므로, 설명이 여러 줄 요약이 아니면 승인 창 대신 돌려보낸다.
  [
    'check-git-merge-policy.mjs',
    `git -C ${gated} merge feature`,
    'deny',
    '한 줄 설명의 승인 등급 머지는 요약을 요구하며 돌려보낸다',
    { description: 'feature를 main에 머지', reasonIncludes: ['description', '요약'] },
  ],
  [
    'check-git-merge-policy.mjs',
    `git -C ${gated} merge feature`,
    'deny',
    '설명이 없어도 돌려보낸다',
    { description: '', reasonIncludes: ['요약'] },
  ],
  [
    'check-git-merge-policy.mjs',
    `git -C ${gated} merge feature`,
    'deny',
    '빈 줄은 세지 않는다 — 내용 있는 줄 3줄이면 돌려보낸다',
    { description: '무엇: feature\n\n왜: 시험\n\n확인: 통과', reasonIncludes: ['4줄'] },
  ],
  [
    'check-git-merge-policy.mjs',
    `git -C ${gated} merge feature`,
    'ask',
    '내용 있는 줄 4줄이면 승인 창',
    { description: '무엇: feature\n왜: 시험\n확인: 통과\n커밋 정리: 1개' },
  ],
  // 들어갈 커밋을 정리했다는 줄이 없으면, 훅이 뽑은 커밋 목록과 함께 돌려보낸다.
  [
    'check-git-merge-policy.mjs',
    `git -C ${gated} merge feature`,
    'deny',
    '요약이 넉넉해도 「커밋 정리:」 줄이 없으면 커밋 목록과 함께 돌려보낸다',
    { description: '무엇: feature\n왜: 시험\n확인: 통과\n되돌리기: revert', reasonIncludes: ['커밋 정리:', 'tidy-probe'] },
  ],
  // 경고형 검사에 걸리는 파일이 들어가는 머지는 「경고 정리:」 줄을 요구한다. 프롬프트 md가 들어가도
  // 리뷰 줄은 요구하지 않는다(리뷰는 md를 고친 직후에 하고, 머지는 사용자가 승인 창에서 본다).
  [
    'check-git-merge-policy.mjs',
    `git -C ${gated} merge docs-clean`,
    'ask',
    '프롬프트 md가 들어가도 경고가 없으면 리뷰 줄 없이 승인 창',
    { description: MERGE_SUMMARY },
  ],
  [
    'check-git-merge-policy.mjs',
    `git -C ${gated} merge docs-warn`,
    'deny',
    '경고형 검사에 걸리는 파일이 들어가면 「경고 정리:」 줄이 없을 때 걸린 내용과 함께 돌려보낸다',
    { description: MERGE_SUMMARY, reasonIncludes: ['경고 정리:', 'check-wording.mjs', 'probe.md'] },
  ],
  [
    'check-git-merge-policy.mjs',
    `git -C ${gated} merge docs-warn`,
    'ask',
    '「경고 정리:」 줄이 있으면 승인 창',
    { description: `${MERGE_SUMMARY}\n경고 정리: 대시는 별도 커밋으로 고침` },
  ],
  [
    'check-git-merge-policy.mjs',
    `git -C ${gated} merge docs-warn-synced`,
    'ask',
    '같은 경고라도 이미 origin/main에 들어간 커밋을 따라가는 머지는 「경고 정리:」 줄 없이 승인 창',
    { description: MERGE_SUMMARY },
  ],
  [
    'check-git-merge-policy.mjs',
    `git -C ${gated} merge feature`,
    'deny',
    '요약이 짧으면 요약 요구가 먼저다',
    { description: '커밋 정리: 1개', reasonIncludes: ['4줄'] },
  ],
  [
    'check-git-merge-policy.mjs',
    `git -C ${gated} merge nosuch`,
    'deny',
    '커밋 목록을 못 뽑아도 돌려보내며 직접 보라고 안내한다',
    { description: '무엇: x\n왜: 시험\n확인: 통과\n되돌리기: revert', reasonIncludes: ['목록을 못 뽑았습니다'] },
  ],
  [
    'check-git-merge-policy.mjs',
    `git -C ${gated} merge feature`,
    'deny',
    'description 키가 없어도 요약을 요구하며 돌려보낸다',
    { description: null, reasonIncludes: ['요약'] },
  ],
  [
    'check-git-merge-policy.mjs',
    `git -C ${gated} merge feature`,
    'deny',
    '서브에이전트는 요약이 없어도 메인에 넘기라는 사유로 거부',
    { agentId: 'zz-probe', description: '', reasonIncludes: ['메인에 보고'] },
  ],
  ['check-git-merge-policy.mjs', `git -C ${gated} rebase feature`, 'deny', '승인 등급은 보호 브랜치 위 rebase 차단 유지'],
  // 같은 브랜치의 원격을 받는 pull은 통과, 다른 브랜치를 받는 pull은 작업 브랜치 통합이라 차단.
  ['check-git-merge-policy.mjs', `git -C ${gated} pull`, 'pass', '인자 없는 pull은 통과'],
  ['check-git-merge-policy.mjs', `git -C ${gated} pull --rebase origin`, 'pass', '원격 이름만 준 pull은 옵션이 있어도 통과'],
  ['check-git-merge-policy.mjs', `git -C ${gated} pull origin main`, 'pass', '현재 브랜치와 같은 이름의 원격 브랜치 pull은 통과'],
  ['check-git-merge-policy.mjs', `git -C ${gated} pull -X theirs origin main`, 'pass', '값을 받는 옵션의 값은 브랜치로 읽지 않는다'],
  ['check-git-merge-policy.mjs', `git -C ${gated} pull origin feature`, 'deny', '다른 브랜치를 받는 pull은 차단'],
  ['check-git-merge-policy.mjs', `git -C ${gated} pull origin main feature`, 'deny', '브랜치를 둘 이상 받는 pull은 차단'],
  ['check-git-merge-policy.mjs', `git -C ${gated} pull origin feature:main`, 'deny', 'refspec pull은 차단'],
  // 셸 리다이렉션은 git 인자가 아니다 — 브랜치로 읽혀 판정이 바뀌면 안 된다.
  ['check-git-merge-policy.mjs', `git -C ${gated} pull origin main 2>&1 | tail -3`, 'pass', '리다이렉션이 붙어도 같은 브랜치 pull은 통과'],
  ['check-git-merge-policy.mjs', `git -C ${gated} pull origin main > out.txt`, 'pass', '파일 리다이렉션 대상도 브랜치로 읽지 않는다'],
  ['check-git-merge-policy.mjs', `git -C ${gated} pull origin feature 2>&1`, 'deny', '리다이렉션이 붙어도 다른 브랜치 pull은 차단'],
  ['check-git-push-policy.mjs', `git -C ${gated} push origin unit/x:main 2>&1`, 'ask', '리다이렉션이 붙어도 보호 브랜치 push는 승인 창'],
  [
    'check-git-merge-policy.mjs',
    `git -C ${gated} merge feature && git -C ${gated} rebase feature`,
    'deny',
    '머지와 차단 대상이 섞이면 차단이 이긴다',
  ],
  [
    'check-git-merge-policy.mjs',
    `git -C ${gated} rebase feature && git -C ${gated} merge feature`,
    'deny',
    '차단 대상이 앞에 와도 차단이 이긴다',
  ],
  // 사유의 "들어갈 브랜치"는 값을 받는 옵션의 값을 브랜치로 읽지 않아야 한다.
  [
    'check-git-merge-policy.mjs',
    `git -C ${gated} merge -m wip --strategy ort feature`,
    'ask',
    '옵션 값은 들어갈 브랜치로 적지 않는다',
    { reasonIncludes: ['main 보호 브랜치에 feature을'] },
  ],
  [
    'check-git-merge-policy.mjs',
    `git -C ${gated} merge`,
    'ask',
    '인자 없는 머지는 upstream으로 적는다',
    { reasonIncludes: ['upstream'] },
  ],
  [
    'check-git-merge-policy.mjs',
    `git -C ${gated} merge feature && git -C ${gated} merge hotfix`,
    'ask',
    '머지가 둘이면 승인 창 하나에 둘 다 적는다',
    { reasonIncludes: ['feature', 'hotfix'] },
  ],
  ['check-git-merge-policy.mjs', `git -C ${gated} branch -f main abc123`, 'deny', '승인 등급은 포인터 강제 이동 차단 유지'],
  ['check-git-reset-policy.mjs', `git -C ${gated} reset --hard`, 'deny', '승인 등급은 reset --hard 차단 유지'],

  // 경로를 셸 변수로 넘기면 훅은 셸 확장 전 원문(`$V`)을 받는다. 예전엔 그 폴더에서 브랜치를 못 읽고
  // fail-open으로 흘러 머지 판정이 통째로 사라졌다 (2026-08-29 KA `main` 무단 머지 사고, 08-30 재현).
  // 같은 명령 안의 단순 대입은 파서가 풀어 실제 폴더로 판정한다 — 승인 등급은 승인 창, FREE 레포는 통과.
  [
    'check-git-merge-policy.mjs',
    `V="${gated}"; git -C "$V" merge feature`,
    'ask',
    '셸 변수 경로여도 머지 판정을 건너뛰지 않는다',
  ],
  ['check-git-merge-policy.mjs', `V="${free}"; git -C "$V" merge feature`, 'pass', '같은 명령에서 대입한 변수 경로는 풀어서 등급 판정'],
  ['check-git-push-policy.mjs', `P=${free}; git -C $P push origin main`, 'pass', '변수 경로 FREE 레포는 보호 브랜치 push도 통과'],
  ['check-git-push-policy.mjs', `$P = '${free}'; git -C $P push origin main`, 'pass', 'PowerShell 대입도 풀어서 등급 판정'],
  ['check-git-push-policy.mjs', `P=${gated}; git -C \${P} push origin main`, 'ask', '변수 경로여도 승인 등급은 push 승인 창'],
  // 풀 수 없는 변수(미정의·명령 치환)는 폴더를 못 정한 것으로 남는다 — FREE 레포도 예외가 아니다.
  ['check-git-merge-policy.mjs', `git -C "$UNSET_V" merge feature`, 'deny', '미정의 변수 경로는 면제되지 않는다'],
  ['check-git-merge-policy.mjs', `V=$(echo ${free}); git -C "$V" merge feature`, 'deny', '명령 치환 값은 풀지 않아 면제되지 않는다'],
  [
    'check-git-merge-policy.mjs',
    `git -C "$UNSET_V" rebase --continue`,
    'pass',
    '진행 중 작업 복구는 폴더를 못 정해도 통과',
  ],
  // 위 차단이 detached HEAD까지 삼키면 rebase/cherry-pick 중의 정상 상태가 오차단된다.
  [
    'check-git-merge-policy.mjs',
    `git -C ${detached} merge feature`,
    'pass',
    'detached HEAD는 보호 브랜치가 아니라 그대로 통과',
  ],

  // 한 명령이 두 레포를 섞어 부르면 정책을 유지한다 — FREE 레포에 얹혀 검사가 꺼지지 않게.
  [
    'check-git-reset-policy.mjs',
    `git -C ${free} reset --hard && git -C ${gated} reset --hard`,
    'deny',
    'FREE 레포와 섞이면 면제되지 않는다',
  ],
  ];
};

// 워크트리 위치 정책(`check-git-worktree-policy.mjs`)은 `--git-common-dir`로 메인 레포 루트를 구하므로
// 진짜 git 레포가 있어야 판정이 선다. 가짜 경로로 등록하면 전부 fail-open→pass가 되어 검증이 조용히
// 무력화된다. 등급 fixture(`withFreeRepoFixture`)에 얹지 않는 이유는 그쪽 이름이 등급 의미론(free·gated)에
// 고정돼 있고 이 훅에는 등급 개념이 아예 없기 때문이다.
//
// cwd로 쓸 워크트리는 **관리 위치 밖**(`detached-wt`)에 둔다. 관리 위치 안에 두면 "fixture가 이 정책을
// 미리 지켜야 케이스가 성립한다"는 순환처럼 보이고, 밖에 두면 오히려 훅의 핵심(워크트리가 어디 있든
// 메인 루트 기준으로 판정)을 더 강하게 고정한다. 이 워크트리는 검증 스크립트가 `runGit`으로 직접 만들어
// 훅을 거치지 않는다.
//
// `sibling`·`managed`는 실제로 만들지 않는다 — 훅은 대상 경로의 실존 여부를 안 보고 문자열 비교만 한다.
async function withWorktreePolicyFixture(fn) {
  const root = await makeTempDir('hook-worktree-policy-');
  const main = path.join(root, 'main-repo');
  const wtOutside = path.join(root, 'detached-wt');
  try {
    fs.mkdirSync(main);
    await runGit(['init', '-q', '-b', 'main'], main);
    fs.writeFileSync(path.join(main, 'a.txt'), 'a\n');
    await runGit(['add', 'a.txt'], main);
    await runGit([...COMMIT_AS, 'commit', '-q', '-m', 'init', 'a.txt'], main);
    await runGit(['worktree', 'add', '-q', wtOutside, '-b', 'wt-branch'], main);
    // FREE 등급 안내를 보려면 레포 이름이 FREE 목록에 있어야 한다(등급은 원본 레포 폴더 이름으로 가른다).
    const free = path.join(root, 'backlog');
    fs.mkdirSync(free);
    await runGit(['init', '-q', '-b', 'main'], free);
    fs.writeFileSync(path.join(free, 'a.txt'), 'a\n');
    await runGit(['add', 'a.txt'], free);
    await runGit([...COMMIT_AS, 'commit', '-q', '-m', 'init', 'a.txt'], free);
    const posix = (value) => value.replace(/\\/g, '/');
    return await fn({
      main: posix(main),
      free: posix(free),
      freeManaged: posix(path.join(free, '.claude', 'worktrees')),
      managed: posix(path.join(main, '.claude', 'worktrees')),
      sibling: posix(path.join(root, 'sibling')),
      wtOutside: posix(wtOutside),
      nonGit: posix(root),
    });
  } finally {
    await removeTempDir(root);
  }
}

// [hook 파일, 명령, 기대 판정, 설명, (선택) payload.cwd]
const worktreePolicyCases = ({ main, free, freeManaged, managed, sibling, wtOutside, nonGit }) => [
  // --- FREE 등급 레포는 막지 않고 마무리 방식을 알린다 ---
  ['check-git-worktree-policy.mjs', `git -C ${free} worktree add ${freeManaged}/feature -b feature`, 'context', 'FREE 레포 관리 위치 밑은 통과하며 머지·정리까지 직접 하라고 알린다'],
  ['check-git-worktree-policy.mjs', `git -C ${free} worktree add ${sibling}/free-feature -b free-feature`, 'deny', 'FREE 레포라도 관리 위치 밖은 차단'],

  // --- 위치 판정 ---
  ['check-git-worktree-policy.mjs', `git -C ${main} worktree add ${sibling}/feature -b feature`, 'deny', '형제 경로는 관리 위치 밖이라 차단'],
  ['check-git-worktree-policy.mjs', `git -C ${main} worktree add ${managed}/feature -b feature`, 'pass', '관리 위치 밑은 통과'],

  // --- cwd를 어디서 구하든 같은 판정 ---
  ['check-git-worktree-policy.mjs', `cd ${main} && git worktree add ${sibling}/feature -b feature`, 'deny', 'cd로 옮겨도 형제 경로를 잡는다'],
  ['check-git-worktree-policy.mjs', 'git worktree add ../feature -b feature', 'deny', 'git -C도 cd도 없으면 payload.cwd로 판정한다', 'MAIN'],
  ['check-git-worktree-policy.mjs', `git status && git -C ${main} worktree add ${sibling}/feature -b feature`, 'deny', 'chain 뒷단의 위반도 잡는다'],

  // --- 워크트리 안에서 실행해도 메인 루트 기준 ---
  // 이 fixture 워크트리 자체가 관리 위치 밖에 있다. 그래도 그 안에서 부른 add의 기대 경로는
  // 워크트리가 아니라 메인의 `.claude/worktrees`여야 한다.
  ['check-git-worktree-policy.mjs', `git -C ${wtOutside} worktree add ${sibling}/second -b second`, 'deny', '워크트리 안에서도 메인 기준으로 판정한다'],
  ['check-git-worktree-policy.mjs', `git -C ${wtOutside} worktree add ${managed}/second -b second`, 'pass', '워크트리 안에서도 메인의 관리 위치는 통과'],

  // --- 옵션 값이 대상 경로로 오인되지 않는다 ---
  // `-b`/`-B`의 값을 positional로 세면 브랜치명이 심사 대상이 되어 판정이 통째로 뒤집힌다.
  ['check-git-worktree-policy.mjs', `git -C ${main} worktree add -b ${sibling}/notabranch ${managed}/feature2`, 'pass', '-b 값이 밖이어도 대상이 관리 위치면 통과'],
  ['check-git-worktree-policy.mjs', `git -C ${main} worktree add -B ${managed}/notabranch ${sibling}/feature3`, 'deny', '-B 값이 안이어도 대상이 밖이면 차단'],

  // --- add가 아닌 서브커맨드는 안 본다 ---
  ['check-git-worktree-policy.mjs', `git -C ${main} worktree list`, 'pass', 'list는 관여하지 않는다'],
  ['check-git-worktree-policy.mjs', `git -C ${main} worktree remove ${sibling}/feature`, 'pass', 'remove는 관여하지 않는다'],
  ['check-git-worktree-policy.mjs', `git -C ${main} worktree add -b feature`, 'pass', '경로 없는 add는 git이 거부하므로 관여하지 않는다'],

  // --- 비-git 디렉토리는 fail-open ---
  ['check-git-worktree-policy.mjs', `git -C ${nonGit} worktree add ${nonGit}/x -b x`, 'pass', '비-git 디렉토리는 git 자신이 거부한다'],
];

// 절 참조 검사(`check-md-section-refs.mjs`)는 staged 파일과 그것이 가리키는 대상을 둘 다
// 디스크에서 읽는다 — 명령 문자열만으로는 판정이 안 선다. 대상 문서 하나와, 그것을 가리키는
// 여러 형태(정상·깨진 앵커, 옛 「」 표기, 코드블록 안 예시, 코드의 문자열 인용, 커맨드 호명)를
// staged 상태로 만들어 고정한다.
// 파일을 나눠 두는 이유: 한 파일에 섞으면 차단이 알림을 가려 알림 케이스를 못 잰다.
//
// 케이스마다 스테이징이 다른데, 예전에는 한 index를 `git reset` 후 다시 채워 돌려썼다. 그래서
// 케이스끼리 겹쳐 돌 수 없었다. 이제는 케이스마다 자기 index 파일을 준다(`GIT_INDEX_FILE`) —
// 훅 안의 git 호출은 env를 물려받으므로 `git diff --cached`·`git ls-files`가 그 index를 본다.
// 새 index 파일은 빈 상태라 reset도 필요 없다. 워킹트리는 공유해도 되는데, 이 갈래의 케이스는
// 스테이징만 바꾸고 파일 내용은 안 건드리기 때문이다(내용을 바꾸는 역방향은 아래에서 따로 푼다).
async function withSectionRefFixture(fn) {
  const root = await makeTempDir('hook-section-ref-');
  const dir = path.join(root, 'section-ref-repo');
  const indexDir = path.join(root, 'index');
  fs.mkdirSync(dir);
  fs.mkdirSync(indexDir);
  try {
    await runGit(['init', '-q'], dir);
    fs.writeFileSync(
      path.join(dir, 'target.md'),
      '# 대상\n\n## 메모·기록 도구 분리\n\n본문\n\n## 사전 준비: 브랜치 생성\n\n본문\n',
    );
    // 산문(「」)은 앞머리만 불러도 인정하지만, 앵커 **링크**는 전체 이름이라야 실제로 그 절로
    // 뛴다. 두 기준이 갈리는 자리라 링크 쪽을 케이스로 고정한다.
    fs.writeFileSync(path.join(dir, 'alias-link.md'), '[사전 준비](target.md#사전-준비)를 따른다.\n');
    fs.writeFileSync(path.join(dir, 'alias-prose.md'), '`target.md`의 「사전 준비」를 따른다.\n');
    fs.writeFileSync(path.join(dir, 'ok.md'), '[메모·기록 도구 분리](target.md#메모기록-도구-분리)를 따른다.\n');
    fs.writeFileSync(path.join(dir, 'broken.md'), '[메모 기록 도구](target.md#메모와-기록-도구를-나눈다)를 따른다.\n');
    fs.writeFileSync(path.join(dir, 'legacy.md'), '`target.md`의 「메모·기록 도구 분리」를 따른다.\n');
    fs.writeFileSync(path.join(dir, 'fenced.md'), '예시:\n\n```markdown\n[없는 절](target.md#없는-절)\n```\n');
    // 코드는 문서를 **경로가 아니라 이름으로** 부른다(KA 린터 `rule` 필드, AC 훅 주석).
    // 이름은 레포의 md 색인으로 되돌리므로 대상 md도 함께 스테이지해야 판정이 선다.
    fs.writeFileSync(path.join(dir, 'code-ok.mts'), 'const RULE = "target \'메모·기록 도구 분리\'";\n');
    fs.writeFileSync(path.join(dir, 'code-broken.mts'), 'const RULE = "target \'메모와 기록 도구를 나눈다\'";\n');
    // 이름이 어느 md로도 안 풀리면 인용이 아니다 — 코드에 흔한 `말 '따옴표'` 꼴을 차단하지 않는다.
    fs.writeFileSync(path.join(dir, 'code-unrelated.mts'), 'const KIND = "widget \'없는 문서의 없는 절\'";\n');
    // 커맨드 호명은 **인자를 달고 불리는 꼴**만 본다. 이름만 적힌 백틱은 URL 경로와 안 갈린다.
    fs.writeFileSync(path.join(dir, 'cmd-missing.md'), '`/scaffold https://example.com/1` 실행 시 생성되는 파일들.\n');
    fs.writeFileSync(path.join(dir, 'cmd-builtin.md'), '`/compact 후 이어서` 진행한다.\n');
    fs.writeFileSync(path.join(dir, 'cmd-bare.md'), '엔드포인트는 `/users`, `/settings` 두 개다.\n');
    // 외부 URL은 이 레포에 없는 것이 정상이다. 안 거르면 GitHub·공식문서의 `.md#앵커`가
    // 로컬 파일로 읽혀 무관한 커밋을 통째로 막는다(전수 실측: backlog가 그렇게 막혀 있었다).
    fs.writeFileSync(path.join(dir, 'external.md'), '[출처](https://example.com/docs/guide.md#anchor)를 본다.\n');
    // `경로` + 「절」 + 콜론 뒤 코드펜스가 그 파일에서 그대로 옮겨온 것인지 본다.
    fs.writeFileSync(
      path.join(dir, 'quote-ok.md'),
      '**before** — `target.md` 「메모·기록 도구 분리」:\n\n```\n## 메모·기록 도구 분리\n```\n',
    );
    fs.writeFileSync(
      path.join(dir, 'quote-stale.md'),
      '**before** — `target.md` 「메모·기록 도구 분리」:\n\n```\ngh pr list --state all\n```\n',
    );
    // 세 조각이 다 모이지 않으면 예시용 경로와 구분이 안 되므로 보지 않는다.
    fs.writeFileSync(path.join(dir, 'quote-loose.md'), '`target.md`를 참고한다.\n\n```\n실재하지 않는 내용\n```\n');
    return await fn(dir.replace(/\\/g, '/'), async (files, slot) => {
      const env = { GIT_INDEX_FILE: path.join(indexDir, `idx-${slot}`) };
      await runGit(['add', ...files], dir, env);
      return env;
    });
  } finally {
    await removeTempDir(root);
  }
}

const sectionRefCases = [
  [['target.md', 'ok.md'], 'pass', '앵커가 실재하는 절을 가리키면 조용하다'],
  [['target.md', 'broken.md'], 'deny', '대상 파일에 없는 절을 가리키면 차단한다'],
  [['legacy.md'], 'context', '옛 「」 표기는 차단이 아니라 알림이다'],
  [['fenced.md'], 'pass', '코드블록 안의 예시 링크는 보지 않는다'],
  [['target.md', 'alias-link.md'], 'deny', '앞머리만 적은 앵커 링크는 그 절로 안 뛰므로 차단한다'],
  [['target.md', 'alias-prose.md'], 'context', '산문은 앞머리만 불러도 차단하지 않는다'],
  [['target.md', 'code-ok.mts'], 'pass', '코드가 문자열로 든 절 인용이 실재하면 조용하다'],
  [['target.md', 'code-broken.mts'], 'deny', '코드가 든 절 이름이 문서에 없으면 차단한다'],
  [['target.md', 'code-unrelated.mts'], 'pass', '문서 이름으로 안 풀리는 문자열은 인용이 아니다'],
  [['cmd-missing.md'], 'context', '없는 커맨드를 인자와 함께 호명하면 알린다'],
  [['cmd-builtin.md'], 'pass', '빌트인 커맨드 호명은 조용하다'],
  [['cmd-bare.md'], 'pass', '인자 없는 백틱 경로는 커맨드로 보지 않는다'],
  [['external.md'], 'pass', '외부 URL은 로컬 파일로 보지 않는다'],
  // 인용 머리줄은 `경로` + 「절」이라 옛 표기 알림에도 걸린다 — 차단이 아니라는 것이 여기서 재는 것이다.
  [['target.md', 'quote-ok.md'], 'context', '인용한 코드블록이 대상 파일에 있으면 차단하지 않는다'],
  [['target.md', 'quote-stale.md'], 'deny', '인용한 코드블록이 대상 파일에 없으면 차단한다'],
  [['target.md', 'quote-loose.md'], 'pass', '경로만 있고 「절」·콜론이 없으면 인용으로 보지 않는다'],
];

// 역방향(가리켜지는 쪽 개명)은 **커밋 전 판본**과 대조해야 판정이 서므로 이력이 있는 레포가
// 필요하다. 위 fixture는 첫 커밋이 없어 같이 못 쓴다 — 거기에 이력을 넣으면 staged 목록이
// 달라져 위 케이스가 통째로 함께 흔들린다.
// 대상 문서 둘을 두는 이유: 앵커 링크로 부르는 쪽과 옛 「」 표기로만 부르는 쪽이 각각 혼자
// 차단을 일으키는지 재야 하는데, 한 문서를 같이 가리키면 앞의 차단이 뒤를 가린다.
//
// 이 갈래는 순방향과 달리 **워킹트리를 고친다**(`edit`가 문서의 헤딩을 바꾼다). 그래서 index만
// 갈라서는 케이스끼리 격리되지 않는다 — 템플릿을 한 벌 세우고 케이스마다 통째로 복사한다.
// 복사본 이름을 등급 fixture의 레포 이름(backlog·ai-contexts·knowledge-archive 등)으로 짓지 않는다. 이 훅은
// 레포 이름을 안 보지만, 나중에 같은 fixture에 다른 훅 케이스를 얹으면 이름으로 판정이 갈린다.
async function withSectionRefReverseFixture(fn) {
  const root = await makeTempDir('hook-section-ref-rev-');
  const template = path.join(root, 'template');
  fs.mkdirSync(template);
  const write = (base) => (name, body) => fs.writeFileSync(path.join(base, name), body);
  try {
    const seed = write(template);
    await runGit(['init', '-q'], template);
    seed('doc.md', '# 문서\n\n## 옛 이름\n\n본문\n\n## 그대로\n\n본문\n');
    seed('other.md', '# 다른 문서\n\n## 옛 절\n\n본문\n');
    seed('link.md', '[옛 이름](doc.md#옛-이름)를 따른다.\n');
    seed('note.md', '`other.md`의 「옛 절」을 따른다.\n');
    // 이 커밋이 깨뜨린 것이 아닌 기존 미해결. 발동이 안 좁혀져 있으면 무관한 커밋마다 뜬다.
    seed('stale.md', '[없는 절](doc.md#처음부터-없던-절)를 따른다.\n');
    await runGit(['add', '.'], template);
    await runGit([...COMMIT_AS, 'commit', '-q', '-m', 'init'], template);
    return await fn(async (edit, files, slot) => {
      const dir = path.join(root, `reverse-case-${slot}`);
      await fsp.cp(template, dir, { recursive: true });
      edit(write(dir));
      await runGit(['add', ...files], dir);
      return dir.replace(/\\/g, '/');
    });
  } finally {
    await removeTempDir(root);
  }
}

const sectionRefReverseCases = [
  [
    (write) => write('doc.md', '# 문서\n\n## 새 이름\n\n본문\n\n## 그대로\n\n본문\n'),
    ['doc.md'],
    'deny',
    '개명한 파일만 스테이지해도 그 절을 가리키던 앵커 링크가 걸린다',
  ],
  [
    (write) => write('other.md', '# 다른 문서\n\n## 새 절\n\n본문\n'),
    ['other.md'],
    'deny',
    '옛 「」 표기로만 가리키던 인용도 역방향에서는 차단이다',
  ],
  [
    (write) => write('doc.md', '# 문서\n\n## 옛 이름\n\n고친 본문\n\n## 그대로\n\n본문\n'),
    ['doc.md'],
    'pass',
    '헤딩이 그대로면 레포에 기존 미해결이 있어도 조용하다',
  ],
  [
    (write) => write('doc.md', '# 문서\n\n## 옛 이름\n\n본문\n\n## 아무도 안 부르는 이름\n\n본문\n'),
    ['doc.md'],
    'pass',
    '아무도 안 가리키던 절의 개명은 걸리지 않는다',
  ],
  // 세션 폴더가 커밋 대상이 아닌 꼴. 다른 레포 커밋은 `git -C`로만 하는 환경이라 실사용의 대부분이
  // 이쪽인데, 위 케이스는 전부 payload cwd = 커밋 대상이라 이 어긋남을 못 재현했다.
  [
    (write) => write('doc.md', '# 문서\n\n## 새 이름\n\n본문\n\n## 그대로\n\n본문\n'),
    ['doc.md'],
    'deny',
    '세션 폴더가 다른 곳이어도 `git -C <절대 경로>`가 가리키는 레포를 본다',
    'absolute',
  ],
  [
    (write) => write('doc.md', '# 문서\n\n## 새 이름\n\n본문\n\n## 그대로\n\n본문\n'),
    ['doc.md'],
    'deny',
    '상대 `-C`는 세션 폴더 기준으로 푼다',
    'relative',
  ],
  [
    (write) => write('doc.md', '# 문서\n\n## 새 이름\n\n본문\n\n## 그대로\n\n본문\n'),
    ['doc.md'],
    'context',
    '`-C`가 레포로 안 풀리면 조용히 넘기지 않고 건너뛰었다고 알린다',
    'unresolved',
  ],
];

// 레포 밖 역방향: 다른 레포가 이 파일의 절을 부르던 인용. 훅이 워크스페이스를 훑으므로 임시
// 워크스페이스(`SECTION_REFS_WORKSPACE`)에 커밋하는 레포 `alpha`와 인용하는 레포 `beta`를 나란히 둔다.
// 케이스가 alpha의 워킹트리를 고치므로 위 역방향처럼 템플릿을 케이스마다 통째로 복사한다.
// 레포 이름은 등급 fixture의 레포 이름을 피한다(위 fixture와 같은 이유).
async function withCrossRepoFixture(fn) {
  const root = await makeTempDir('hook-section-ref-cross-');
  const template = path.join(root, 'template');
  const write = (base) => (name, body) => fs.writeFileSync(path.join(base, name), body);
  try {
    for (const [repo, files] of [
      ['alpha', { 'doc.md': '# 문서\n\n## 옛 이름\n\n본문\n\n## 그대로\n\n본문\n\n## 안 불리는 절\n\n본문\n' }],
      ['beta', {
        // 「」가 이어진 꼴에서 **둘째** 절이 사라지는 것 — 이 검사를 낳은 인용이 이 모양이었다.
        'prose.md': 'alpha 레포 `doc.md`의 「그대로」·「옛 이름」을 따른다.\n',
        'link.md': '[옛 이름](../alpha/doc.md#옛-이름)을 따른다.\n',
        // 어느 파일인지 글자로 안 드러나거나 다른 레포를 부르면 인용으로 보지 않는다.
        'strong.md': '「옛 이름」은 강조일 뿐이다.\n',
        'other-repo.md': 'gamma 레포 `doc.md` 「옛 이름」을 따른다.\n',
      }],
    ]) {
      const dir = path.join(template, repo);
      fs.mkdirSync(dir, { recursive: true });
      await runGit(['init', '-q'], dir);
      for (const [name, body] of Object.entries(files)) write(dir)(name, body);
      await runGit(['add', '.'], dir);
      await runGit([...COMMIT_AS, 'commit', '-q', '-m', 'init'], dir);
    }
    return await fn(async ({ edit, dropBeta, worktree, elsewhere }, slot) => {
      const workspace = path.join(root, `cross-case-${slot}`);
      await fsp.cp(template, workspace, { recursive: true });
      if (dropBeta) fs.rmSync(path.join(workspace, 'beta'), { recursive: true, force: true });
      // 워크트리 커밋: 다른 레포의 인용은 메인 체크아웃 경로를 가리키므로 그쪽으로 대조해야 잡힌다.
      let dir = path.join(workspace, 'alpha');
      if (worktree) {
        await runGit(['worktree', 'add', '-q', '--detach', '.claude/worktrees/w'], dir);
        dir = path.join(dir, '.claude', 'worktrees', 'w');
      }
      edit(write(dir));
      await runGit(['add', 'doc.md'], dir);
      return { dir: dir.replace(/\\/g, '/'), workspace: elsewhere ? path.join(workspace, 'beta') : workspace };
    });
  } finally {
    await removeTempDir(root);
  }
}

const RENAMED = '# 문서\n\n## 새 이름\n\n본문\n\n## 그대로\n\n본문\n\n## 안 불리는 절\n\n본문\n';
const crossRepoCases = [
  [{ edit: (w) => w('doc.md', RENAMED) }, 'context', ['beta:prose.md:1', 'beta:link.md:1', '(2건)'], '다른 레포의 산문·링크 인용이 개명된 절을 가리키면 알린다'],
  [
    { edit: (w) => w('doc.md', '# 문서\n\n## 그대로\n\n본문\n\n## 안 불리는 절\n\n본문\n') },
    'context',
    ['beta:prose.md:1', '(2건)'],
    '절을 통째로 지워도 알린다',
  ],
  [{ edit: (w) => w('doc.md', RENAMED), worktree: true }, 'context', ['beta:prose.md:1', '(2건)'], '워크트리에서 커밋해도 메인 체크아웃 기준으로 잡는다'],
  [
    { edit: (w) => w('doc.md', '# 문서\n\n## 옛 이름\n\n고친 본문\n\n## 그대로\n\n본문\n\n## 안 불리는 절\n\n본문\n') },
    'pass',
    [],
    '헤딩이 그대로면 다른 레포를 안 본다',
  ],
  [
    { edit: (w) => w('doc.md', '# 문서\n\n## 옛 이름\n\n본문\n\n## 그대로\n\n본문\n\n## 새로 지은 절\n\n본문\n') },
    'pass',
    [],
    '다른 레포가 안 부르던 절의 개명은 걸리지 않는다',
  ],
  [{ edit: (w) => w('doc.md', RENAMED), dropBeta: true }, 'pass', [], '인용하던 레포가 이 기기에 없으면 조용히 넘어간다'],
  // 워크스페이스에서 자기 레포조차 못 찾으면 인용 없음이 아니라 못 본 것이다 — 조용히 통과시키지 않는다.
  [{ edit: (w) => w('doc.md', RENAMED), elsewhere: true }, 'context', ['못 찾아'], '워크스페이스가 이 레포를 못 품으면 못 봤다고 알린다'],
];

// 쓰기 시점 hook: [파일, payload, 기대, 설명] 꼴을 공유하는 그룹들.
// 다섯째 칸(선택): reasonIncludes의 낱말이 사유(주입 문구)에 다 있어야 통과.
const runWriteCases = (cases) => runCases(cases, async ([file, payload, expected, note, { reasonIncludes = [] } = {}]) => {
  const { decision, reason = '', stderr } = await runHookPayload(file, payload);
  const label = `${file} :: ${payload.tool_name} ${payload.tool_input.file_path} → ${expected} (${note})`;
  const missing = reasonIncludes.filter((word) => !reason.includes(word));
  return judge(label, decision, expected, stderr, {
    ok: decision === expected && missing.length === 0,
    failLine: `  FAIL  ${label} — 판정: ${decision} / 사유에 없는 낱말: ${missing.join(', ') || '없음'}`,
  });
});

// fixture 안에서 실행까지 끝낸다 — 케이스 목록만 만들어 나오면 임시 레포가 먼저 지워져
// 미등록 파일이 사라진 상태로 판정된다(레포 부재 → 조회 실패 → pass로 통과, 위양성 없이 조용히 무력화).
const untrackedGroup = () => withUntrackedFixture((dir) =>
  runCases([...CASES, ...untrackedCases(dir)], async ([file, command, expected, note]) => {
    const { decision, stderr } = await runHook(file, command);
    return judge(`${file} :: ${command} → ${expected} (${note})`, decision, expected, stderr);
  }));

// 레포 등급은 임시 레포의 이름으로 판정되므로 fixture 안에서 실행까지 끝낸다.
// 다섯째 칸(선택): agentId를 주면 서브에이전트 페이로드로 돌리고, reasonIncludes의 낱말이 사유에 다 있어야 통과.
// sessionCwd를 주면 세션 폴더(페이로드 cwd)로 싣는다 — 명령이 옮겨 간 폴더와 세션 폴더의 등급이 다를 때를 잰다.
// description을 안 주면 여러 줄 요약을 싣는다 — 승인 창 머지는 요약 없는 설명을 돌려보내기 때문이다.
// description: null이면 키째 뺀다(모델이 description을 생략한 호출).
const MERGE_SUMMARY = '무엇: feature 브랜치\n왜: 시험\n확인: 테스트 통과\n되돌리기: revert\n커밋 정리: 1개, 이미 정리됨';
const freeRepoGroup = () => withFreeRepoFixture((repos) =>
  runCases(freeRepoCases(repos), async ([file, command, expected, note, { agentId, reasonIncludes = [], sessionCwd, description = MERGE_SUMMARY } = {}]) => {
    const payload = {
      tool_name: 'Bash',
      tool_input: { command, ...(description === null ? {} : { description }) },
      ...(agentId ? { agent_id: agentId } : {}),
      ...(sessionCwd ? { cwd: sessionCwd } : {}),
    };
    // 머지 훅이 다시 돌리는 경고형 검사는 기기의 배포 사본이 아니라 이 체크아웃의 원본으로 잰다.
    const { decision, reason = '', stderr } = await runHookPayload(file, payload, { env: { AI_CONTEXTS_HOOK_SCRIPTS_DIR: hookScriptsDir } });
    const label = `${file} :: ${command}${agentId ? ' [서브에이전트]' : ''}${sessionCwd ? ` [세션 ${sessionCwd}]` : ''} → ${expected} (${note})`;
    const missing = reasonIncludes.filter((word) => !reason.includes(word));
    return judge(label, decision, expected, stderr, {
      ok: decision === expected && missing.length === 0,
      failLine: `  FAIL  ${label} — 판정: ${decision} / 사유에 없는 낱말: ${missing.join(', ') || '없음'} / 사유: ${reason.slice(0, 120)}`,
    });
  }));

// 워크트리 위치는 임시 레포의 `--git-common-dir`로 판정되므로 fixture 안에서 실행까지 끝낸다 —
// 폴더가 먼저 지워지면 메인 루트를 못 찾아 fail-open으로 흘러 전부 조용히 pass가 된다.
const worktreePolicyGroup = () => withWorktreePolicyFixture((paths) =>
  runCases(worktreePolicyCases(paths), async ([file, command, expected, note, cwdKey]) => {
    const payload = { tool_name: 'Bash', tool_input: { command } };
    // cwdKey가 있는 케이스만 payload.cwd를 채운다 — 훅의 `getCwd(payload)` 갈래를 재는 케이스다.
    if (cwdKey === 'MAIN') payload.cwd = paths.main;
    const { decision, stderr } = await runHookPayload(file, payload);
    return judge(`${file} :: ${command} → ${expected} (${note})`, decision, expected, stderr);
  }));

// Edit 케이스는 디스크 내용을 읽으므로 fixture 안에서 실행까지 끝낸다.
const packageGroup = () => withPackageFixture((dir) => runWriteCases([...WRITE_CASES, ...editCases(dir)]));

// 레포 제외는 경로 위쪽의 `.git`으로 판정되므로 fixture 안에서 실행까지 끝낸다 — 폴더가
// 먼저 지워지면 레포를 못 찾아 제외가 안 걸린 채로 판정된다.
const repoGroup = () => withRepoFixture((dir) => runWriteCases(repoCases(dir)));

// 브라우저 쓰기 차단은 상태 파일을 읽어 판정하므로 fixture(임시 상태 파일) 안에서 끝낸다.
const browserGroup = () => withBrowserStateFixture(async ({ caseEnv, recordEnv, recordFile }) => {
  const [cases, record] = await Promise.all([
    runCases(BROWSER_CASES, async ([payload, expected, note]) => {
      const { decision, stderr } = await runHookPayload(BROWSER_HOOK, payload, { env: caseEnv });
      return judge(`${BROWSER_HOOK} :: ${payload.tool_name} → ${expected} (${note})`, decision, expected, stderr);
    }),
    // 받아 적는 쪽: 응답 원문에서 목록의 탭을 전부 뽑아 기록하는지.
    (async () => {
      await runHookPayload('record-browser-tab-url.mjs', {
        tool_name: 'mcp__claude-in-chrome__navigate',
        tool_input: { url: 'https://example.com/' },
        tool_response: { content: [{ type: 'text', text: TAB_CONTEXT_RESPONSE }] },
      }, { env: recordEnv });
      const recorded = JSON.parse(fs.readFileSync(recordFile, 'utf8'));
      const label = 'record-browser-tab-url.mjs :: 응답의 탭 목록을 전부 기록한다';
      const ok =
        recorded['2031789807']?.url === 'https://example.com/' &&
        recorded['555']?.url === 'https://securities.miraeasset.com/main' &&
        typeof recorded['555']?.at === 'number';
      return toReport([{ ok, label, failLine: `  FAIL  ${label} — 실제: ${JSON.stringify(recorded)}` }]);
    })(),
  ]);
  // 연결 끊김 안내: 끊김 응답에만 컨텍스트를 붙이고, 정상 응답·다른 도구에는 조용하다.
  const disconnected = 'Browser extension is not connected. Please ensure the Claude browser extension is installed and running';
  const hint = await runCases([
    [{ tool_name: 'mcp__claude-in-chrome__tabs_context_mcp', tool_input: {}, tool_response: [{ type: 'text', text: disconnected }] }, 'context', '끊김 응답'],
    [{ tool_name: 'mcp__claude-in-chrome__navigate', tool_input: {}, tool_response: { content: [{ type: 'text', text: TAB_CONTEXT_RESPONSE }] } }, 'pass', '정상 응답'],
    [{ tool_name: 'Bash', tool_input: { command: 'echo' }, tool_response: disconnected }, 'pass', '크롬 도구 아님'],
  ], async ([payload, expected, note]) => {
    const { decision, stderr } = await runHookPayload('hint-browser-disconnect.mjs', payload);
    return judge(`hint-browser-disconnect.mjs :: ${payload.tool_name} → ${expected} (${note})`, decision, expected, stderr);
  });
  // 화면 조작 문서 주입: 컨텍스트(세션·서브에이전트)마다 첫 크롬 호출에만 넣는다. 순서가 판정에 들어가 차례로 돌린다.
  const injectTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-inject-'));
  const injectEnv = { TEMP: injectTmp, TMP: injectTmp, TMPDIR: injectTmp };
  const injectSteps = [
    [{ session_id: 's1', tool_name: 'mcp__claude-in-chrome__tabs_context_mcp', tool_input: {} }, 'context', '세션 첫 크롬 호출'],
    [{ session_id: 's1', tool_name: 'mcp__claude-in-chrome__navigate', tool_input: {} }, 'pass', '같은 세션 두 번째 호출'],
    [{ session_id: 's1', agent_id: 'a1', tool_name: 'mcp__claude-in-chrome__navigate', tool_input: {} }, 'context', '같은 세션의 서브에이전트 첫 호출'],
    [{ session_id: 's2', tool_name: 'Bash', tool_input: { command: 'echo' } }, 'pass', '크롬 도구 아님'],
  ];
  const injectResults = [];
  for (const [payload, expected, note] of injectSteps) {
    const { decision, stderr } = await runHookPayload('inject-screen-operation.mjs', payload, { env: injectEnv });
    injectResults.push(judge(`inject-screen-operation.mjs :: ${payload.tool_name} → ${expected} (${note})`, decision, expected, stderr));
  }
  fs.rmSync(injectTmp, { recursive: true, force: true });
  return mergeReports([cases, record, hint, toReport(injectResults)]);
});

// 절 참조 검사는 staged 목록과 대상 파일을 디스크에서 읽으므로 fixture 안에서 실행까지 끝낸다.
// 케이스마다 stage 대상이 달라 자기 index를 받아 간다.
const sectionRefGroup = () => withSectionRefFixture((dir, stage) =>
  runCases(sectionRefCases, async ([files, expected, note], slot) => {
    // 준비와 실행은 케이스 안에서 순서를 지킨다 — 같은 index를 둘이 동시에 만지면 안 된다.
    const env = await stage(files, slot);
    const { decision, stderr } = await runHookPayload('check-md-section-refs.mjs', {
      tool_name: 'Bash',
      tool_input: { command: `git -C ${dir} commit -m "x" ${files.join(' ')}` },
      cwd: dir,
    }, { env });
    const label = `check-md-section-refs.mjs :: [${files.join(', ')}] → ${expected} (${note})`;
    return judge(label, decision, expected, stderr);
  }, { concurrency: SECTION_REF_CONCURRENCY }));

// 역방향은 커밋 전 판본을 `git show`로 읽으므로 이력이 있는 fixture 안에서 끝낸다.
const sectionRefReverseGroup = () => withSectionRefReverseFixture((prepare) =>
  runCases(sectionRefReverseCases, async ([edit, files, expected, note, dashC], slot) => {
    const dir = await prepare(edit, files, slot);
    // `-C` 케이스는 세션 폴더를 레포가 아닌 상위 임시 폴더로 둔다 — 세션 폴더만 보는 훅이면 거기서
    // 레포를 못 찾아 pass로 새므로 차단 기대가 깨진다. 안 풀리는 `-C`는 세션 폴더를 커밋 대상
    // 레포로 둔다 — 세션 폴더로 되돌아가 검사하는 훅이면 알림이 아니라 차단이 나온다.
    const parent = path.dirname(dir);
    const target = { absolute: dir, relative: path.basename(dir), unresolved: '$UNSET_REPO' }[dashC] ?? dir;
    const cwd = dashC && dashC !== 'unresolved' ? parent : dir;
    // 레포 밖 역방향이 실제 `~/WebstormProjects`를 훑지 않게 케이스 복사본이 모인 임시 폴더를
    // 워크스페이스로 준다 — 이 그룹은 같은 레포만 재고, 기기 디스크에 따라 판정이 흔들리면 안 된다.
    // 없는 폴더를 주면 "워크스페이스를 못 찾음" 알림이 떠 pass 케이스가 깨진다.
    const { decision, stderr } = await runHookPayload('check-md-section-refs.mjs', {
      tool_name: 'Bash',
      tool_input: { command: `git -C ${target} commit -m "x" ${files.join(' ')}` },
      cwd,
    }, { env: { SECTION_REFS_WORKSPACE: parent } });
    const label = `check-md-section-refs.mjs :: [${files.join(', ')}] 역방향 → ${expected} (${note})`;
    return judge(label, decision, expected, stderr);
  }, { concurrency: SECTION_REF_CONCURRENCY }));

// 레포 밖 역방향은 임시 워크스페이스를 env로 받아 그 안에서 끝낸다. 알림 판정만 보면 엉뚱한 인용을
// 잡아도 통과하므로 알림 본문에 인용한 쪽 레포·파일·줄이 찍히는지까지 본다.
const crossRepoGroup = () => withCrossRepoFixture((prepare) =>
  runCases(crossRepoCases, async ([setup, expected, mustInclude, note], slot) => {
    const { dir, workspace } = await prepare(setup, slot);
    const { decision, reason = '', stderr } = await runHookPayload('check-md-section-refs.mjs', {
      tool_name: 'Bash',
      tool_input: { command: `git -C ${dir} commit -m "x" doc.md` },
      cwd: dir,
    }, { env: { SECTION_REFS_WORKSPACE: workspace } });
    const missing = mustInclude.filter((s) => !reason.includes(s));
    const stray = ['strong.md', 'other-repo.md'].filter((s) => reason.includes(s));
    const label = `check-md-section-refs.mjs :: 레포 밖 역방향 → ${expected} (${note})`;
    return judge(label, decision, expected, stderr, {
      ok: decision === expected && !missing.length && !stray.length,
      failLine: `  FAIL  ${label} — 실제: ${decision}${missing.length ? `, 빠짐: ${missing.join(', ')}` : ''}${stray.length ? `, 잘못 잡음: ${stray.join(', ')}` : ''}`,
    });
  }, { concurrency: SECTION_REF_CONCURRENCY }));

// 대기용 빈 명령은 둘 다 막지만 안내가 반대다 — 메인은 턴을 끝내라, 서브에이전트는 끝내지 마라.
// 판정만 보면 안내가 뒤바뀌어도 통과하므로 사유 문구까지 고정한다.
const waitGroup = () => runCases(WAIT_CASES, async ([command, agentId, expectSubagentMsg, note]) => {
  const payload = { tool_name: 'Bash', tool_input: { command }, ...(agentId ? { agent_id: agentId } : {}) };
  const { decision, reason = '', stderr } = await runHookPayload('check-shell-policy.mjs', payload);
  const expected = expectSubagentMsg === null ? 'pass' : 'deny';
  const msgOk = expectSubagentMsg === null || reason.includes('서브에이전트는 턴을 끝내지 마세요') === expectSubagentMsg;
  const label = `check-shell-policy.mjs :: ${command}${agentId ? ' [서브에이전트]' : ''} → ${expected} (${note})`;
  return judge(label, decision, expected, stderr, {
    ok: decision === expected && msgOk,
    failLine: `  FAIL  ${label} — 실제: ${decision} / 사유: ${reason.slice(0, 60)}`,
  });
});

const worktreeHintGroup = () => runCases(WORKTREE_HINT_CASES, async ([command, cwd, root, note]) => {
  const { decision, reason = '', stderr } = await runHookPayload('check-shell-policy.mjs', {
    tool_name: 'Bash',
    tool_input: { command },
    cwd,
  });
  const hinted = reason.includes('EnterWorktree');
  const rootOk = root === null || reason.includes(`(${path.normalize(root)})`);
  const label = `check-shell-policy.mjs :: ${command} [세션 ${cwd}] → deny ${root ? '+ EnterWorktree 안내' : '안내 없음'} (${note})`;
  return judge(label, decision, 'deny', stderr, {
    ok: decision === 'deny' && hinted === (root !== null) && rootOk,
    failLine: `  FAIL  ${label} — 실제: ${decision} / 사유: ${reason.slice(-160)}`,
  });
});

// ask를 기대하는 케이스를 서브에이전트 페이로드로 한 번 더 돌려 deny로 바뀌는지 본다. 사유에는 원래
// ask 사유가 그대로 남아야 한다 — 무엇이 막혔는지 모르면 메인에 보고할 거리가 없다.
// CASES·WRITE_CASES·미등록 파일 케이스의 ask를 모은다. 다른 배열의 ask는 여기에 안 들어온다.
const subagentAskGroup = () => withUntrackedFixture((dir) => {
  const asks = [
    ...[...CASES, ...untrackedCases(dir)]
      .map(([file, command, expected, note]) => [file, { tool_name: 'Bash', tool_input: { command } }, expected, note]),
    ...WRITE_CASES,
  ].filter(([, , expected]) => expected === 'ask');
  return runCases(asks, async ([file, payload, , note]) => {
    const main = await runHookPayload(file, payload);
    const sub = await runHookPayload(file, { ...payload, agent_id: 'zz-probe' });
    const target = payload.tool_input.command ?? payload.tool_input.file_path;
    const label = `${file} :: ${target} [서브에이전트] → deny (${note})`;
    const ok = main.decision === 'ask' && sub.decision === 'deny'
      && sub.reason.includes(main.reason) && sub.reason.includes('메인에 보고');
    return judge(label, sub.decision, 'deny', sub.stderr || main.stderr, {
      ok,
      failLine: `  FAIL  ${label} — 메인: ${main.decision} / 서브: ${sub.decision} / 사유: ${(sub.reason || '').slice(0, 80)}`,
    });
  });
});

async function runGroupsInSequence(groups) {
  const settled = [];
  for (const group of groups) {
    try {
      settled.push({ status: 'fulfilled', value: await group() });
    } catch (reason) {
      settled.push({ status: 'rejected', reason });
    }
  }
  return settled;
}

// 파일 경로가 없는 payload라 쓰기 그룹의 라벨 형식을 못 쓴다 — 도구 이름으로 가른다.
const toolGroup = () => runCases(TOOL_CASES, async ([file, payload, expected, note]) => {
  const { decision, stderr } = await runHookPayload(file, payload);
  return judge(`${file} :: ${payload.tool_name} → ${expected} (${note})`, decision, expected, stderr);
});

// 채용 레포 판정은 폴더 이름으로만 가르므로 실제 폴더가 없어도 된다. 루트를 환경 변수로 옮겨
// 사용자의 실제 채용 폴더와 무관하게 잰다.
const RECRUITMENT_ROOT = path.join(os.tmpdir(), 'hook-recruitment-root');
const RECRUITMENT_CASES = [
  // [명령, 세션 폴더(루트 기준 상대, null이면 루트 밖), 기대 판정, 설명]
  ['git commit a.txt -m "fix: plan/x 수정"', 'job', 'deny', '채용 레포 메시지의 plan/ 경로'],
  ["git commit a.txt -F - <<'MSG'\nfeat: MP 원본 복사\nMSG", 'job', 'deny', 'heredoc 메시지의 약어도 잡는다'],
  ['git commit plan/notes.md -m "docs: 노트"', 'job', 'deny', '커밋 경로의 plan/'],
  ['git commit a.txt -m "feat: mp4 재생 추가"', 'job', 'pass', '소문자·단어 안의 글자는 약어가 아니다'],
  ['git commit a.txt -m "fix: plan/x 수정"', null, 'pass', '채용 레포 밖은 검사하지 않는다'],
  [`git -C "${path.join(RECRUITMENT_ROOT, 'job')}" commit a.txt -m "fix: plan/x 수정"`, null, 'deny', 'git -C로 채용 레포를 가리켜도 잡는다'],
];
const recruitmentGroup = () => runCases(RECRUITMENT_CASES, async ([command, sub, expected, note]) => {
  const payload = {
    tool_name: 'Bash',
    tool_input: { command },
    cwd: sub ? path.join(RECRUITMENT_ROOT, sub) : os.tmpdir(),
  };
  const { decision, stderr } = await runHookPayload('check-git-commit-policy.mjs', payload, {
    env: { AI_CONTEXTS_RECRUITMENT_ROOT: RECRUITMENT_ROOT },
  });
  return judge(`check-git-commit-policy.mjs :: ${command} [${sub ? '채용' : '밖'}] → ${expected} (${note})`, decision, expected, stderr);
});

// 회사 레포에서 빠지는 검사. 판정이 원본 .git의 위치라 진짜 레포와 회사 폴더 밖 워크트리를 만든다.
const companyGroup = async () => {
  const root = (await makeTempDir('hook-company-')).replace(/\\/g, '/');
  const at = {
    company: root + '/WebstormProjects/company/td',
    worktree: root + '/elsewhere/td-wt',
    personal: root + '/WebstormProjects/main/mine',
    recruitment: root + '/WebstormProjects/recruitment/task',
  };
  try {
    for (const dir of [at.company, at.personal, at.recruitment]) {
      fs.mkdirSync(dir, { recursive: true });
      await runGit(['init', '-q', '-b', 'main'], dir);
      await runGit([...COMMIT_AS, 'commit', '-q', '--allow-empty', '-m', 'init'], dir);
    }
    await runGit(['worktree', 'add', '-q', at.worktree, '-b', 'wt'], at.company);
    for (const dir of Object.values(at)) {
      fs.writeFileSync(path.join(dir, 'a.md'), '# 가\n\n[절](b.md#없는-절)\n');
      fs.writeFileSync(path.join(dir, 'b.md'), '# 나\n');
      await runGit(['add', 'a.md', 'b.md'], dir);
    }

    const policy = 'check-git-commit-policy.mjs';
    const refs = 'check-md-section-refs.mjs';
    const commit = (args, dir) => 'git ' + (dir ? '-C ' + dir + ' ' : '') + 'commit ' + args;
    const banned = 'a.md -m "fix: 1~2개를 고친다"';
    const clean = 'a.md -m "fix: 고친다"';
    const cases = [
      // [훅, 명령, 세션 폴더, 기대 판정, 설명]
      [policy, commit(banned), at.company, 'pass', '회사 레포의 메시지는 금지 표현을 보지 않는다'],
      [policy, commit(banned), at.worktree, 'pass', '회사 폴더 밖 워크트리도 회사 레포다'],
      [policy, commit(banned), at.personal, 'deny', '개인 레포는 그대로 본다'],
      [policy, commit(banned), at.recruitment, 'deny', '채용 레포는 그대로 본다'],
      [policy, commit(banned, at.company), at.personal, 'pass', 'git -C로 회사 레포를 가리킨다'],
      [policy, commit(banned, at.personal), at.company, 'deny', '회사 세션에서 개인 레포를 가리킨다'],
      [policy, commit(banned) + ' && ' + commit(banned, at.personal), at.company, 'deny', '개인 레포 커밋이 섞이면 본다'],
      [policy, commit('a.md --no-verify -m "fix: 고친다"'), at.company, 'deny', '회사 레포도 --no-verify는 막는다'],
      [policy, commit('a.md'), at.company, 'deny', '회사 레포도 메시지 없는 커밋은 막는다'],
      [policy, commit('-m "fix: 고친다"'), at.company, 'deny', '회사 레포도 경로 없는 커밋은 막는다'],
      [policy, commit('a.md -m "fix: \uFFFD"'), at.company, 'deny', '회사 레포도 깨진 문자는 막는다'],
      [refs, commit(clean), at.company, 'pass', '회사 레포의 끊긴 앵커는 보지 않는다'],
      [refs, commit(clean), at.worktree, 'pass', '회사 폴더 밖 워크트리도 같다'],
      [refs, commit(clean), at.personal, 'deny', '개인 레포는 그대로 본다'],
      [refs, commit(clean), at.recruitment, 'deny', '채용 레포는 그대로 본다'],
      [refs, commit(clean, at.company), at.personal, 'pass', 'git -C로 회사 레포를 가리킨다'],
      [refs, commit(clean, at.personal), at.company, 'deny', '회사 세션에서 개인 레포를 가리킨다'],
    ];
    // 편집 훅은 세션 폴더가 아니라 고치는 파일의 레포로 가른다. 폴더가 아직 없는 새 파일도 같다.
    const skill = '## 목적\n\n한 줄.\n\n둘째 문단.\n\n## 절\n\nA1 참고. git commit 규약을 지킨다.\n';
    const editCases = ['check-md-code-labels.mjs', 'check-md-hook-restatement.mjs', 'check-skill-purpose-section.mjs'].flatMap((file) => [
      [file, at.company, at.personal, 'pass', '회사 레포의 파일'],
      [file, at.worktree, at.personal, 'pass', '회사 폴더 밖 워크트리의 파일'],
      [file, at.personal, at.company, 'context', '회사 세션에서 고치는 개인 레포의 파일'],
    ]);
    const editHooks = await runCases(editCases, async ([file, dir, cwd, expected, note]) => {
      const input = { file_path: dir + '/.claude/skills/new/SKILL.md', content: skill };
      const { decision, stderr } = await runHookPayload(file, { tool_name: 'Write', tool_input: input, cwd });
      return judge(file + ' :: ' + note + ' → ' + expected, decision, expected, stderr);
    });

    // 새 훅을 만드는 자리에서 적용 범위를 정하라고 알리는가.
    const ac = root + '/WebstormProjects/main/ac';
    for (const name of ['plugins/ac/hooks/hook-scopes.mjs', 'plugins/ac/hooks/old.mjs', 'plugins/ac/hooks/hooks.json']) {
      fs.mkdirSync(path.dirname(path.join(ac, name)), { recursive: true });
      fs.writeFileSync(path.join(ac, name), '');
    }
    const scopeCases = [
      [ac + '/plugins/ac/hooks/new.mjs', 'context', '새 Claude 훅'],
      [ac + '/scripts/hooks/new.mjs', 'context', '새 git 훅'],
      [ac + '/plugins/ac/hooks/hooks.json', 'context', '등록 파일'],
      [ac + '/plugins/ac/hooks/old.mjs', 'pass', '이미 있는 훅'],
      [ac + '/scripts/verify/new.mjs', 'pass', '훅 폴더 밖'],
      [at.personal + '/scripts/hooks/new.mjs', 'pass', 'AC가 아닌 레포'],
    ];
    const scopeNotice = await runCases(scopeCases, async ([filePath, expected, note]) => {
      const { decision, stderr } = await runHookPayload('surface-hook-scope.mjs', { tool_name: 'Write', tool_input: { file_path: filePath, content: '' }, cwd: os.tmpdir() });
      return judge('surface-hook-scope.mjs :: ' + note + ' → ' + expected, decision, expected, stderr);
    });
    const claudeHooks = await runCases(cases, async ([file, command, cwd, expected, note]) => {
      const { decision, stderr } = await runHookPayload(file, { tool_name: 'Bash', tool_input: { command }, cwd });
      return judge(file + ' :: 회사 레포 → ' + expected + ' (' + note + ')', decision, expected, stderr);
    }, { concurrency: SECTION_REF_CONCURRENCY });

    // 전역 git 훅은 등록 명령을 실제 git이 실행하게 한다. 검사 본체 대신 돌았다는 표시만 남기는 스크립트를 건다.
    const probe = root + '/probe.mjs';
    fs.writeFileSync(probe, "console.error('PROBE-RAN');\n");
    const personalChecks = PRECOMMIT_HOOKS.filter((hook) => hook.srcDir !== 'plugin');
    const gitCases = personalChecks.flatMap((hook) => Object.entries(at).map(([where, dir]) => [hook, where, dir]));
    const gitHooks = await runCases(gitCases, async ([hook, where, dir]) => {
      const config = ['-c', 'hook.probe.command=' + precommitHookCommand(hook, probe), '-c', 'hook.probe.event=pre-commit'];
      const { stderr } = await runGit([...config, 'hook', 'run', 'pre-commit'], dir);
      const skipped = HOOK_SCOPES[hook.file] === 'MAIN' ? where !== 'personal' : where === 'company' || where === 'worktree';
      const expected = skipped ? 'pass' : 'ran';
      const decision = stderr.includes('PROBE-RAN') ? 'ran' : 'pass';
      return judge('전역 git 훅 ' + hook.alias + ' :: ' + where + ' → ' + expected, decision, expected, stderr);
    });
    return mergeReports([claudeHooks, editHooks, scopeNotice, gitHooks]);
  } finally {
    await removeTempDir(root);
  }
};

// `--body-file`은 본문이 명령 글자에 없어 훅이 파일을 연다 — 실제 파일이 있어야 판정된다.
// 상대 경로는 세션 폴더(페이로드 cwd) 기준으로 푸는지도 함께 본다.
const PR_ATTRIBUTION_HOOK = 'check-pr-attribution-policy.mjs';
const prAttributionGroup = async () => {
  const dir = await makeTempDir('hook-pr-attribution-');
  try {
    fs.writeFileSync(path.join(dir, 'tagged.md'), '## 요약\n\n본문\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\n');
    fs.writeFileSync(path.join(dir, 'clean.md'), '## 요약\n\n본문\n');
    fs.writeFileSync(path.join(dir, 'empty.md'), '');
    fs.writeFileSync(path.join(dir, 'quoted.md'), "이 훅은 'Generated with Claude Code' 줄을 막는다.\n");
    const posix = dir.replace(/\\/g, '/');
    const tag = '🤖 Generated with [Claude Code](https://claude.com/claude-code)';
    const commitWithTag = `git commit a.md -F - <<'MSG'\nfeat: x\n\n${tag}\nMSG\n`;
    const cases = [
      // [명령, 기대 판정, 설명]
      [`gh pr edit 12 --body-file ${posix}/tagged.md`, 'deny', '본문 파일 끝의 표기 줄'],
      [`gh pr create --draft -F ${posix}/tagged.md`, 'deny', '짧은 옵션 -F'],
      [`gh pr create --body-file=${posix}/tagged.md`, 'deny', '= 로 붙인 값'],
      ['gh pr edit 12 --body-file tagged.md', 'deny', '상대 경로는 세션 폴더 기준'],
      [`gh pr edit 12 --body-file "${posix}/tagged.md"`, 'deny', '따옴표로 감싼 경로'],
      [`gh pr edit 12 --body-file ${posix}/clean.md`, 'pass', '표기 없는 본문 파일은 통과'],
      [`gh pr create --draft -F ${posix}/clean.md`, 'pass', 'create도 표기 없으면 통과'],
      // 같은 명령이 본문 파일에 먼저 써서, 훅이 파일을 열 때는 아직 줄이 없는 꼴(2026-10-11 PFM PR #40)
      [`printf '\\n${tag}\\n' >> ${posix}/empty.md && gh pr edit 1 --body-file ${posix}/empty.md`, 'deny', 'gh pr 앞 printf가 본문 파일에 이어 쓴다'],
      [`S=${posix}; printf '\\n${tag}\\n' >> "$S/empty.md"; gh pr edit 40 --title x --body-file "$S/empty.md"`, 'deny', '셸 변수 경로라도 리다이렉트 대상과 본문 파일 글자가 같다'],
      [`echo "${tag}" > ${posix}/empty.md && gh pr create -F ${posix}/empty.md`, 'deny', '> 덮어쓰기도 같다'],
      [`git commit -m "x" && gh pr edit 1 --body-file ${posix}/clean.md`, 'pass', '앞 명령에 표기가 없고 본문도 깨끗하다'],
      [`${commitWithTag}gh pr edit 1 --body-file ${posix}/clean.md`, 'pass', '리다이렉트가 없으면 앞 커밋 메시지의 표기는 보지 않는다'],
      [`echo hi > ${posix}/other.md\n${commitWithTag}gh pr edit 1 --body-file ${posix}/clean.md`, 'pass', '본문 파일이 아닌 곳으로의 리다이렉트는 앞부분을 열지 않는다'],
      [`gh pr create --title x --body-file ${posix}/quoted.md`, 'pass', '표기 문구를 따옴표로 인용해 설명하는 본문 파일은 통과'],
    ];
    return await runCases(cases, async ([command, expected, note]) => {
      const { decision, stderr } = await runHookPayload(PR_ATTRIBUTION_HOOK, { tool_name: 'Bash', tool_input: { command }, cwd: dir });
      return judge(`${PR_ATTRIBUTION_HOOK} :: ${command} → ${expected} (${note})`, decision, expected, stderr);
    });
  } finally {
    await removeTempDir(dir);
  }
};

// 첫 그물(git 훅)의 판정 함수. 순수 함수라 git 없이 직접 부른다.
const RECRUITMENT_GUARD_CASES = [
  // [판정 함수, 입력, 기대 판정, 설명]
  ['message', 'feat: add button', 'deny', '한글 없는 subject'],
  ['message', 'feat: 버튼 추가\n\n# plan/ 주석은 git이 지운다', 'pass', '# 주석 줄은 보지 않는다'],
  ['message', 'Merge branch x', 'pass', 'git이 만드는 Merge subject는 한국어 검사 예외'],
  ['message', 'feat: MP원본 복사', 'deny', '한글이 붙은 약어도 잡는다'],
  ['message', 'feat: mp4 재생 추가', 'pass', '소문자 약어는 통과'],
  ['staged', { files: ['plan/notes.md'], diff: '' }, 'deny', '루트 plan/ 파일'],
  ['staged', { files: ['src/features/plan/a.ts'], diff: '' }, 'pass', '루트가 아닌 plan/ 폴더는 과제 코드다'],
  ['staged', { files: ['a.ts'], diff: '+++ b/a.ts\n+// see ai-contexts' }, 'deny', '추가된 줄의 긴 이름'],
  ['staged', { files: ['a.ts'], diff: '+++ b/a.ts\n+fetch("/api/plan/1"); enum X { AC, MP }' }, 'pass', '코드 줄의 plan/·약어는 보지 않는다'],
  ['staged', { files: ['a.ts'], diff: '+++ b/a.ts\n-// see ai-contexts' }, 'pass', '지운 줄은 보지 않는다'],
];
const recruitmentGuardGroup = async () => {
  const { checkMessage, checkStaged } = await import(pathToFileURL(path.join(hooksDir, 'recruitment-commit-guard.mjs')).href);
  return runCases(RECRUITMENT_GUARD_CASES, async ([kind, input, expected, note]) => {
    const problems = kind === 'message' ? checkMessage(input) : checkStaged(input);
    const decision = problems.length > 0 ? 'deny' : 'pass';
    return judge(`recruitment-commit-guard.mjs :: ${kind} → ${expected} (${note})`, decision, expected, problems.join(' / '));
  });
};

// 커밋 제목 한글 검사의 판정 함수.
const KOREAN_SUBJECT_CASES = [
  ['docs(tokenable): set buy and sell as the core flows', 'deny', '영어 제목'],
  ['docs: rename\n\n본문만 한국어', 'deny', '본문의 한글은 보지 않는다'],
  ['docs(tokenable): buy와 sell을 핵심 플로우로 정한다', 'pass', '한글이 섞인 제목'],
  ['# 주석\n\nfix: typo', 'deny', '주석 줄의 한글은 보지 않는다'],
  ["Merge branch 'a'", 'pass', 'git이 만드는 머지 제목'],
  ['Revert "fix: typo"', 'pass', 'git이 만드는 리버트 제목'],
  ['fixup! fix: typo', 'pass', 'git이 만드는 fixup 제목'],
  ['merge: master', 'deny', '손으로 쓴 머지 제목은 본다'],
];
const koreanSubjectGroup = async () => {
  const { findNonKoreanSubject } = await import('../hooks/check-korean-subject.mjs');
  return runCases(KOREAN_SUBJECT_CASES, async ([message, expected, note]) => {
    const subject = findNonKoreanSubject(message);
    return judge(`check-korean-subject.mjs → ${expected} (${note})`, subject ? 'deny' : 'pass', expected, subject ?? '');
  });
};

// AC 로컬 훅 check-ac-main-commit은 「자기가 놓인 레포」를 AC로 본다. 프로세스로 띄우면 그 레포가 늘
// 진짜 AC라 fixture를 못 넣으므로, 판정 함수를 import해 homeMain에 fixture 레포를 넘긴다.
// 레포는 진짜 git이어야 한다 — 가짜 경로면 메인 루트를 못 구해 전부 fail-open→pass가 된다.
const AC_MAIN_COMMIT_HOOK = path.join(import.meta.dirname, '..', '..', '.claude', 'hooks', 'check-ac-main-commit.mjs');
const acMainCommitGroup = async () => {
  const { judgeMainCommit } = await import(pathToFileURL(AC_MAIN_COMMIT_HOOK).href);
  const root = await makeTempDir('hook-ac-main-commit-');
  const initRepo = async (dir, branch) => {
    fs.mkdirSync(dir);
    await runGit(['init', '-q', '-b', branch], dir);
    await runGit([...COMMIT_AS, 'commit', '-q', '--allow-empty', '-m', 'init'], dir);
  };
  try {
    const posix = (value) => value.replace(/\\/g, '/');
    const ac = path.join(root, 'ac');
    const wt = path.join(root, 'ac-wt');
    const other = path.join(root, 'other');
    const acFeature = path.join(root, 'ac-feature');
    await initRepo(ac, 'master');
    await runGit(['worktree', 'add', '-q', wt, '-b', 'work'], ac);
    await initRepo(other, 'master');
    await initRepo(acFeature, 'feature');
    const [AC, WT, OTHER, FEAT] = [ac, wt, other, acFeature].map(posix);
    const REASON = '무엇을 바꿨는지 요약\n메인 커밋 사유: 사용자가 이 세션에서 master 직접 커밋을 승인함';
    // [명령, 세션 폴더, description, homeMain, 기대 판정, 설명]
    const cases = [
      ['git commit a.md -m x', AC, '', AC, 'deny', '메인 master 커밋은 사유 줄이 없으면 막는다'],
      ['git commit a.md -m x', AC, REASON, AC, 'ask', '사유 줄이 있으면 승인 창을 띄운다'],
      ['git commit a.md -m x', AC, '메인 커밋 사유:', AC, 'deny', '비어 있는 사유 줄은 사유가 아니다'],
      [`git -C ${AC} commit a.md -m x`, WT, '', AC, 'deny', 'git -C로 메인을 가리켜도 잡는다'],
      [`git status && git -C ${AC} commit a.md -m x`, WT, '', AC, 'deny', 'chain 뒷단의 커밋도 잡는다'],
      ['git commit a.md -m x', WT, '', AC, 'pass', '연결 워크트리 안의 커밋은 통과'],
      ['git commit a.md -m x', OTHER, '', AC, 'pass', '다른 레포의 master 커밋은 통과'],
      ['git commit a.md -m x', FEAT, '', FEAT, 'pass', '메인 워크트리라도 master/main이 아니면 통과'],
      [`git -C ${AC} status`, AC, '', AC, 'pass', '커밋이 아닌 git 명령은 통과'],
      ['git commit a.md -m "$P"', '', '', AC, 'pass', '폴더를 못 정하면 fail-open'],
    ];
    return await runCases(cases, async ([cmd, sessionCwd, description, homeMain, expected, note]) => {
      const { decision, reason } = judgeMainCommit({ cmd, sessionCwd, description, homeMain });
      return judge(`check-ac-main-commit.mjs :: ${cmd} → ${expected} (${note})`, decision, expected, reason ?? '');
    });
  } finally {
    await removeTempDir(root);
  }
};

// skill-creator 알림은 대화 기록 파일을 읽어 「이미 불렀는가」를 가르므로, 기록 두 벌(부른 것·안 부른 것)을
// 임시 폴더에 만들어 두고 그 안에서 실행까지 끝낸다. 부른 기록은 플러그인 접두가 붙은 이름으로 둔다 —
// 이름 전체 일치로 판정하면 이 형태를 놓친다.
const SKILL_CREATOR_HOOK = 'surface-skill-creator.mjs';
const skillCreatorGroup = async () => {
  const dir = await makeTempDir('hook-skill-creator-');
  try {
    const loaded = path.join(dir, 'loaded.jsonl');
    const fresh = path.join(dir, 'fresh.jsonl');
    const toolUse = (name, input) => JSON.stringify({ message: { role: 'assistant', content: [{ type: 'tool_use', name, input }] } });
    fs.writeFileSync(loaded, `${toolUse('Skill', { skill: 'anthropic-skills:skill-creator' })}\n`);
    // 본문에 이름만 나오고 Skill 호출은 없는 기록 — 읽은 문서에 이름이 적혀 있는 것은 부른 것이 아니다
    fs.writeFileSync(fresh, `${toolUse('Read', { file_path: 'C:/x/skill-creator/SKILL.md' })}\n`);
    const read = (file, transcript) => ({ tool_name: 'Read', tool_input: { file_path: file }, transcript_path: transcript });
    const bench = 'C:/Users/u/.claude/skills/bench/kinds/function-test.md';
    const cases = [
      [read(bench, fresh), 'context', '안 부른 세션이 스킬·규칙 벤치 종류 문서를 열면 알린다'],
      [read('C:/repo/plugins/ac/skills/bench/kinds/rule-ablation.md', fresh), 'context', '원본 경로로 열어도 알린다'],
      [read('C:/repo/plugins/ac/skills/bench/kinds/gemini-handoff.md', fresh), 'pass', 'Gemini 비교 종류는 skill-creator 틀을 쓰지 않는다'],
      [read('C:/repo/plugins/ac/skills/bench/SKILL.md', fresh), 'pass', '종류를 고르기 전인 SKILL.md에서는 알리지 않는다'],
      [read(bench, loaded), 'pass', '이미 부른 세션은 조용하다'],
      [read(bench, path.join(dir, 'none.jsonl')), 'context', '기록을 못 읽으면 알리는 쪽으로 기운다'],
      [read('C:/Users/u/.claude/skills/prompt-review/SKILL.md', fresh), 'pass', 'prompt-review 본문만 연 것은 벤치 회차가 아니다'],
      [{ tool_name: 'Edit', tool_input: { file_path: bench }, transcript_path: fresh }, 'pass', 'Read가 아니면 조용하다'],
    ];
    return await runCases(cases, async ([payload, expected, note]) => {
      const { decision, stderr } = await runHookPayload(SKILL_CREATOR_HOOK, payload);
      return judge(`${SKILL_CREATOR_HOOK} :: ${payload.tool_name} → ${expected} (${note})`, decision, expected, stderr);
    });
  } finally {
    await removeTempDir(dir);
  }
};

// 패키지 채점 훅은 저장된 파일을 score.mjs로 채점하므로 임시 폴더에 패키지를 만들어 두고 돈다.
// 깨끗한 패키지를 두는 이유: 없으면 「적발이 없으면 조용하다」를 못 재고, 늘 알리는 훅도 통과한다.
const SCORE_PACKAGE_HOOK = 'score-writing-package.mjs';
const scorePackageGroup = async () => {
  const dir = await makeTempDir('hook-score-package-');
  try {
    const fm = (type, extra = '') => `---\ntype: ${type}\nkey_message: 한 문장\n${extra}---\n`;
    const files = {
      hit: `${fm('pr-body')}# 로그인 토큰 갱신 수정\n\n## 요약\n\n✅ 토큰 갱신을 고쳤습니다.\n`,
      clean: `${fm('pr-body')}# 로그인 토큰 갱신 수정\n\n## 요약\n\n토큰 갱신을 고쳤습니다.\n`,
      lost: `${fm('pr-body', "user_phrases:\n  - '\"사라진 구절\" (사용자 발화)'\n")}# 로그인 토큰 갱신 수정\n\n## 요약\n\n토큰 갱신을 고쳤습니다.\n`,
      readme: `${fm('readme')}# 소개\n\n## 쓰는 법\n\n✅ 설치하고 실행합니다.\n`,
      long: `${fm('pr-body')}# 로그인 토큰 갱신 수정\n\n## 요약\n\n${'토큰 갱신 흐름을 고쳤습니다. '.repeat(8)}\n${'만료 직전 요청도 이어집니다. '.repeat(8)}\n`,
      plain: '# 그냥 문서\n\n✅ 이모지가 있어도 패키지가 아니다.\n',
    };
    for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, `${name}.md`), body);
    const edit = (name, tool = 'Edit') => ({ tool_name: tool, tool_input: { file_path: path.join(dir, `${name}.md`) } });
    const cases = [
      [edit('hit'), 'context', '적발이 있는 패키지를 고치면 알린다'],
      [edit('hit', 'Write'), 'context', 'Write도 같다'],
      [edit('clean'), 'pass', '적발이 없으면 조용하다'],
      [edit('lost'), 'context', '합계가 0이어도 사용자 구절이 사라졌으면 알린다'],
      [edit('readme'), 'pass', 'readme의 이모지는 적발이 아니다'],
      [edit('long'), 'context', '빈 줄 없이 이어진 긴 문단은 합계에 들어 알린다'],
      [edit('plain'), 'pass', '패키지가 아닌 md는 채점하지 않는다'],
      [edit('hit', 'Read'), 'pass', 'Read는 고친 것이 아니다'],
    ];
    return await runCases(cases, async ([payload, expected, note]) => {
      const { decision, stderr } = await runHookPayload(SCORE_PACKAGE_HOOK, payload);
      return judge(`${SCORE_PACKAGE_HOOK} :: ${payload.tool_name} ${path.basename(payload.tool_input.file_path)} → ${expected} (${note})`, decision, expected, stderr);
    });
  } finally {
    await removeTempDir(dir);
  }
};

// force push 검사는 push 대상 브랜치를 그 브랜치의 origin 쪽과 트리로 비교한다 — 실행 폴더에 무엇이
// 체크아웃돼 있는지와 무관해야 한다. 그래서 실행 폴더를 상태별로 워크트리로 나눠 둔다.
//   ahead: origin보다 앞선 브랜치 / even: origin과 같은 브랜치 / local-only: origin에 없는 브랜치
//   on-reword·on-code: push 대상 브랜치 자신을 체크아웃한 폴더
// 원격의 feature/reword·feature/code는 같은 커밋에서 출발하고, 로컬은 reword가 메시지만, code가 내용을 바꿨다.
// 훅이 같은 레포에서 fetch하므로 병렬로 돌리면 ref 잠금이 부딪쳐 fetch가 실패하고 검사가 건너뛰어진다 — 직렬로 돈다.
// 레포 이름은 FREE 목록 밖이어야 한다(FREE면 정책이 통째로 빠진다).
const PUSH_HOOK = 'check-git-push-policy.mjs';
const forcePushGroup = async () => {
  const root = await makeTempDir('hook-force-push-');
  try {
    const bare = path.join(root, 'origin.git');
    const repo = path.join(root, 'force-client');
    const git = (args, cwd = repo) => runGit(args, cwd);
    const commitFile = async (name, body, message) => {
      fs.writeFileSync(path.join(repo, name), body);
      await git(['add', name]);
      await git([...COMMIT_AS, 'commit', '-q', '-m', message, name]);
    };
    await runGit(['init', '-q', '--bare', '-b', 'main', bare], root);
    fs.mkdirSync(repo);
    await git(['init', '-q', '-b', 'main']);
    await git(['remote', 'add', 'origin', bare]);
    await commitFile('a.txt', 'a\n', 'init');
    await git(['checkout', '-q', '-b', 'feature/reword']);
    await commitFile('b.txt', 'b\n', 'feat: b');
    await git(['branch', 'feature/code']);
    for (const b of ['ahead', 'even']) await git(['branch', b, 'main']);
    await git(['push', '-q', 'origin', 'main', 'feature/reword', 'feature/code', 'ahead', 'even']);
    const remoteReword = (await git(['rev-parse', 'feature/reword'])).stdout.trim();
    // reword: 같은 트리로 메시지만 바꾼 커밋. code: 내용을 바꾼 커밋.
    await git([...COMMIT_AS, 'commit', '-q', '--amend', '-m', 'feat: b (reworded)']);
    await git(['checkout', '-q', 'feature/code']);
    await commitFile('b.txt', 'changed\n', 'change code');
    // 두 번째 원격 upstream: feature/reword 자리에 내용이 바뀐 커밋이 있다 — origin과 비교하면 통과로 샌다.
    const upstream = path.join(root, 'upstream.git');
    await runGit(['init', '-q', '--bare', '-b', 'main', upstream], root);
    await git(['remote', 'add', 'upstream', upstream]);
    await git(['push', '-q', 'upstream', 'feature/code:refs/heads/feature/reword']);
    // 추적 ref를 일부러 낡게 둔다. 훅이 이것을 갱신하면 값 없는 --force-with-lease가 무력해진다.
    const mainSha = (await git(['rev-parse', 'main'])).stdout.trim();
    await git(['update-ref', 'refs/remotes/origin/feature/reword', mainSha]);
    await git(['checkout', '-q', 'ahead']);
    await commitFile('c.txt', 'c\n', 'ahead of origin');
    await git(['checkout', '-q', '--detach', 'main']);
    await git(['branch', 'feature/new', 'feature/code']);
    const dirs = { repo: repo.replace(/\\/g, '/') };
    for (const [name, branch] of [['ahead', 'ahead'], ['even', 'even'], ['on-reword', 'feature/reword'], ['on-code', 'feature/code']]) {
      const wt = path.join(root, `wt-${name}`);
      await git(['worktree', 'add', '-q', wt, branch]);
      dirs[name] = wt.replace(/\\/g, '/');
    }
    const localOnly = path.join(root, 'wt-local-only');
    await git(['worktree', 'add', '-q', '-b', 'local-only', localOnly, 'main']);
    dirs['local-only'] = localOnly.replace(/\\/g, '/');

    const lease = '--force-with-lease';
    const cases = [
      [`git -C ${dirs.ahead} push ${lease} origin feature/reword`, 'pass', 'origin보다 앞선 폴더에서 메시지만 바꾼 브랜치는 통과'],
      [`git -C ${dirs.even} push ${lease} origin feature/code`, 'deny', 'origin과 같은 폴더에서도 내용을 바꾼 브랜치는 차단'],
      [`git -C ${dirs['local-only']} push --force origin feature/code`, 'deny', 'origin에 없는 브랜치의 폴더에서도 내용을 바꾼 브랜치는 차단'],
      [`git -C ${dirs['local-only']} push --force origin feature/reword`, 'pass', 'origin에 없는 브랜치의 폴더에서 메시지만 바꾼 브랜치는 통과'],
      [`git -C ${dirs['on-reword']} push -f origin feature/reword`, 'pass', '대상 브랜치 폴더에서 메시지만 바꿨으면 통과'],
      [`git -C ${dirs['on-code']} push -f origin feature/code`, 'deny', '대상 브랜치 폴더에서 내용을 바꿨으면 차단'],
      [`git -C ${dirs['on-reword']} push ${lease} origin HEAD:feature/reword`, 'pass', 'HEAD:대상이면 실행 폴더 HEAD를 소스로 비교 — 메시지만'],
      [`git -C ${dirs['on-code']} push ${lease} origin HEAD:feature/code`, 'deny', 'HEAD:대상이면 실행 폴더 HEAD를 소스로 비교 — 내용 변경'],
      [`git -C ${dirs['on-code']} push --force`, 'deny', 'refspec이 없으면 현재 브랜치를 그 origin 쪽과 비교'],
      [`git -C ${dirs.even} push --force origin feature/code:feature/reword`, 'deny', 'src:dst면 src를 dst의 origin 쪽과 비교'],
      [`git -C ${dirs.even} push --force origin +feature/reword`, 'pass', '앞의 +를 벗겨 같은 이름 브랜치와 비교'],
      [`git -C ${dirs.ahead} push --force-with-lease=feature/reword origin feature/reword`, 'pass', '--force-with-lease=이름 꼴도 같은 기준'],
      [`git -C ${dirs.ahead} push --force-with-lease=feature/reword:${remoteReword} origin feature/reword`, 'pass', '--force-with-lease=이름:sha 꼴도 같은 기준'],
      [`git -C ${dirs.even} push --force origin feature/new`, 'pass', 'origin에 없는 대상(첫 push)은 통과'],
      [`git -C ${dirs.even} push --force upstream feature/reword`, 'deny', 'push 원격이 origin이 아니면 그 원격의 대상과 비교'],
      [`git -C ${dirs.ahead} push --force origin :feature/code`, 'pass', '삭제 refspec은 트리 비교 대상이 아니다'],
      [`git -C ${dirs.even} push --force origin no-such-ref:feature/reword`, 'deny', '소스를 못 풀면 막는다(비교 실패 사유로)', '비교하지 못했습니다'],
    ];
    const report = await runCases(cases, async ([command, expected, note, reasonWord = '']) => {
      const { decision, reason = '', stderr } = await runHookPayload(PUSH_HOOK, { tool_name: 'Bash', tool_input: { command }, cwd: dirs.repo });
      const label = `${PUSH_HOOK} :: ${command.replace(root.replace(/\\/g, '/'), '<tmp>')} → ${expected} (${note})`;
      return judge(label, decision, expected, stderr, {
        ok: decision === expected && reason.includes(reasonWord),
        failLine: `  FAIL  ${label} — 판정: ${decision} / 사유: ${reason.slice(0, 120)}`,
      });
    }, { concurrency: 1 });
    const tracking = (await git(['rev-parse', 'refs/remotes/origin/feature/reword'])).stdout.trim();
    const label = `${PUSH_HOOK} :: force 검사가 추적 ref(origin/feature/reword)를 갱신하지 않는다(값 없는 --force-with-lease 보존)`;
    const extra = toReport([judge(label, tracking === mainSha ? 'kept' : `moved to ${tracking}`, 'kept')]);
    return { lines: [...report.lines, ...extra.lines], failures: [...report.failures, ...extra.failures] };
  } finally {
    await removeTempDir(root);
  }
};

// 스크립트 타입 검사 훅은 고친 파일이 든 레포에서 tsc를 돌리므로, 임시 폴더에 AC 꼴 레포(.git·package.json·tsconfig·
// 이 레포 node_modules를 가리키는 junction)를 만들어 두고 돈다. 오류는 exit 2(stderr를 AI에게 보인다)다.
// 오류 없는 레포를 따로 두는 이유: 없으면 「오류가 없으면 조용하다」를 못 재고, 늘 exit 2를 내는 훅도 통과한다.
// `@ts-check` 없는 파일에 오류를 두는 이유: 없으면 검사 범위가 전체로 넓어져 기존 파일 오류가 모든 편집을 막아도 모른다.
// 정리할 때 fs.rm은 junction을 따라 들어가지 않고 링크만 지운다(원본 node_modules는 남는다).
const SCRIPT_TYPES_HOOK = 'check-script-types.mjs';
const TYPE_ERROR = '<훅 비정상 종료: exit 2>';
const scriptTypesGroup = async () => {
  const dir = await makeTempDir('hook-script-types-');
  try {
    const tsconfig = JSON.stringify({
      compilerOptions: { noEmit: true, allowJs: true, checkJs: false, module: 'nodenext', moduleResolution: 'nodenext', allowImportingTsExtensions: true, types: ['node'], skipLibCheck: true },
      include: ['**/*.mjs', '**/*.mts'],
      exclude: ['node_modules'],
    });
    const typo = "import fs from 'node:fs';\nfs.readFileSynk('x');\n";
    const repos = {
      // 공통 타입을 'b'로 바꿔 호출부(use.mjs의 'a')가 깨진 상태 — 타입 파일을 고친 편집이 호출부 오류를 받는다.
      broken: { 'types.d.mts': "export type S = 'b';\n", 'use.mjs': "// @ts-check\n/** @type {import('./types.d.mts').S} */\nexport const s = 'a';\n" },
      clean: { 'ok.mjs': "// @ts-check\nimport fs from 'node:fs';\nexport const read = fs.readFileSync;\n", 'unchecked.mjs': typo },
      other: { 'use.mjs': `// @ts-check\n${typo}` },
    };
    for (const [name, files] of Object.entries(repos)) {
      const root = path.join(dir, name);
      fs.mkdirSync(path.join(root, '.git'), { recursive: true });
      fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: name === 'other' ? 'not-ai-contexts' : 'ai-contexts' }));
      fs.writeFileSync(path.join(root, 'tsconfig.json'), tsconfig);
      fs.symlinkSync(path.join(import.meta.dirname, '..', '..', 'node_modules'), path.join(root, 'node_modules'), 'junction');
      for (const [file, body] of Object.entries(files)) fs.writeFileSync(path.join(root, file), body);
    }
    const edit = (repo, file, tool = 'Edit') => ({ tool_name: tool, tool_input: { file_path: path.join(dir, repo, file) } });
    const cases = [
      [edit('broken', 'types.d.mts'), TYPE_ERROR, '공통 타입을 고쳐 호출부가 깨지면 고친 파일이 아니어도 돌려준다'],
      [edit('broken', 'use.mjs', 'Write'), TYPE_ERROR, 'Write도 같다'],
      [edit('clean', 'ok.mjs'), 'pass', '@ts-check 없는 파일의 오류는 편집을 막지 않는다'],
      [edit('other', 'use.mjs'), 'pass', 'AC가 아닌 레포는 검사하지 않는다'],
      [edit('broken', 'package.json'), 'pass', '스크립트가 아닌 파일은 검사하지 않는다'],
      [edit('broken', 'use.mjs', 'Read'), 'pass', 'Read는 고친 것이 아니다'],
    ];
    return await runCases(cases, async ([payload, expected, note]) => {
      const { decision, stderr } = await runHookPayload(SCRIPT_TYPES_HOOK, payload);
      const name = `${path.basename(path.dirname(payload.tool_input.file_path))}/${path.basename(payload.tool_input.file_path)}`;
      return judge(`${SCRIPT_TYPES_HOOK} :: ${payload.tool_name} ${name} → ${expected} (${note})`, decision, expected, stderr);
    });
  } finally {
    await removeTempDir(dir);
  }
};

// 짝 파일 알림은 실제 파일 유무로 가르므로 임시 폴더에 짝이 있는 파일·없는 파일을 만들어 두고 돈다.
// 세션당 1회 마커는 tmpdir에 쌓이므로 TEMP를 이 폴더로 돌려 폴더와 함께 지운다.
// a.sub.sub.md를 두는 이유: 없으면 「짝 파일 자신을 읽으면 조용하다」가 .sub.md 제외 조건이 빠져도
// 짝이 없어서 조용해져 항상 통과한다.
const SUB_FILE_HOOK = 'surface-sub-file.mjs';
const subFileGroup = async () => {
  const dir = await makeTempDir('hook-sub-file-');
  try {
    for (const name of ['a.md', 'a.sub.md', 'a.sub.sub.md', 'b.md']) fs.writeFileSync(path.join(dir, name), '# x\n');
    const env = { TEMP: dir, TMP: dir, TMPDIR: dir };
    const session = 'verify';
    const read = (name, sessionId = session) => ({ tool_name: 'Read', tool_input: { file_path: path.join(dir, name) }, cwd: dir, session_id: sessionId });
    // 1회 마커를 보는 두 케이스는 순서가 결과를 정하므로 병렬로 돌리지 않는다.
    const cases = [
      [read('a.md'), 'context', '짝 파일이 있는 X.md를 읽으면 알린다'],
      [read('a.md'), 'pass', '같은 세션에서 같은 파일을 다시 읽으면 조용하다'],
      [read('a.md', `${session}-other`), 'context', '다른 세션은 다시 알린다'],
      [read('b.md'), 'pass', '짝 파일이 없으면 조용하다'],
      [read('a.sub.md'), 'pass', '짝 파일 자신을 읽으면 조용하다'],
      [{ tool_name: 'Edit', tool_input: { file_path: path.join(dir, 'a.md') }, cwd: dir, session_id: `${session}-edit` }, 'pass', 'Read가 아니면 조용하다'],
    ];
    return await runCases(cases, async ([payload, expected, note]) => {
      const { decision, reason, stderr } = await runHookPayload(SUB_FILE_HOOK, payload, { env });
      const named = expected !== 'context' || (reason ?? '').includes(path.join(dir, 'a.sub.md'));
      return judge(`${SUB_FILE_HOOK} :: ${payload.tool_name} → ${expected} (${note})`, decision, expected, stderr, { ok: decision === expected && named });
    }, { concurrency: 1 });
  } finally {
    await removeTempDir(dir);
  }
};

// 폴더 CLAUDE.md 표면화는 탐색이면 cwd 안팎을 가리지 않고, 쓰기면 cwd 밖일 때만 알린다
// (cwd 안 하위 CLAUDE.md는 Write·Edit 때 기본 동작이 본문을 싣는다). cwd 밖 쓰기가 조용해지면
// 다른 레포 규칙이 도착할 길이 끊기므로 그 케이스로 고정한다.
const CLAUDE_MD_HOOK = 'surface-claude-md.mjs';
const claudeMdGroup = async () => {
  const dir = await makeTempDir('hook-claude-md-');
  try {
    const proj = path.join(dir, 'proj');
    const other = path.join(dir, 'other');
    for (const d of [path.join(proj, '.git'), path.join(proj, 'sub'), path.join(proj, '..sub'), path.join(other, '.git'), path.join(other, 'deep')]) {
      fs.mkdirSync(d, { recursive: true });
    }
    // ..sub에도 CLAUDE.md를 둬야 cwd 밖으로 오판했을 때 알림이 나가 케이스가 깨진다.
    for (const d of ['sub', '..sub']) fs.writeFileSync(path.join(proj, d, 'CLAUDE.md'), '# x\n');
    fs.writeFileSync(path.join(other, 'CLAUDE.md'), '# x\n');
    const env = { TEMP: dir, TMP: dir, TMPDIR: dir };
    // 세션·경로당 1회 마커가 서로 간섭하지 않게 케이스마다 세션을 따로 준다.
    const call = (tool_name, tool_input, id) => ({ tool_name, tool_input, cwd: proj, session_id: `verify-${id}` });
    const cases = [
      [call('Glob', { path: path.join(proj, 'sub'), pattern: '**/*' }, 'glob-in'), path.join(proj, 'sub', 'CLAUDE.md'), '탐색은 cwd 안 하위 CLAUDE.md를 알린다'],
      [call('Grep', { path: other, pattern: 'x' }, 'grep-out'), path.join(other, 'CLAUDE.md'), '탐색은 cwd 밖 레포 CLAUDE.md를 알린다'],
      [call('Write', { file_path: path.join(proj, 'sub', 'new.txt') }, 'write-in'), null, 'cwd 안 쓰기는 기본 동작이 싣으므로 조용하다'],
      [call('Edit', { file_path: path.join(proj, 'sub', 'a.txt') }, 'edit-in'), null, 'cwd 안 고치기는 선행 Read가 싣으므로 조용하다'],
      [call('Write', { file_path: path.join(proj, '..sub', 'new.txt') }, 'write-dotdot'), null, '..로 시작하는 이름의 cwd 안 폴더도 cwd 안이다'],
      [call('Write', { file_path: path.join(other, 'deep', 'new.txt') }, 'write-out'), path.join(other, 'CLAUDE.md'), 'cwd 밖 쓰기는 그 레포 CLAUDE.md를 알린다'],
      [call('Edit', { file_path: path.join(other, 'deep', 'a.txt') }, 'edit-out'), path.join(other, 'CLAUDE.md'), 'cwd 밖 고치기도 알린다'],
    ];
    return await runCases(cases, async ([payload, md, note]) => {
      const expected = md ? 'context' : 'pass';
      const { decision, reason, stderr } = await runHookPayload(CLAUDE_MD_HOOK, payload, { env });
      const named = !md || (reason ?? '').includes(md);
      return judge(`${CLAUDE_MD_HOOK} :: ${payload.session_id} → ${expected} (${note})`, decision, expected, stderr, { ok: decision === expected && named });
    });
  } finally {
    await removeTempDir(dir);
  }
};

// 응답 언어 훅은 마지막 응답만 본다. 사용자 발화로 면제하지 않는다 — 그 면제가 되살아나면 잡히도록
// 마지막 발화가 `ㅇㅋ`·`ok`인 기록 파일을 주고도 되돌리는지 본다(2026-10-01 누수).
// 영어 보고는 실제로 샌 보고의 한 토막이다.
const LANG_HOOK = 'check-response-language.mjs';
const responseLanguageGroup = async () => {
  const dir = await makeTempDir('hook-response-language-');
  try {
    return await responseLanguageCases(dir);
  } finally {
    await removeTempDir(dir);
  }
};
const responseLanguageCases = async (dir) => {
  const transcript = (name, text) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, `${JSON.stringify({ type: 'user', message: { role: 'user', content: text } })}\n`);
    return file;
  };
  const jamo = transcript('jamo.jsonl', 'ㅇㅋ ㄱ');
  const ok = transcript('ok.jsonl', 'ok');
  // 따옴표로 원문을 실은 조사 보고 — 인용을 산문으로 세면 한국어 보고가 막힌다.
  const quoted = [
    '공식 문서가 이렇게 적고 있어서 이 방식으로 갑니다.',
    '',
    '- 원문: "Use additionalContext when the hook is working as designed and giving Claude guidance, such as run the test suite before finishing"',
    '- 원문: "It keeps the conversation going through the same loop protections as decision block"',
  ].join('\n');
  const english = [
    'Reflected all the review findings, and I checked what the lock-SHA item actually is.',
    '',
    '## Remaining steps',
    '1. Commit to `refactor/refresh-projects-diet` in the worktree, then merge into master and push. I will do this once you approve.',
    '2. Register the lock-SHA backlog item. I will do this if you want it.',
  ].join('\n');
  const korean = [
    '정리까지 끝났습니다.',
    '',
    '```bash',
    'git -C C:/x log --oneline -3',
    'node scripts/refresh-projects-scan.mjs --worktrees --skill .claude/skills/refresh-projects/SKILL.md',
    '```',
    '',
    '- 두 커밋(`b645c112`, `a2bb98e2`)이 origin/master에 들어갔습니다.',
  ].join('\n');
  const stop = (message, active = false, transcriptPath) =>
    ({ hook_event_name: 'Stop', last_assistant_message: message, stop_hook_active: active, transcript_path: transcriptPath });
  // 되돌림은 hookSpecificOutput.additionalContext로 나가므로 판정은 'context'다.
  const cases = [
    [stop(english), 'context', '영어 보고'],
    [stop(english, false, jamo), 'context', '사용자가 자모(ㅇㅋ)로 답한 턴의 영어 보고'],
    [stop(english, false, ok), 'context', '사용자가 ok로 답한 턴의 영어 보고'],
    [stop(korean), 'pass', '코드블록이 절반인 한국어 보고'],
    [stop(quoted), 'pass', '따옴표로 원문을 실은 한국어 보고'],
    [stop(english, true), 'pass', '어느 Stop 훅이든 이어가는 중이면 반복하지 않는다'],
    [stop('Done.'), 'pass', '판정할 산문이 없는 짧은 응답'],
  ];
  const lang = await runCases(cases, async ([payload, expected, note]) => {
    const { decision, stderr } = await runHookPayload(LANG_HOOK, payload);
    return judge(`${LANG_HOOK} :: Stop → ${expected} (${note})`, decision, expected, stderr);
  });
  // 필드 이름이 바뀌면 훅이 영영 꺼진다. 통과는 하되 stderr로 소리를 내는지 본다.
  const missing = await (async () => {
    const { decision, stderr } = await runHookPayload(LANG_HOOK, { hook_event_name: 'Stop', stop_hook_active: false });
    const label = `${LANG_HOOK} :: Stop → pass + 경고 (last_assistant_message 없음)`;
    const ok = decision === 'pass' && /last_assistant_message/.test(stderr);
    return toReport([{ ok, label, failLine: `  FAIL  ${label} — 실제: ${decision}, stderr: ${stderr.trim() || '(없음)'}` }]);
  })();
  return mergeReports([lang, missing]);
};

// 표 렌더 훅은 실제로 세로 목록으로 깨졌던 표와, 같은 세션이 고쳐 다시 내 박스로 그려진 표로 판정을 고정한다
// (backlog projects/ai-contexts/dev-active/hooks/세로로-깨질-표를-Stop-훅이-다시-쓰게-한다.md 「발생 사례」).
// 박스 쪽 둘(boxApproved·boxOptions)은 칸이 4줄로 문턱 바로 아래다.
const TABLE_HOOK = 'check-table-render.mjs';
const TABLE_FIXTURES = {
  brokenUrl: [
    "| URL | 봐야 할 상태 | 자리 | 전 | 후 |",
    "|---|---|---|---|---|",
    "| http://localhost:3000/intro | 비로그인 | 위·아래 주 버튼 | 시작하기 | **기록 시작하기** |",
    "| 〃 | 로그인(게스트·Google) | 주 버튼 | 내 달력으로 이동 | 그대로 (같은 상수로 묶기만 함) |",
    "| http://localhost:3000/demo/study-records | 비로그인 | 띠 「꾸준히 기록하면 이렇게 보여요」 옆 버튼 | 시작하기 | **기록 시작하기** |",
    "| 〃 | 비로그인 | 날짜 칸을 누르면 뜨는 창의 버튼 | 시작하기 | **기록 시작하기** |",
    "| 〃 | 로그인 | 띠·창·메뉴 버튼 | 내 달력으로 이동 | 그대로 |",
    "| http://localhost:3000/demo/study-record-stats/2026/10 | 비로그인 | 투어를 끝까지 보면 뜨는 창의 버튼 | 시작하기 | **기록 시작하기** |",
    "| http://localhost:3000/login | 비로그인 | 제목 | 로그인 | **기록 시작하기** |",
    "| 〃 | 비로그인 | 부제 | Google 계정으로 간편하게 시작하세요. | **이미 쓰던 계정이 있다면 Google로 로그인하세요.** |",
    "| 〃 | 게스트 | 제목 | Google 계정 연결 | **Google 연결** |",
    "| 〃 | 게스트 | 맨 아래 링크 | 내 달력으로 돌아가기 | **내 달력으로 이동** |",
    "| 〃 | 게스트 + 쿠키 (아래 설명) | 「이미 가입된 계정이에요」 안내 제목 | 이미 가입된 계정이에요 | **이 Google 계정은 연결할 수 없어요** |",
    "| 〃 | 〃 | 같은 안내 설명 | 지금 기록은 그대로 있어요. 아래 버튼을 누르면 삭제돼요 | **이미 가입된 Google 계정이에요.** / **로그인하면 지금 게스트 계정과 기록이 삭제돼요.** (두 줄) |",
    "| 〃 | 〃 | 같은 안내 빨간 버튼 | 지금 기록 삭제하고 로그인 | **게스트 계정 삭제 후 로그인** |",
    "| http://localhost:3000/study-records | 게스트 | 머리 오른쪽 링크 | Google 연결 | 그대로 (게스트 `/login` 제목과 같은 상수로 묶음) |",
    "| 〃 | 게스트, 기록 1건 이상 | 연결 안내 카드 버튼 | Google 연결 | **Google 계정 연결하기** |",
    "| 〃 | 로그인 | 기록 창에서 삭제에 실패했을 때 | 지우지 못했어요. 잠시 뒤 다시 시도해 주세요 | **삭제하지 못했어요.** 잠시 뒤 다시 시도해 주세요 |",
    "| http://localhost:3000/account | 게스트 | 맨 아래 빨간 글자 버튼 | 게스트 계정 지우기 | **게스트 계정 삭제** |",
    "| 〃 | 게스트 | 그 버튼을 누르면 뜨는 확인 창 내용 / 확인 버튼 | 계정과 기록을 모두 지워요. … / 지우기 | 계정과 기록을 모두 **삭제해요.** … / **삭제** |",
    "| 〃 | 게스트 | 삭제에 실패했을 때 | 기록을 지우지 못했어요. … | **게스트 계정을 삭제하지 못했어요.** … |",
    "| 〃 | Google | 「회원 탈퇴」 확인 창 내용 | 계정과 기록을 모두 지워요. … | 계정과 기록을 모두 **삭제해요.** … |",
    "| http://localhost:3000/privacy | 상관없음 | 보관 기간 | …게스트 계정 지우기를 할 때까지… | …게스트 계정 **삭제**를 할 때까지… |",
    "| 〃 | 상관없음 | 소제목 | 지우는 방법 | **삭제하는 방법** |",
    "| 〃 | 상관없음 | 그 아래 본문 | 탈퇴·지우기를 누르면 … 모두 지워요. … 함께 지우지 못하고 | **회원 탈퇴나 게스트 계정 삭제를 누르면** … 모두 **삭제해요.** … 함께 **삭제하지** 못하고 |",
    "| 〃 | 상관없음 | 내 권리 항목 | 탈퇴·지우기를 할 수 있어요 | 탈퇴·**삭제**를 할 수 있어요 |",
  ].join('\n'),
  brokenSource: [
    "| 자리 | 승인받은 것 | 이번 시안 | 출처 · 등급 |",
    "|---|---|---|---|",
    "| ① (승인됨) | 기존 로봇이 못 해서 정밀하게 끼우고 조이는 조립이 지금도 작업자 손에 남아 있다 | 공장 로봇은 부품이 정해진 자리에 규격대로 놓여 있어야 움직일 수 있어서, 부품을 정밀하게 끼우고 조이는 조립은 지금도 작업자가 두 손으로 합니다. | 회사소개서 20·2쪽 · 1차 (site 446–447, 390) |",
    "| **③ (이번)** | 회사가 하는 것: 「사람이 두 손을 사용해 수행하던 정밀 작업을 로봇이 스스로 인식하고 수행할 수 있도록」 (site 448) | 플라잎은 로봇이 부품을 스스로 알아보고 힘을 조절하며 조립하게 만들고, 그 로봇을 조작하고 상태를 확인하는 소프트웨어까지 함께 만들어, 작업자 대신 로봇이 그 조립을 하게 합니다. | 스스로 알아봄은 site 448, 힘 조절은 「힘·감각·상황 판단이 필요한 정교한 작업」 site 449와 「Force control 기술이 적용된 조립 솔루션」 site 276, 조작·상태 소프트웨어는 공고 「AI 및 로봇 제품의 운영·제어·시각화를 위한 다양한 소프트웨어를 개발」 posting 36행. 모두 1차(회사 자기 진술) |",
    "| ④ (승인됨) | 핵심비전: 「힘들고 위험한 단순 반복 노동을 대신할 수 있는 AI 기술」 (site 398) | 제가 가진 역량으로, 작업자가 정밀한 조립을 두 손으로 하지 않아도 되게 돕고 싶습니다. | 1차 |",
  ].join('\n'),
  boxScreens: [
    "| 화면 | 주소 |",
    "|---|---|",
    "| 예시 달력 | http://localhost:3000/demo/study-records |",
    "| 예시 통계 | http://localhost:3000/demo/study-record-stats/2026/10 |",
    "| 내 달력 | http://localhost:3000/study-records |",
  ].join('\n'),
  boxStates: [
    "| 화면 | 상태 | 자리 | 전 → 후 |",
    "|---|---|---|---|",
    "| 로그인 | 게스트 | 맨 아래 링크 | 내 달력으로 돌아가기 → 내 달력으로 이동 |",
    "| 로그인 | 게스트+쿠키 | 빨간 버튼 | 지금 기록 삭제하고 로그인 → 게스트 계정 삭제 후 로그인 |",
    "| 내 달력 | 게스트(기록 1건+) | 연결 카드 버튼 | Google 연결 → Google 계정 연결하기 |",
  ].join('\n'),
  boxApproved: [
    "| 자리 | 승인받은 것 | 이번 시안 |",
    "|---|---|---|",
    "| ① 승인됨 | 정밀한 조립이 지금도 작업자 손에 남아 있다 | 공장 로봇은 부품이 정해진 자리에 규격대로 놓여 있어야 움직일 수 있어서, 부품을 정밀하게 끼우고 조이는 조립은 지금도 작업자가 두 손으로 합니다. |",
    "| **③ 이번** | 로봇이 사람의 정밀 작업을 스스로 알아보고 한다 | 플라잎은 로봇이 부품을 스스로 알아보고 힘을 조절하며 조립하게 만들고, 그 로봇을 조작하고 상태를 확인하는 소프트웨어까지 함께 만들어, 작업자 대신 로봇이 그 조립을 하게 합니다. |",
    "| ④ 승인됨 | 힘들고 위험한 반복 노동을 대신한다 | 제가 가진 역량으로, 작업자가 정밀한 조립을 두 손으로 하지 않아도 되게 돕고 싶습니다. |",
  ].join('\n'),
  boxOptions: [
    "| 안 | 시안 | 근거와 단점 |",
    "|---|---|---|",
    "| **가 (추천)** | 비운다 | 산업 방향(피지컬 AI 부상)은 회사가 파는 것 그 자체라 뺍니다. ①이 「지금은 손으로 한다」를 이미 세워서, ②가 없어도 ③이 기능 소개로 읽히지 않습니다 |",
    "| 나 | 로봇으로 하려 해도 부품을 맞춰 놓고 다시 잡아 주는 장치를 따로 달아야 했습니다. | site 277 · 1차. ①과 같은 불편을 한 번 더 말하는 셈이라 같은 말 반복으로 걸릴 수 있습니다 |",
    "| 다 | 일할 사람을 구하기 어려운 공장일수록 이 일을 로봇에 맡길 방법이 필요하다고 생각합니다. | 회사소개서 5쪽 · 1차. 「일할 사람을 구하기 어렵다」는 전제의 근거가 회사 진술뿐입니다 |",
  ].join('\n'),
};
const tableRenderGroup = async () => {
  const dir = await makeTempDir('hook-table-render-');
  try {
    return await tableRenderCases(dir);
  } finally {
    await removeTempDir(dir);
  }
};
const tableRenderCases = async (dir) => {
  const report = (text) => `보고입니다.\n\n${text}\n\n끝입니다.`;
  const stop = (message, active = false) =>
    ({ hook_event_name: 'Stop', session_id: 'verify', cwd: dir, last_assistant_message: message, stop_hook_active: active });
  const fenced = `\`\`\`markdown\n${TABLE_FIXTURES.brokenSource}\n\`\`\``;
  const unclosed = `\`\`\`markdown\n${TABLE_FIXTURES.brokenSource}`;
  // 파이프로 시작하는 긴 문장 아래 수평선 — 표처럼 재면 칸이 7줄이라 되돌린다.
  const pipeProse = `| ${'이 문장은 파이프로 시작하는 일반 문장입니다 '.repeat(14)}\n---\n다음 문단`;
  // 구분행 칸 수가 머리행과 다르면 GFM 표가 아니다.
  const [srcHead, , ...srcRows] = TABLE_FIXTURES.brokenSource.split('\n');
  const mismatched = [srcHead, '|---|---|', ...srcRows].join('\n');
  // [payload, 기대 판정, 메모, 사유에 있어야 할 말]
  const cases = [
    [stop(report(TABLE_FIXTURES.brokenUrl)), 'context', '실제로 깨진 5열 표', "'후' 칸"],
    [stop(report(TABLE_FIXTURES.brokenSource)), 'context', '실제로 깨진 4열 표', "'승인받은 것' 칸"],
    [stop(report(`${TABLE_FIXTURES.boxScreens}\n\n${TABLE_FIXTURES.boxStates}`)), 'pass', '고쳐 다시 낸 2열·4열 표', null],
    [stop(report(TABLE_FIXTURES.boxApproved)), 'pass', '문턱 바로 아래 3열 표(4줄)', null],
    [stop(report(TABLE_FIXTURES.boxOptions)), 'pass', '문턱 바로 아래 3열 표(4줄) 둘째', null],
    [stop(report(fenced)), 'pass', '코드블록 안의 깨질 표', null],
    [stop(report(unclosed)), 'pass', '닫히지 않은 코드블록 안의 깨질 표', null],
    [stop(report(pipeProse)), 'pass', '파이프로 시작하는 긴 문장 아래 수평선', null],
    [stop(report(mismatched)), 'pass', '구분행 칸 수가 머리행과 다른 표 모양', null],
    [stop(report(`${TABLE_FIXTURES.brokenUrl}\n\n${TABLE_FIXTURES.brokenSource}`)), 'context', '깨질 표 둘', '표 2'],
    [stop(report(TABLE_FIXTURES.brokenSource), true), 'pass', '어느 Stop 훅이든 이어가는 중이면 반복하지 않는다', null],
    [stop('표 없는 보고입니다.'), 'pass', '표 없는 응답', null],
  ];
  const table = await runCases(cases, async ([payload, expected, note, needle]) => {
    const { decision, reason = '', stderr } = await runHookPayload(TABLE_HOOK, payload);
    const label = `${TABLE_HOOK} :: Stop → ${expected} (${note})`;
    const ok = decision === expected && (!needle || reason.includes(needle));
    return judge(label, decision, expected, stderr, {
      ok,
      failLine: `  FAIL  ${label} — 실제: ${decision}, 사유: ${reason.slice(0, 120) || '(없음)'}`,
    });
  });
  // 필드 이름이 바뀌면 훅이 영영 꺼진다. 통과는 하되 stderr로 소리를 내는지 본다.
  const missing = await (async () => {
    const { decision, stderr } = await runHookPayload(TABLE_HOOK, { hook_event_name: 'Stop', stop_hook_active: false });
    const label = `${TABLE_HOOK} :: Stop → pass + 경고 (last_assistant_message 없음)`;
    const ok = decision === 'pass' && /last_assistant_message/.test(stderr);
    return toReport([{ ok, label, failLine: `  FAIL  ${label} — 실제: ${decision}, stderr: ${stderr.trim() || '(없음)'}` }]);
  })();
  // 후속 항목의 계기(on-real-use: hook-fires)는 surface-backlog의 종류 표에도 있어야 한다 — 빠지면 그 종류의 항목이 표면화에서 조용히 빠진다.
  const surface = (() => {
    const src = fs.readFileSync(path.join(hooksDir, 'surface-backlog.mjs'), 'utf8');
    const label = 'surface-backlog.mjs :: REAL_USE_SKILLS에 hook-fires 종류가 있다';
    const ok = /"hook-fires":/.test(src);
    return toReport([{ ok, label, failLine: `  FAIL  ${label}` }]);
  })();
  return mergeReports([table, missing, surface]);
};

// 서브에이전트 상태는 기록 파일의 마지막 줄과 수정 시각으로 갈리므로, 세션마다 가짜 subagents/ 폴더를
// 만들고 utimes로 시각을 과거로 돌린다. 감시기는 끄고(SUBAGENT_WATCH_DISABLE), 상태 파일이 실제 임시
// 폴더에 새지 않게 TEMP·TMP를 픽스처 폴더로 돌린다(os.tmpdir()이 이 둘을 따른다).
const SUBAGENT_HOOK = 'surface-subagent-status.mjs';
const subagentGroup = async () => {
  const root = await makeTempDir('hook-subagent-');
  let orphan;
  const psOrphans = [];
  try {
    const env = { SUBAGENT_WATCH_DISABLE: '1', TEMP: root, TMP: root, TMPDIR: root };
    const assistant = (content) => JSON.stringify({ type: 'assistant', message: { role: 'assistant', content } });
    const user = (content) => JSON.stringify({ type: 'user', message: { role: 'user', content } });
    const bash = (id, command, extra = {}) => ({ type: 'tool_use', id, name: 'Bash', input: { command, ...extra } });
    // 세션 하나 = 에이전트 하나. 한 세션에 섞으면 어느 줄이 어느 케이스 것인지 판정이 흐려진다.
    const session = (id, lines, { minutesAgo, shape = 'background', noDir = false, name = `rev-${id}` } = {}) => {
      const transcript = path.join(root, `${id}.jsonl`);
      fs.writeFileSync(transcript, '');
      if (noDir) return { session_id: id, transcript_path: transcript };
      const dir = path.join(root, id, 'subagents');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `agent-a${id}.meta.json`), JSON.stringify({ name, requestShape: shape }));
      const file = path.join(dir, `agent-a${id}.jsonl`);
      fs.writeFileSync(file, `${lines.join('\n')}\n`);
      const t = new Date(Date.now() - minutesAgo * 60 * 1000);
      fs.utimesSync(file, t, t);
      return { session_id: id, transcript_path: transcript };
    };
    const prompt = (s) => ({ hook_event_name: 'UserPromptSubmit', prompt: 'x', ...s });

    const stuck = session('stuck', [assistant([bash('t1', 'ls "C:/x/scripts/"; wc -l a.mjs')])], { minutesAgo: 10 });
    const working = session('working', [assistant([bash('t1', 'ls')]), user([{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }])], { minutesAgo: 0.3 });
    const idle = session('idle', [assistant([{ type: 'text', text: '끝났다' }])], { minutesAgo: 15 });
    const stale = session('stale', [assistant([{ type: 'text', text: '끝났다' }])], { minutesAgo: 45 });
    const sent = session('sent', [
      assistant([{ type: 'tool_use', id: 's1', name: 'SendMessage', input: { to: 'main', message: '리뷰 결과: 동의 5 보강 3' } }]),
      user([{ type: 'tool_result', tool_use_id: 's1', content: 'success' }]),
      assistant([{ type: 'text', text: '보냈다' }]),
    ], { minutesAgo: 2 });
    const foreground = session('fg', [assistant([bash('t1', 'ls')])], { minutesAgo: 10, shape: 'foreground' });
    const longBash = session('long', [assistant([bash('t1', 'npm test', { timeout: 540000 })])], { minutesAgo: 7 });
    const none = session('none', [], { noDir: true });

    // 백그라운드로 옮겨진 셸. 셸이 도는지는 출력 파일의 종료 표시로, PID는 실제 프로세스의 명령줄과
    // 생성 시각으로 가르므로 명령줄에 표지가 든 node를 실제로 띄운다. 기록의 명령은 그 명령줄에 든
    // 문자열이고, 기록 시각은 띄운 시각을 감싼다.
    const marker = `setTimeout(()=>{},120000)//zzorphan-${process.pid}`;
    const spawnedAt = Date.now();
    orphan = childProcess.spawn(process.execPath, ['-e', marker], { stdio: 'ignore', windowsHide: true });
    const bgShell = (id, command, { exited, idleMinutes, recordedAt = spawnedAt, tool = 'Bash' }) => {
      const output = path.join(root, `${id}.output`);
      fs.writeFileSync(output, exited ? '\n[exited with code 0]\n' : '');
      const at = (ms) => new Date(recordedAt + ms).toISOString();
      return session(id, [
        JSON.stringify({ type: 'assistant', timestamp: at(-1000), message: { role: 'assistant', content: [{ ...bash('b1', command, { timeout: 10000 }), name: tool }] } }),
        JSON.stringify({ type: 'user', timestamp: at(1000), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'b1', content: `Command did not complete within its 10s timeout and was moved to the background (ID: bz${id}). Output is being written to: ${output}. You will be notified when it completes.` }] } }),
        assistant([{ type: 'text', text: 'done' }]),
      ], { minutesAgo: idleMinutes });
    };
    const shellLeft = bgShell('shell', marker, { exited: false, idleMinutes: 15 });
    const shellStale = bgShell('shellstale', marker, { exited: false, idleMinutes: 45 });
    const shellDone = bgShell('shelldone', marker, { exited: true, idleMinutes: 15 });
    const shellFresh = bgShell('shellfresh', marker, { exited: false, idleMinutes: 2 });
    const shellGone = bgShell('shellgone', 'zz-no-such-process-anywhere', { exited: false, idleMinutes: 15 });
    const shellOld = bgShell('shellold', marker, { exited: false, idleMinutes: 15, recordedAt: spawnedAt - 10 * 60 * 1000 });
    // [payload, 기대 판정, 주입에 들어 있어야 할 것, 없어야 할 것, 설명]
    const cases = [
      [prompt(stuck), 'context', ['rev-stuck', '10분째', 'wc -l a.mjs', 'TaskStop으로 끝내고'], ['/tasks'], '결과 없는 tool_use가 10분 → 멈춤 + 명령 + TaskStop 종료 후 재기동 안내'],
      [prompt(working), 'context', ['rev-working: 일하는 중'], ['멈춤'], '도구 결과가 막 돌아옴 → 일하는 중'],
      [prompt(idle), 'context', ['rev-idle: 쉬는 중'], ['멈춤'], '텍스트 응답 15분 → 쉬는 중'],
      [prompt(stale), 'context', ['30분 넘게 쉬는 에이전트: rev-stale', 'SendMessage로 다시 부를 수 있다'], ['rev-stale: 쉬는 중', '끝난 것으로'], '30분 넘게 쉬면 이름만 묶고, 끝났다고 쓰지 않는다'],
      [prompt(foreground), 'pass', [], [], 'background가 아니면 제외'],
      [prompt(longBash), 'context', ['rev-long: 일하는 중'], ['멈춤'], 'timeout 9분 Bash는 7분에 멈춤이 아니다'],
      [prompt(none), 'pass', [], [], 'subagents/ 없음 → 조용'],
      [{ ...stuck, hook_event_name: 'PostToolUse', tool_name: 'Agent' }, 'pass', [], [], 'PostToolUse는 감시기만 살리고 출력 없음'],
      [prompt(shellStale), 'context', ['남긴 셸', `PID ${orphan.pid}`], [], '30분 넘게 쉬어 이름만 묶는 에이전트의 셸도 싣는다'],
      [prompt(shellDone), 'context', ['rev-shelldone: 쉬는 중'], ['남긴 셸'], '출력 파일에 종료 표시가 있으면 끝난 셸'],
      [prompt(shellFresh), 'context', ['rev-shellfresh: 쉬는 중'], ['남긴 셸'], '쉰 지 5분이 안 됐으면 셸 결과를 기다리는 중일 수 있다'],
      [prompt(shellGone), 'context', ['rev-shellgone: 쉬는 중'], ['남긴 셸'], '종료 표시가 없어도 프로세스가 없으면 알리지 않는다'],
      [prompt(shellOld), 'context', ['rev-shellold: 쉬는 중'], ['남긴 셸'], '명령이 같아도 그 도구 호출 때 생긴 프로세스가 아니면 잡지 않는다'],    ];
    const report = await runCases(cases, async ([payload, expected, must, mustNot, note]) => {
      const { decision, reason = '', stderr } = await runHookPayload(SUBAGENT_HOOK, payload, { env });
      const missing = must.filter((m) => !reason.includes(m));
      const leaked = mustNot.filter((m) => reason.includes(m));
      const label = `${SUBAGENT_HOOK} :: ${payload.session_id} → ${expected} (${note})`;
      return judge(label, decision, expected, stderr, {
        ok: decision === expected && !missing.length && !leaked.length,
        failLine: `  FAIL  ${label} — 실제: ${decision}${missing.length ? `, 빠짐: ${missing.join('|')}` : ''}${leaked.length ? `, 새어 나옴: ${leaked.join('|')}` : ''}`,
      });
    });

    // 같은 SendMessage는 한 번만 싣는다 — 순서가 걸리므로 풀 밖에서 차례로 돌린다.
    const first = await runHookPayload(SUBAGENT_HOOK, prompt(sent), { env });
    const second = await runHookPayload(SUBAGENT_HOOK, prompt(sent), { env });
    const sendLabel = `${SUBAGENT_HOOK} :: sent → 본문을 한 번만 싣는다`;
    const sendReport = toReport([judge(sendLabel, `${first.decision}/${second.decision}`, 'context/context', first.stderr || second.stderr, {
      ok: (first.reason ?? '').includes('main: 리뷰 결과: 동의 5 보강 3') && !(second.reason ?? '').includes('리뷰 결과'),
      failLine: `  FAIL  ${sendLabel} — 첫째: ${(first.reason ?? '').slice(-80)} / 둘째: ${(second.reason ?? '').slice(-80)}`,
    })]);
    // 남은 셸도 한 번만 싣는다(30분 뒤 다시 싣는 것은 시각을 못 돌려 여기서 안 본다).
    const shellFirst = await runHookPayload(SUBAGENT_HOOK, prompt(shellLeft), { env });
    const shellSecond = await runHookPayload(SUBAGENT_HOOK, prompt(shellLeft), { env });
    const shellLabel = `${SUBAGENT_HOOK} :: shell → 남은 셸을 PID와 끝낼 명령으로 한 번만 싣는다`;
    const shellReport = toReport([judge(shellLabel, `${shellFirst.decision}/${shellSecond.decision}`, 'context/context', shellFirst.stderr || shellSecond.stderr, {
      ok: ['남긴 셸', `taskkill /T /F /PID ${orphan.pid}`, '사용자에게 묻지 말고'].every((m) => (shellFirst.reason ?? '').includes(m))
        && !(shellSecond.reason ?? '').includes('남긴 셸'),
      failLine: `  FAIL  ${shellLabel} — 첫째: ${(shellFirst.reason ?? '').slice(-160)} / 둘째: ${(shellSecond.reason ?? '').slice(-80)}`,
    })]);

    // PowerShell 도구는 명령을 명령줄에 안 싣고 런처 환경변수 이름만 싣는다 — 그 모양의 프로세스를 띄운다.
    // 런처의 부모는 이 스크립트라, 훅의 조상 중 런처를 둔 가장 가까운 것이 된다. 첫 런처는 둘째 판정 전에
    // 끝낸다 — 살려 두면 첫 판정에 걸린 시간에 따라 둘째 판정의 창에 들어오기도 하고 안 들어오기도 한다.
    const psSpawn = () => {
      const at = Date.now();
      const child = childProcess.spawn(process.execPath, ['-e', `setTimeout(()=>{},120000)//CLAUDE_CODE_SHELL_LAUNCHER_SCRIPT zzps-${process.pid}`], { stdio: 'ignore', windowsHide: true });
      psOrphans.push(child);
      return { child, at };
    };
    const psCommand = '& python.exe -c "import time; time.sleep(1800)"';
    const psA = psSpawn();
    const psOne = await runHookPayload(SUBAGENT_HOOK, prompt(bgShell('psone', psCommand, { exited: false, idleMinutes: 15, recordedAt: psA.at, tool: 'PowerShell' })), { env });
    psA.child.kill();
    const psB = psSpawn();
    psSpawn();
    const psTwo = await runHookPayload(SUBAGENT_HOOK, prompt(bgShell('pstwo', psCommand, { exited: false, idleMinutes: 15, recordedAt: psB.at, tool: 'PowerShell' })), { env });
    const psLabel = `${SUBAGENT_HOOK} :: PowerShell 셸 → 그 시각 런처로 PID를 찾고, 런처가 둘이면 끝내지 않고 알리게 한다`;
    const psReport = toReport([judge(psLabel, `${psOne.decision}/${psTwo.decision}`, 'context/context', psOne.stderr || psTwo.stderr, {
      ok: (psOne.reason ?? '').includes(`taskkill /T /F /PID ${psA.child.pid}`)
        && (psTwo.reason ?? '').includes('끝내지 말고 사용자에게 알린다') && !(psTwo.reason ?? '').includes('taskkill'),
      failLine: `  FAIL  ${psLabel} — 하나: ${(psOne.reason ?? '').slice(-160)} / 둘: ${(psTwo.reason ?? '').slice(-160)}`,
    })]);
    return mergeReports([report, sendReport, shellReport, psReport]);
  } finally {
    orphan?.kill();
    for (const c of psOrphans) c.kill();
    await removeTempDir(root);
  }
};

function mergeReports(reports) {
  return {
    lines: reports.flatMap((report) => report.lines),
    failures: reports.flatMap((report) => report.failures),
  };
}

async function main() {
  console.log('정책 hook 판정 검증 중...');

  const groups = [
    untrackedGroup,
    freeRepoGroup,
    worktreePolicyGroup,
    packageGroup,
    repoGroup,
    browserGroup,
    sectionRefGroup,
    sectionRefReverseGroup,
    crossRepoGroup,
    waitGroup,
    worktreeHintGroup,
    subagentAskGroup,
    toolGroup,
    recruitmentGroup,
    companyGroup,
    prAttributionGroup,
    recruitmentGuardGroup,
    koreanSubjectGroup,
    acMainCommitGroup,
    skillCreatorGroup,
    scorePackageGroup,
    scriptTypesGroup,
    forcePushGroup,
    subFileGroup,
    claudeMdGroup,
    responseLanguageGroup,
    tableRenderGroup,
    subagentGroup,
  ];

  // 그룹은 각자 자기 임시 폴더만 쓰므로 함께 돌린다. allSettled인 이유는 한 그룹이 터졌을 때
  // 형제 그룹이 아직 훅을 돌리는 중에 상위가 정리·종료로 넘어가면 임시 폴더 삭제가 깨지기 때문이다.
  // 한도를 1로 준 것은 직렬 재현을 보겠다는 뜻이므로 그룹 겹치기도 함께 끈다.
  const settled = CONCURRENCY === 1
    ? await runGroupsInSequence(groups)
    : await Promise.allSettled(groups.map((group) => group()));

  const errors = settled.filter((result) => result.status === 'rejected').map((result) => result.reason);
  const report = mergeReports(settled.filter((result) => result.status === 'fulfilled').map((result) => result.value));

  for (const { text, error } of report.lines) {
    if (error) console.error(text);
    else console.log(text);
  }

  for (const error of errors) {
    console.error(`  ERROR ${error instanceof Error ? error.message : String(error)}`);
  }

  if (report.failures.length || errors.length) {
    console.error(`정책 hook 판정 검증 실패: ${report.failures.length + errors.length}건`);
    process.exit(1);
  }
  console.log('정책 hook 판정 정상');
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.stack || error.message : String(error));
    process.exit(1);
  });
}
