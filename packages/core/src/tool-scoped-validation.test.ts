import { describe, expect, it } from "vitest";
import { ToolRegistry, agent, createOmega, runWithScopedTools, tool, type ToolDefinition } from "./index.js";
import { workflowRunTools } from "./framework-tool-registration.js";

// A tool's `deferLoading` and `annotations.timeoutMs` are checked when the tool is registered. The same check
// applies on the paths that skip registration because the name is already held: a second agent's tool,
// a workflow run's tool, and a tool scoped onto one run.

const lookup = tool({
  name: "records_lookup",
  description: "Look up one record.",
  inputSchema: { id: "string" },
  execute: ({ id }) => ({ id })
});

// A spread copy shares `execute`, so it counts as the same tool as the one already held.
const withBad = (extra: Record<string, unknown>): ToolDefinition => ({ ...lookup, ...extra }) as ToolDefinition;

const badDefer = [
  ["a string", { deferLoading: "true" }],
  ["a number", { deferLoading: 1 }]
] as const;
const badTimeout = [
  ["zero", { annotations: { timeoutMs: 0 } }],
  ["a negative number", { annotations: { timeoutMs: -5 } }],
  ["a string", { annotations: { timeoutMs: "100" } }],
  ["infinity", { annotations: { timeoutMs: Infinity } }]
] as const;
const refused = [
  ...badDefer.map(([label, extra]) => ({ label: `deferLoading as ${label}`, extra, error: /deferLoading must be a boolean/ })),
  ...badTimeout.map(([label, extra]) => ({ label: `annotations.timeoutMs as ${label}`, extra, error: /annotations\.timeoutMs must be a positive number/ }))
];

function appHolding() {
  const first = agent({ id: "first", name: "First", model: "m", instructions: "Answer.", tools: [lookup], memory: false });
  return createOmega({ providers: [], tools: [], agents: [first], defaultAgent: "first", autoTracing: false });
}

describe("a tool whose name is already held is still checked", () => {
  for (const { label, extra, error } of refused) {
    it(`registerAgent throws for ${label}`, () => {
      const app = appHolding();
      const second = agent({ id: "second", name: "Second", model: "m", instructions: "Answer.", tools: [withBad(extra)], memory: false });
      expect(() => app.registerAgent(second)).toThrow(error);
      expect(() => app.registerAgent(second)).toThrow(label.startsWith("deferLoading") ? TypeError : Error);
    });

    it(`a workflow run's tools throw for ${label}`, () => {
      const registry = new ToolRegistry().register(lookup);
      expect(() => workflowRunTools(registry, [withBad(extra)], new Set())).toThrow(error);
    });

    it(`runWithScopedTools throws for ${label}`, () => {
      const registry = new ToolRegistry().register(lookup);
      let ran = false;
      expect(() => runWithScopedTools(registry, [withBad(extra)], () => { ran = true; })).toThrow(error);
      expect(ran).toBe(false);
    });

    it(`a fresh registration throws the same for ${label}`, () => {
      expect(() => new ToolRegistry().register(withBad(extra))).toThrow(error);
    });
  }

  it("a refused agent is not registered", () => {
    const app = appHolding();
    const second = agent({ id: "second", name: "Second", model: "m", instructions: "Answer.", tools: [withBad({ deferLoading: "true" })], memory: false });
    expect(() => app.registerAgent(second)).toThrow(TypeError);
    expect(() => app.getAgent("second")).toThrow(/Unknown agent/);
  });
});

describe("valid tools still register", () => {
  it("an agent bringing the identical held tool registers (control)", () => {
    const app = appHolding();
    const second = agent({ id: "second", name: "Second", model: "m", instructions: "Answer.", tools: [lookup], memory: false });
    expect(() => app.registerAgent(second)).not.toThrow();
  });

  it("a copy with valid deferLoading and timeoutMs registers on all three paths (control)", () => {
    const copy = withBad({ deferLoading: true, annotations: { timeoutMs: 500 } });
    const app = appHolding();
    expect(() => app.registerAgent(agent({ id: "second", name: "Second", model: "m", instructions: "Answer.", tools: [copy], memory: false }))).not.toThrow();
    const registry = new ToolRegistry().register(lookup);
    expect(workflowRunTools(registry, [copy], new Set())).toHaveLength(1);
    expect(runWithScopedTools(registry, [copy], () => "ran")).toBe("ran");
  });

  it("the held registry keeps its first tool (control)", () => {
    const registry = new ToolRegistry().register(lookup);
    workflowRunTools(registry, [withBad({ deferLoading: true })], new Set());
    expect(registry.get("records_lookup")).toBe(lookup);
  });
});

describe("Object.prototype", () => {
  it("a deferLoading held only on Object.prototype does not make a held-name tool throw (control)", () => {
    const proto = Object.prototype as unknown as Record<string, unknown>;
    proto.deferLoading = "true";
    try {
      const registry = new ToolRegistry().register(lookup);
      expect(() => workflowRunTools(registry, [{ ...lookup }], new Set())).not.toThrow();
      expect(() => runWithScopedTools(registry, [{ ...lookup }], () => 1)).not.toThrow();
      const app = appHolding();
      expect(() => app.registerAgent(agent({ id: "second", name: "Second", model: "m", instructions: "Answer.", tools: [{ ...lookup }], memory: false }))).not.toThrow();
    } finally {
      delete proto.deferLoading;
    }
  });
});
