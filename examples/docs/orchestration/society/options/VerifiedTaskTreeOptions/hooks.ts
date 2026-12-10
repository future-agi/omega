// VerifiedTaskTreeOptions: hooks, onLifecycleEvent, onEvent, runId, treeId, idgen and now. An audit
// hook watches every verdict, and a gate refuses every verdict on the term "4".
import {
  ORGAN_HOOK_CONTRACT_VERSION,
  runVerifiedTaskTree,
  type OrganHook
} from "@omega/core";
import { sumPorts } from "./ports.ts";

export async function main() {
  const audit: string[] = [];
  const hooks: OrganHook[] = [
    {
      version: ORGAN_HOOK_CONTRACT_VERSION,
      id: "audit",
      mode: "observe", // (1)
      points: ["verdict"],
      producer: { id: "audit", lineage: ["ops"] },
      invoke: (ctx) => { audit.push(`${ctx.node.goal}: ${ctx.certificate?.verdict}`); }
    },
    {
      version: ORGAN_HOOK_CONTRACT_VERSION,
      id: "no-fours",
      mode: "gate", // (2)
      points: ["verdict"],
      producer: { id: "reviewer", lineage: ["review"] },
      invoke: (ctx) => ({
        effects: [{
          kind: "gate",
          decision: ctx.node.goal === "4" ? "deny" : "allow",
          evidence: "team policy: no fours"
        }]
      })
    }
  ];
  const lifecycle: string[] = [];
  const events: string[] = [];
  let serial = 0;
  const result = await runVerifiedTaskTree("2+3+4", {
    ...sumPorts(),
    concurrency: 1,
    hooks,
    onLifecycleEvent: (event) => // (3)
      lifecycle.push(`${event.organId} ${event.kind} ${event.nodeGoal}`),
    onEvent: (event) => events.push(`${event.kind} ${event.nodeId}`),
    runId: "sum-run-1", // (4)
    treeId: "sum-tree",
    idgen: () => `step-${++serial}`,
    now: () => Date.parse("2026-09-25T09:00:00.000Z")
  });
  return {
    verified: result.verified,
    runId: result.runId,
    treeId: result.treeId,
    abandoned: result.nodes.filter((node) => node.status === "abandoned")
      .map((node) => `${node.id} ${node.goal}`),
    audit,
    gateDenials: lifecycle.filter((line) => line === "no-fours completed 4").length,
    firstEvents: events.slice(0, 3)
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
