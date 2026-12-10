import { expect, it } from "vitest";
import { DurableRunController, OmegaRuntime, ProviderRegistry, patternCheck, summarizeDurableRun, type AgentSpec, type Message, type ModelResponse, type ModelStreamEvent } from "./index.js";

const account = "ACCT-000314";
const draft = `Looking up ${account}`;
const masked = "Looking up [REDACTED]";
const capped = (content: string): ModelResponse => ({ content, raw: { stop_reason: "max_tokens" } });

function runScript(replies: ModelResponse[], maxTurns: number, guarded = true) {
  const requests: (readonly Message[])[] = [];
  const checkpoints: (readonly Message[])[] = [];
  const events: ModelStreamEvent[] = [];
  const runtime = new OmegaRuntime({
    maxTurns,
    providers: new ProviderRegistry().register({
      id: "local", supports: ["text"],
      async generate(request) {
        const reply = replies[requests.length];
        if (!reply) throw new Error("Unexpected extra request");
        requests.push(structuredClone(request.messages));
        return reply;
      }
    }),
    guardrailChecks: [{ id: "mask-account", stages: ["output"], check: patternCheck(/ACCT-\d+/u, { action: "redact" }) }]
  });
  const agent: AgentSpec = {
    id: "account-helper", name: "Account helper", instructions: "Help with account requests.", model: "local",
    ...(guarded ? { guardrails: [{ id: "mask-account", description: "Mask account numbers", severity: "warn" as const }] } : {})
  };
  const run = runtime.run(agent, { input: "Check the account." }, {
    continueOnOutputTruncation: true,
    onTurnCommitted: ({ messages }) => { checkpoints.push(structuredClone(messages)); },
    onModelStreamEvent: (event) => { events.push(structuredClone(event)); }
  });
  return { run, requests, checkpoints, events };
}

it("redacts a capped partial before checkpoint, replay and recovered transcript publication", async () => {
  const { run, requests, checkpoints, events } = runScript([capped(draft), { content: "Done." }], 3);
  const output = await run;
  expect(output.content).toBe("Done.");
  for (const history of [checkpoints[0], requests[1], output.messages]) {
    expect(history).toContainEqual(expect.objectContaining({ role: "assistant", content: masked }));
    expect(JSON.stringify(history)).not.toContain(account);
  }
  expect(JSON.stringify(events)).not.toContain(account);
  expect(events).toContainEqual(expect.objectContaining({ kind: "model.stream.delta", content: "Done." }));
});

it("redacts the capped finalization checkpoint before reporting an incomplete answer", async () => {
  const { run, checkpoints, events } = runScript([capped("Working on it"), capped(draft)], 1);
  await expect(run).rejects.toMatchObject({ reason: "output_truncated", turn: 1 });
  expect(checkpoints[1]).toContainEqual(expect.objectContaining({ role: "assistant", content: masked }));
  expect(JSON.stringify(checkpoints)).not.toContain(account);
  expect(JSON.stringify(events)).not.toContain(account);
});

it("keeps capped text intact when the agent has no output check", async () => {
  const { run, checkpoints } = runScript([capped(draft), { content: "Done." }], 3, false);
  const output = await run;
  const partial = expect.objectContaining({ role: "assistant", content: draft });
  expect(output.messages).toContainEqual(partial);
  expect(checkpoints[0]).toContainEqual(partial);
});

it("reports capped draft interventions in order without marking the recovered answer refused", async () => {
  const replies = [capped(draft), capped("withhold this draft"), { content: "Done." }];
  const runtime = new OmegaRuntime({
    maxTurns: 3,
    providers: new ProviderRegistry().register({
      id: "local", supports: ["text"],
      async generate() {
        const reply = replies.shift();
        if (!reply) throw new Error("Unexpected extra request");
        return reply;
      }
    }),
    guardrailChecks: [
      { id: "mask-account", check: patternCheck(/ACCT-\d+/u, { action: "redact" }) },
      { id: "withhold", check: patternCheck(/withhold/u) }
    ]
  });
  const agent: AgentSpec = {
    id: "account-helper", name: "Account helper", instructions: "Help with accounts.", model: "local",
    guardrails: [
      { id: "mask-account", description: "Mask account numbers", severity: "warn" },
      { id: "withhold", description: "Withhold marked text", severity: "block" }
    ]
  };
  const input = { input: `Check ${account}.` };
  const controller = new DurableRunController({ runtime });
  const record = await controller.submit(agent, input);
  await controller.claim(record.id);
  const output = await runtime.run(agent, input, { continueOnOutputTruncation: true });
  expect(output.content).toBe("Done.");
  expect(output.guardrails).toMatchObject([
    { guardrailId: "mask-account", stage: "input", action: "redacted" },
    { guardrailId: "mask-account", stage: "output", draftDisposition: "checked", action: "redacted" },
    { guardrailId: "withhold", stage: "output", draftDisposition: "discarded", action: "redacted", severity: "block" }
  ]);
  await controller.complete(record.id, output);
  const stored = await controller.store.get(record.id);
  expect(summarizeDurableRun(stored!).output).toMatchObject({ content: "Done.", guardrails: output.guardrails });
});

// review #4095: an opt-in parallel input guard settles into the run's input outcomes after the run starts collecting
// draft and output outcomes, so a run that also takes the capped-draft path must still report the parallel outcome,
// first, then its draft outcomes.
it("reports a parallel input guard's outcome before capped draft outcomes", async () => {
  const replies = [capped("withhold this draft"), { content: "Done." }];
  const runtime = new OmegaRuntime({
    maxTurns: 3,
    providers: new ProviderRegistry().register({
      id: "local", supports: ["text"],
      async generate() {
        const reply = replies.shift();
        if (!reply) throw new Error("Unexpected extra request");
        return reply;
      }
    }),
    guardrailChecks: [
      { id: "screen", stages: ["input"], executionMode: "parallel", async check() {
        await new Promise((resolve) => setTimeout(resolve, 20)); return { action: "pass" };
      } },
      { id: "withhold", stages: ["output"], check: patternCheck(/withhold/u) }
    ]
  });
  const agent: AgentSpec = {
    id: "account-helper", name: "Account helper", instructions: "Help with accounts.", model: "local",
    guardrails: [
      { id: "screen", description: "Screen the request in parallel", severity: "info" },
      { id: "withhold", description: "Withhold marked text", severity: "block" }
    ]
  };
  const output = await runtime.run(agent, { input: "Check the account." }, { continueOnOutputTruncation: true });
  expect(output.content).toBe("Done.");
  expect(output.guardrails).toHaveLength(2);
  expect(output.guardrails).toMatchObject([
    { guardrailId: "screen", stage: "input" },
    { guardrailId: "withhold", stage: "output", draftDisposition: "discarded" }
  ]);
});
