import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, onTestFinished } from "vitest";
import {
  defineTool,
  InMemoryTraceSink,
  LocalSandbox,
  OmegaRuntime,
  PidBudgetController,
  ProviderRegistry,
  ToolRegistry,
  type ModelProvider,
} from "./index.js";

/** One run that writes a file and answers, with a contract check that would pass. */
async function run(secondsLeft: number) {
  const root = mkdtempSync(path.join(tmpdir(), "omega-contract-deadline-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  let step = 0,
    checks = 0;
  const solver: ModelProvider = {
    id: "solver",
    supports: ["text", "tools"],
    generate: async () =>
      (step += 1) === 1
        ? { content: "", toolCalls: [{ id: "c1", name: "write_note", arguments: {} }] }
        : { content: "I wrote note.txt." },
  };
  const checker: ModelProvider = {
    id: "checker",
    supports: ["text"],
    generate: async () => {
      checks += 1;
      return { content: "CONTRACT_VERDICT: PASS" };
    },
  };
  const tool = defineTool({
    name: "write_note",
    mutating: true,
    description: "Write note.txt",
    inputSchema: { type: "object", properties: {} },
    execute: async (_input, context) => {
      await context.sandbox.writeFile("note.txt", "x");
      return { ok: true };
    },
  });
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(solver),
    tools: new ToolRegistry().register(tool),
    sandboxFactory: () => new LocalSandbox(root),
    trace,
  });
  await runtime.run(
    {
      id: "solver",
      name: "Solver",
      instructions: "Solve.",
      model: "solver",
      tools: ["write_note"],
    },
    { input: "Write note.txt." },
    {
      pidBudgetController: new PidBudgetController({
        deadlineAtMs: Date.now() + secondsLeft * 1_000,
      }),
      contractVerifier: { provider: checker, workspaceRoot: root },
    },
  );
  return {
    checks,
    events: trace.events
      .filter((event) => event.kind === "model.contract_verify.completed")
      .map((event) => event.data),
  };
}

it("records that the contract check could not start when too little time is left", async () => {
  const { checks, events } = await run(20);
  expect(checks).toBe(0);
  expect(events).toEqual([
    expect.objectContaining({ verdict: "abstain", abstainReason: "deadline", modelCalls: 0 }),
  ]);
});

it("runs the contract check when there is time", async () => {
  const { checks, events } = await run(600);
  expect(checks).toBe(1);
  expect(events).toEqual([expect.objectContaining({ verdict: "pass" })]);
});
