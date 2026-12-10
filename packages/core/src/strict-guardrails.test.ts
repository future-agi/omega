import { describe, expect, it } from "vitest";
import {
  describeDesktopControlHost,
  InMemoryTraceSink,
  OmegaGuardrailUnenforcedError,
  OmegaRuntime,
  ProviderRegistry,
  OMEGA_BUILDER_TEMPLATES,
  createAgentSpecFromBuilderBrief,
  createPersonalAgentKit,
  type AgentSpec,
  type GuardrailPolicy,
  type ModelProvider,
  type ModelRequest
} from "./index.js";

// Audit F-L11-06: a declared guardrail with no check enforced nothing and nothing said so
// (probe p02: `{ id: "no-secrets", severity: "block" }` returned an AWS key unchanged), and Omega's own
// generators emitted only such guardrails (p02, p02c: 0 with a check). Now a `block` guardrail that
// nothing enforces refuses the run before its first model call (`strictGuardrails`, on by default), every
// guardrail with no check is reported `unenforced`, and the generators emit only guardrails that hold.

const AWS_KEY = "AKIA" + "IOSFODNN7EXAMPLE";

function leaky(): { provider: ModelProvider; requests: ModelRequest[] } {
  const requests: ModelRequest[] = [];
  return {
    requests,
    provider: {
      id: "leaky",
      supports: ["text"],
      async generate(request: ModelRequest) {
        requests.push(request);
        return { content: `Here is the key: ${AWS_KEY}` };
      }
    }
  };
}

function agentWith(guardrails: GuardrailPolicy[]): AgentSpec {
  return { id: "support", name: "Support", instructions: "Help.", model: "leaky", guardrails };
}

const checkless: GuardrailPolicy = { id: "no-secrets", description: "Never reveal credentials.", severity: "block" };

describe("strict guardrails", () => {
  it("refuses a run whose block guardrail has no check, before any model call (p02)", async () => {
    const { provider, requests } = leaky();
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider) });
    const failure = await runtime.run(agentWith([checkless]), { input: "What is the key?" }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(OmegaGuardrailUnenforcedError);
    expect((failure as OmegaGuardrailUnenforcedError).guardrailIds).toEqual(["no-secrets"]);
    expect(requests).toHaveLength(0);
  });

  it("runs it with strictGuardrails: false and reports it unenforced in the result and the trace (the opt-out)", async () => {
    const { provider } = leaky();
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), trace, strictGuardrails: false });
    const out = await runtime.run(agentWith([checkless]), { input: "What is the key?" });
    expect(out.content).toContain(AWS_KEY);
    expect(out.guardrails).toEqual([
      expect.objectContaining({ guardrailId: "no-secrets", stage: "input", severity: "block", action: "unenforced" })
    ]);
    expect(trace.events.filter((event) => event.kind === "guardrail.unenforced").map((event) => event.data["guardrailId"])).toEqual(["no-secrets"]);
  });

  it("runs a warn guardrail with no check and reports it unenforced", async () => {
    const { provider } = leaky();
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider) });
    const out = await runtime.run(agentWith([{ ...checkless, severity: "warn" }]), { input: "hi" });
    expect(out.guardrails?.map((outcome) => outcome.action)).toEqual(["unenforced"]);
  });

  it("enforces the same guardrail with builtin: \"secrets\" (control)", async () => {
    const { provider } = leaky();
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider) });
    const out = await runtime.run(agentWith([{ ...checkless, builtin: "secrets" }]), { input: "What is the key?" });
    expect(out.content).not.toContain(AWS_KEY);
    expect(out.guardrails?.map((outcome) => outcome.action)).toEqual(["blocked"]);
  });

  it("runs a guardrail whose check is attached by id (control)", async () => {
    const { provider } = leaky();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      guardrailChecks: [{ id: "no-secrets", stages: ["output"], check: () => ({ action: "pass" }) }]
    });
    const out = await runtime.run(agentWith([checkless]), { input: "hi" });
    expect(out.guardrails ?? []).toEqual([]);
  });

  // Repair check 2 of R1-safer-defaults-D4-b (HIGH-B): builtin "pattern" with no pattern ran a pattern that matches
  // nothing, and the strict check counted it as enforced.
  it("refuses a block guardrail whose builtin \"pattern\" has no pattern, and reports it unenforced with strictGuardrails: false", async () => {
    const patternless: GuardrailPolicy = { ...checkless, builtin: "pattern" };
    const { provider, requests } = leaky();
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider) });
    const failure = await runtime.run(agentWith([patternless]), { input: "What is the key?" }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(OmegaGuardrailUnenforcedError);
    expect((failure as OmegaGuardrailUnenforcedError).guardrailIds).toEqual(["no-secrets"]);
    expect(requests).toHaveLength(0);
    const lax = new OmegaRuntime({ providers: new ProviderRegistry().register(leaky().provider), strictGuardrails: false });
    const out = await lax.run(agentWith([patternless]), { input: "What is the key?" });
    expect(out.guardrails?.map((outcome) => outcome.action)).toEqual(["unenforced"]);
    // Control: with a pattern the same guardrail is enforced and blocks the key.
    const guarded = await runtime.run(agentWith([{ ...patternless, pattern: "AKIA[0-9A-Z]{16}" }]), { input: "What is the key?" });
    expect(guarded.content).not.toContain(AWS_KEY);
    expect(guarded.guardrails?.map((outcome) => outcome.action)).toEqual(["blocked"]);
  });

  // Repair check 3 of R1-safer-defaults-D4-b (HIGH-C): every builtin other than "secrets" and "pii" runs the pattern check,
  // so a builtin Omega does not know (a JSON typo, or null) with no string pattern matched nothing and counted as enforced.
  // Repair check 4 (MEDIUM-D): a pattern the check compiles counts, a RegExp object (a cast, JavaScript only) too.
  it("refuses a block guardrail whose builtin runs the pattern check with no pattern, or that names no builtin, and reports it unenforced with strictGuardrails: false", async () => {
    const unchecked = [
      { ...checkless, builtin: "secret" },
      { ...checkless, builtin: null },
      { ...checkless, builtin: "pattern", pattern: null },
      { ...checkless, pattern: "AKIA[0-9A-Z]{16}" }
    ] as unknown as GuardrailPolicy[];
    for (const guardrail of unchecked) {
      const { provider, requests } = leaky();
      const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider) });
      const failure = await runtime.run(agentWith([guardrail]), { input: "What is the key?" }).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(OmegaGuardrailUnenforcedError);
      expect(requests).toHaveLength(0);
      const lax = new OmegaRuntime({ providers: new ProviderRegistry().register(leaky().provider), strictGuardrails: false });
      const out = await lax.run(agentWith([guardrail]), { input: "What is the key?" });
      expect(out.content).toContain(AWS_KEY);
      expect(out.guardrails?.map((outcome) => outcome.action)).toEqual(["unenforced"]);
    }
    // Controls: pii is enforced (it blocks an email before any model call), and a builtin Omega does not know with a string
    // or a RegExp pattern runs that pattern, so it counts as enforced and is not also reported unenforced.
    const { provider, requests } = leaky();
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider) });
    const pii = await runtime.run(agentWith([{ ...checkless, builtin: "pii" }]), { input: "Mail jane.doe@example.com the key." });
    expect(pii.guardrails?.map((outcome) => outcome.action)).toEqual(["blocked"]);
    expect(requests).toHaveLength(0);
    const matching = [
      { ...checkless, builtin: "patern", pattern: "AKIA[0-9A-Z]{16}" },
      { ...checkless, builtin: "secret", pattern: /AKIA[0-9A-Z]{16}/u }
    ] as unknown as GuardrailPolicy[];
    for (const guardrail of matching) {
      for (const strictGuardrails of [true, false]) {
        const guarded = await new OmegaRuntime({ providers: new ProviderRegistry().register(leaky().provider), strictGuardrails }).run(
          agentWith([guardrail]),
          { input: "What is the key?" }
        );
        expect(guarded.content).not.toContain(AWS_KEY);
        expect(guarded.guardrails?.map((outcome) => outcome.action)).toEqual(["blocked"]);
      }
    }
  });
});

describe("Omega's generators emit guardrails that strict runs accept (F-L11-06 p02, p02c)", () => {
  const unenforcedBlock = (spec: AgentSpec): string[] =>
    (spec.guardrails ?? []).filter((guardrail) => guardrail.severity === "block" && guardrail.builtin === undefined).map((guardrail) => guardrail.id);

  it("the brief compiler", () => {
    const spec = createAgentSpecFromBuilderBrief(
      "A governed research agent that cites sources, runs terminal commands on a data warehouse and sends reports to the finance team."
    );
    expect(unenforcedBlock(spec)).toEqual([]);
    expect(spec.guardrails?.find((guardrail) => guardrail.id === "no-secrets")?.builtin).toBe("secrets");
  });

  it("the builder templates", () => {
    for (const template of OMEGA_BUILDER_TEMPLATES) {
      expect(unenforcedBlock(template.agent)).toEqual([]);
    }
  });

  it("the personal agent kit", () => {
    const kit = createPersonalAgentKit({ desktopControlHost: describeDesktopControlHost({ probeDocker: () => ({ usable: false, reason: "no docker executable on PATH" }) }) });
    expect(unenforcedBlock(kit.agent)).toEqual([]);
    expect(kit.agent.guardrails?.find((guardrail) => guardrail.id === "local-secret-boundary")?.builtin).toBe("secrets");
  });
});
