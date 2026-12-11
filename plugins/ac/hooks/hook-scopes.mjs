// 전역 훅이 어느 레포에서 도는지 정하는 단일 목록. Claude 훅(hooks.json에 등록)과 전역 git 훅(AC
// scripts/environment/precommit-hooks.mjs의 표)을 함께 적는다.
//
//   ALL         모든 레포. 사고를 막거나(강제 push 차단), 사용자와의 대화·작업을 돕는다.
//   PERSONAL    회사 레포에서는 돌지 않는다. 사용자 개인의 문체·문서 형식·스킬 작성 습관을 본다.
//   MAIN        ~/WebstormProjects/main/ 아래 레포에서만 돈다. git 훅에만 쓴다.
//   RECRUITMENT 채용 레포에서만 돈다. 범위는 훅 본체와 등록 명령이 스스로 좁힌다.
//
// 종류만 적으면 나머지는 공통 코드가 한다. Claude 훅은 hook-utils.mjs의 readPayload가, git 훅은 등록 명령이
// 레포를 거른다. 훅마다 회사 레포인지 묻는 코드를 넣지 않는다.
// 빠뜨리거나 없는 훅을 적으면 AC 커밋이 막힌다(scripts/verify/verify-hook-scopes.mjs).
//
// 한 훅에 두 종류를 섞지 않는다. 이미 섞인 check-git-commit-policy.mjs는 사고 방지가 주라서 ALL이고, 안의 문체
// 검사만 targetsCompanyRepo로 따로 거른다.
export const HOOK_SCOPES = {
  // --- Claude 훅 ---
  "auto-stage-new-file.mjs": "ALL",
  "check-added-comments-caller.mjs": "ALL",
  "check-artifact-tag-policy.mjs": "ALL",
  "check-artifact-write-policy.mjs": "ALL",
  "check-blind-measure-prompt.mjs": "ALL",
  "check-browser-write-policy.mjs": "ALL",
  "check-code-review-caller.mjs": "ALL",
  "check-company-analysis-agent.mjs": "ALL",
  "check-deploy-script-policy.mjs": "ALL",
  "check-git-commit-policy.mjs": "ALL",
  "check-git-merge-policy.mjs": "ALL",
  "check-git-push-policy.mjs": "ALL",
  "check-git-ref-slug.mjs": "ALL",
  "check-git-reset-policy.mjs": "ALL",
  "check-git-staging-policy.mjs": "ALL",
  "check-git-worktree-policy.mjs": "ALL",
  "check-md-code-labels.mjs": "PERSONAL",
  "check-md-hook-restatement.mjs": "PERSONAL",
  "check-md-rule-as-code.mjs": "PERSONAL",
  "check-md-rule-example.mjs": "PERSONAL",
  "check-md-section-refs.mjs": "PERSONAL",
  "check-package-frontmatter.mjs": "ALL",
  "check-pr-attribution-policy.mjs": "ALL",
  "check-response-language.mjs": "ALL",
  "check-script-types.mjs": "ALL",
  "check-shell-policy.mjs": "ALL",
  "check-skill-purpose-section.mjs": "PERSONAL",
  "check-table-render.mjs": "ALL",
  "hint-browser-disconnect.mjs": "ALL",
  "inject-screen-operation.mjs": "ALL",
  "post-enterworktree-install.mjs": "ALL",
  "post-worktree-install.mjs": "ALL",
  "record-browser-tab-url.mjs": "ALL",
  "score-writing-package.mjs": "ALL",
  "surface-backlog.mjs": "ALL",
  "surface-claude-md.mjs": "ALL",
  "surface-coupling.mjs": "ALL",
  "surface-hook-scope.mjs": "ALL",
  "surface-skill-creator.mjs": "ALL",
  "surface-sub-file.mjs": "ALL",
  "surface-subagent-status.mjs": "ALL",

  // --- 전역 git 훅 ---
  "check-bold-render.mjs": "PERSONAL",
  "check-count-hardcoding.mjs": "PERSONAL",
  "check-coupling-patterns.mjs": "PERSONAL",
  "check-guide-post-pair.mjs": "PERSONAL",
  "check-korean-subject.mjs": "MAIN",
  "check-md-size.mjs": "PERSONAL",
  "check-orphan-md.mjs": "PERSONAL",
  "check-skill-purpose.mjs": "PERSONAL",
  "check-wording.mjs": "PERSONAL",
  "recruitment-commit-guard.mjs": "RECRUITMENT",
  "verify-cli-usage.mjs": "PERSONAL",
};
