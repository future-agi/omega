#!/usr/bin/env node
// swe-tool-backed-repair - route SWE candidate repair through real task tools.
//
// The generic artifact repair organ can synthesize text, but SWE patch repair is
// brittle when done as freeform unified-diff writing. This component plans a
// repair member run that must use the SWE adapter tools that already know the
// task checkout: read_file/grep/list_dir, make_patch/check_patch_applies, and
// run_command.

import { fileURLToPath } from "node:url";

export const SWE_TOOL_BACKED_REPAIR_PROTOCOL = "omega-swe-tool-backed-repair/v0";

function clean(value, max = 1000) {
  return String(value == null ? "" : value).replace(/\s+/g, " ").trim().slice(0, max);
}

function toolName(toolDef) {
  return clean(
    (toolDef && (toolDef.name || toolDef.id)) ||
    (toolDef && toolDef.spec && (toolDef.spec.name || toolDef.spec.id)) ||
    "",
    120,
  );
}

function toolSet(tools = []) {
  return new Set((Array.isArray(tools) ? tools : []).map(toolName).filter(Boolean));
}

export function sweToolBackedRepairDecision({
  benchmark = "",
  repairPlan = null,
  tools = [],
  env = process.env,
} = {}) {
  const bench = clean(benchmark, 40).toLowerCase();
  const enabled = String(env.OMEGA_ORG_SWE_TOOL_BACKED_REPAIR || "").trim().toLowerCase();
  const active = enabled ? !["0", "false", "off", "no", "disabled"].includes(enabled) : true;
  const names = toolSet(tools);
  const hasRepoRead = names.has("read_file") || names.has("grep") || names.has("list_dir");
  const hasPatchBuilder = names.has("make_patch") || names.has("check_patch_applies");
  const hasRunCommand = names.has("run_command");
  const hasSubmit = names.has("propose_solution");
  const shouldRun = active
    && bench === "swe"
    && !!(repairPlan && repairPlan.shouldRepair)
    && hasRepoRead
    && hasPatchBuilder
    && hasRunCommand;
  return {
    protocol: SWE_TOOL_BACKED_REPAIR_PROTOCOL,
    enabled: active,
    benchmark: bench,
    shouldRun,
    reason: !active
      ? "disabled"
      : bench !== "swe"
        ? "not-swe"
        : !(repairPlan && repairPlan.shouldRepair)
          ? "repair-plan-not-active"
          : !hasRepoRead
            ? "missing-repo-read-tool"
            : !hasPatchBuilder
              ? "missing-patch-builder-tool"
              : !hasRunCommand
                ? "missing-run-command-tool"
                : "tool-backed-swe-repair-ready",
    tools: {
      hasRepoRead,
      hasPatchBuilder,
      hasRunCommand,
      hasSubmit,
      names: [...names].sort(),
    },
  };
}

export function renderSweToolBackedRepairPrompt({ repairSpec = {}, repairPlan = {}, taskBrief = "" } = {}) {
  const basePrompt = clean(repairSpec && repairSpec.prompt, 18000);
  const instructions = [
    "SWE TOOL-BACKED REPAIR (" + SWE_TOOL_BACKED_REPAIR_PROTOCOL + ")",
    "You are repairing malformed or unverified SWE patch drafts before oracle certification.",
    "Do not hand-write fragile @@ hunks from memory.",
    "Use repo tools first: list_dir/grep/read_file to inspect the current buggy checkout.",
    "Prefer make_patch with exact oldText/newText copied from read_file output. If you must use a full diff, call check_patch_applies before proposing it.",
    "Then call run_command with the patch and a real repo test/build command. A patch that merely applies is not verified.",
    "Only call propose_solution({patch}) for the cleanest patch you have checked. If run_command verifies it, submit that exact patch.",
    "If no clean patch can be produced, report the exact blocker and do not invent a diff-looking artifact.",
  ].join("\n");
  const prompt = [
    instructions,
    "",
    "CURRENT TASK BRIEF:",
    clean(taskBrief || repairPlan.taskBrief, 5000),
    "",
    "REPAIR EVIDENCE:",
    basePrompt,
    "",
    "Required workflow:",
    "1. Inspect the target file(s) mentioned in rejected drafts or the issue.",
    "2. Build a patch with make_patch, or normalize/check a full diff with check_patch_applies.",
    "3. Run a public repo command with run_command and the patch applied.",
    "4. Submit exactly one best patch with propose_solution only after apply/proof evidence exists.",
  ].filter(Boolean).join("\n");
  return { protocol: SWE_TOOL_BACKED_REPAIR_PROTOCOL, instructions, prompt };
}

export function runSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, cond) => {
    if (cond) pass += 1;
    else {
      fail += 1;
      console.error("[swe-tool-backed-repair-selftest] FAIL " + name);
    }
  };
  const tools = ["read_file", "make_patch", "run_command", "propose_solution"].map((name) => ({ name }));
  const active = sweToolBackedRepairDecision({ benchmark: "swe", repairPlan: { shouldRepair: true }, tools, env: {} });
  ok("runs for SWE active repair with required tools", active.shouldRun && active.reason === "tool-backed-swe-repair-ready");
  ok("rejects non-SWE", sweToolBackedRepairDecision({ benchmark: "tb2", repairPlan: { shouldRepair: true }, tools, env: {} }).reason === "not-swe");
  ok("requires active repair plan", sweToolBackedRepairDecision({ benchmark: "swe", repairPlan: { shouldRepair: false }, tools, env: {} }).reason === "repair-plan-not-active");
  ok("requires patch builder", sweToolBackedRepairDecision({ benchmark: "swe", repairPlan: { shouldRepair: true }, tools: [{ name: "read_file" }, { name: "run_command" }], env: {} }).reason === "missing-patch-builder-tool");
  ok("can be disabled", sweToolBackedRepairDecision({ benchmark: "swe", repairPlan: { shouldRepair: true }, tools, env: { OMEGA_ORG_SWE_TOOL_BACKED_REPAIR: "0" } }).reason === "disabled");
  const spec = renderSweToolBackedRepairPrompt({
    repairSpec: { prompt: "Rejected because: corrupt patch at line 12" },
    repairPlan: { taskBrief: "Fix repo bug." },
  });
  ok("prompt requires tools and avoids freeform hunks", /make_patch/.test(spec.prompt) && /check_patch_applies/.test(spec.prompt) && /Do not hand-write/.test(spec.prompt));
  ok("prompt preserves rejection evidence", /corrupt patch/.test(spec.prompt));
  console.log("[swe-tool-backed-repair-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runSelftest() ? 0 : 1;
}
