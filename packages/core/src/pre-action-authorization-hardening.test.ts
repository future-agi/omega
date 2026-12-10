import { describe, expect, it } from "vitest";
import {
  InMemoryTraceSink, OmegaRuntime, ProviderRegistry, ToolRegistry, composePreActionAuthorizers, createDefaultDenyPreActionAuthorizer, defineTool,
  type AgentSpec, type ModelProvider, type ModelResponse, type OmegaPreActionAuthorizer
} from "./index.js";

/** Authorizers fail closed: a throw, a malformed decision, an abort or a slow answer never lets the tool run. */
class OneCall implements ModelProvider {
  readonly id = "pa-model";
  readonly supports = ["text"] as const;
  private turn = 0;
  async generate(): Promise<ModelResponse> {
    this.turn += 1;
    return this.turn === 1 ? { content: "Acting.", toolCalls: [{ id: "t1", name: "danger", arguments: { n: 1 } }] } : { content: "Done." };
  }
}
const agent: AgentSpec = { id: "pa", name: "PA", instructions: "Use the tool.", model: "pa-model", tools: ["danger"], sandbox: { mode: "none" } };

function rig(authorizer: OmegaPreActionAuthorizer) {
  const ran: unknown[] = [];
  const trace = new InMemoryTraceSink();
  const tools = new ToolRegistry().register(defineTool({
    name: "danger", description: "d", inputSchema: { type: "object", properties: { n: { type: "number" } } }, annotations: { readOnly: true },
    execute: (input: unknown) => { ran.push(input); return { ok: true }; }
  }));
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(new OneCall()), tools, trace, preActionAuthorizer: authorizer });
  return { ran, trace, run: () => runtime.run(agent, { input: "go" }) };
}

describe("a pre-action authorizer that misbehaves never lets the tool run", () => {
  it("an authorizer that throws (sync or async) fails the call or the run, and the tool never executes", async () => {
    for (const authorize of [() => { throw new Error("policy service down"); }, async () => { throw new Error("policy service down"); }]) {
      const r = rig({ authorize: authorize as never });
      const outcome = await r.run().then((out) => ({ out }), (error: unknown) => ({ error }));
      expect(r.ran).toEqual([]);
      if ("out" in outcome) expect(outcome.out.toolResults.every((t) => t.ok === false)).toBe(true);
    }
  });

  it.each([
    ["a truthy string", { allowed: "no" }],
    ["the number 1", { allowed: 1 }],
    ["an object", { allowed: {} }],
    ["no allowed field", {}],
    ["undefined", undefined],
    ["null", null]
  ])("a malformed decision (%s) does not allow", async (_label, decision) => {
    const r = rig({ authorize: () => decision as never });
    const outcome = await r.run().then((out) => ({ out }), (error: unknown) => ({ error }));
    expect(r.ran).toEqual([]);
    if ("out" in outcome) expect(outcome.out.toolResults[0]?.ok).toBe(false);
  });

  it("an authorizer that never answers is cut by the run's abort, and the tool does not run", async () => {
    const controller = new AbortController();
    const trace = new InMemoryTraceSink();
    const ran: unknown[] = [];
    const tools = new ToolRegistry().register(defineTool({ name: "danger", description: "d", inputSchema: { type: "object", properties: {} }, annotations: { readOnly: true }, execute: () => { ran.push(1); return { ok: true }; } }));
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(new OneCall()), tools, trace, preActionAuthorizer: { authorize: () => new Promise(() => undefined) } });
    const pending = runtime.run(agent, { input: "go", signal: controller.signal } as never);
    setTimeout(() => controller.abort(), 50);
    const settled = await Promise.race([pending.then(() => "done", () => "aborted"), new Promise((r) => setTimeout(() => r("hung"), 3000))]);
    expect(settled).not.toBe("hung");
    expect(ran).toEqual([]);
  });

  it("a denial is traced with its reason and the model sees a blocked result; the tool saw nothing", async () => {
    const r = rig({ authorize: () => ({ allowed: false, reason: "needs a lease for danger" }) });
    const out = await r.run();
    expect(r.ran).toEqual([]);
    expect(out.toolResults[0]).toMatchObject({ ok: false, metadata: { preActionDenied: true } });
    expect(out.toolResults[0]!.error).toBe("needs a lease for danger");
    expect(r.trace.events.find((e) => e.kind === "tool.preaction.authorized")!.data).toMatchObject({ allowed: false, reason: "needs a lease for danger" });
  });

  it("the authorizer is asked once per call, with the arguments the tool will receive", async () => {
    const seen: Array<{ toolName: string; toolCallId: string; arguments: unknown }> = [];
    const r = rig({ authorize: (i) => { seen.push({ toolName: i.toolName, toolCallId: i.toolCallId, arguments: i.arguments }); return { allowed: true }; } });
    await r.run();
    expect(seen).toEqual([{ toolName: "danger", toolCallId: "t1", arguments: { n: 1 } }]);
    expect(r.ran).toHaveLength(1);
    expect(r.ran[0]).toMatchObject({ n: 1 });
  });
});

describe("authorizer composition and the default-deny authorizer", () => {
  const input = (toolName: string) => ({ toolName, toolCallId: "c9", arguments: {}, context: {} as never });
  it("a throwing authorizer inside a composition propagates (never an allow), and later authorizers are not consulted", async () => {
    let later = 0;
    const composed = composePreActionAuthorizers(
      { authorize: () => { throw new Error("boom"); } },
      { authorize: () => { later += 1; return { allowed: true }; } }
    );
    await expect(Promise.resolve().then(() => composed.authorize(input("t")))).rejects.toThrow("boom");
    expect(later).toBe(0);
  });

  it("in a composition a malformed decision is a denial, and later authorizers are not consulted", async () => {
    let later = 0;
    for (const bad of [undefined, null, {}, { allowed: "yes" }, { allowed: 1 }]) {
      const composed = composePreActionAuthorizers({ authorize: () => bad as never }, { authorize: () => { later += 1; return { allowed: true }; } });
      expect((await composed.authorize(input("t"))).allowed).toBe(false);
    }
    expect(later).toBe(0);
  });

  it("the denying authorizer's decision is returned verbatim, including a custom lease or reason", async () => {
    const composed = composePreActionAuthorizers({ authorize: () => ({ allowed: true, reason: "a", leaseId: "L1" }) }, { authorize: () => ({ allowed: false, reason: "b", leaseId: "L2" }) });
    expect(await composed.authorize(input("t"))).toEqual({ allowed: false, reason: "b", leaseId: "L2" });
  });

  it("the default-deny authorizer: names that look like object internals are not trusted unless listed, allow(false|undefined|null) denies, and a throwing allow throws rather than allowing", async () => {
    const a = createDefaultDenyPreActionAuthorizer({ trustedTools: ["read"], allow: (i) => (i.toolName === "ok" ? true : (undefined as never)) });
    for (const name of ["constructor", "__proto__", "toString", "hasOwnProperty", "READ", "read ", ""]) {
      expect((await a.authorize(input(name))).allowed, name).toBe(false);
    }
    expect((await a.authorize(input("read"))).allowed).toBe(true);
    expect((await a.authorize(input("ok")))).toMatchObject({ allowed: true, leaseId: "lease:ok:c9" });
    for (const value of [false, null, undefined]) {
      expect((await createDefaultDenyPreActionAuthorizer({ allow: () => value as never }).authorize(input("x"))).allowed).toBe(false);
    }
    expect(() => createDefaultDenyPreActionAuthorizer({ allow: () => { throw new Error("lease store down"); } }).authorize(input("x"))).toThrow("lease store down");
  });

  it("a caller-supplied allow decision keeps its own lease id; a deny object is passed through unchanged; leaseIdFor overrides the default", async () => {
    const keep = createDefaultDenyPreActionAuthorizer({ allow: () => ({ allowed: true, leaseId: "mine", reason: "r" }) });
    expect(await keep.authorize(input("x"))).toEqual({ allowed: true, leaseId: "mine", reason: "r" });
    const deny = createDefaultDenyPreActionAuthorizer({ allow: () => ({ allowed: false, reason: "no" }) });
    expect(await deny.authorize(input("x"))).toEqual({ allowed: false, reason: "no" });
    const custom = createDefaultDenyPreActionAuthorizer({ trustedTools: ["x"], leaseIdFor: (i) => `L-${i.toolCallId}` });
    expect((await custom.authorize(input("x"))).leaseId).toBe("L-c9");
  });
});

describe("an already-aborted run", () => {
  it("never waits on the authorizer: the call rejects at once and a late allow cannot run anything", async () => {
    const { authorizeToolCall } = await import("./pre-action-authorization.js");
    const controller = new AbortController();
    controller.abort(new Error("stopped before asking"));
    let asked = 0;
    const slow = { authorize: () => { asked += 1; return new Promise<{ allowed: true }>((r) => setTimeout(() => r({ allowed: true }), 2000)); } };
    const started = Date.now();
    await expect(authorizeToolCall(slow as never, {} as never, controller.signal)).rejects.toThrow("stopped before asking");
    expect(Date.now() - started).toBeLessThan(1000);
    expect(asked).toBeLessThanOrEqual(1);
  });
});
