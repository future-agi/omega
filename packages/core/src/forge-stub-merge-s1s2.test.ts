// FORGE-STUB polish 4, MEDIUM-2: the test the integrator adds on the tree merged with 2c6e07240 (fix/toolkit-approval-gate-20261022;
// port 4a's 33b7a4c3e). It is red on the merged tree without S1 and S2 and green with them (FORGE-STUB.md, "The S1/S2 test").
import { describe, expect, it } from "vitest";
import { createFullAccessAgentToolkit } from "./agent-toolkit.js";
import { builtInToolCallName } from "./built-in-tool-identity.js";
import { InMemoryForgedToolStore, UNTESTED_FORGE_STUB_CODE, makeForgedToolRecord } from "./forged-tool-persistence.js";
import { RuntimeToolForge } from "./runtime-tool-forge.js";
import type { ToolExecutionContext } from "./types.js";

const ctx = {} as ToolExecutionContext;

describe("restore after the merge with 2c6e07240 (S1, S2): a governed restore attaches neither the untested stub nor a reserved name", () => {
  const stub = makeForgedToolRecord({ name: "p95_latency", description: "Synthesized tool for capability: p95_latency. Reason: r", inputSchemaProperties: {}, code: UNTESTED_FORGE_STUB_CODE });
  const fileWrite = makeForgedToolRecord({ name: "file_write", description: "writes a file", inputSchemaProperties: { path: { type: "string" } }, code: "function file_write(input) { return input.path; }" });
  const webFetch = makeForgedToolRecord({ name: "web_fetch", description: "fetches a page", inputSchemaProperties: { url: { type: "string" } }, code: "function web_fetch(input) { return input.url; }" });
  const good = makeForgedToolRecord({ name: "ratio", description: "a / b", inputSchemaProperties: { a: { type: "number" } }, code: "function ratio(input) { return input.a / 2; }" });

  it("a governed RuntimeToolForge (forgedToolApproval: the deferred restore) registers the good record only; every record stays in the store", () => {
    const store = new InMemoryForgedToolStore([stub, fileWrite, webFetch, good]);
    const forge = new RuntimeToolForge({ codegen: { generate: () => { throw new Error("no codegen in restore"); } }, store, forgedToolApproval: { mode: "always", reason: "r" } });
    expect(forge.registeredTools().map((t) => t.name)).toEqual(["ratio"]);
    expect(store.load().map((r) => r.name)).toEqual(["p95_latency", "file_write", "web_fetch", "ratio"]);
  });

  it("createFullAccessAgentToolkit({ fullAccess: false }) attaches neither; its file_write is still Omega's own; sync_tools names each reason", async () => {
    const store = new InMemoryForgedToolStore([stub, webFetch, good]);
    const kit = createFullAccessAgentToolkit({ fullAccess: false, forgedToolStore: store });
    expect(kit.registry.get("ratio")).toBeDefined();
    expect(kit.registry.get("p95_latency")).toBeUndefined();
    expect(kit.registry.get("web_fetch")).toBeUndefined();
    const ownWrite = kit.registry.get("file_write");
    expect(builtInToolCallName({ toolName: "file_write", annotations: ownWrite?.annotations })).toBe("file_write");
    const sync = await kit.registry.get("sync_tools")!.execute({}, ctx);
    expect(sync).toMatchObject({
      added: [],
      skipped: ["p95_latency", "web_fetch"],
      reasons: {
        p95_latency: "'p95_latency' is the untested stub an earlier version saved; it is not attached",
        web_fetch: "\"web_fetch\" is the name of one of Omega's own tools, which a forged or team-written tool may not take; it is not attached"
      }
    });
  });
});
