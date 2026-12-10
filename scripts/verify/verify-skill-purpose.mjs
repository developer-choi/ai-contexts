#!/usr/bin/env node
// 사용법: verify-skill-purpose.md (같은 폴더)
//
// 모든 SKILL.md가 「## 목적」을 갖는지 검사한다.
// 목적이 없으면 "본문이 목적에서 벗어났는가"를 판정할 기준 자체가 없어, 스킬이 조용히 다른 것이 된다.
// 존재 여부는 결정론적이라 산문 규칙 대신 여기서 잡는다(내용이 적절한지는 사람·리뷰 몫).
//
// 커밋마다 막는 것은 전역 pre-commit 훅(scripts/hooks/check-skill-purpose.mjs)이다. 이 스크립트는 이미
// 커밋된 스킬을 손으로 전수 점검할 때 돌린다. `--local`은 이 기기의 로컬 레포(scripts/lib/local-repos.mjs)까지 본다.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { listLocalRepos } from '../lib/local-repos.mjs';

const repoRoot = path.resolve(import.meta.dirname, '..', '..');
const HEADING = /^##[ \t]+목적[ \t]*$/m;

// git이 추적하는 SKILL.md만 본다. `.claude/skills/`에는 예전 sync가 깔고 원본이 사라진 사본이
// 무시된 채 남아 있을 수 있는데, 그건 고칠 원본이 없어 검사해도 고칠 길이 없다.
function collect(repo, dir) {
  const out = execFileSync('git', ['-C', repo, 'ls-files', '-z', '--', dir], { encoding: 'utf8' });
  return out.split('\0').filter((file) => path.posix.basename(file) === 'SKILL.md').map((file) => path.join(repo, file));
}

const local = process.argv.includes('--local');
const scanned = local
  ? listLocalRepos().map((repo) => ({ repo, dirs: ['.claude/skills'] }))
  : [{ repo: repoRoot, dirs: ['plugins/ac/skills', '.claude/skills'] }];

const files = scanned.flatMap(({ repo, dirs }) =>
  dirs.flatMap((dir) => collect(repo, dir).map((file) => ({ repo, file }))),
);
const missing = files.filter(({ file }) => !HEADING.test(fs.readFileSync(file, 'utf8')));

if (missing.length > 0) {
  console.error('「## 목적」이 없는 SKILL.md:');
  for (const { repo, file } of missing) {
    const rel = path.relative(path.dirname(repo), file).replaceAll('\\', '/');
    console.error(`  ${rel}`);
  }
  console.error('그 스킬이 무엇을 위해 있는지 한 줄로 적은 뒤 다시 실행하세요.');
  process.exit(1);
}

console.log(`SKILL.md ${files.length}개 모두 「## 목적」 보유`);
