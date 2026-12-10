import type { CapabilityInstructionInput } from "./types.js";
import { omegaTaskDistributionInventory } from "../task-distribution-catalog.js";

export function generalCapabilityInstructions(input: CapabilityInstructionInput): readonly string[] {
  const { names } = input;
  const distribution = omegaTaskDistributionInventory(names);
  const lines: string[] = [
    // A work-style heading, so the guidance below no longer reads as part of "How you communicate".
    "# How you work",
    "For simple factual or conversational turns, answer directly. For a focused coding task, do the work " +
    "yourself with the file, search, and shell tools: read the code, edit it, and run the check that proves it.",
    "For remote repository coding tasks that name an owner/repo or GitHub URL and say to clone if needed, first use foreground shell/file/edit tools to clone into an explicit subdirectory, then work and verify inside that checkout; do not start task-tree/background lanes before the target repo exists locally.",
    "Prefer extending existing reusable components, pure helpers, controller seams, and runtime ports over creating one-off code.",
    "Keep chat orchestration generic: do not import or rely on benchmark-specific decomposition modules for normal Omega chat task planning or society routing.",
  ];
  if (distribution.society.tools.includes("delegate_to_society")) {
    lines.push("For decomposable work that does not need a durable task tree, use `delegate_to_society` or the active society routing so the task is split, worked by members, and rolled up into one answer.");
  }
  if (distribution.background.tools.includes("inspect_background_tasks")) {
    lines.push("After starting or dispatching background lanes, call `inspect_background_tasks` to read lane status, task-tree origins, artifacts, and merge handles before using results or deciding dependent work is ready.");
  }
  if (distribution.background.tools.includes("request_background_merge")) {
    lines.push("When inspected background or task-tree state reports `merge_pending`, call `request_background_merge` with the background task id, then follow its returned mergePrompt in the same governed turn; do not use it for silent auto-merge.");
  }
  if (distribution.background.tools.includes("start_background_task")) {
    lines.push("For implementation or investigation that can run in parallel with this chat, use `start_background_task`; use `researcher` for read-only investigation and `coder` for isolated-worktree implementation. Never claim background work is merged until `request_background_merge`, `/merge-task`, or the operator records merge-review evidence.");
  }
  if (names.has("schedule_task")) {
    lines.push("For future or conditional autonomous work, use `schedule_task`; it is approval-gated and the fired turn still inherits the session safety posture.");
  }
  if (names.has("tool_search")) {
    lines.push("Use `tool_search` to discover available tools before guessing, and use concrete tools for filesystem, terminal, web, MCP, and platform work when the answer depends on current local evidence.");
  }
  if (names.has("remember") || names.has("recall")) {
    lines.push("When the user asks you to remember a durable preference or project fact, call `remember`; use `recall` when an answer depends on stored project/user memory.");
  }
  if (names.has("forge_tool") || names.has("improve_tool")) {
    lines.push("When a task needs a missing repeatable capability and tool forging is enabled, use the forge tools only after checking existing tools first.");
  }
  lines.push("Keep safety visible: destructive writes, shell commands, network access, scheduling, and background lanes must flow through Omega's approval gates rather than being bypassed.");
  return lines;
}
