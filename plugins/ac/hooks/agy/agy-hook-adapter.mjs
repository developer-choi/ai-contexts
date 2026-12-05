// Antigravity(agy) 훅 호출을 Claude Code 훅 규격으로 바꿔 대상 훅을 실행하고, 판정을 agy 규격으로 돌려준다.
// 사용: node agy-hook-adapter.mjs <Claude 훅 .mjs 경로>  (상대 경로는 실행 cwd 기준)
// 호출처: 전역은 sync:system이 ~/.gemini/config/hooks.json에 절대 경로로 등록한다(scripts/lib/gemini-deploy.mjs).
//         AC 로컬은 .agents/hooks.json이 등록하고, agy는 로컬 훅을 .agents/를 cwd로 실행한다.
// plugins/ac/hooks/ 바로 아래에 두지 않는다. 그 자리의 .mjs는 Claude 훅 본체로 보고 hooks.json 등록을 검사한다.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function expandTilde(p) {
  if (typeof p !== "string") return "";
  if (p === "~") return os.homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) {
    return path.join(os.homedir(), p.slice(2));
  }
  return p;
}

function mapToolInput(toolName, args = {}) {
  switch (toolName) {
    case "run_command":
      return {
        claudeTool: process.platform === "win32" ? "PowerShell" : "Bash",
        toolInput: {
          command: args.CommandLine ?? "",
          description: args.toolSummary ?? "",
        },
      };
    case "read_file":
      return {
        claudeTool: "Read",
        toolInput: {
          file_path: expandTilde(args.Path),
          offset: args.StartLine,
          limit: args.EndLine && args.StartLine ? args.EndLine - args.StartLine + 1 : undefined,
        },
      };
    case "write_file":
      return {
        claudeTool: "Write",
        toolInput: {
          file_path: expandTilde(args.Path),
          content: args.Content ?? "",
        },
      };
    case "edit_file":
      return {
        claudeTool: "Edit",
        toolInput: {
          file_path: expandTilde(args.Path),
          old_string: args.Target ?? "",
          new_string: args.Replacement ?? "",
        },
      };
    case "invoke_subagent":
      return {
        claudeTool: "Agent",
        toolInput: {
          prompt: args.Prompt ?? "",
          description: args.Role ?? "",
          subagent_type: args.TypeName ?? "",
        },
      };
    default:
      return { claudeTool: toolName, toolInput: args };
  }
}

function toClaudePayload(agy) {
  const toolName = agy?.toolCall?.name ?? "";
  const { claudeTool, toolInput } = mapToolInput(toolName, agy?.toolCall?.args);

  return {
    session_id: agy?.conversationId ?? "",
    cwd: agy?.cwd ?? process.cwd(),
    hook_event_name: agy?.hookEventName ?? "",
    tool_name: claudeTool,
    tool_input: toolInput,
    tool_use_id: agy?.toolCall?.id ?? "",
    ...(agy?.error ? { tool_response: { error: agy.error } } : {}),
  };
}

function toAgyOutput(eventName, stdout, stderr, status) {
  if (eventName === "PostToolUse") {
    return {};
  }

  if (status === 2) {
    return {
      decision: "deny",
      reason: (stderr || stdout || "Blocked by hook (exit 2).").trim(),
    };
  }

  const trimmed = (stdout || "").trim();
  if (!trimmed) {
    return { decision: "allow" };
  }

  try {
    const parsed = JSON.parse(trimmed);
    const out = parsed?.hookSpecificOutput;
    if (out?.permissionDecision) {
      return {
        decision: out.permissionDecision,
        ...(out.permissionDecisionReason ? { reason: out.permissionDecisionReason } : {}),
      };
    }
    if (parsed?.decision) {
      return parsed;
    }
  } catch {
    // Non-JSON stdout falls through to allow.
  }

  return { decision: "allow" };
}

const targetArg = process.argv[2];
if (!targetArg) {
  process.stderr.write("Usage: node agy-hook-adapter.mjs <path-to-claude-hook.mjs>\n");
  process.exit(1);
}

const rawInput = fs.readFileSync(0, "utf8");
const agyPayload = JSON.parse(rawInput || "{}");
const claudePayload = toClaudePayload(agyPayload);
const targetPath = path.resolve(targetArg);

const res = spawnSync(process.execPath, [targetPath], {
  input: JSON.stringify(claudePayload),
  encoding: "utf8",
  cwd: agyPayload?.cwd || process.cwd(),
});

const result = toAgyOutput(
  agyPayload?.hookEventName,
  res.stdout,
  res.stderr,
  res.status,
);

process.stdout.write(JSON.stringify(result));
