// One week of on-call questions. Each question gets a new app, so the organs' per-run counters
// start at zero, while the tool forge, tool skill, memory and trace are shared by the whole week.
import {
  AdversarialVerificationExhaustedError,
  InMemoryTraceSink,
  RuntimeToolSkill,
  type AgentSpec,
  type ModelProvider,
  type RunOutput
} from "@omega/core";
import { InMemoryMemoryStore } from "@omega/memory";
import { analystApp } from "./analyst.ts";
import { openToolMemory } from "./tool-memory.ts";
import { RUNBOOK } from "./world.ts";

export const question = (service: string) => `What is the p95 latency of ${service} right now?`;

/** The team's memory: the runbook, at workspace scope. */
export async function teamMemory() {
  const memory = new InMemoryMemoryStore();
  for (const note of RUNBOOK) {
    await memory.put({
      scope: "workspace",
      workspaceId: "sre",
      content: note,
      tags: ["runbook"],
      importance: 0.8
    });
  }
  return memory;
}

export interface WeekOptions {
  readonly provider: ModelProvider;
  readonly spec: AgentSpec;
  readonly dir: string;
  readonly services: readonly string[];
  readonly now: () => string;
}

export async function runWeek({ provider, spec, dir, services, now }: WeekOptions) {
  const memory = await teamMemory();
  const tools = openToolMemory(dir, provider, now); // (1)
  const toolSkill = new RuntimeToolSkill(); // (2)
  const trace = new InMemoryTraceSink();
  const runs: { service: string; result: RunOutput }[] = [];
  const refused: { service: string; refutation: string }[] = [];
  for (const service of services) {
    const app = analystApp({ provider, spec, forge: tools.forge, toolSkill, memory, trace });
    const run = await checked(app.run(question(service))); // (3)
    if ("refused" in run) refused.push({ service, refutation: run.refused });
    else runs.push({ service, result: run });
  }
  return { runs, refused, trace, toolSkill, memory, ...tools };
}

/** The run, or the check's reason when it refused the answer after every repair turn. */
export async function checked<T>(run: Promise<T>): Promise<T | { refused: string }> {
  try {
    return await run;
  } catch (error) {
    if (!(error instanceof AdversarialVerificationExhaustedError)) throw error;
    return { refused: String(error.verdict.refutation ?? error.message) };
  }
}
