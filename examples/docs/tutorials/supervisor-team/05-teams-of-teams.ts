// Tutorial "Build a supervisor with specialist agents", step 5: teams of teams. The root society
// has one seeded team per supplier. A check you write re-derives every node's answer, and when it
// rejects the root's pick, the tree grows a helper team that is told why.
import {
  createProviderFromModel,
  runSocietyTree,
  type Charter,
  type ModelProvider,
  type SocietyTreeStreamEvent
} from "@future-agi/omega-core";
import { QUOTES } from "./01-route-to-a-specialist.ts";

export const DEADLINE_DAYS = 14;
export const ROOT_GOAL =
  `Pick one supplier for 500 widgets that can deliver within ${DEADLINE_DAYS} days`;

/** The agents that bid for each team's roles: gather, build, review. */
export const CANDIDATES = [
  { id: "analyst", name: "Analyst", capabilities: "gathers information explores problem space" },
  { id: "builder", name: "Builder", capabilities: "implements solution" },
  { id: "reviewer", name: "Reviewer", capabilities: "reviews critiques correctness" }
];

/** The check. It reads what a node produced and never asks a model. */
export async function verifyNode({ goal, artifact }: { goal: string; artifact: string }) {
  const supplier = /^Quote supplier (\w+)/.exec(goal)?.[1];
  if (supplier !== undefined) {
    const quoted = artifact.includes(`QUOTE ${supplier} `);
    return quoted ? { ok: true } : { ok: false, reason: `no QUOTE for ${supplier}` }; // (1)
  }
  const pick = [...artifact.matchAll(/PICK (\w+) unit=\$[\d.]+ lead=(\d+)d/g)].at(-1); // (2)
  if (pick === undefined) return { ok: false, reason: "no PICK line" };
  const days = Number(pick[2]);
  if (days <= DEADLINE_DAYS) return { ok: true };
  const reason = `${pick[1]} delivers in ${days} days; the deadline is ${DEADLINE_DAYS}`;
  return { ok: false, reason };
}

const charter = (goal: string, depthRemaining: number): Charter => ({
  goal,
  successCriteria: [goal],
  budget: { steps: 4, depthRemaining }, // (3)
  authorityScope: ["execute", "decompose", "delegate"]
});

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna")
) {
  const teams = Object.keys(QUOTES).map((name) => charter(`Quote supplier ${name}`, 1));
  let nextId = 0;
  const tree = await runSocietyTree(charter(ROOT_GOAL, 2), CANDIDATES, { societyId: "root" }, {
    initialSubSocietyCharters: teams, // (1)
    verifyNode, // (2)
    maxWallClockMs: 300_000, // (3)
    runtimeOptions: { decompositionProvider: provider, workerProvider: provider, maxPeerRounds: 0 },
    idGen: () => `node-${++nextId}`
  });
  for (const line of describeTree(tree.events)) console.log(line);
  const picks = [...tree.rootResult.mergedArtifact.matchAll(/^PICK .*$/gm)];
  console.log(`${tree.metrics.totalNodes} nodes; answer: ${picks.at(-1)?.[0]}`); // (4)
  return tree;
}

/** One line per team the tree formed and per verdict of the check, in the order they happened. */
export function describeTree(events: readonly SocietyTreeStreamEvent[]) {
  const names = new Map([["root", "root"]]);
  const lines: string[] = [];
  for (const { kind, nodeId, metadata = {} } of events) {
    if (kind === "agent.society.expanded") {
      const goal = String(metadata.goal);
      const told = /verification failed: ([^)]*)\)/.exec(goal)?.[1];
      names.set(nodeId, told === undefined ? goal : "helper");
      lines.push(told === undefined ? `seeded team: ${goal}` : `grown team: helper told "${told}"`);
    } else if (metadata.kind === "verify") {
      const verdict = metadata.verifiedOk === true ? "ok" : `rejected (${metadata.reason})`;
      const when = metadata.phase === "post-merge" ? " after the merge" : "";
      lines.push(`check ${names.get(nodeId) ?? nodeId}${when}: ${verdict}`);
    }
  }
  return lines;
}

if (process.argv[1] === import.meta.filename) {
  const { providerFromCommandLine } = await import("./model.ts"); // run it on a real model
  await main(providerFromCommandLine());
}
