// Admission with your own outcomes: a probe plan you write, reliability trials, the decider's name
// in the ledger, and the rule that a producer cannot also be the verifier.
import {
  InMemoryForgedToolStore,
  RuntimeToolForge,
  TOOL_ADMISSION_VERIFIER_ID,
  compileForgedToolDefinition,
  createGovernedToolAdmission,
  createPromotionLedger,
  makeForgedToolRecord,
  type ExecutePort,
  type ForgeAdmissionProbePlan,
  type ForgedToolRecord,
  type IterativeCodegenPort
} from "@omega/core";

const CONVERT = "function convert(input) { return { converted: Math.round(input.amount * " +
  "input.rate * 100) / 100 }; }";
const CASES = [ // (1)
  { id: "100 at 1.1", script: JSON.stringify({ amount: 100, rate: 1.1, expected: 110 }) },
  { id: "0.5 at 2", script: JSON.stringify({ amount: 0.5, rate: 2, expected: 1 }) }
];
const unreached: ExecutePort = async () => ({ exitCode: 1, stdout: "", stderr: "" });

export function planFor(candidate: ForgedToolRecord): ForgeAdmissionProbePlan {
  const tool = compileForgedToolDefinition(candidate)!;
  return {
    probes: CASES,
    executeWithout: unreached, // (2)
    executeWith: async (script) => {
      const { amount, rate, expected } = JSON.parse(script);
      const out = (await tool.execute({ amount, rate }, {} as never)) as { converted?: number };
      return { exitCode: out.converted === expected ? 0 : 1, stdout: "", stderr: "" };
    },
    trials: 3, // (3)
    reliabilityThreshold: 1
  };
}

const writer: IterativeCodegenPort = {
  generate: () => ({
    code: CONVERT,
    description: "Convert an amount at a rate.",
    tests: [{ name: "2 at 3", input: { amount: 2, rate: 3 }, assertion: "equals",
      expected: { converted: 6 } }],
    inputSchema: { amount: { type: "number" }, rate: { type: "number" } }
  })
};

export async function main() {
  const ledger = createPromotionLedger(() => "2026-09-27T10:00:00.000Z");
  const admit = createGovernedToolAdmission({ ledger, decidedBy: "platform-team" }); // (4)
  const forge = new RuntimeToolForge({
    codegen: writer,
    store: new InMemoryForgedToolStore(),
    governedAdmission: { admit, forgedByAgentId: "fx-agent", buildProbePlan: planFor } // (5)
  });
  const forged = await forge.forge({ capability: "convert", reason: "No FX tool.", turn: 1 });
  const lines = [`forge: adopted=${forged.adopted} ${forged.admission?.decision?.decision}`];

  let call = 0;
  const flaky: ExecutePort = async () => ({ // (6)
    exitCode: (call += 1) % 3 === 0 ? 1 : 0, stdout: "", stderr: "" });
  const candidate = makeForgedToolRecord({ name: "convert_v2", description: "flaky",
    code: CONVERT });
  for (const [producer, threshold] of [["fx-agent", 1], ["fx-agent", 0.6],
    [TOOL_ADMISSION_VERIFIER_ID, 0.6]] as const) {
    const result = await admit({ // (7)
      candidate,
      forgedByAgentId: producer,
      store: new InMemoryForgedToolStore(),
      probes: CASES,
      executeWithout: unreached,
      executeWith: flaky,
      trials: 3,
      reliabilityThreshold: threshold
    });
    const decided = result.decision.decision;
    lines.push(`flaky, producer ${producer}, threshold ${threshold}: ${decided}; ${result.reason}`);
  }
  const entries = ledger.list()
    .map(({ decision }) => `${decision.decision} by ${decision.decidedBy}`);
  lines.push(`ledger: ${entries.join(", ")}; chain valid=${ledger.verifyChain().valid}`);
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
