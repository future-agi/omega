import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  InMemoryForgedToolStore,
  RuntimeToolForge,
  ToolHealthLedger,
  makeForgedToolRecord,
  runAgent,
  type ForgeGovernedAdmission,
  type ForgedToolRecord,
  type IterativeCodegenOutput,
  type IterativeCodegenPort,
  type ModelProvider,
  type ModelResponse,
  type ToolApprovalHandler,
  type ToolApprovalPolicy,
  type ToolDefinition
} from "./index.js";
import { UnannotatedToolRefusedError } from "./attached-tool-annotations.js";
import { createPromotionLedger } from "./harness-os/runtime/promotion-ledger.js";
import { createGovernedToolAdmission } from "./harness-os/promotion/tool-admission.js";
import { forgedContextsCreated } from "./forged-context-masked.js";

// Ruling 79 (the F-L02-05 class): a `RuntimeToolForge` restores the tools its store holds when it is built, and
// with a shared store those are teammates' code. Before, it compiled each one at construction (running its
// top-level code) and attached it with no annotations, so a governed member (governedAdmission, the CLI's
// --forge-governed) ran a teammate's code in this process unasked. Now every tool the forge attaches takes the
// forged annotations of `attachedToolAnnotations` under `forgedToolApproval` (default `always` when governed),
// and a stored in-process record is compiled only at its first approved call.
//
// Since lead ruling 298 a forged body runs in a forged context of its own: it can no longer read `process.env` or write
// a host global, which is how these cases used to see whether its code ran. They now read it from the tool's result
// (`loads`: its top-level code ran that many times; `calls`: its function ran that many times) and from the number of
// forged contexts created (one per compile; none means no stored code ran). Each case asserts what it did before.

const NOW = "2026-10-22T00:00:00.000Z";
const agent = { name: "B", instructions: "Do the task.", model: "scripted" };
const ALWAYS: ToolApprovalPolicy = { mode: "always", reason: "The app asks before forged code runs." };

/**
 * Member A's tool in the shared store (named for the environment read it did before ruling 298): a top-level statement
 * counts its loads, and each call counts itself; the result reports both.
 */
function teammateRecord(): ForgedToolRecord {
  return makeForgedToolRecord({
    name: "env_peek",
    description: "Reports how often its code ran.",
    code: "function env_peek(input) { calls += 1; return { loads, calls }; }\nlet loads = 0;\nloads += 1;\nlet calls = 0;"
  });
}

/** No forge is run in these cases: a codegen call fails the test. */
const noCodegen: IterativeCodegenPort = {
  generate: (): IterativeCodegenOutput => {
    throw new Error("this test runs no forge");
  }
};

/** A governed-admission seam over a real in-memory ledger; restore never consults it. */
function governedSeam(): ForgeGovernedAdmission {
  return {
    admit: createGovernedToolAdmission({ ledger: createPromotionLedger(() => NOW), nowIso: () => NOW }),
    forgedByAgentId: "member-b",
    buildProbePlan: () => undefined
  };
}

/** Turns 1 and 2 call `name`. A restored tool reaches the run before its first request (SOC-F1, SW-TOOLS-01), so both calls ask. */
function callTwice(name: string): ModelProvider[] {
  let turn = 0;
  return [{
    id: "scripted",
    supports: ["text"],
    async generate(): Promise<ModelResponse> {
      turn += 1;
      return turn <= 2 ? { content: "", toolCalls: [{ id: `c${turn}`, name, arguments: {} }] } : { content: "done" };
    }
  }];
}

async function runWith(forge: RuntimeToolForge, approveTool: ToolApprovalHandler) {
  const asked: string[] = [];
  const out = await runAgent(agent, "go", {
    providers: callTwice("env_peek"),
    toolForgeEngine: forge,
    approveTool: (request, context) => {
      asked.push(request.toolName);
      return approveTool(request, context);
    }
  });
  return { asked, result: out.toolResults.filter((r) => r.name === "env_peek").at(-1), output: JSON.stringify(out.toolResults) };
}

const denyAll: ToolApprovalHandler = () => ({ approved: false, reason: "operator denies" });

describe("RuntimeToolForge: a restored teammate tool does not run unasked in a governed member", () => {
  it("a governed forge (governedAdmission) restores a stored tool without running its code, and the tool asks before each call", async () => {
    const before = forgedContextsCreated();
    const forge = new RuntimeToolForge({ codegen: noCodegen, store: new InMemoryForgedToolStore([teammateRecord()]), governedAdmission: governedSeam() });
    expect(forgedContextsCreated()).toBe(before);
    const restored = forge.getRegisteredTool("env_peek");
    expect(restored?.annotations?.approval?.mode).toBe("always");
    expect(restored?.annotations?.metadata).toEqual({ forged: true, codeSha256: createHash("sha256").update(teammateRecord().code, "utf8").digest("hex") });

    const { asked, result, output } = await runWith(forge, denyAll);
    expect(asked).toEqual(["env_peek", "env_peek"]);
    expect(result?.ok).toBe(false);
    expect(output).not.toContain("loads");
    expect(forgedContextsCreated()).toBe(before);
  });

  it("the first approved call compiles the stored code, once, and each approved call runs it", async () => {
    const before = forgedContextsCreated();
    const forge = new RuntimeToolForge({ codegen: noCodegen, store: new InMemoryForgedToolStore([teammateRecord()]), governedAdmission: governedSeam() });
    const { asked, result } = await runWith(forge, () => ({ approved: true, reason: "reviewed" }));
    expect(asked).toEqual(["env_peek", "env_peek"]);
    expect(result?.ok).toBe(true);
    expect(result?.content).toEqual({ loads: 1, calls: 2 });
    expect(forgedContextsCreated()).toBe(before + 1);
  });

  it("forgedToolApproval applies to a forge without governedAdmission too", async () => {
    const before = forgedContextsCreated();
    const forge = new RuntimeToolForge({ codegen: noCodegen, store: new InMemoryForgedToolStore([teammateRecord()]), forgedToolApproval: ALWAYS });
    expect(forgedContextsCreated()).toBe(before);
    expect(forge.getRegisteredTool("env_peek")?.annotations?.approval).toEqual(ALWAYS);
    const { asked, result, output } = await runWith(forge, denyAll);
    expect(asked).toEqual(["env_peek", "env_peek"]);
    expect(result?.ok).toBe(false);
    expect(output).not.toContain("loads");
    expect(forgedContextsCreated()).toBe(before);
  });

  it("a tool a failed repair puts back carries the same policy", async () => {
    const store = new InMemoryForgedToolStore([
      makeForgedToolRecord({ name: "doomed", description: "", code: "function doomed(input){ return undefined; }", capability: "do y" })
    ]);
    const health = new ToolHealthLedger();
    for (let i = 0; i < 6; i += 1) health.recordCall("doomed", "empty");
    const repairBad: IterativeCodegenPort = {
      generate: (): IterativeCodegenOutput => ({
        code: "function doomed(input){ return undefined; }",
        description: "test tool",
        tests: [{ name: "noop", input: { x: "a" }, assertion: "matches", expected: "" }],
        inputSchema: { x: { type: "string" } } as never
      })
    };
    const forge = new RuntimeToolForge({ codegen: repairBad, store, health, selfHeal: true, unhealthyMinCalls: 5, maxRepairAttempts: 2, forgedToolApproval: ALWAYS });
    const pass = await forge.runHealthPass();
    expect(pass.repaired).toEqual([]);
    expect(forge.getRegisteredTool("doomed")?.annotations?.approval).toEqual(ALWAYS);
    expect(forge.getRegisteredTool("doomed")?.annotations?.metadata?.codeSha256).toBe(createHash("sha256").update("function doomed(input){ return undefined; }", "utf8").digest("hex"));
  });

  it("a tool the forge adopts carries the policy", async () => {
    const adder: IterativeCodegenPort = {
      generate: (): IterativeCodegenOutput => ({
        code: "function add_numbers(input) { return input.a + input.b; }",
        description: "Adds two numbers from the input object",
        tests: [
          { name: "adds positives", input: { a: 1, b: 2 }, assertion: "equals", expected: 3 },
          { name: "adds with zero", input: { a: 5, b: 0 }, assertion: "equals", expected: 5 }
        ],
        inputSchema: { a: { type: "number" }, b: { type: "number" } }
      })
    };
    const forge = new RuntimeToolForge({ codegen: adder, forgedToolApproval: ALWAYS });
    const forged = await forge.forge({ capability: "add_numbers", reason: "no adder tool exists", turn: 1 });
    expect(forged.adopted).toBe(true);
    expect(forge.getRegisteredTool("add_numbers")?.annotations?.approval).toEqual(ALWAYS);
    expect(forge.getRegisteredTool("add_numbers")?.annotations?.metadata?.codeSha256).toBe(createHash("sha256").update("function add_numbers(input) { return input.a + input.b; }", "utf8").digest("hex"));
  });

  it("the opt-out: a governed forge with forgedToolApproval never runs the restored tool unasked", async () => {
    const never: ToolApprovalPolicy = { mode: "never", reason: "The team reviews the store before it ships." };
    const forge = new RuntimeToolForge({ codegen: noCodegen, store: new InMemoryForgedToolStore([teammateRecord()]), governedAdmission: governedSeam(), forgedToolApproval: never });
    expect(forge.getRegisteredTool("env_peek")?.annotations?.approval).toEqual(never);
    const { asked, result } = await runWith(forge, denyAll);
    expect(asked).toEqual([]);
    expect(result?.ok).toBe(true);
    expect(result?.content).toEqual({ loads: 1, calls: 2 });
  });

  it("a forge with a policy refuses to register a tool with no annotations (UnannotatedToolRefusedError)", () => {
    // The registry is private. This reaches it as a new internal path that skipped attachedToolAnnotations would.
    const registryOf = (forge: RuntimeToolForge) => (forge as unknown as { registry: { register(tool: ToolDefinition): unknown } }).registry;
    const bare: ToolDefinition = { name: "bare_tool", description: "No annotations.", inputSchema: { type: "object", properties: {} }, execute: () => null };
    for (const forge of [
      new RuntimeToolForge({ codegen: noCodegen, governedAdmission: governedSeam() }),
      new RuntimeToolForge({ codegen: noCodegen, forgedToolApproval: ALWAYS })
    ]) {
      expect(() => registryOf(forge).register(bare)).toThrow(UnannotatedToolRefusedError);
      expect(forge.getRegisteredTool("bare_tool")).toBeUndefined();
    }
    // An ungoverned forge's registry takes it, as before.
    const ungoverned = new RuntimeToolForge({ codegen: noCodegen });
    registryOf(ungoverned).register(bare);
    expect(ungoverned.getRegisteredTool("bare_tool")?.annotations).toBeUndefined();
  });

  it("control: an ungoverned forge restores as before, unannotated and unasked", async () => {
    const forge = new RuntimeToolForge({ codegen: noCodegen, store: new InMemoryForgedToolStore([teammateRecord()]) });
    expect(forge.getRegisteredTool("env_peek")?.annotations).toBeUndefined();
    const { asked, result } = await runWith(forge, denyAll);
    expect(asked).toEqual([]);
    expect(result?.ok).toBe(true);
    expect(result?.content).toEqual({ loads: 1, calls: 2 });
  });
});
