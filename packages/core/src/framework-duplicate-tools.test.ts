import { describe, expect, it } from "vitest";
import { agent, createOmega, createOmegaAppFromBrief, defineWorkflow, echoModel, tool, toolStep } from "./index.js";

const lookupA = tool({ name: "lookup", description: "Look up in A.", inputSchema: { q: "string" }, execute: () => "from A" });
const lookupB = tool({ name: "lookup", description: "Look up in B.", inputSchema: { q: "string" }, execute: () => "from B" });

describe("duplicate tool names", () => {
  it("createOmega throws when two different tools share a name, and accepts the same tool twice", () => {
    expect(() => createOmega({ tools: [lookupA, lookupB] })).toThrow("Tool already registered: lookup");
    expect(() => createOmega({ tools: [lookupA, lookupA] })).not.toThrow();
  });

  it("an agent tool that clashes with an app tool of the same name throws; the same object is fine", () => {
    const model = echoModel();
    expect(() =>
      createOmega({ providers: [model], tools: [lookupA], agents: [agent({ name: "B", instructions: "x", model: model.id, tools: [lookupB] })] })
    ).toThrow("Tool already registered: lookup");
    expect(() =>
      createOmega({ providers: [model], tools: [lookupA], agents: [agent({ name: "A", instructions: "x", model: model.id, tools: [lookupA] })] })
    ).not.toThrow();
  });

  it("re-registering an agent with a rebuilt tool keeps the first tool, as the chat TUI relies on", () => {
    const model = echoModel();
    const app = createOmega({ providers: [model] });
    const spec = { id: "chat", name: "Chat", instructions: "x", model: model.id };
    app.registerAgent({ spec, tools: [lookupA] });
    expect(() => app.registerAgent({ spec, tools: [lookupB] })).not.toThrow();
    expect(app.tools.get("lookup")).toBe(lookupA);
    // Another agent bringing its own tool under a name an agent brought keeps the first one too.
    expect(() => app.registerAgent(agent({ name: "Other", instructions: "x", model: model.id, tools: [lookupB] }))).not.toThrow();
    expect(app.tools.get("lookup")).toBe(lookupA);
  });

  it("one agent carrying two different tools named alike throws", () => {
    const model = echoModel();
    expect(() =>
      createOmega({ providers: [model], agents: [agent({ name: "Both", instructions: "x", model: model.id, tools: [lookupA, lookupB] })] })
    ).toThrow("Tool already registered: lookup");
  });

  it("a second workflow that brings a different tool named alike runs its own tool, not the first one", async () => {
    const ran: string[] = [];
    const recording = (from: string) =>
      tool({ name: "lookup", description: `Look up in ${from}.`, inputSchema: { q: "string" }, execute: () => { ran.push(from); return `from ${from}`; } });
    const app = createOmega({ providers: [echoModel()] });
    const workflow = (lookup: typeof lookupA, id: string) =>
      defineWorkflow({ id, name: id, steps: [toolStep("find", lookup, { arguments: { q: "x" } })] });
    const first = recording("A");
    await app.runWorkflow(workflow(first, "wf-a"), "x");
    await expect(app.runWorkflow(workflow(recording("B"), "wf-b"), "x")).resolves.toMatchObject({ status: "succeeded" });
    await app.runWorkflow(workflow(first, "wf-a2"), "x");
    expect(ran).toEqual(["A", "B", "A"]);
    // Each run calls its own tool; the app keeps the first one, so a bare-runner resume with app.runtime finds a tool.
    expect(app.tools.get("lookup")).toBe(first);
  });

  it("createOmegaAppFromBrief still lets a tool you pass replace the scaffold of that name", () => {
    const brief = createOmegaAppFromBrief("A research assistant that searches the web and cites sources.");
    const scaffoldName = brief.app.tools.list()[0]!.name;
    const real = tool({ name: scaffoldName, description: "The real one.", inputSchema: { q: "string" }, execute: () => "real" });
    const replaced = createOmegaAppFromBrief("A research assistant that searches the web and cites sources.", { tools: [real] });
    expect(replaced.app.tools.get(scaffoldName)).toBe(real);
  });

  it("defineWorkflow rejects two different tools named alike in one graph", () => {
    expect(() =>
      defineWorkflow({ id: "w", name: "w", steps: [toolStep("first", lookupA, { arguments: { q: "x" } }), toolStep("second", lookupB, { arguments: { q: "x" } })] })
    ).toThrow("Tool already registered: lookup");
  });
});
