// Trial before trust: a forged tool joins the toolkit only after a measurement it cannot
// influence. Governed admission runs probes without and with the tool, fixed rules decide, and
// every decision goes to a hash-chained promotion ledger. admitToolByEmpowerment measures a tool
// against outcomes you define.
import {
  InMemoryForgedToolStore,
  RuntimeToolForge,
  admitToolByEmpowerment,
  buildDefaultForgeProbePlan,
  compileForgedToolDefinition,
  createForgeGovernedAdmission,
  createPromotionLedger,
  makeForgedToolRecord,
  type ExecutePort,
  type ForgedToolRecord,
  type IterativeCodegenPort
} from "@omega/core";

const P95 = "function p95(input) { const s = [...input.samples].sort((a, b) => a - b); " +
  "return { p95: s[Math.ceil(0.95 * s.length) - 1] }; }";
const SAMPLES = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];

export const writer: IterativeCodegenPort = {
  generate: (gap) => gap.capability === "p95"
    ? {
        code: P95,
        description: "The 95th percentile of samples.",
        tests: [
          { name: "1..10", input: { samples: SAMPLES }, assertion: "equals", expected: { p95: 10 } }
        ],
        inputSchema: { samples: { type: "array", items: { type: "number" } } }
      }
    : {
        code: "function shout(input) { return String(input.text).toUpperCase(); }",
        description: "Upper-cases text.",
        tests: [{ name: "hi", input: { text: "hi" }, assertion: "equals", expected: "HI" }],
        inputSchema: {} // no schema: the default probe plan cannot measure this tool
      }
};

export async function governed() {
  const ledger = createPromotionLedger(() => "2026-09-27T00:00:00.000Z"); // (1)
  const store = new InMemoryForgedToolStore();
  const forge = new RuntimeToolForge({
    codegen: writer,
    store, // (2)
    governedAdmission: createForgeGovernedAdmission({
      deps: { ledger },
      forgedByAgentId: "latency-analyst", // (3)
      buildProbePlan: buildDefaultForgeProbePlan // (4)
    })
  });
  const lines: string[] = [];
  for (const capability of ["p95", "shout"]) {
    const outcome = await forge.forge({ capability, reason: "missing", turn: 1 });
    const decision = outcome.admission?.decision?.decision ?? "none";
    lines.push(`${capability}: adopted=${outcome.adopted} decision=${decision}`);
    lines.push(`  ${outcome.admission?.reason.split(" (")[0]}`);
  }
  const chain = ledger.verifyChain();
  lines.push(`ledger: ${ledger.size()} decision(s), chain valid=${chain.valid}`);
  lines.push(`saved: ${store.load().map((record) => record.name).join(", ")}`);
  return lines;
}

// Your own outcomes: each probe is one case the agent must be able to answer.
const OUTCOMES = [
  { id: "p95 of ten samples", script: JSON.stringify({ samples: SAMPLES, p95: 10 }) },
  { id: "p95 of one sample", script: JSON.stringify({ samples: [42], p95: 42 }) }
];
const withTool = (candidate: ForgedToolRecord): ExecutePort => async (script) => {
  const { samples, p95 } = JSON.parse(script) as { samples: number[]; p95: number };
  const out = await compileForgedToolDefinition(candidate)?.execute({ samples }, {} as never);
  const reached = (out as { p95?: number } | undefined)?.p95 === p95;
  return { exitCode: reached ? 0 : 1, stdout: "", stderr: "" };
};
const withoutTool: ExecutePort = async () => ({ exitCode: 1, stdout: "", stderr: "" });

export async function measured() {
  const lines: string[] = [];
  const store = new InMemoryForgedToolStore();
  const candidates: [string, string][] = [
    ["nearest rank", P95],
    ["rounds down", P95.replace("ceil", "floor")]
  ];
  for (const [label, code] of candidates) {
    const candidate = makeForgedToolRecord({ name: "p95", description: label, code });
    const result = await admitToolByEmpowerment({
      candidate,
      store,
      probes: OUTCOMES,
      executeWithout: withoutTool,
      executeWith: withTool(candidate)
    });
    lines.push(`${label}: admitted=${result.admitted}; ${result.reason.split(" — ")[0]}`);
  }
  return lines;
}

export async function main() {
  const lines = [...(await governed()), ...(await measured())];
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
