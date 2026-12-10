// Components "Verification", complex example: a verified fix. An analyst reads the task and lists
// its requirements; a plan is checked against them before any code is written; a fixer agent
// writes discount.mjs through an approval-gated tool in a sandbox; a verifier and a refuter each
// author a check that runs against the module; a keep-best ratchet keeps the attempt that passed
// both; a calibration record compares what the fixer concluded with what the checks found.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LocalSandbox,
  alignPlan,
  buildCalibrationRecord,
  buildGapFeedbackPrompt,
  createKeepBestRatchet,
  createProviderFromModel,
  meritFromVerdict,
  runAgent,
  runExecutedRealityGate,
  runUnderstanding,
  tool,
  type CalibrationRecord
} from "@omega/core";
import { sandboxExecute } from "./sandbox-port.ts";

export const TASK =
  "Fix applyDiscount in discount.mjs. applyDiscount(100, 15) must return 85. " +
  "applyDiscount(19.99, 10) must return 17.99, rounded to cents. " +
  "A percent over 100 must never make the price negative.";
export const BUGGY =
  "export function applyDiscount(price, percent) {\n  return price - percent;\n}\n";

export async function main(model = process.env.OMEGA_LIVE_MODEL ?? "openai:gpt-4o-mini") {
  const root = mkdtempSync(join(tmpdir(), "verified-fix-"));
  writeFileSync(join(root, "discount.mjs"), BUGGY);
  const sandbox = new LocalSandbox({ mode: "local", root, inheritEnv: false }); // (1)
  const lines: string[] = [];

  const understanding = await runUnderstanding({ // (2)
    instruction: TASK,
    probeCommand: "ls; cat discount.mjs",
    probe: async (command) =>
      (await sandbox.run({ command: "bash", args: ["-c", command] })).stdout,
    generate: async ([system, user]) => {
      const analyst = { name: "Analyst", instructions: system!.content, model };
      return String((await runAgent(analyst, user!.content)).content);
    }
  });
  lines.push(`understood:  ${understanding.requirements.length} requirements, ` +
    `ambiguities flagged: ${understanding.ambiguities.length}`);

  const planner = { name: "Planner", instructions: "Plan the fix: one step per line.", model };
  let steps = String((await runAgent(planner, TASK)).content).split("\n").filter(Boolean);
  let plan = alignPlan({ requirements: understanding.requirements, planSteps: steps }); // (3)
  const total = understanding.requirements.length;
  const gap = plan.gaps.join("; ");
  lines.push(`plan v1:     covers ${plan.covered.length} of ${total}; gap: ${gap}`);
  if (plan.gaps.length > 0) {
    const revised = await runAgent(planner, `${TASK}\n\n${buildGapFeedbackPrompt(plan.gaps)}`);
    steps = String(revised.content).split("\n").filter(Boolean);
    plan = alignPlan({ requirements: understanding.requirements, planSteps: steps });
    lines.push(`plan v2:     covers ${plan.covered.length} of ${total}`);
  }

  const writeModule = tool({
    name: "write_module",
    description: "Replace discount.mjs with new source code.",
    inputSchema: { source: "string" },
    annotations: { risk: "high" },
    execute: async ({ source }: { source: string }) => {
      await sandbox.writeFile("discount.mjs", source);
      return { written: "discount.mjs", bytes: source.length };
    }
  });
  const fixer = {
    name: "Fixer",
    instructions: "You fix discount.mjs with write_module, then say what you changed.",
    model,
    tools: [writeModule]
  };
  const provider = createProviderFromModel(model);
  const execute = sandboxExecute(sandbox);
  const contract = `${TASK}\nSteps:\n${steps.join("\n")}`;
  const ratchet = createKeepBestRatchet<string>(); // (1)
  const ledger: CalibrationRecord[] = [];
  const approvals: string[] = [];

  const requests = [TASK, "A reviewer asks for a one-line applyDiscount. Keep behaviour."];
  for (const [index, request] of requests.entries()) {
    const fixed = await runAgent(fixer, `${contract}\n\n${request}`, {
      approveTool: ({ toolName }) => { // (2)
        approvals.push(toolName);
        return { approved: toolName === "write_module", reviewerId: "lead" };
      }
    });
    const source = await sandbox.readFile("discount.mjs");
    const deliverableContext = "discount.mjs";
    const base = { instruction: contract, model: provider, execute, deliverableContext };
    const verifier = await runExecutedRealityGate(base); // (3)
    const refuter = await runExecutedRealityGate({ ...base, stance: "refute" });
    const passed = [verifier, refuter].filter((gate) => gate.verdict === "pass").length;
    const verdict = passed === 2 ? "pass" : "fail";
    const merit = meritFromVerdict(verdict, { strongPassed: passed, size: source.length });
    ratchet.record(source, merit);
    ledger.push(buildCalibrationRecord({ // (4)
      task: TASK,
      selfVerified: /^(Fixed|Done)/.test(String(fixed.content)),
      strongVerified: verdict === "pass",
      strongChecksExpected: true,
      lastReason: refuter.evidence.trim().split("\n").at(-1) ?? ""
    }));
    const said = (gate: typeof verifier) =>
      gate.evidence.trim().split("\n").at(-1)!.replace("REALITY_VERDICT: ", "");
    lines.push(`attempt ${index + 1}:   verifier ${said(verifier)}; refuter ${said(refuter)}`);
  }

  const best = ratchet.best()!;
  const current = await sandbox.readFile("discount.mjs");
  if (!ratchet.currentIsBest(current)) await sandbox.writeFile("discount.mjs", best.ref); // (5)
  const passedChecks = best.merit.strongPassed;
  lines.push(`kept:        attempt ${best.attempt + 1} (${passedChecks} checks passed); ` +
    "restored discount.mjs");
  for (const [index, record] of ledger.entries()) {
    lines.push(`calibration: attempt ${index + 1} concluded done ${record.selfVerified}, ` +
      `executed pass ${record.strongVerified}, miscalibrated ${record.miscalibrated}`);
  }
  for (const line of lines) console.log(line);
  const shipped = await sandbox.readFile("discount.mjs");
  return { lines, ledger, shipped, understanding, steps, approvals };
}

if (process.argv[1] === import.meta.filename) await main();
