import { expect, it } from "vitest";
import { validateAgentSpec } from "./schema.js";

const spec = (memory: Record<string, unknown>) => validateAgentSpec({
  id: "loom", name: "Loom", model: "fixture", instructions: "Reply.", tools: [], memory,
});
const scopeWarnings = (memory: Record<string, unknown>) =>
  (spec(memory).warnings ?? []).filter((warning) => warning.path === "$.memory.workingMemory");

it("warns, without failing validation, when an explicit working-memory scope is missing from memory.scopes", () => {
  const missing = spec({ enabled: true, scopes: ["agent"], workingMemory: { scope: "user" } });
  expect(missing.ok).toBe(true);
  expect(missing.issues).toEqual([]);
  expect(scopeWarnings({ enabled: true, scopes: ["agent"], workingMemory: { scope: "user" } })).toEqual([
    { path: "$.memory.workingMemory", message: "scope \"user\" is not in memory.scopes, so working memory is off for this agent." },
  ]);
  expect(scopeWarnings({ enabled: true, scopes: ["session"], workingMemory: { scope: "user", template: "" } })).toHaveLength(1);
});

it("adds no warning for a declared scope, an opt-out or the implicit default", () => {
  for (const memory of [
    { enabled: true, scopes: ["user"], workingMemory: { scope: "user" } },
    { enabled: true, scopes: ["session"], workingMemory: { scope: "session" } },
    { enabled: true, scopes: ["agent"], workingMemory: false },
    { enabled: true, scopes: ["agent"] },
    { enabled: false, scopes: [] },
  ]) {
    expect(spec(memory).ok).toBe(true);
    expect(scopeWarnings(memory)).toEqual([]);
  }
});
