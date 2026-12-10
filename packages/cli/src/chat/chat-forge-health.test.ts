import { afterEach, expect, it, vi } from "vitest";
import { RuntimeToolForge } from "@omega/core";
import { ChatForgeHealthLedger, createNamedChatImproveTool } from "./chat-forge-health.js";
import { ChatRuntimeToolForge } from "./chat-forge-wiring.js";

afterEach(() => vi.restoreAllMocks());
const noWriter = { generate: async () => { throw new Error("This unit must never call a writer"); } };
function fixture() {
  const health = new ChatForgeHealthLedger();
  for (const name of ["one", "two"]) for (let i = 0; i < 5; i++) health.recordCall(name, "error");
  const forge = new RuntimeToolForge({ codegen: noWriter, health });
  const pass = vi.spyOn(forge, "runHealthPass").mockImplementation(async () => {
    await Promise.resolve();
    return { repaired: health.unhealthy().map((row) => row.name), retired: [], skipped: [], failed: [] };
  });
  const hasStoredTool = vi.fn((name: string) => ["one", "two"].includes(name));
  return { health, pass, hasStoredTool, tool: createNamedChatImproveTool(forge, health, hasStoredTool) };
}

it("parallel explicit repairs keep their own target across await and leave the unscoped inventory intact", async () => {
  const { health, pass, tool } = fixture();
  const [one, two] = await Promise.all([
    tool.execute({ toolName: "one" }, {} as never), tool.execute({ toolName: "two" }, {} as never)
  ]);
  expect(one).toMatchObject({ ok: true, repaired: ["one"] });
  expect(two).toMatchObject({ ok: true, repaired: ["two"] });
  expect(pass).toHaveBeenCalledTimes(2);
  expect(health.unhealthy().map((row) => row.name)).toEqual(["one", "two"]);
  expect(health.selectedTool()).toBeUndefined();
});

it("missing, inherited, accessor and empty target names never reach the health pass", async () => {
  const { pass, tool } = fixture();
  const getter = vi.fn(() => "one");
  for (const input of [{}, { toolName: "" }, Object.create({ toolName: "one" }), Object.defineProperty({}, "toolName", { get: getter })]) {
    expect(await tool.execute(input, {} as never)).toMatchObject({ ok: false });
  }
  expect(getter).not.toHaveBeenCalled();
  expect(pass).not.toHaveBeenCalled();
  expect(tool.inputSchema).toMatchObject({ required: ["toolName"] });
});

it("forge entry cannot run a health pass, and a direct unreceipted repair fails closed", async () => {
  const health = new ChatForgeHealthLedger();
  const forge = new ChatRuntimeToolForge({ codegen: noWriter, selfHeal: true, health, store: { load: () => [], save: () => {} } });
  const pass = vi.spyOn(RuntimeToolForge.prototype, "runHealthPass");
  await forge.forge({ capability: "", reason: "no writer needed", turn: 0 });
  expect(pass).not.toHaveBeenCalled();
  await expect(forge.runHealthPass()).rejects.toThrow("receipt and transcript sink");
  expect(pass).not.toHaveBeenCalled();
});

it("normalizes the target and refuses a name absent from the store before any health pass", async () => {
  const { health, pass, hasStoredTool, tool } = fixture();
  expect(await tool.execute({ toolName: " ONE " }, {} as never)).toMatchObject({ ok: true, repaired: ["one"] });
  expect(hasStoredTool).toHaveBeenLastCalledWith("one");
  expect(pass).toHaveBeenCalledTimes(1);
  const before = health.list();
  expect(await tool.execute({ toolName: "missing notes" }, {} as never)).toEqual({
    ok: false, message: "improve_tool: no stored tool named missing_notes; nothing changed."
  });
  expect(hasStoredTool).toHaveBeenLastCalledWith("missing_notes");
  expect(pass).toHaveBeenCalledTimes(1);
  expect(health.list()).toEqual(before);
  expect(health.selectedTool()).toBeUndefined();
});
