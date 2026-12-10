// RuntimeToolSkillOptions and ToolOutcomeInput: a defect and corrected arguments turn a failure
// and a later success into an argument hint with learned values; the embedder decides which
// scenarios count as the same one.
import { RuntimeToolSkill, type RuntimeToolSkillOptions, type ToolOutcomeInput } from "@omega/core";

const outcomes: ToolOutcomeInput[] = [
  { toolName: "search_orders", ok: false, argsKey: "status", turn: 1, scenario: "open orders",
    args: { status: "OPEN" }, failureReason: "status must be lowercase", defect: "missing" }, // (1)
  { toolName: "search_orders", ok: true, argsKey: "status", turn: 2, scenario: "open orders",
    args: { status: "OPEN" }, correctedArgs: { status: "open" } }, // (2)
  { toolName: "search_orders", ok: false, argsKey: "status", turn: 3, scenario: "closed orders",
    args: { status: "CLOSED" }, defect: "missing" },
  { toolName: "search_orders", ok: true, argsKey: "status", turn: 4, scenario: "closed orders",
    args: { status: "CLOSED" }, correctedArgs: { status: "closed" } }
];

function learn(options: RuntimeToolSkillOptions) {
  const skill = new RuntimeToolSkill(options);
  for (const outcome of outcomes) skill.observeToolOutcome(outcome);
  return skill.recall({ candidateTools: ["search_orders"], turn: 5 });
}

export async function main() {
  let seq = 0;
  const deterministic = { // (3)
    minObservationsForHint: 2,
    injectedClock: () => seq,
    injectedId: () => `hint-${(seq += 1)}`
  };
  const perScenario = learn(deterministic);
  const oneScenario = learn({ ...deterministic, injectedEmbedder: { embed: () => [1, 0] } }); // (4)

  const top = perScenario.packet!.highlights[0]!;
  const lines = [
    `hint: ${perScenario.hint!.split(". Reconsider")[0]}`,
    `top highlight: ${top.id} (${top.kind}) ${top.text}`,
    `learned values: ${JSON.stringify(perScenario.packet!.argPriors)}`, // (5)
    `highlights with the default embedder: ${perScenario.packet!.highlights.length}`,
    `highlights when every scenario embeds the same: ${oneScenario.packet!.highlights.length}`
  ];
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
