// Tool memory, per tool: RuntimeToolSkill learns how each tool behaves from real outcomes. Before
// the next model request it adds one line of advice about the tool that matters most: a caution
// with the fix it learned, or a note that the tool is reliable.
import { RuntimeToolSkill, renderToolSkillSummary } from "@omega/core";

const scenario = "p95 of checkout latency";

export async function main() {
  const skill = new RuntimeToolSkill({ minObservationsForHint: 2 }); // (1)
  skill.observeToolOutcome({
    toolName: "p95_latency",
    ok: false,
    argsKey: "values",
    turn: 1,
    scenario,
    args: { values: [120, 95] }, // (2)
    failureReason: "samples is required"
  });
  skill.observeToolOutcome({
    toolName: "p95_latency",
    ok: true,
    argsKey: "samples",
    turn: 2,
    scenario,
    args: { samples: [120, 95] }
  });
  const caution = skill.recall({ candidateTools: ["p95_latency"], turn: 3 }); // (3)

  for (let turn = 3; turn < 13; turn += 1) {
    const call = { toolName: "p95_latency", ok: true, argsKey: "samples", turn, scenario };
    skill.observeToolOutcome(call);
  }
  const reliable = skill.recall({ candidateTools: ["p95_latency"], turn: 13 }); // (4)

  const lines = [
    `after 2 calls: ${caution.hint}`,
    `after 12 calls: ${reliable.hint}`,
    `summary: ${renderToolSkillSummary(skill.summary())}` // (5)
  ];
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
