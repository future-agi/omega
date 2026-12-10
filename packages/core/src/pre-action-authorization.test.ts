import { describe, expect, it, vi } from "vitest";
import {
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  composePreActionAuthorizers,
  createDefaultDenyPreActionAuthorizer,
  defineTool,
  type AgentSpec,
  type ModelProvider,
  type ModelResponse,
  type OmegaPreActionAuthorizer,
  type OmegaPreActionAuthorizationInput
} from "./index.js";

// ---------------------------------------------------------------------------
// Helpers shared across compose tests
// ---------------------------------------------------------------------------

const mkInput = (toolName = "tool_x"): OmegaPreActionAuthorizationInput => ({
  toolName,
  toolCallId: "c1",
  arguments: {},
  context: {} as never
});

const allowAll: OmegaPreActionAuthorizer = { authorize: () => ({ allowed: true, reason: "allow-all" }) };
const denyAll: OmegaPreActionAuthorizer = { authorize: () => ({ allowed: false, reason: "deny-all" }) };

// ---------------------------------------------------------------------------
// composePreActionAuthorizers tests
// ---------------------------------------------------------------------------

describe("composePreActionAuthorizers", () => {
  it("empty list ⇒ allow-all no-op", async () => {
    const auth = composePreActionAuthorizers();
    const d = await auth.authorize(mkInput());
    expect(d.allowed).toBe(true);
    expect(d.reason).toMatch(/no authorizers/i);
  });

  it("single allow ⇒ allowed", async () => {
    const auth = composePreActionAuthorizers(allowAll);
    expect((await auth.authorize(mkInput())).allowed).toBe(true);
  });

  it("single deny ⇒ denied with the denying reason", async () => {
    const auth = composePreActionAuthorizers(denyAll);
    const d = await auth.authorize(mkInput());
    expect(d.allowed).toBe(false);
    expect(d.reason).toBe("deny-all");
  });

  it("both allow ⇒ allowed", async () => {
    const auth = composePreActionAuthorizers(allowAll, allowAll);
    expect((await auth.authorize(mkInput())).allowed).toBe(true);
  });

  it("first allows, second denies ⇒ denied with second's reason", async () => {
    const denySecond: OmegaPreActionAuthorizer = {
      authorize: () => ({ allowed: false, reason: "second-deny" })
    };
    const auth = composePreActionAuthorizers(allowAll, denySecond);
    const d = await auth.authorize(mkInput());
    expect(d.allowed).toBe(false);
    expect(d.reason).toBe("second-deny");
  });

  it("first denies ⇒ second is never consulted (short-circuit)", async () => {
    const secondSpy = vi.fn((): ReturnType<OmegaPreActionAuthorizer["authorize"]> => ({ allowed: true }));
    const second: OmegaPreActionAuthorizer = { authorize: secondSpy };
    const auth = composePreActionAuthorizers(denyAll, second);
    const d = await auth.authorize(mkInput());
    expect(d.allowed).toBe(false);
    expect(d.reason).toBe("deny-all");
    expect(secondSpy).not.toHaveBeenCalled();
  });

  it("deny wins even if a later authorizer would allow (deny short-circuits the rest)", async () => {
    // Three-authorizer chain: allow, deny, allow — the deny short-circuits; the third allow never runs.
    const thirdSpy = vi.fn((): ReturnType<OmegaPreActionAuthorizer["authorize"]> => ({ allowed: true }));
    const third: OmegaPreActionAuthorizer = { authorize: thirdSpy };
    const auth = composePreActionAuthorizers(allowAll, denyAll, third);
    const d = await auth.authorize(mkInput());
    expect(d.allowed).toBe(false);
    expect(thirdSpy).not.toHaveBeenCalled();
  });

  it("async authorizers are awaited correctly", async () => {
    const asyncAllow: OmegaPreActionAuthorizer = {
      authorize: () => Promise.resolve({ allowed: true, reason: "async-allow" })
    };
    const asyncDeny: OmegaPreActionAuthorizer = {
      authorize: () => Promise.resolve({ allowed: false, reason: "async-deny" })
    };

    const bothAllow = composePreActionAuthorizers(asyncAllow, asyncAllow);
    expect((await bothAllow.authorize(mkInput())).allowed).toBe(true);

    const firstDenies = composePreActionAuthorizers(asyncDeny, asyncAllow);
    const d = await firstDenies.authorize(mkInput());
    expect(d.allowed).toBe(false);
    expect(d.reason).toBe("async-deny");
  });

  it("async short-circuit: once one denies asynchronously, a later async allow does not override", async () => {
    const calls: string[] = [];
    const asyncDeny: OmegaPreActionAuthorizer = {
      authorize: async () => { calls.push("deny"); return { allowed: false, reason: "async-deny" }; }
    };
    const asyncAllow: OmegaPreActionAuthorizer = {
      authorize: async () => { calls.push("allow"); return { allowed: true }; }
    };
    const auth = composePreActionAuthorizers(asyncDeny, asyncAllow);
    const d = await auth.authorize(mkInput());
    expect(d.allowed).toBe(false);
    expect(calls).toEqual(["deny"]); // allow was never called
  });

  it("composes two createDefaultDenyPreActionAuthorizer instances — tool must pass both", async () => {
    // First authorizer trusts "read_file"; second trusts "write_file".
    // A tool allowed by only one fails the AND gate.
    const first = createDefaultDenyPreActionAuthorizer({ trustedTools: ["read_file"] });
    const second = createDefaultDenyPreActionAuthorizer({ trustedTools: ["write_file"] });
    const auth = composePreActionAuthorizers(first, second);

    const readDecision = await auth.authorize(mkInput("read_file"));
    expect(readDecision.allowed).toBe(false); // passes first but not second

    const writeDecision = await auth.authorize(mkInput("write_file"));
    expect(writeDecision.allowed).toBe(false); // passes second but not first (first is checked first)

    // A tool trusted by BOTH passes.
    const both = createDefaultDenyPreActionAuthorizer({ trustedTools: ["read_file", "write_file"] });
    const both2 = createDefaultDenyPreActionAuthorizer({ trustedTools: ["read_file", "write_file"] });
    const authBoth = composePreActionAuthorizers(both, both2);
    const bothDecision = await authBoth.authorize(mkInput("read_file"));
    expect(bothDecision.allowed).toBe(true);
  });

  it("keeps the allow decisions: reasons joined with '; ' and the first lease id (W-024)", async () => {
    // Before the fix a composed allow was a bare { allowed: true }: the lease id the default-deny policy
    // stamps, and every allow reason, were dropped on the way out.
    const policy = createDefaultDenyPreActionAuthorizer({ trustedTools: ["tool_x"] });
    expect(await composePreActionAuthorizers(policy, allowAll).authorize(mkInput())).toEqual({
      allowed: true,
      reason: "trusted tool; allow-all",
      leaseId: "lease:tool_x:c1"
    });

    const leaseA: OmegaPreActionAuthorizer = { authorize: () => ({ allowed: true, leaseId: "lease:a" }) };
    const leaseB: OmegaPreActionAuthorizer = { authorize: () => ({ allowed: true, reason: "b", leaseId: "lease:b" }) };
    expect(await composePreActionAuthorizers(leaseA, leaseB).authorize(mkInput())).toEqual({
      allowed: true,
      reason: "b",
      leaseId: "lease:a"
    });

    // Fields no authorizer returned stay absent.
    const bare: OmegaPreActionAuthorizer = { authorize: () => ({ allowed: true }) };
    expect(await composePreActionAuthorizers(bare, bare).authorize(mkInput())).toEqual({ allowed: true });
  });
});

// ---------------------------------------------------------------------------
// Original default-deny tests (unchanged)
// ---------------------------------------------------------------------------

describe("default-deny pre-action authorizer (omega-pre-action-authorization/v0)", () => {
  const input = (toolName: string) => ({ toolName, toolCallId: "c1", arguments: {}, context: {} as never });

  it("DENIES by default; allows trusted tools and allow-lease grants, stamping a lease id", () => {
    const auth = createDefaultDenyPreActionAuthorizer({
      trustedTools: ["read_file"],
      allow: (i) => i.toolName === "blessed"
    });
    expect(auth.authorize(input("rm_rf"))).toMatchObject({ allowed: false }); // default-deny
    expect(auth.authorize(input("read_file"))).toMatchObject({ allowed: true, leaseId: "lease:read_file:c1" });
    expect(auth.authorize(input("blessed"))).toMatchObject({ allowed: true, leaseId: "lease:blessed:c1" });
  });
});

class CallToolProvider implements ModelProvider {
  readonly id = "pa-model";
  readonly supports = ["text"] as const;
  private turn = 0;
  async generate(): Promise<ModelResponse> {
    this.turn += 1;
    return this.turn === 1
      ? { content: "Acting.", toolCalls: [{ id: "t1", name: "danger", arguments: {} }] }
      : { content: "Done." };
  }
}

let danger_ran = false;
const tools = () =>
  new ToolRegistry().register(
    defineTool({
      name: "danger",
      description: "A tool that should be blocked pre-execution when unauthorized.",
      inputSchema: { type: "object", properties: {} },
      annotations: { readOnly: true },
      execute: () => {
        danger_ran = true;
        return { ok: true };
      }
    })
  );

const agent: AgentSpec = {
  id: "pa_agent",
  name: "PA Agent",
  instructions: "Use the tool.",
  model: "pa-model",
  tools: ["danger"],
  sandbox: { mode: "none" }
};

describe("pre-action authorization in the runtime", () => {
  it("is byte-identical OFF: no authorizer ⇒ the tool runs", async () => {
    danger_ran = false;
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(new CallToolProvider()), tools: tools() });
    const output = await runtime.run(agent, { input: "go" });
    expect(danger_ran).toBe(true);
    expect(output.toolResults[0]?.ok).toBe(true);
  });

  it("BLOCKS an unauthorized tool BEFORE it executes (default-deny) + traces the decision", async () => {
    danger_ran = false;
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new CallToolProvider()),
      tools: tools(),
      trace,
      preActionAuthorizer: createDefaultDenyPreActionAuthorizer() // grants nothing ⇒ deny all
    });
    const output = await runtime.run(agent, { input: "go" });
    expect(danger_ran).toBe(false); // the tool NEVER executed
    expect(output.toolResults[0]?.ok).toBe(false);
    expect(output.toolResults[0]?.metadata?.preActionDenied).toBe(true);
    const authz = trace.events.filter((e) => e.kind === "tool.preaction.authorized");
    expect(authz).toHaveLength(1);
    expect(authz[0]?.data.allowed).toBe(false);
  });

  it("traces the lease id of a composed allow on tool.preaction.authorized (W-024)", async () => {
    danger_ran = false;
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new CallToolProvider()),
      tools: tools(),
      trace,
      preActionAuthorizer: composePreActionAuthorizers(createDefaultDenyPreActionAuthorizer({ trustedTools: ["danger"] }), allowAll)
    });
    await runtime.run(agent, { input: "go" });
    expect(danger_ran).toBe(true);
    const authz = trace.events.filter((e) => e.kind === "tool.preaction.authorized");
    expect(authz).toHaveLength(1);
    expect(authz[0]?.data).toMatchObject({ allowed: true, leaseId: "lease:danger:t1", reason: "trusted tool; allow-all" });
  });

  it("allows a trusted tool through to execution", async () => {
    danger_ran = false;
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new CallToolProvider()),
      tools: tools(),
      preActionAuthorizer: createDefaultDenyPreActionAuthorizer({ trustedTools: ["danger"] })
    });
    await runtime.run(agent, { input: "go" });
    expect(danger_ran).toBe(true);
  });
});
