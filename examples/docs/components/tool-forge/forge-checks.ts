// What the tool forge checks before it adopts a tool. Each case gives the forge a stand-in code
// writer, so the forge's own checks are the only thing that decides.
import {
  RuntimeToolForge,
  type DiagnosePort,
  type ForgedTest,
  type IterativeCodegenPort
} from "@omega/core";

const SAMPLES = { samples: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] };
const TESTS: ForgedTest[] = [
  { name: "p95 of 1..10", input: SAMPLES, assertion: "equals", expected: 10 }
];

function writer(code: string, tests: ForgedTest[] = TESTS): IterativeCodegenPort {
  return {
    generate: () => ({
      code,
      description: "The 95th percentile of samples.",
      tests,
      inputSchema: { samples: { type: "array", items: { type: "number" } } }
    })
  };
}

const RIGHT = "function p95(input) { const s = [...input.samples].sort((a, b) => a - b); " +
  "return s[Math.ceil(0.95 * s.length) - 1]; }";
const OFF_BY_ONE = RIGHT.replace("Math.ceil", "Math.floor"); // (1)
const fixIt: DiagnosePort = () => ({ // (2)
  kind: "fix-tool",
  explanation: "Nearest rank rounds up, not down.",
  patchedCode: RIGHT
});

export const CASES: [string, RuntimeToolForge][] = [
  ["right first time", new RuntimeToolForge({ codegen: writer(RIGHT) })],
  ["fixed in round 2", new RuntimeToolForge({ codegen: writer(OFF_BY_ONE), diagnose: fixIt })],
  ["never fixed", new RuntimeToolForge({ codegen: writer(OFF_BY_ONE), maxIterations: 2 })],
  ["eval passthrough", new RuntimeToolForge({ // (3)
    codegen: writer("function p95(input) { return eval(input.expr); }", [
      { name: "evaluates", input: { expr: "10" }, assertion: "equals", expected: 10 }
    ]),
    maxIterations: 1
  })],
  ["empty on real input", new RuntimeToolForge({ // (4)
    codegen: writer("function p95(input) { return input.samples.length === 10 ? 10 : null; }"),
    maxIterations: 1
  })],
  ["same answer always", new RuntimeToolForge({ // (5)
    codegen: writer("function p95(input) { return 10; }"),
    maxIterations: 1
  })],
  ["hard-coded answer", new RuntimeToolForge({ // (6)
    codegen: writer("function p95() { return 10; }")
  })],
  ["no tests", new RuntimeToolForge({ codegen: writer(RIGHT, []) })] // (7)
];

type LoopResult = {
  rounds?: { verdict: string; sandboxResult: { reason?: string } }[];
  abandonedReason?: string;
};

export async function main() {
  const lines: string[] = [];
  for (const [label, forge] of CASES) {
    const outcome = await forge.forge({ capability: "p95", reason: "no percentile tool", turn: 1 });
    const result = outcome.result as LoopResult;
    const rounds = result.rounds ?? [];
    const reason = rounds.at(-1)?.sandboxResult.reason ?? `abandoned: ${result.abandonedReason}`;
    const why = outcome.adopted ? "" : reason.split(/ \(| on every| —|, or failed|: \d+ distinct/)[0];
    const verdicts = rounds.map((round) => round.verdict).join(",") || "none";
    const line = `${label.padEnd(20)} adopted=${outcome.adopted} rounds=${verdicts} ${why}`;
    lines.push(line.trimEnd());
  }
  const capped = new RuntimeToolForge({ codegen: writer(RIGHT), maxForgesPerRun: 1 }); // (8)
  await capped.forge({ capability: "p95", reason: "first", turn: 1 });
  const second = await capped.forge({ capability: "p99", reason: "second", turn: 2 });
  const secondResult = JSON.stringify(second.result);
  lines.push(`${"second forge".padEnd(20)} adopted=${second.adopted} ${secondResult}`);
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
