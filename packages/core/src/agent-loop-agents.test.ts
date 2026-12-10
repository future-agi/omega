import { describe, expect, it } from "vitest";
import { createOmega, runAgent, tool } from "./framework.js";
import { InMemoryMemoryStore } from "@omega/memory";
import { OmegaFinalResponseRequiredError, OmegaRuntime } from "./runtime.js";
import { ToolRegistry } from "./tools.js";
import { ProviderRegistry } from "./models.js";
import { AGENT_SPEC_MISSING_TOOLS_WARNING, assertAgentSpec, parseAgentSpec, validateAgentSpec } from "./schema.js";
import { scriptedModel } from "./testing/scripted-model.js";
import type { AgentSpec } from "./types.js";

const reg = (models: Array<ReturnType<typeof scriptedModel>>) => models.reduce((r, m) => r.register(m), new ProviderRegistry());
const call = (id: string, name: string, args: Record<string, unknown> = {}) => ({ id, name, arguments: args as never });
function counter(name: string) {
  const ran: string[] = [];
  return { ran, def: tool({ name, description: `tool ${name}`, inputSchema: {}, execute: () => { ran.push(name); return { ok: name }; } }) };
}
const spec = (model: string, extra: Partial<AgentSpec> = {}): AgentSpec => ({ id: "a", name: "a", instructions: "x", model, ...extra });
const offered = (model: ReturnType<typeof scriptedModel>, i = 0) => (model.requests[i]!.tools ?? []).map((t) => t.name);

describe("agents: an explicit tools list is a closed allowlist on every entry point", () => {
  it("OmegaRuntime.run with tools: [] offers the model no registered tool and refuses a call to one", async () => {
    const a = counter("alpha");
    const b = counter("beta");
    const model = scriptedModel({ turns: [{ toolCalls: [call("c1", "alpha")] }, "done"] });
    const runtime = new OmegaRuntime({ providers: reg([model]), tools: new ToolRegistry().register(a.def).register(b.def), memory: new InMemoryMemoryStore() });
    const out = await runtime.run(spec(model.id, { tools: [] }), { input: "go" });
    expect(offered(model)).toEqual([]);
    expect(a.ran).toEqual([]);
    expect(out.toolResults[0]!.ok).toBe(false);
    expect(out.content).toBe("done");
  });

  it("an absent tools key offers every registered tool; a named list offers exactly those, in the given order", async () => {
    const a = counter("alpha");
    const b = counter("beta");
    const registry = () => new ToolRegistry().register(a.def).register(b.def);
    const all = scriptedModel({ id: "all", turns: ["ok"] });
    await new OmegaRuntime({ providers: reg([all]), tools: registry() }).run(spec("all"), { input: "go" });
    expect(offered(all).sort()).toEqual(["alpha", "beta"]);
    const some = scriptedModel({ id: "some", turns: ["ok"] });
    await new OmegaRuntime({ providers: reg([some]), tools: registry() }).run(spec("some", { tools: ["beta"] }), { input: "go" });
    expect(offered(some)).toEqual(["beta"]);
  });

  it("an explicit strictToolAllowlist: false lets a direct caller keep the all-tools reading of []", async () => {
    const a = counter("alpha");
    const model = scriptedModel({ turns: ["ok"] });
    await new OmegaRuntime({ providers: reg([model]), tools: new ToolRegistry().register(a.def) }).run(spec(model.id, { tools: [] }), { input: "go" }, { strictToolAllowlist: false });
    expect(offered(model)).toEqual(["alpha"]);
  });

  it("app.run, runAgent and sessions agree: tools: [] means no tools", async () => {
    const a = counter("alpha");
    const m1 = scriptedModel({ id: "m1", turns: ["ok"] });
    const app = createOmega({ providers: [m1], tools: [a.def], agents: [spec("m1", { tools: [] })], defaultAgent: "a" });
    await app.run("go");
    expect(offered(m1)).toEqual([]);
    const m2 = scriptedModel({ id: "m2", turns: ["ok"] });
    await runAgent({ name: "r", instructions: "x", model: "m2", tools: [] }, "go", { providers: [m2], tools: [a.def] });
    expect(offered(m2)).toEqual([]);
    expect(a.ran).toEqual([]);
  });

  it("tools: [] keeps the handoff tool for an agent that lists handoffs", async () => {
    const a = counter("alpha");
    const model = scriptedModel({ turns: ["ok"] });
    const runtime = new OmegaRuntime({ providers: reg([model]), tools: new ToolRegistry().register(a.def) });
    await runtime.run(spec(model.id, { tools: [], handoffs: ["other"] }), { input: "go" });
    expect(offered(model)).toEqual(["omega_handoff"]);
  });

  it("an unknown tool name stops the run before any model call, naming the tool", async () => {
    const model = scriptedModel({ turns: ["never"] });
    const runtime = new OmegaRuntime({ providers: reg([model]), tools: new ToolRegistry().register(counter("alpha").def) });
    await expect(runtime.run(spec(model.id, { tools: ["alpha", "ghost"] }), { input: "go" })).rejects.toThrow(/ghost/);
    expect(model.calls).toBe(0);
  });

  it("ToolRegistry.list: [] and absent mean every tool, a name list is exact and a bad name throws", () => {
    const reg = new ToolRegistry().register(counter("alpha").def).register(counter("beta").def);
    expect(reg.list().map((t) => t.name)).toEqual(["alpha", "beta"]);
    expect(reg.list([]).map((t) => t.name)).toEqual(["alpha", "beta"]);
    expect(reg.list(["beta", "alpha"]).map((t) => t.name)).toEqual(["beta", "alpha"]);
    expect(() => reg.list(["nope"])).toThrow("Unknown tool requested by agent spec: nope");
  });
});

describe("agents: a model that answers in a tool turn and then goes silent", () => {
  it("fails the run (empty_response) after exactly one no-tool retry when the model stays silent, not an endless loop", async () => {
    const a = counter("alpha");
    const model = scriptedModel({ turns: [{ content: "Paris.", toolCalls: [call("c1", "alpha")] }, "", ""] });
    const runtime = new OmegaRuntime({ providers: reg([model]), tools: new ToolRegistry().register(a.def) });
    const error = await runtime.run(spec(model.id), { input: "capital of France?" }).then(() => undefined, (e: unknown) => e);
    expect((error as OmegaFinalResponseRequiredError).reason).toBe("empty_response");
    expect(a.ran).toEqual(["alpha"]);
    expect(model.calls).toBe(3);
  });

  it("the retry after a silent turn ends on a user-role continuation the vendor sees, and its answer is delivered", async () => {
    const a = counter("alpha");
    const model = scriptedModel({ turns: [{ content: "Paris.", toolCalls: [call("c1", "alpha")] }, "", "Paris is the capital."] });
    const runtime = new OmegaRuntime({ providers: reg([model]), tools: new ToolRegistry().register(a.def) });
    const out = await runtime.run(spec(model.id), { input: "capital of France?" });
    expect(out.content).toBe("Paris is the capital.");
    const retry = model.requests[2]!.messages;
    expect(retry.at(-1)).toMatchObject({ role: "user" });
    expect(String(retry.at(-1)!.content)).toContain("previous reply was empty");
    expect(JSON.stringify(model.requests[1]!.messages)).not.toContain("previous reply was empty");
    expect(out.messages.some((m) => String(m.content).includes("previous reply was empty"))).toBe(false);
  });

  it("a silent turn followed by text on the retry succeeds", async () => {
    const model = scriptedModel({ turns: ["", "recovered"] });
    const out = await new OmegaRuntime({ providers: reg([model]) }).run(spec(model.id, { tools: [] }), { input: "go" });
    expect(out.content).toBe("recovered");
    expect(model.calls).toBe(2);
  });
});

describe("agents: loading a spec", () => {
  const valid = { id: "a", name: "A", instructions: "Do it.", model: "openai:gpt-5.4-nano" };
  it("accepts the four required fields and returns the same object", () => {
    expect(parseAgentSpec(valid)).toBe(valid);
    // Valid; the one warning is that a spec with no tools key is offered no tools in a multi-agent run.
    expect(validateAgentSpec(valid)).toEqual({ ok: true, issues: [], warnings: [{ path: "$.tools", message: AGENT_SPEC_MISSING_TOOLS_WARNING }] });
    expect(validateAgentSpec({ ...valid, tools: [] })).toEqual({ ok: true, issues: [] });
  });

  it.each(["id", "name", "instructions", "model"])("a missing %s is an issue at $.%s", (key) => {
    const { [key]: _drop, ...rest } = valid as Record<string, string>;
    const r = validateAgentSpec(rest);
    expect(r.ok).toBe(false);
    expect(r.issues.map((i) => i.path)).toContain(`$.${key}`);
  });

  it("empty or non-string required fields are rejected", () => {
    for (const bad of ["", 7, null, {}, []]) {
      const r = validateAgentSpec({ ...valid, instructions: bad });
      expect(r.ok, JSON.stringify(bad)).toBe(false);
    }
  });

  it("an unknown key is a warning that names it, not an error", () => {
    const r = validateAgentSpec({ ...valid, instrucitons: "typo", extra: 1 });
    expect(r.ok).toBe(true);
    expect(r.warnings?.map((w) => w.path).sort()).toEqual(["$.extra", "$.instrucitons", "$.tools"]);
  });

  it("rejects wrong types for tools, temperature, modalities and handoffs", () => {
    for (const patch of [{ tools: "alpha" }, { tools: [1] }, { temperature: "hot" }, { temperature: Number.NaN }, { modalities: ["smell"] }, { handoffs: [null] }, { toolConcurrency: "2" }]) {
      expect(validateAgentSpec({ ...valid, ...patch }).ok, JSON.stringify(patch)).toBe(false);
    }
  });

  it("rejects non-objects", () => {
    for (const bad of [null, undefined, 1, "spec", [], true]) expect(validateAgentSpec(bad).ok).toBe(false);
  });

  it("assertAgentSpec lists every issue, one path: message line each", () => {
    expect(() => assertAgentSpec({})).toThrow(/^Invalid AgentSpec:\n(\$\.\w+: .+\n?){4}/);
  });

  it("an empty tools list is valid and survives parsing", () => {
    expect(parseAgentSpec({ ...valid, tools: [] }).tools).toEqual([]);
  });

  it("a model id no provider registers stops the run before the first model call", async () => {
    const model = scriptedModel({ turns: ["never"] });
    await expect(new OmegaRuntime({ providers: reg([model]) }).run(spec("not-registered"), { input: "go" })).rejects.toThrow(/not-registered/);
    expect(model.calls).toBe(0);
  });
});

describe("agents: the Anthropic route answers in a tool turn and then ends empty", () => {
  it("the retry after an empty end_turn reaches Claude as a different request ending on a user turn (omega run's default spec offers remember)", async () => {
    const { createProviderFromModel } = await import("./models.js");
    const bodies: unknown[] = [];
    const replies: Array<{ content: Array<{ type: "text"; text: string } | { type: "tool_use"; id: string; name: string; input: object }>; stop_reason: string }> = [
      { content: [{ type: "text", text: "The capital of France is Paris." }, { type: "tool_use", id: "tu1", name: "alpha", input: {} }], stop_reason: "tool_use" },
      { content: [], stop_reason: "end_turn" },
      { content: [{ type: "text", text: "Paris." }], stop_reason: "end_turn" }
    ];
    const sseOf = (r: (typeof replies)[number]): Response => {
      const events: Record<string, unknown>[] = [{ type: "message_start", message: { id: "m", model: "claude", usage: { input_tokens: 1, output_tokens: 0 } } }];
      r.content.forEach((block, index) => {
        if (block.type === "text") {
          events.push({ type: "content_block_start", index, content_block: { type: "text", text: "" } }, { type: "content_block_delta", index, delta: { type: "text_delta", text: block.text } });
        } else {
          events.push({ type: "content_block_start", index, content_block: { type: "tool_use", id: block.id, name: block.name, input: {} } }, { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: "{}" } });
        }
        events.push({ type: "content_block_stop", index });
      });
      events.push({ type: "message_delta", delta: { stop_reason: r.stop_reason }, usage: { output_tokens: 1 } }, { type: "message_stop" });
      return new Response(events.map((e) => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
    };
    const fetchStub = async (_u: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { stream?: boolean };
      bodies.push(body);
      const r = replies[bodies.length - 1]!;
      if (body.stream) return sseOf(r);
      return Response.json({ id: "m", type: "message", role: "assistant", model: "claude", usage: { input_tokens: 1, output_tokens: 1 }, ...r });
    };
    const provider = createProviderFromModel("anthropic:claude-haiku-4-5", { env: { ANTHROPIC_API_KEY: "test" }, fetch: fetchStub as never });
    const a = counter("alpha");
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools: new ToolRegistry().register(a.def) });
    const out = await runtime.run(spec(provider.id), { input: "capital of France?" });
    expect(out.content).toBe("Paris.");
    expect(bodies).toHaveLength(3);
    expect(out.usage.totalTokens ?? 0).toBeGreaterThan(0);
    type Wire = { messages: Array<{ role: string; content: unknown }> };
    const [failed, retried] = [bodies[1] as Wire, bodies[2] as Wire];
    expect(retried.messages).not.toEqual(failed.messages);
    expect(retried.messages.at(-1)!.role).toBe("user");
    expect(JSON.stringify(retried.messages.at(-1)!.content)).toContain("previous reply was empty");
  });
});
