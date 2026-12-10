/**
 * `maxForgesPerRun` is a per-run budget (SW-TOOLS-03): every run of a runtime starts with the whole budget.
 *
 * Before (8b6271a28): the forge counted its forges for its whole lifetime and never reset the count, so on one runtime
 * (a chat session, an app serving several requests) the default budget of 3 covered every run together: the fourth
 * forge of the session, in its second run, was refused without asking the writer.
 *
 * Scripted model (`functionModel`) and a counting code writer, through the public SDK.
 */
import { describe, expect, it } from "vitest";
import { RuntimeToolForge, agent, createOmega, type IterativeCodegenPort, type JsonObject, type ModelRequest, type ToolCapabilityGap } from "./index.js";
import { functionModel } from "./testing.js";

const FACTORS: Record<string, number> = { double_n: 2, triple_n: 3, quadruple_n: 4, quintuple_n: 5, sextuple_n: 6, septuple_n: 7, octuple_n: 8 };

/** A writer that returns a correct "multiply input.n by K" tool for each capability, and counts its calls. */
function countingWriter(): { codegen: IterativeCodegenPort; calls: () => number } {
  let calls = 0;
  return {
    calls: () => calls,
    codegen: {
      generate: (gap: ToolCapabilityGap) => {
        calls += 1;
        const k = FACTORS[gap.capability] ?? 9;
        return {
          code: `function times(input) { return { value: input.n * ${k} }; }`,
          description: `Multiply n by ${k}.`,
          tests: [
            { name: "one", input: { n: 1 }, assertion: "equals", expected: { value: k } },
            { name: "two", input: { n: 2 }, assertion: "equals", expected: { value: 2 * k } }
          ],
          inputSchema: { n: { type: "number" } }
        };
      }
    }
  };
}

const agentTurns = (request: ModelRequest): number => request.messages.filter((m) => m.role === "assistant").length;

/** An agent that forges each capability of the current run's input, one per turn, then answers. */
function forgingAgent() {
  return functionModel({
    id: "scripted-agent",
    respond: (request) => {
      const user = request.messages.find((m) => m.role === "user");
      const wanted = String(user?.content ?? "").split(" ").filter((word) => word in FACTORS);
      const capability = wanted[agentTurns(request)];
      return capability === undefined
        ? "done"
        : { toolCalls: [{ id: `f${agentTurns(request)}`, name: "forge_tool", arguments: { capability, reason: "No tool multiplies by that." } }] };
    }
  });
}
const forgeContent = (content: unknown) => content as { ok: boolean; adopted: boolean; forgesUsed: number; message: string };

function appWith(writer: ReturnType<typeof countingWriter>) {
  const model = forgingAgent();
  const forge = new RuntimeToolForge({ codegen: writer.codegen });
  const app = createOmega({
    agents: [agent({ name: "Multiplier", instructions: "Forge the tools you need.", model: "scripted-agent", tools: [] })],
    providers: [model],
    toolForgeEngine: forge,
    maxTurns: 8
  });
  return { app, forge };
}

describe("the forge budget is per run", () => {
  it("one runtime, two runs of 3 forges each: run 2's third forge still asks the writer", async () => {
    const writer = countingWriter();
    const { app, forge } = appWith(writer);
    const run1 = await app.run("forge double_n triple_n quadruple_n");
    expect(run1.toolResults.map((r) => forgeContent(r.content).adopted)).toEqual([true, true, true]);
    expect(writer.calls()).toBe(3);
    const run2 = await app.run("forge quintuple_n sextuple_n septuple_n");
    expect(run2.toolResults.map((r) => forgeContent(r.content))).toEqual([
      expect.objectContaining({ adopted: true, forgesUsed: 1 }),
      expect.objectContaining({ adopted: true, forgesUsed: 2 }),
      expect.objectContaining({ adopted: true, forgesUsed: 3 })
    ]);
    expect(writer.calls()).toBe(6);
    expect(forge.forgesUsed).toBe(3);
  });

  it("a fourth forge in one run is refused, and the refusal names the budget, not tests", async () => {
    const writer = countingWriter();
    const { app } = appWith(writer);
    const run = await app.run("forge double_n triple_n quadruple_n quintuple_n");
    const fourth = forgeContent(run.toolResults[3]!.content);
    expect(fourth).toMatchObject({ ok: true, adopted: false, forgesUsed: 3 });
    expect(fourth.message).toContain("this run's forge budget is spent, so the code writer was not asked (3)");
    expect(fourth.message).not.toMatch(/test/i);
    expect(writer.calls()).toBe(3);
  });

  it("beginRun() resets the count for a forge used outside a runtime", async () => {
    const writer = countingWriter();
    const forge = new RuntimeToolForge({ codegen: writer.codegen, maxForgesPerRun: 1 });
    expect((await forge.forge({ capability: "double_n", reason: "r", turn: 0 })).adopted).toBe(true);
    expect((await forge.forge({ capability: "triple_n", reason: "r", turn: 0 })).adopted).toBe(false);
    forge.beginRun();
    expect(forge.forgesUsed).toBe(0);
    const again: JsonObject = { adopted: (await forge.forge({ capability: "triple_n", reason: "r", turn: 0 })).adopted };
    expect(again).toEqual({ adopted: true });
    expect(writer.calls()).toBe(2);
  });
});
