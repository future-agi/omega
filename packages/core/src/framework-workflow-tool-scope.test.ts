import { describe, expect, it } from "vitest";
import {
  agent,
  createOmega,
  defineTeam,
  defineWorkflow,
  echoModel,
  tool,
  toolStep,
  ToolRegistry,
  type ModelProvider,
  type ModelRequest
} from "./index.js";
import { runWithScopedTools } from "./tool-scope.js";

// A tool rebuilt on every call, as a request handler does: same name and schema, a fresh closure.
const freshLookup = (tag: string, calls: string[] = []) =>
  tool({
    name: "lookup",
    description: "Look up a key.",
    inputSchema: { q: "string" },
    execute: async ({ q }: { q: string }) => {
      // Yield, so two runs in flight interleave.
      await new Promise((resolve) => setTimeout(resolve, 5));
      calls.push(`${tag}:${q}`);
      return `${tag} found ${q}`;
    }
  });

const lookupWorkflow = (lookup: ReturnType<typeof freshLookup>, q: string) =>
  defineWorkflow({ id: "wf", name: "wf", steps: [toolStep("find", lookup, { arguments: { q } })] });

describe("workflow and team tools apply to their own run", () => {
  it("a handler that builds its workflow per request runs each request's own tool", async () => {
    const app = createOmega({ providers: [echoModel()] });
    const calls: string[] = [];
    const built: ReturnType<typeof freshLookup>[] = [];
    const handle = (q: string) => {
      const lookup = freshLookup(`req-${q}`, calls);
      built.push(lookup);
      return app.runWorkflow(lookupWorkflow(lookup, q), q);
    };
    expect((await handle("a")).status).toBe("succeeded");
    expect((await handle("b")).status).toBe("succeeded");
    expect(calls).toEqual(["req-a:a", "req-b:b"]);
    // The app keeps the first request's tool (a bare-runner resume with app.runtime finds it); runs use their own.
    expect(app.tools.get("lookup")).toBe(built[0]);
  });

  it("two runs in flight at once each see their own tool", async () => {
    const app = createOmega({ providers: [echoModel()] });
    const calls: string[] = [];
    const outputs = await Promise.all(
      ["one", "two", "three"].map((q) => app.runWorkflow(lookupWorkflow(freshLookup(q, calls), q), q))
    );
    expect(outputs.map((output) => output.status)).toEqual(["succeeded", "succeeded", "succeeded"]);
    expect([...calls].sort()).toEqual(["one:one", "three:three", "two:two"]);
  });

  it("a team built per request runs its agents' own tools each time", async () => {
    const model: ModelProvider = {
      id: "team-scope-model",
      supports: ["text"],
      async generate(request: ModelRequest) {
        if (request.messages.some((message) => message.role === "tool")) return { content: "done" };
        return { content: "", toolCalls: [{ id: "c1", name: "lookup", arguments: { q: "x" } }] };
      }
    };
    const app = createOmega({ providers: [model] });
    const calls: string[] = [];
    const handle = async (tag: string) => {
      const researcher = agent({ id: "researcher", name: "Researcher", instructions: "Look it up.", model: model.id, tools: [freshLookup(tag, calls)], memory: false });
      return app.runWorkflow(defineTeam({ name: "Team", agents: [researcher] }), "x");
    };
    expect((await handle("first")).status).toBe("succeeded");
    expect((await handle("second")).status).toBe("succeeded");
    expect(calls).toEqual(["first:x", "second:x"]);
  });

  it("a workflow tool that clashes with a different tool the app holds still throws; the same tool is fine", async () => {
    const appLookup = freshLookup("app");
    const app = createOmega({ providers: [echoModel()], tools: [appLookup] });
    await expect(app.runWorkflow(lookupWorkflow(freshLookup("workflow"), "x"), "x")).rejects.toThrow("Tool already registered: lookup");
    await expect(app.runWorkflow(lookupWorkflow(appLookup, "x"), "x")).resolves.toMatchObject({ status: "succeeded" });
  });

  it("a workflow run inside another run's tool calls its own tool, even the one the app holds", async () => {
    const app = createOmega({ providers: [echoModel()] });
    const calls: string[] = [];
    const held = freshLookup("held", calls);
    await app.runWorkflow(lookupWorkflow(held, "first"), "first");
    const nested = tool({
      name: "nested",
      description: "Runs an inner workflow.",
      inputSchema: {},
      execute: async () => (await app.runWorkflow(lookupWorkflow(held, "inner"), "inner")).status
    });
    const outer = defineWorkflow({
      id: "outer",
      name: "outer",
      steps: [toolStep("find", freshLookup("outer", calls), { arguments: { q: "outer" } }), toolStep("inner", nested, { arguments: {} })]
    });
    expect((await app.runWorkflow(outer, "x")).status).toBe("succeeded");
    // The inner run brought the app's own tool; the outer run's scoped lookup must not shadow it.
    expect(calls).toEqual(["held:first", "outer:outer", "held:inner"]);
  });

  it("evaluateWorkflow scopes the workflow's tools the same way", async () => {
    const app = createOmega({ providers: [echoModel()] });
    const calls: string[] = [];
    const suite = { id: "s", name: "s", cases: [{ id: "c", input: "x" }] };
    const first = freshLookup("eval-1", calls);
    await app.evaluateWorkflow(lookupWorkflow(first, "x"), suite);
    await app.evaluateWorkflow(lookupWorkflow(freshLookup("eval-2", calls), "x"), suite);
    expect(calls).toEqual(["eval-1:x", "eval-2:x"]);
    expect(app.tools.get("lookup")).toBe(first);
  });
});

describe("a registry inside a tool scope", () => {
  it("get and list see the scoped tools, an inner scope wins, and another registry sees none", async () => {
    const registry = new ToolRegistry();
    const other = new ToolRegistry();
    const base = tool({ name: "base", description: "b", inputSchema: {}, execute: () => "base" });
    registry.register(base);
    const outer = freshLookup("outer");
    const inner = freshLookup("inner");
    await runWithScopedTools(registry, [outer], async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      expect(registry.get("lookup")).toBe(outer);
      expect(registry.list().map((item) => item.name)).toEqual(["base", "lookup"]);
      expect(registry.list(["lookup", "base"])).toEqual([outer, base]);
      expect(other.get("lookup")).toBeUndefined();
      await runWithScopedTools(registry, [inner], async () => {
        expect(registry.get("lookup")).toBe(inner);
        expect(registry.list()).toEqual([base, inner]);
      });
      expect(registry.get("lookup")).toBe(outer);
    });
    expect(registry.get("lookup")).toBeUndefined();
    expect(() => registry.list(["lookup"])).toThrow("Unknown tool requested by agent spec: lookup");
  });
});
