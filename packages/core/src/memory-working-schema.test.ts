import { expect, it } from "vitest";
import { omegaAgentSpecSchema, validateAgentSpec } from "./schema.js";

const check = (workingMemory: unknown) => validateAgentSpec({
  id: "loom", name: "Loom", model: "fixture", instructions: "Reply.", tools: [],
  memory: { enabled: true, scopes: ["session"], workingMemory },
});

it("publishes a scoped working-memory policy and rejects ambiguous documents", () => {
  expect(omegaAgentSpecSchema.$defs.MemoryPolicy.properties).toHaveProperty("workingMemory");
  for (const valid of [false, { scope: "session" }, { scope: "user", template: "" }, { scope: "user", schema: { type: "object" } }]) expect(check(valid).ok).toBe(true);
  for (const invalid of [true, null, {}, { scope: "workspace" }, { scope: "user", template: 4 }, { scope: "user", schema: [] }, { scope: "user", schema: {}, template: "" }]) {
    expect(check(invalid).issues.some(issue => issue.path.startsWith("$.memory.workingMemory"))).toBe(true);
  }
});
