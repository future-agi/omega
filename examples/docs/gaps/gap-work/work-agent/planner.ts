// A task in plain words becomes a validated command plan, and the governed executor runs it in a
// local sandbox: each file a step promises is checked by a separate command, and the step the risk
// check flags waits for a person, who is not there, so it does not run.
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  createCommandPlanExecutor,
  createModelPlanner,
  createProviderFromModel,
  textOfContent,
  type PlannerModel
} from "@omega/core";
import { startPlanHost } from "./plan-host.ts";

/** Any provider can plan: send the planner's two prompts to a `vendor:model` provider. */
export function plannerModel(model: string): PlannerModel {
  const provider = createProviderFromModel(model);
  return {
    id: provider.id,
    async generate(prompt, options) {
      const response = await provider.generate({
        agent: { id: "planner", name: "Planner", instructions: prompt.system, model: provider.id },
        messages: [
          { role: "system", content: prompt.system },
          { role: "user", content: prompt.user }
        ],
        tools: [],
        modalities: ["text"],
        temperature: 0,
        ...(options?.signal !== undefined ? { signal: options.signal } : {})
      });
      return { text: textOfContent(response.content) };
    }
  };
}

export async function main(model = process.env.OMEGA_LIVE_MODEL ?? "openai:gpt-4o-mini") {
  const planner = createModelPlanner({ model: plannerModel(model), maxSteps: 6 }); // (1)
  const { plan, modelMeta } = await planner.planFromText({
    taskText: "list the five largest files and archive the logs",
    spec: { purpose: "Tidy the workspace", sandboxKind: "local" },
    constraints: { note: "keep a copy of every log until the archive exists" }
  });
  plan.steps.forEach((step, index) =>
    console.log(`plan ${index}: ${[step.command, ...(step.args ?? [])].join(" ")}` +
      `${step.expectArtifact ? ` -> ${step.expectArtifact}` : ""}${step.risky ? " [risky]" : ""}`));
  for (const upgrade of modelMeta.riskUpgrades) { // (2)
    console.log(`risk check flagged step ${upgrade.index}: ${upgrade.reasons.join("; ")}`);
  }

  const host = await startPlanHost({
    files: {
      "video.mp4": "v".repeat(9000),
      "db.sqlite": "d".repeat(4000),
      "logs/app.log": "x".repeat(700)
    },
    approve: (step, index) => ({
      status: "denied",
      reason: `step ${index} (${step.command}) needs a person`
    })
  });
  const outcome = await createCommandPlanExecutor().executeTask(host.context(plan)); // (3)
  for (const step of host.committed) {
    const check = step.receiptStatus;
    console.log(`ran ${step.index}: ${step.status}, exit ${step.exitCode}, check ${check}`);
  }
  console.log(`outcome: ${outcome.kind}${outcome.kind === "denied" ? ` (${outcome.reason})` : ""}`);
  const kept = existsSync(join(host.workspace.rootDir, "logs/app.log"));
  const archived = existsSync(join(host.workspace.rootDir, "logs.tgz"));
  console.log(`logs kept: ${kept}, archive made: ${archived}`);
  await host.stop();
  return { plan, modelMeta, outcome, committed: host.committed };
}

if (process.argv[1] === import.meta.filename) await main();
