// RuntimeToolForgeOptions: the budget, the rounds, the store and the health tracking of the forge
// behind `toolForgeEngine`. The codegen is scripted here, so no model is called; the forge still runs
// each tool's self-tests before it adopts it.
import {
  InMemoryForgedToolStore,
  RuntimeToolForge,
  ToolHealthLedger,
  type DiagnosePort,
  type IterativeCodegenPort
} from "@omega/core";

export const codegen: IterativeCodegenPort = { // (1)
  generate: () => ({
    code: "function add_numbers(input) { return input.a - input.b; }",
    description: "Adds two numbers",
    tests: [{ name: "adds", input: { a: 2, b: 3 }, assertion: "equals", expected: 5 }],
    inputSchema: { a: { type: "number" }, b: { type: "number" } }
  })
};
const diagnose: DiagnosePort = () => ({ // (2)
  kind: "fix-tool",
  explanation: "subtracted instead of adding",
  patchedCode: "function add_numbers(input) { return input.a + input.b; }"
});

export async function main() {
  const store = new InMemoryForgedToolStore();
  const health = new ToolHealthLedger();
  const forge = new RuntimeToolForge({
    codegen,
    diagnose,
    maxIterations: 3, // (3)
    maxForgesPerRun: 1, // (4)
    store, // (5)
    now: () => "2026-09-01T00:00:00.000Z",
    health, // (6)
    selfHeal: true,
    unhealthyThreshold: 0.5,
    unhealthyMinCalls: 2,
    maxRepairAttempts: 1
  });
  const gap = { capability: "add_numbers", reason: "no tool adds numbers", turn: 1 };
  const first = await forge.forge(gap);
  const second = await forge.forge({ ...gap, turn: 2 });
  const tool = forge.getRegisteredTool("add_numbers")!;
  const sum = await tool.execute({ a: 20, b: 22 } as never, {} as never);
  const saved = store.load()[0]!;
  const lines = [
    `first forge:  adopted ${first.adopted} in round ${(first.result as { rounds: unknown[] }).rounds.length}, ${forge.forgesUsed} of 1 forge used`,
    `second forge: adopted ${second.adopted}, ${JSON.stringify(second.result)}`,
    `the tool:     add_numbers(20, 22) = ${sum}; health ${JSON.stringify(health.get("add_numbers"))}`,
    `saved:        ${saved.name} v${saved.version} at ${saved.updatedAt}`,
    `next run:     ${new RuntimeToolForge({ codegen, store }).getRegisteredTool("add_numbers") ? "add_numbers registered before any forge" : "nothing registered"}` // (7)
  ];
  for (const line of lines) console.log(line);
  return { lines, forge, health, store };
}

if (process.argv[1] === import.meta.filename) await main();
