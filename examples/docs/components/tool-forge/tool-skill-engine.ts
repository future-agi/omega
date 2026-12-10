// The engine under RuntimeToolSkill, as pure functions over a per-tool record: acquire a hint
// from a failed call and a later success, recall it within a budget, reinforce it, compile a
// repeated success into a recipe, prune hints that stopped helping, and pick a tool by sampling.
import {
  acquire,
  compile,
  createToolSkillRecord,
  prune,
  recall,
  reinforce,
  thompsonPick,
  type OmegaToolSkillRecord,
  type ToolSkillPorts
} from "@omega/core";

let ids = 0;
let seed = 7;
export const ports: ToolSkillPorts = { // (1)
  clock: () => ids,
  newId: () => `skill-${(ids += 1)}`,
  embedder: { embed: (text) => [text.length % 13, 1] },
  rng: { next: () => (seed = (seed * 9301 + 49297) % 233280) / 233280 }
};

export async function main() {
  const scenario = "find open orders for a customer";
  let record = acquire("search_orders", [ // (2)
    { traceId: "t1", callId: "c1", toolName: "search_orders", outcome: "failure", scenario,
      args: { status: "OPEN" }, failureReason: "status must be lowercase" },
    { traceId: "t1", callId: "c2", toolName: "search_orders", outcome: "success", scenario,
      args: { status: "open" } }
  ], createToolSkillRecord("search_orders"), ports);

  const packet = recall(record, [1, 1], { maxHighlights: 1, tokenBudget: 256 }); // (3)
  const hintId = packet.highlights[0]!.id;
  for (const ok of [true, true, false]) record = reinforce(record, hintId, ok); // (4)

  const success = { toolName: "search_orders", scenarioKey: scenario, success: true,
    argTemplate: { status: "open" }, activeHintIds: [hintId] };
  record = compile(record, [success, success, success], { k: 3, newId: ports.newId }); // (5)
  const pruned = prune(record, { alphaMin: 3, betaThresh: 0.8 }); // (6)

  const other: OmegaToolSkillRecord = createToolSkillRecord("search_orders_legacy");
  const records = new Map([["search_orders", record], ["search_orders_legacy", other]]);
  const picks = Array.from({ length: 5 }, () =>
    thompsonPick(["search_orders", "search_orders_legacy"], records, ports.rng)); // (7)

  const hint = record.hints[0]!;
  const lines = [
    `acquired: ${record.hints.length} hint (${hint.kind}) citing ${hint.evidence.join(", ")}`,
    `recalled: ${packet.highlights.length} highlight, ${packet.tokenCount} tokens`,
    `reinforced: confidence alpha=${hint.confidence.alpha} beta=${hint.confidence.beta}`,
    `compiled: ${record.recipes.length} recipe, steps ${JSON.stringify(record.recipes[0]!.steps)}`,
    `pruned with betaThresh 0.8: ${record.hints.length} -> ${pruned.hints.length} hint(s)`,
    `thompsonPick x5: ${picks.join(", ")}`,
    `record version: ${record.version}`
  ];
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
