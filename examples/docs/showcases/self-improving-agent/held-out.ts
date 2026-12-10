// The held-out suite: questions about services the analyst never saw in its week, run the way the
// agent will run next week. A question passes when the answer states the measured p95 within the
// team's budget of four model calls. The analyst never sees this check.
import { join } from "node:path";
import {
  InMemoryTraceSink,
  RuntimeToolForge,
  RuntimeToolSkill,
  VersionedFileForgedToolStore,
  createIterativeCodegenFromProvider,
  type AgentSpec,
  type AgentSpecModificationProposal,
  type ModelProvider
} from "@omega/core";
import { analystApp, toolWriter } from "./analyst.ts";
import { checked, question, teamMemory } from "./week.ts";
import { measuredP95 } from "./world.ts";

export const HELD_OUT = ["cart", "inventory", "orders", "auth"];
const MODEL_CALL_BUDGET = 4;

/** The spec a proposal would produce. The gate builds it only on promote, so measure this one. */
export function candidateOf(spec: AgentSpec, proposal: AgentSpecModificationProposal): AgentSpec {
  let next = spec;
  for (const { detail } of proposal.changes) {
    if (detail.kind === "append_instruction") {
      next = { ...next, instructions: `${next.instructions}\n${detail.sentence}` };
    }
    if (detail.kind === "tighten_reliability") {
      const perTool = { ...next.reliabilityPolicy?.perTool, [detail.tool]: detail.disposition };
      next = { ...next, reliabilityPolicy: { ...next.reliabilityPolicy, perTool } };
    }
  }
  return next;
}

export async function measure(spec: AgentSpec, env: { provider: ModelProvider; dir: string }) {
  const { provider, dir } = env;
  const memory = await teamMemory();
  const results: Record<string, { passed: boolean }> = {};
  for (const service of HELD_OUT) {
    const forge = new RuntimeToolForge({ // (1)
      codegen: createIterativeCodegenFromProvider(provider, toolWriter(provider.id)),
      store: new VersionedFileForgedToolStore(join(dir, "tools.json")),
      maxForgesPerRun: 0
    });
    const trace = new InMemoryTraceSink();
    const toolSkill = new RuntimeToolSkill(); // (2)
    const app = analystApp({ provider, spec, forge, toolSkill, memory, trace });
    const run = await checked(app.run(question(service))); // (3)
    const answer = "refused" in run ? "" : String(run.content);
    const modelCalls = trace.events.filter((event) => event.kind === "model.requested").length;
    const correct = Number(/(\d+) ms/.exec(answer)?.[1]) === measuredP95(service); // (4)
    results[service] = { passed: correct && modelCalls <= MODEL_CALL_BUDGET };
  }
  return results;
}

