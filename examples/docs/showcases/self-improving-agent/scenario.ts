// Two weeks of an analyst with gated change proposals. Week 1 runs with its organs, forges a tool it
// lacks and records every run. Between the weeks the learning loop proposes changes from the
// traces, and only a change that wins on held-out questions and passes the promotion rules is
// kept. Week 2 rebuilds everything from the same files, as a restarted service would.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createProviderFromModel,
  rollbackAgentSpecModification,
  type ModelProvider
} from "@omega/core";
import { analystSpec } from "./analyst.ts";
import { gateChange } from "./gate.ts";
import { candidateOf, measure } from "./held-out.ts";
import { learnFromWeek } from "./learn.ts";
import { liveProvider } from "./live-model.ts";
import { openLedger } from "./tool-memory.ts";
import { compareLines, gateLines, learnLines, week2Lines, weekLines } from "./report.ts";
import { runWeek } from "./week.ts";

export const WEEK = ["checkout", "search", "media", "payments"];

export interface ScenarioOptions {
  /** The provider every agent calls. A live run passes the one `OMEGA_LIVE_MODEL` names. */
  readonly provider?: ModelProvider;
  /** Where tool memory and the promotion ledger live, as they would on a service's disk. */
  readonly dir: string;
}

export async function main({ provider: given, dir }: ScenarioOptions) {
  const provider = given ?? createProviderFromModel("openai:gpt-4o-mini");
  const at = "2026-09-27T09:00:00.000Z";
  const now = () => at;
  const original = analystSpec(provider.id);

  const week1 = await runWeek({ provider, spec: original, dir, services: WEEK, now }); // (1)
  const learned = await learnFromWeek({ // (2)
    provider,
    spec: original,
    trace: week1.trace,
    traceIds: week1.runs.map((run) => run.result.traceId),
    at
  });

  const env = { provider, dir };
  const baseline = await measure(original, env); // (3)
  const { ledger } = week1;
  let spec = original;
  const gated = [];
  for (const { name, proposal } of learned.proposals) {
    const candidate = await measure(candidateOf(original, proposal), env);
    const gate = gateChange({ spec: original, proposal, baseline, candidate, ledger, at }); // (4)
    gated.push({ name, proposal, candidate, ...gate });
    if (gate.spec !== original) spec = gate.spec;
  }

  const week2 = await runWeek({ provider, spec, dir, services: WEEK, now }); // (5)
  const kept = gated.find((gate) => gate.spec !== original);
  const restored = kept ? rollbackAgentSpecModification(kept.applied) : original; // (6)
  const reread = openLedger(dir, now);
  return { original, week1, learned, baseline, gated, spec, week2, ledger: reread, restored };
}

if (process.argv[1] === import.meta.filename) {
  const dir = mkdtempSync(join(tmpdir(), "self-improving-agent-"));
  const result = await main({ provider: liveProvider(), dir });
  const parts = [
    ["Week 1", weekLines(result.week1)],
    ["Learned", learnLines(result.learned)],
    ["Gated", gateLines(result)],
    ["Week 2", week2Lines(result)],
    ["Both weeks", compareLines(result)]
  ] as const;
  for (const [title, lines] of parts) console.log([`${title}:`, ...lines].join("\n"));
  console.log(`Tool memory and the promotion ledger are in ${dir}`);
}
