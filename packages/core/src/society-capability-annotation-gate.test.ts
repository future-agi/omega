import { describe, expect, it } from "vitest";
import { attachedToolAnnotations } from "./attached-tool-annotations.js";
import { societyCapabilityDigest, societyCapabilityTool } from "./society-capability-code.js";

// The approval executor and sandbox are exercised by society-capability-plane-sharing.test.ts.
// This regression checks the common policy at the real callable-tool boundary, not a source spelling.
describe("society capability attachment uses the common forged-code gate", () => {
  it("preserves every common annotation and the society provenance without running code", () => {
    const capability = {
      toolName: "count_rows", description: "Count rows", inputSchema: {},
      code: "function run(input) { return input.rows; }",
      tests: [{ input: { rows: 2 }, expected: 2 }],
    };
    const digest = societyCapabilityDigest(capability);
    let calls = 0;
    const tool = societyCapabilityTool({ ...capability, digest, authorAgentId: "ana", societyLibraryKey: "ana/rows:society:1" }, {
      async run() { calls += 1; return 2; },
    });
    const common = attachedToolAnnotations({ kind: "forged", name: capability.toolName, code: capability.code,
      approval: { mode: "always", reason: `Runs ana's shared tool count_rows (${digest}).` } });
    expect(tool.annotations).toEqual({ ...common, metadata: { ...common.metadata,
      societyCapability: { authorAgentId: "ana", digest, societyLibraryKey: "ana/rows:society:1" } } });
    expect(tool.annotations).toMatchObject({ risk: "high", readOnly: false, destructive: true, openWorld: true,
      approval: { mode: "always" }, metadata: { forged: true, codeSha256: expect.stringMatching(/^[0-9a-f]{64}$/u) } });
    expect(calls).toBe(0);
  });
});
