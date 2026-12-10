import { describe, expect, it } from "vitest";
import {
  GuardrailCheckRegistry,
  OMEGA_HANDOFF_TOOL_NAME,
  agent,
  agentStep,
  createOmega,
  defineTeam,
  defineWorkflow,
  mapStep,
  piiCheck,
  secretsCheck,
  subworkflowStep,
  type ModelProvider,
  type ModelRequest
} from "./index.js";

// Guardrail checks attached with agent() must run on every app path that runs the agent: workflows,
// teams, inline steps and routed handoffs, not only agents registered on the app.

const FAKE_OPENAI_KEY = "sk-" + "abcdefghijklmnopqrstuvwxyz012345";
const EMAIL = "ana" + "@example.com";

function recording(answer: (request: ModelRequest) => Awaited<ReturnType<ModelProvider["generate"]>> = () => ({ content: "Done." })) {
  const requests: ModelRequest[] = [];
  const provider: ModelProvider = {
    id: "scripted",
    supports: ["text"],
    async generate(request: ModelRequest) {
      // A snapshot: the runtime goes on appending to the request's message list after the call.
      requests.push({ ...request, messages: [...request.messages] });
      return answer(request);
    }
  };
  return { provider, requests };
}

const seen = (requests: readonly ModelRequest[]) => JSON.stringify(requests.map((request) => request.messages));

function guarded(id = "keeper") {
  return agent({
    id,
    name: "Keeper",
    instructions: "Help.",
    model: "scripted",
    guardrails: [
      { id: "no-secrets", description: "Never pass credentials to the model.", severity: "block", check: secretsCheck(), stages: ["input"] }
    ]
  });
}

const refusal = 'The "no-secrets" guardrail blocked this request.';

/** A guardrail block stops the workflow: it fails, and its error names the guardrail. */
function expectBlocked(run: { status: string; output?: unknown }): void {
  expect(run.status).toBe("refused");
  expect(JSON.stringify(run.output)).toMatch(/Guardrail \\"no-secrets\\" blocked the request/);
}

describe("guardrail checks on workflow and team paths", () => {
  it("runWorkflow enforces the checks of an agent the workflow carries but the app never registered", async () => {
    const { provider, requests } = recording();
    const app = createOmega({ providers: [provider] });

    const run = await app.runWorkflow(defineWorkflow({ name: "wf", steps: [agentStep("a", guarded())] }), `my key ${FAKE_OPENAI_KEY}`);

    expect(requests).toHaveLength(0);
    expectBlocked(run);
  });

  it("runWorkflow enforces them for a defineTeam graph and for options.agents", async () => {
    const team = recording();
    const teamApp = createOmega({ providers: [team.provider] });
    const teamRun = await teamApp.runWorkflow(defineTeam({ name: "team", agents: [guarded()] }), `key ${FAKE_OPENAI_KEY}`);
    expect(team.requests).toHaveLength(0);
    expectBlocked(teamRun);

    const extra = recording();
    const extraApp = createOmega({ providers: [extra.provider] });
    const byId = defineWorkflow({ name: "wf", steps: [agentStep("a", guarded().spec)] });
    const extraRun = await extraApp.runWorkflow(byId, `key ${FAKE_OPENAI_KEY}`, { agents: [guarded()] });
    expect(extra.requests).toHaveLength(0);
    expectBlocked(extraRun);
  });

  it("runWorkflow enforces the checks of an inline agent step, also from the bare graph", async () => {
    const { provider, requests } = recording();
    const app = createOmega({ providers: [provider] });
    const workflow = defineWorkflow({ name: "wf", steps: [agentStep("a", guarded(), { inline: true })] });

    expect(workflow.agents).toHaveLength(0);
    const run = await app.runWorkflow(workflow.workflow, `key ${FAKE_OPENAI_KEY}`);

    expect(requests).toHaveLength(0);
    expectBlocked(run);
  });

  it("runWorkflow enforces the checks of an inline agent step inside a child workflow, as a step or a map step", async () => {
    const child = defineWorkflow({ name: "child", steps: [agentStep("a", guarded(), { inline: true })] });
    expect(child.agents).toHaveLength(0);

    const nested = recording();
    const parent = defineWorkflow({ name: "parent", steps: [subworkflowStep("child", child)] });
    const nestedRun = await createOmega({ providers: [nested.provider] }).runWorkflow(parent, `key ${FAKE_OPENAI_KEY}`);
    expect(nested.requests).toHaveLength(0);
    expectBlocked(nestedRun);

    const mapped = recording();
    const fanOut = defineWorkflow({ name: "fan-out", steps: [mapStep("each", child)] });
    const mapRun = await createOmega({ providers: [mapped.provider] }).runWorkflow(fanOut, [`key ${FAKE_OPENAI_KEY}`, "no key here"]);
    // The blocked item never reaches a model; the clean item may (items run side by side), at most once.
    expect(mapped.requests.length).toBeLessThanOrEqual(1);
    for (const request of mapped.requests) expect(JSON.stringify(request.messages)).toContain("no key here");
    expect(seen(mapped.requests)).not.toContain(FAKE_OPENAI_KEY);
    expectBlocked(mapRun);
  });

  it("evaluateWorkflow enforces them too", async () => {
    const { provider, requests } = recording();
    const app = createOmega({ providers: [provider] });
    const suite = { id: "s", name: "s", cases: [{ id: "c", input: `key ${FAKE_OPENAI_KEY}` }] };

    await app.evaluateWorkflow(defineWorkflow({ name: "wf", steps: [agentStep("a", guarded())] }), suite);

    expect(requests).toHaveLength(0);
  });

  it("a workflow agent without checks does not clear the checks of the agent registered under its id", async () => {
    const { provider, requests } = recording();
    const keeper = guarded();
    const app = createOmega({ providers: [provider], agents: [keeper] });

    // A spread copy of the spec carries no check.
    await app.runWorkflow(defineWorkflow({ name: "wf", steps: [agentStep("a", { ...keeper.spec })] }), `key ${FAKE_OPENAI_KEY}`);
    const direct = await app.run(`key ${FAKE_OPENAI_KEY}`);

    expect(requests).toHaveLength(0);
    expect(direct.content).toBe(refusal);
  });

  it("a block stops the workflow: the next step never runs, and the step reports the block", async () => {
    const { provider, requests } = recording((request) => ({ content: `answer from ${request.agent.id}` }));
    const app = createOmega({ providers: [provider] });
    const plain = agent({ id: "writer", name: "Writer", instructions: "Write.", model: "scripted" });
    const workflow = defineWorkflow({ name: "wf", steps: [agentStep("s1", guarded()), agentStep("s2", plain)] });

    const run = await app.runWorkflow(workflow, `my key ${FAKE_OPENAI_KEY}`);

    expectBlocked(run);
    const first = run.steps.find((step) => step.nodeId === "s1");
    expect(first?.status).toBe("failed");
    expect(String(first?.error)).toContain("blocked the request");
    expect(run.steps.find((step) => step.nodeId === "s2")?.status).not.toBe("succeeded");
    // Neither step called a model: the key reached none.
    expect(requests).toHaveLength(0);
    expect(seen(requests)).not.toContain(FAKE_OPENAI_KEY);
  });

  it("the spec object of an agent() result carries its checks; a copy carries none", async () => {
    const original = recording();
    const keeper = guarded();
    await createOmega({ providers: [original.provider], agents: [keeper.spec] }).run(`key ${FAKE_OPENAI_KEY}`);
    expect(original.requests).toHaveLength(0);

    // The copy's `block` guardrail has no check: a strict run (the default) refuses it before the model call, and
    // `strictGuardrails: false` runs it with the guardrail reported `unenforced`.
    const copied = recording();
    const copy = JSON.parse(JSON.stringify(keeper.spec));
    await expect(createOmega({ providers: [copied.provider], agents: [copy] }).run(`key ${FAKE_OPENAI_KEY}`)).rejects.toThrow(/with no check/);
    expect(copied.requests).toHaveLength(0);
    await createOmega({ providers: [copied.provider], agents: [copy], strictGuardrails: false }).run(`key ${FAKE_OPENAI_KEY}`);
    expect(copied.requests).toHaveLength(1);
  });
});

describe("an input redaction across an app.run handoff", () => {
  function desk(frontGuardrails: boolean) {
    const recorded = recording((request) =>
      request.agent.id === "billing"
        ? { content: "Refunded." }
        : {
            content: "Passing you to billing.",
            toolCalls: [{ id: "h1", name: OMEGA_HANDOFF_TOOL_NAME, arguments: { agent: "billing", reason: "refund" } }]
          }
    );
    const app = createOmega({
      providers: [recorded.provider],
      agents: [
        agent({
          id: "front",
          name: "Front desk",
          instructions: "Route.",
          model: "scripted",
          handoffs: ["billing"],
          ...(frontGuardrails
            ? { guardrails: [{ id: "mask-pii", description: "Mask personal data.", severity: "warn" as const, check: piiCheck({ action: "redact" }), stages: ["input" as const] }] }
            : {})
        }),
        agent({ id: "billing", name: "Billing", instructions: "Fix billing.", model: "scripted" })
      ],
      defaultAgent: "front"
    });
    return { app, requests: recorded.requests };
  }

  it("never sends the target the text the source agent redacted", async () => {
    const { app, requests } = desk(true);

    const output = await app.run(`Refund me, I am ${EMAIL}.`, { maxHandoffs: 1 });

    expect(output.agentId).toBe("billing");
    const billing = requests.filter((request) => request.agent.id === "billing");
    expect(billing).toHaveLength(1);
    expect(seen(requests)).not.toContain(EMAIL);
    expect(billing[0]?.messages.at(-1)?.content).toBe(
      "Continue this task. Handoff context: refund\n\nOriginal request: Refund me, I am [REDACTED:pii.email]."
    );
  });

  it("finds the checked request after the caller's history", async () => {
    const { app, requests } = desk(true);

    await app.run(`Refund me, I am ${EMAIL}.`, {
      maxHandoffs: 1,
      history: [
        { role: "user", content: "Hello." },
        { role: "assistant", content: "Hi, how can I help?" }
      ]
    });

    const billing = requests.filter((request) => request.agent.id === "billing");
    expect(seen(billing)).toContain("Hi, how can I help?");
    expect(seen(requests)).not.toContain(EMAIL);
    expect(billing[0]?.messages.at(-1)?.content).toBe(
      "Continue this task. Handoff context: refund\n\nOriginal request: Refund me, I am [REDACTED:pii.email]."
    );
  });

  it("withholds the request from later hops once a hop's own input check redacted it", async () => {
    const next: Record<string, string> = { front: "billing", billing: "refunds" };
    const { provider, requests } = recording((request) => {
      const target = next[request.agent.id];
      return target === undefined
        ? { content: "Refunded." }
        : { content: "Passing on.", toolCalls: [{ id: `h-${target}`, name: OMEGA_HANDOFF_TOOL_NAME, arguments: { agent: target, reason: "refund" } }] };
    });
    const mask = [{ id: "mask-pii", description: "Mask personal data.", severity: "warn" as const, check: piiCheck({ action: "redact" }), stages: ["input" as const] }];
    const app = createOmega({
      providers: [provider],
      agents: [
        agent({ id: "front", name: "Front", instructions: "Route.", model: "scripted", handoffs: ["billing"] }),
        agent({ id: "billing", name: "Billing", instructions: "Route.", model: "scripted", handoffs: ["refunds"], guardrails: mask }),
        agent({ id: "refunds", name: "Refunds", instructions: "Refund.", model: "scripted" })
      ],
      defaultAgent: "front"
    });

    const output = await app.run(`Refund me, I am ${EMAIL}.`, { maxHandoffs: 2 });

    expect(output.agentId).toBe("refunds");
    const billingTurn = requests.find((request) => request.agent.id === "billing")?.messages.at(-1)?.content;
    expect(billingTurn).toContain("[REDACTED:pii.email]");
    const refundsTurn = requests.find((request) => request.agent.id === "refunds")?.messages.at(-1)?.content;
    expect(refundsTurn).toBe("Continue this task. Handoff context: refund\n\n(The original request is in the conversation above.)");
  });

  it("builds the hop from the original request when nothing was redacted", async () => {
    const { app, requests } = desk(false);

    await app.run(`Refund me, I am ${EMAIL}.`, { maxHandoffs: 1 });

    const hop = requests.find((request) => request.agent.id === "billing")?.messages.at(-1)?.content;
    expect(hop).toBe(`Continue this task. Handoff context: refund\n\nOriginal request: Refund me, I am ${EMAIL}.`);
  });
});

describe("malformed guardrail checks", () => {
  it("throws on two checks with one id, from agent() and from the registry", () => {
    expect(() =>
      agent({
        name: "Twice",
        instructions: "Help.",
        guardrails: [
          { id: "x", description: "Secrets.", severity: "block", check: secretsCheck() },
          { id: "x", description: "PII.", severity: "block", check: piiCheck() }
        ]
      })
    ).toThrow("Guardrail check already registered: x");
    expect(() =>
      new GuardrailCheckRegistry().setAgentChecks("a", [
        { id: "x", check: secretsCheck() },
        { id: "x", check: piiCheck() }
      ])
    ).toThrow("Guardrail check already registered: x");
  });

  it("keeps two declarations of one id without a check, as before", () => {
    const declared = agent({
      name: "Declared",
      instructions: "Help.",
      guardrails: [
        { id: "x", description: "One.", severity: "info" },
        { id: "x", description: "Two.", severity: "info" }
      ]
    });
    expect(declared.spec.guardrails).toHaveLength(2);
  });

  it("rejects an empty stages list instead of never running the check", () => {
    expect(() =>
      agent({
        name: "Nowhere",
        instructions: "Help.",
        guardrails: [{ id: "x", description: "Secrets.", severity: "block", check: secretsCheck(), stages: [] }]
      })
    ).toThrow(TypeError);
    expect(() => new GuardrailCheckRegistry([{ id: "x", check: secretsCheck(), stages: [] }])).toThrow(
      'Guardrail check "x" has no stages'
    );
  });
});
