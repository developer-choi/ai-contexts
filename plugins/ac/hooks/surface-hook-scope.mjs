// AC에서 새 훅 파일을 만들거나 훅 등록을 고치려 하면, 어느 레포에서 돌릴 훅인지 정하라고 알린다(차단하지 않는다).
//
// 전역 훅은 아무것도 안 정하면 회사 레포에서도 돈다. 개인 문체 검사가 팀 문서에 원래 있던 줄을 짚어 회사 커밋을
// 막은 뒤에야 알았다(세션 c3ce3028). 만드는 사람이 만드는 그 자리에서 정하게 한다.
// 셸로 만든 파일은 여기 안 걸린다. 빠뜨린 것은 커밋 때 scripts/verify/verify-hook-scopes.mjs가 막는다.
import fs from "node:fs";
import path from "node:path";
import { addContext, getCwd, readPayload } from "./hook-utils.mjs";

const SCOPES_FILE = "plugins/ac/hooks/hook-scopes.mjs";
const HOOK_FILE = /^(.+)\/(?:plugins\/ac\/hooks|scripts\/hooks)\/[^/]+\.mjs$/;
const REGISTRY_FILE = /^(.+)\/(?:plugins\/ac\/hooks\/hooks\.json|scripts\/environment\/precommit-hooks\.mjs)$/;

const payload = readPayload();
const filePath = payload.tool_input?.file_path;
if (typeof filePath !== "string" || !filePath) process.exit(0);

const file = path.resolve(getCwd(payload) || ".", filePath).replace(/\\/g, "/");
const created = fs.existsSync(file) ? null : file.match(HOOK_FILE);
const root = (created ?? file.match(REGISTRY_FILE))?.[1];
if (!root || !fs.existsSync(path.join(root, SCOPES_FILE))) process.exit(0);

addContext(
  [
    "[훅 적용 범위] 전역 훅은 회사 레포에서도 돈다. 훅을 새로 만들거나 등록하면 " + `${SCOPES_FILE}의 HOOK_SCOPES에 종류를 적는다.`,
    "- ALL: 모든 레포. 사고 방지나 사용자와의 대화·작업 도움",
    "- PERSONAL: 회사 레포에서는 안 돈다. 개인 문체·문서 형식·스킬 작성 습관 검사",
    "- MAIN: ~/WebstormProjects/main/ 아래 레포에서만 돈다(git 훅에만 쓴다)",
    "- RECRUITMENT: 채용 레포에서만 돈다",
    "종류가 애매하면 사용자에게 \"회사 레포에서도 돌릴까요?\"라고 묻는다. 정한 종류는 완료 보고에 적는다.",
    "한 훅에 두 종류를 섞지 않는다. 회사 레포인지 묻는 코드를 훅에 넣지 않는다. 종류만 적으면 공통 코드가 거른다.",
    "훅이 아닌 공용 모듈이거나 종류가 이미 적힌 훅이면 넘어간다. 빠뜨리면 커밋이 막힌다.",
  ].join("\n"),
  "PreToolUse",
);
