// The command behind the README flagship's output block: runs the example against the scripted
// models its test uses and prints what happened, in the order it happened, read from the tree's
// events and its merged result. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import type { SocietyTreeResult } from "@omega/core";
import { createMembers, createPlanner } from "./incident-team-replies.ts";
import { main } from "./incident-team.ts";

type TreeEvent = SocietyTreeResult["events"][number];
const meta = (event: TreeEvent) => (event.metadata ?? {}) as Record<string, string | boolean | undefined>;
const last = (text: string, label: string) => [...text.matchAll(new RegExp(`^${label} (.+)$`, "gm"))].at(-1)?.[1];

/** Who took which subtask in one team: `sre (logs), reviewer (cause), dev (fix)`. */
function assignments(events: readonly TreeEvent[], nodeId: string): string {
  return events
    .filter((event) => event.kind === "agent.task.delegated" && event.nodeId === nodeId && meta(event).memberId)
    .map((event) => `${meta(event).memberId} (${meta(event).subtaskId})`)
    .join(", ");
}

/** The lines the README prints: each team's answer, your check's verdicts, the growth, the result. */
export function story(tree: SocietyTreeResult, modelCalls: number): string[] {
  const { events, rootNode, rootResult, metrics } = tree;
  const lines = [`goal: ${rootNode.charter.goal}`, `team: ${assignments(events, rootNode.id)}`];
  let rejection = "";
  for (const event of events) {
    const m = meta(event);
    if (event.kind === "agent.task.completed" && m.subtaskId === "cause") {
      lines.push(`  answer: ${last(String(m.summary), "CAUSE")}`);
    } else if (m.kind === "verify" && m.phase === "node-output") {
      if (m.verifiedOk !== true) rejection = String(m.reason);
      lines.push(m.verifiedOk === true ? "  your check: passed" : `  your check: rejected, ${m.reason}`);
    } else if (m.kind === "verify" && m.phase === "post-merge") {
      lines[lines.length - 1] += m.verifiedOk === true ? ", and again on the merged result" : "; the merged result was rejected";
    } else if (event.kind === "agent.society.expanded" && m.trigger === "grow-on-struggle") {
      const toldWhy = rejection !== "" && String(m.goal).includes(rejection) ? ", told why" : "";
      lines.push(`helper team${toldWhy}: ${assignments(events, event.nodeId)}`);
    }
  }
  const artifact = rootResult.mergedArtifact;
  if (rootResult.succeeded) {
    lines.push(`accepted: ${last(artifact, "CAUSE")}`, `  evidence: ${last(artifact, "QUOTE")}`, `  fix: ${last(artifact, "FIX")}`);
  } else {
    lines.push(`not accepted: ${rootResult.terminationReason}`);
  }
  const allowed = rootNode.charter.budget.depthRemaining - 1;
  const deadline = rootResult.terminationReason.includes("maxWallClockMs") ? "stopped at the deadline" : "finished inside the deadline";
  lines.push(`limits: ${metrics.maxDepthReached} of ${allowed} helper levels, ${modelCalls} model calls, ${deadline}`);
  return lines;
}

export async function run() {
  const planner = createPlanner();
  const members = createMembers();
  const tree = await main(planner, members);
  return { tree, planner, members, lines: story(tree, planner.requests.length + members.requests.length) };
}

if (process.argv[1] === import.meta.filename) console.log((await run()).lines.join("\n"));
