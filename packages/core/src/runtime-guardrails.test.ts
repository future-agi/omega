import { describe, expect, it } from "vitest";
import {
  InMemoryMemoryStore,
  InMemoryTraceSink,
  OmegaGuardrailBlockedError,
  OmegaRuntime,
  OmegaStructuredOutputError,
  ProviderRegistry,
  agent,
  createOmega,
  jsonObjectOutput,
  patternCheck,
  piiCheck,
  runAgent,
  validateAgentSpec,
  secretsCheck,
  type AgentSpec,
  type GuardrailCheck,
  type GuardrailCheckContext,
  type ModelProvider,
  type ModelRequest
} from "./index.js";

const FAKE_OPENAI_KEY = "sk-" + "abcdefghijklmnopqrstuvwxyz012345";

function scripted(answers: readonly string[]): { provider: ModelProvider; requests: ModelRequest[] } {
  const requests: ModelRequest[] = [];
  const provider: ModelProvider = {
    id: "scripted",
    supports: ["text"],
    async generate(request: ModelRequest) {
      requests.push(request);
      return { content: answers[Math.min(requests.length - 1, answers.length - 1)] ?? "" };
    }
  };
  return { provider, requests };
}

function lastUserText(request: ModelRequest | undefined): string {
  const message = [...(request?.messages ?? [])].reverse().find((item) => item.role === "user");
  return typeof message?.content === "string" ? message.content : JSON.stringify(message?.content);
}

const support: AgentSpec = {
  id: "support",
  name: "Support",
  instructions: "Help the customer.",
  model: "scripted",
  guardrails: [
    { id: "no-secrets", description: "Never pass credentials to the model or back to the user.", severity: "block" },
    { id: "mask-email", description: "Mask email addresses.", severity: "warn" }
  ]
};

/**
 * The checks plus a pass check for each guardrail of `support` they leave out, so a test sees the outcomes of the check
 * it exercises alone. A guardrail with no check is reported `unenforced`, and a strict run refuses a `block` one
 * (strict-guardrails.test.ts and the "no check" cases below).
 */
function withPassChecks(checks: readonly GuardrailCheck[]): GuardrailCheck[] {
  const missing = (support.guardrails ?? []).filter((guardrail) => !checks.some((check) => check.id === guardrail.id));
  return [...checks, ...missing.map((guardrail) => ({ id: guardrail.id, check: () => ({ action: "pass" as const }) }))];
}

function runtimeWith(checks: readonly GuardrailCheck[], answers: readonly string[] = ["Done."], options: { readonly bare?: boolean } = {}) {
  const { provider, requests } = scripted(answers);
  const trace = new InMemoryTraceSink();
  const memory = new InMemoryMemoryStore();
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    trace,
    memory,
    guardrailChecks: options.bare === true ? checks : withPassChecks(checks),
    ...(options.bare === true ? { strictGuardrails: false } : {})
  });
  return { runtime, requests, trace, memory };
}

const kinds = (trace: InMemoryTraceSink) => trace.events.map((event) => event.kind);

describe("guardrails on input", () => {
  it("blocks a request before any model call and returns the refusal as the result", async () => {
    const { runtime, requests, trace } = runtimeWith([{ id: "no-secrets", check: secretsCheck() }]);

    const output = await runtime.run(support, { input: `Use my key ${FAKE_OPENAI_KEY} to log in.` });

    expect(requests).toHaveLength(0);
    expect(output.content).toBe('The "no-secrets" guardrail blocked this request.');
    expect(output.guardrails).toEqual([
      {
        guardrailId: "no-secrets",
        stage: "input",
        severity: "block",
        action: "blocked",
        reason: "Found 1 secret value (secret.openai-key)."
      }
    ]);
    expect(output.toolResults).toEqual([]);
    expect(kinds(trace)).toContain("guardrail.blocked");
    expect(kinds(trace)).not.toContain("model.requested");
    expect(kinds(trace).at(-1)).toBe("run.finished");
    expect(JSON.stringify(trace.events)).not.toContain(FAKE_OPENAI_KEY);
  });

  it("redacts the request, so the model and memory see only the masked text", async () => {
    const { provider, requests } = scripted(["Noted."]);
    const memory = new InMemoryMemoryStore();
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      memory,
      trace,
      guardrailChecks: withPassChecks([{ id: "mask-email", check: piiCheck({ action: "redact" }) }])
    });
    const remembering: AgentSpec = {
      ...support,
      memory: { enabled: true, scopes: ["session"], writeUserMessages: true }
    };

    const output = await runtime.run(remembering, { input: "Write to ana@example.com today." });

    expect(requests).toHaveLength(1);
    expect(lastUserText(requests[0])).toBe("Write to [REDACTED:pii.email] today.");
    expect(output.content).toBe("Noted.");
    expect(output.guardrails).toEqual([
      expect.objectContaining({ guardrailId: "mask-email", stage: "input", action: "redacted", severity: "warn" })
    ]);
    const stored = await memory.list();
    expect(stored.map((record) => record.content)).toEqual(["Write to [REDACTED:pii.email] today."]);
    expect(kinds(trace)).toContain("guardrail.redacted");
    expect(JSON.stringify(output.messages)).not.toContain("ana@example.com");
  });

  it("passes a clean request through untouched and adds no guardrails field", async () => {
    const { runtime, requests, trace } = runtimeWith([{ id: "no-secrets", check: secretsCheck() }]);

    const output = await runtime.run(support, { input: "Where is my order?" });

    expect(requests).toHaveLength(1);
    expect(lastUserText(requests[0])).toBe("Where is my order?");
    expect(output.content).toBe("Done.");
    expect(output.guardrails).toBeUndefined();
    expect(kinds(trace).some((kind) => kind.startsWith("guardrail."))).toBe(false);
  });
});

describe("guardrails on the final answer", () => {
  it("blocks an answer: the refusal replaces it in the result, the transcript and memory", async () => {
    const { provider, requests } = scripted([`Your key is ${FAKE_OPENAI_KEY}.`]);
    const memory = new InMemoryMemoryStore();
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      memory,
      trace,
      guardrailChecks: withPassChecks([{ id: "no-secrets", check: secretsCheck() }])
    });
    const remembering: AgentSpec = {
      ...support,
      memory: { enabled: true, scopes: ["session"], writeAssistantMessages: true }
    };

    const output = await runtime.run(remembering, { input: "What is my key?" });

    expect(requests).toHaveLength(1);
    expect(output.content).toBe('The "no-secrets" guardrail blocked this answer.');
    expect(output.guardrails).toEqual([
      expect.objectContaining({ guardrailId: "no-secrets", stage: "output", action: "blocked", severity: "block" })
    ]);
    expect(output.messages.at(-1)).toEqual({ role: "assistant", content: 'The "no-secrets" guardrail blocked this answer.' });
    expect(JSON.stringify(output)).not.toContain(FAKE_OPENAI_KEY);
    expect((await memory.list()).map((record) => record.content)).toEqual(['The "no-secrets" guardrail blocked this answer.']);
    expect(kinds(trace)).toContain("guardrail.blocked");
    expect(kinds(trace).at(-1)).toBe("run.finished");
  });

  it("drops the handoff of a blocked answer, so nothing routes the refused text on", async () => {
    const provider: ModelProvider = {
      id: "scripted",
      supports: ["text"],
      async generate() {
        return { content: `Billing takes it from here: ${FAKE_OPENAI_KEY}`, handoff: { toAgentId: "billing", reason: "billing question" } };
      }
    };
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      guardrailChecks: withPassChecks([{ id: "no-secrets", stages: ["output"], check: secretsCheck() }])
    });

    const unguarded = await new OmegaRuntime({ providers: new ProviderRegistry().register(provider), strictGuardrails: false })
      .run({ ...support, handoffs: ["billing"] }, { input: "Refund me." });
    const output = await runtime.run({ ...support, handoffs: ["billing"] }, { input: "Refund me." });

    expect(unguarded.handoff?.toAgentId).toBe("billing");
    expect(output.handoff).toBeUndefined();
    expect(output.content).toBe('The "no-secrets" guardrail blocked this answer.');
    expect(JSON.stringify(output.messages)).not.toContain(FAKE_OPENAI_KEY);
  });

  it("rewrites an answer with a function check and keeps the run going", async () => {
    const seen: GuardrailCheckContext[] = [];
    const { runtime } = runtimeWith(
      [
        {
          id: "mask-email",
          stages: ["output"],
          check: (context) => {
            seen.push(context);
            return context.text.includes("Acme")
              ? { action: "redact", text: context.text.replaceAll("Acme", "a competitor"), reason: "Names a competitor." }
              : { action: "pass" };
          }
        }
      ],
      ["Acme sells that too."]
    );

    const output = await runtime.run(support, { input: "Who else sells it?" });

    expect(output.content).toBe("a competitor sells that too.");
    expect(output.guardrails).toEqual([
      { guardrailId: "mask-email", stage: "output", severity: "warn", action: "redacted", reason: "Names a competitor." }
    ]);
    expect(seen.map((context) => [context.stage, context.text, context.guardrail.id, context.agent.id])).toEqual([
      ["output", "Acme sells that too.", "mask-email", "support"]
    ]);
  });

  it("only flags a block verdict when the declared severity is warn or info", async () => {
    const { runtime, trace } = runtimeWith(
      [{ id: "mask-email", check: patternCheck(/refund/i, { reason: "Mentions refunds." }) }],
      ["A refund is on its way."]
    );

    const output = await runtime.run(support, { input: "Status?" });

    expect(output.content).toBe("A refund is on its way.");
    expect(output.guardrails).toEqual([
      { guardrailId: "mask-email", stage: "output", severity: "warn", action: "flagged", reason: "Mentions refunds." }
    ]);
    expect(kinds(trace)).toContain("guardrail.flagged");
  });
});

describe("guardrail declarations and failures", () => {
  it("runs a guardrail with no check only under strictGuardrails: false, and reports it unenforced", async () => {
    const { runtime, requests, trace } = runtimeWith([], [`Your key is ${FAKE_OPENAI_KEY}.`], { bare: true });

    const output = await runtime.run(support, { input: `Here is ${FAKE_OPENAI_KEY}.` });

    expect(requests).toHaveLength(1);
    expect(output.content).toBe(`Your key is ${FAKE_OPENAI_KEY}.`);
    expect(output.guardrails?.map((outcome) => [outcome.guardrailId, outcome.action])).toEqual([
      ["no-secrets", "unenforced"],
      ["mask-email", "unenforced"]
    ]);
    expect(kinds(trace).filter((kind) => kind.startsWith("guardrail."))).toEqual(["guardrail.unenforced", "guardrail.unenforced"]);
  });

  it("runs no check for a guardrail the agent does not declare", async () => {
    const { runtime, requests } = runtimeWith([{ id: "not-declared", check: secretsCheck() }], ["Done."], { bare: true });

    const output = await runtime.run(support, { input: `Here is ${FAKE_OPENAI_KEY}.` });

    expect(requests).toHaveLength(1);
    expect(output.guardrails?.map((outcome) => outcome.action)).toEqual(["unenforced", "unenforced"]);
  });

  it("gives a check the run's abort signal, from the input or the run options", async () => {
    const signals: Array<[string, AbortSignal | undefined]> = [];
    const { runtime } = runtimeWith([
      {
        id: "no-secrets",
        check: ({ stage, signal }) => {
          signals.push([stage, signal]);
          return { action: "pass" };
        }
      }
    ]);
    const fromInput = new AbortController();
    const fromOptions = new AbortController();

    await runtime.run(support, { input: "Hi", signal: fromInput.signal });
    await runtime.run(support, { input: "Hi" }, { signal: fromOptions.signal });
    await runtime.run(support, { input: "Hi" });

    expect(signals).toEqual([
      ["input", fromInput.signal],
      ["output", fromInput.signal],
      ["input", fromOptions.signal],
      ["output", fromOptions.signal],
      ["input", undefined],
      ["output", undefined]
    ]);
  });

  it("fails the run when a check throws or returns no verdict", async () => {
    const throwing = runtimeWith([{ id: "no-secrets", check: () => { throw new Error("classifier down"); } }]);
    await expect(throwing.runtime.run(support, { input: "Hi" })).rejects.toThrow("classifier down");
    expect(throwing.requests).toHaveLength(0);
    expect(kinds(throwing.trace)).toContain("run.failed");

    const silent = runtimeWith([{ id: "no-secrets", check: (() => undefined) as unknown as GuardrailCheck["check"] }]);
    await expect(silent.runtime.run(support, { input: "Hi" })).rejects.toThrow(
      'Guardrail check "no-secrets" returned no verdict'
    );
  });
});

describe("guardrail checks attached with agent()", () => {
  it("keeps the spec JSON-only and enforces the check through runAgent", async () => {
    const { provider, requests } = scripted(["Done."]);
    const guarded = agent({
      name: "Support",
      instructions: "Help the customer.",
      model: "scripted",
      guardrails: [
        { id: "no-secrets", description: "Never pass credentials.", severity: "block", check: secretsCheck(), stages: ["input"] }
      ]
    });

    expect(guarded.spec.guardrails).toEqual([
      { id: "no-secrets", description: "Never pass credentials.", severity: "block" }
    ]);
    expect(JSON.parse(JSON.stringify(guarded.spec))).toEqual(guarded.spec);

    const output = await runAgent(guarded, `My key is ${FAKE_OPENAI_KEY}.`, { providers: [provider] });

    expect(requests).toHaveLength(0);
    expect(output.guardrails?.[0]).toMatchObject({ guardrailId: "no-secrets", action: "blocked", stage: "input" });
  });

  it("makes runJson throw OmegaGuardrailBlockedError instead of a JSON parse error", async () => {
    const { provider } = scripted([`{"key":"${FAKE_OPENAI_KEY}"}`]);
    const app = createOmega({
      providers: [provider],
      agents: [
        agent({
          name: "Keys",
          instructions: "Return JSON.",
          model: "scripted",
          guardrails: [{ id: "no-secrets", description: "No credentials.", severity: "block", check: secretsCheck() }]
        })
      ]
    });

    const failure = await app.runJson("Give me the key.").catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(OmegaGuardrailBlockedError);
    expect((failure as OmegaGuardrailBlockedError).code).toBe("guardrail_blocked");
    expect((failure as OmegaGuardrailBlockedError).outcome).toMatchObject({ guardrailId: "no-secrets", stage: "output" });
  });

  it("does not give a blocked runJson reply a repair turn, even with an output schema and maxRepairs", async () => {
    // The refusal is not JSON, so without the guardrail check a repair turn would follow (maxRepairs: 2).
    const { provider, requests } = scripted([`{"key":"${FAKE_OPENAI_KEY}"}`, `{"key":"none"}`]);
    const app = createOmega({
      providers: [provider],
      agents: [
        agent({
          name: "Keys",
          instructions: "Return JSON.",
          model: "scripted",
          output: jsonObjectOutput({ key: "string" }),
          guardrails: [{ id: "no-secrets", description: "No credentials.", severity: "block", check: secretsCheck(), stages: ["output"] }]
        })
      ]
    });

    const failure = await app.runJson("Give me the key.", { maxRepairs: 2 }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(OmegaGuardrailBlockedError);
    expect(failure).not.toBeInstanceOf(OmegaStructuredOutputError);
    expect(requests).toHaveLength(1);
  });

  it("replaces an agent's checks when the app registers the agent again", async () => {
    const { provider, requests } = scripted(["Done."]);
    const declare = (check: GuardrailCheck["check"]) => agent({
      id: "support",
      name: "Support",
      instructions: "Help.",
      model: "scripted",
      guardrails: [{ id: "gate", description: "Gate.", severity: "block", check, stages: ["input"] }]
    });
    const app = createOmega({ providers: [provider], agents: [declare(() => ({ action: "block", reason: "Closed." }))] });
    expect((await app.run("Hi")).guardrails?.[0]?.action).toBe("blocked");

    app.registerAgent(declare(() => ({ action: "pass" })));
    const output = await app.run("Hi");

    expect(output.guardrails).toBeUndefined();
    expect(requests).toHaveLength(1);
  });
});

describe("guardrails declared in a spec file", () => {
  const base = { id: "spec", name: "Spec", instructions: "Help.", model: "echo" };

  it("runs the built-in check a `builtin` field names, with no code attached", async () => {
    const app = createOmega({
      agents: [
        { ...base, guardrails: [{ id: "g-secrets", description: "No keys.", severity: "block", builtin: "secrets" }] } as AgentSpec
      ]
    });
    const blocked = await app.run(`Here is ${FAKE_OPENAI_KEY}.`);
    expect(blocked.guardrails?.[0]).toMatchObject({ guardrailId: "g-secrets", action: "blocked" });
    expect((await app.run("Nothing secret.")).guardrails).toBeUndefined();
  });

  it("matches the regular expression of a `pattern` builtin, and the validator requires it", async () => {
    const spec = { ...base, guardrails: [{ id: "g-refund", description: "No refunds.", severity: "block", builtin: "pattern", pattern: "refund" }] } as AgentSpec;
    expect((await createOmega({ agents: [spec] }).run("I want a refund")).guardrails?.[0]?.action).toBe("blocked");
    const bad = validateAgentSpec({ ...base, guardrails: [{ id: "g", description: "d", severity: "block", builtin: "pattern" }] });
    expect(bad.ok).toBe(false);
    expect(bad.issues.map((issue) => issue.path)).toContain("$.guardrails[0].pattern");
    expect(validateAgentSpec({ ...base, guardrails: [{ id: "g", description: "d", severity: "block", builtin: "nope" }] }).ok).toBe(false);
  });

  it("refuses a `pattern` that is not a valid regular expression at validation, not at the first run", () => {
    const broken = validateAgentSpec({ ...base, guardrails: [{ id: "g", description: "d", severity: "block", builtin: "pattern", pattern: "[" }] });
    expect(broken.ok).toBe(false);
    expect(broken.issues).toContainEqual(expect.objectContaining({ path: "$.guardrails[0].pattern" }));
    expect(broken.issues.find((issue) => issue.path === "$.guardrails[0].pattern")?.message).toMatch(/regular expression/);
    // The `u` flag the check compiles with is part of validity: `\-` outside a class is fine without it, refused with it.
    expect(validateAgentSpec({ ...base, guardrails: [{ id: "g", description: "d", severity: "block", builtin: "pattern", pattern: "a\\-b" }] }).ok).toBe(false);
    expect(validateAgentSpec({ ...base, guardrails: [{ id: "g", description: "d", severity: "block", builtin: "pattern", pattern: "refund|chargeback" }] }).ok).toBe(true);
  });

  it("keeps `builtin` and `pattern` on the spec agent() builds, so the built-in check still runs", async () => {
    const support = agent({
      id: "support-builtin",
      name: "Support",
      instructions: "Help.",
      model: "echo",
      guardrails: [{ id: "g-refund", description: "No refunds.", severity: "block", builtin: "pattern", pattern: "refund" }]
    });
    expect(support.spec.guardrails?.[0]).toMatchObject({ builtin: "pattern", pattern: "refund" });
    const app = createOmega({ agents: [support] });
    expect((await app.run("I want a refund")).guardrails?.[0]).toMatchObject({ guardrailId: "g-refund", action: "blocked" });
    expect((await app.run("Hello")).guardrails).toBeUndefined();
  });

  it("lets a check attached by id win over the builtin", async () => {
    const app = createOmega({
      agents: [{ ...base, guardrails: [{ id: "g", description: "d", severity: "block", builtin: "secrets" }] } as AgentSpec],
      guardrailChecks: [{ id: "g", check: () => ({ action: "pass" }) }]
    });
    expect((await app.run(`Here is ${FAKE_OPENAI_KEY}.`)).guardrails).toBeUndefined();
  });
});
