// RuntimeToolSkillOptions: when the [TOOL-SKILL] hint speaks about a tool. The runtime reports each
// tool call's outcome and recalls before the next request; here both are called directly.
import { RuntimeToolSkill, type RuntimeToolSkillOptions, type ToolOutcomeInput } from "@omega/core";

function hints(options: RuntimeToolSkillOptions, outcomes: readonly Omit<ToolOutcomeInput, "turn" | "argsKey">[]) {
  const skill = new RuntimeToolSkill(options);
  return outcomes.map((outcome, index) => {
    skill.observeToolOutcome({ ...outcome, argsKey: "orderId", turn: index + 1 });
    const recall = skill.recall({ candidateTools: ["lookup_order"], turn: index + 2 });
    return recall.hint === undefined ? "-" : recall.hint.includes("FAIL") ? "caution" : "reliable";
  });
}

const FAILING = [
  { toolName: "lookup_order", ok: false },
  { toolName: "lookup_order", ok: false },
  { toolName: "lookup_order", ok: false }
];
const WORKING = [1, 2, 3, 4].map(() => ({ toolName: "lookup_order", ok: true }));

export function main() {
  const lines = [
    `failing, default:            ${hints({}, FAILING).join(" ")}`, // (1)
    `minObservationsForHint 1:    ${hints({ minObservationsForHint: 1 }, FAILING).join(" ")}`,
    `cautionBelowMastery 0.1:     ${hints({ cautionBelowMastery: 0.1 }, FAILING).join(" ")}`, // (2)
    `working, default:            ${hints({}, WORKING).join(" ")}`,
    `confidenceAboveMastery 0.8:  ${hints({ confidenceAboveMastery: 0.8 }, WORKING).join(" ")}` // (3)
  ];

  const skill = new RuntimeToolSkill({ minObservationsForHint: 1, injectedId: () => "fix-1" }); // (4)
  skill.observeToolOutcome({
    toolName: "lookup_order",
    ok: false,
    argsKey: "id",
    turn: 1,
    scenario: "refund an order", // (5)
    args: { id: "A-1042" },
    failureReason: "unknown argument id",
    defect: "redundant"
  });
  skill.observeToolOutcome({
    toolName: "lookup_order",
    ok: true,
    argsKey: "orderId",
    turn: 2,
    scenario: "refund an order",
    correctedArgs: { orderId: "A-1042" } // (6)
  });
  const fix = skill.recall({ candidateTools: ["lookup_order"], turn: 3 }).packet?.highlights[0];
  lines.push(`learned fix ${fix?.id} (${fix?.kind}): ${fix?.text}`);
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) main();
