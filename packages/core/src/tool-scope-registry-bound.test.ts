// A tool a registered agent brought is offered from a scope over the app's registry only while that registry
// itself holds a tool under its name. Deterministic: in-process registries and tools; no network.
import { describe, expect, it } from "vitest";
import { markRegistryBoundTools, runWithScopedTools } from "./tool-scope.js";
import { defineTool, ToolRegistry } from "./tools.js";

const named = (name: string, label: string) => defineTool({
  name, description: `${name} ${label}`, inputSchema: { type: "object" }, execute: async () => label
});

describe("registry-bound scoped tools", () => {
  it("a marked tool is not offered from a scope while the registry lacks its name", () => {
    const reg = new ToolRegistry();
    const x = named("x", "agent");
    markRegistryBoundTools(reg, new Map([["a", [x]]]));
    runWithScopedTools(reg, [x], () => {
      expect(reg.get("x")).toBeUndefined();
      expect(reg.list().map(({ name }) => name)).not.toContain("x");
    });
  });

  it("a marked tool wins inside its scope while the registry holds a different tool of that name", () => {
    const reg = new ToolRegistry();
    const x = named("x", "agent");
    const xOther = named("x", "other");
    markRegistryBoundTools(reg, new Map([["a", [x]]]));
    reg.register(xOther);
    runWithScopedTools(reg, [x], () => {
      expect(reg.get("x")).toBe(x);
      expect(reg.list().filter(({ name }) => name === "x")).toEqual([x]);
    });
  });

  it("another registry scoping the same tool is not affected by the mark", () => {
    const reg = new ToolRegistry();
    const reg2 = new ToolRegistry();
    const x = named("x", "agent");
    markRegistryBoundTools(reg, new Map([["a", [x]]]));
    runWithScopedTools(reg2, [x], () => {
      expect(reg2.get("x")).toBe(x);
      expect(reg2.list()).toEqual([x]);
    });
  });

  it("a skipped marked tool falls through to an outer frame's tool of that name", () => {
    const reg = new ToolRegistry();
    const x = named("x", "agent");
    const y = named("x", "outer");
    markRegistryBoundTools(reg, new Map([["a", [x]]]));
    runWithScopedTools(reg, [y], () => runWithScopedTools(reg, [x], () => {
      expect(reg.get("x")).toBe(y);
      expect(reg.list()).toEqual([y]);
    }));
  });

  it("returns the same map object it was given", () => {
    const reg = new ToolRegistry();
    const byOwner = new Map([["a", [named("x", "agent")]]]);
    expect(markRegistryBoundTools(reg, byOwner)).toBe(byOwner);
  });
});
