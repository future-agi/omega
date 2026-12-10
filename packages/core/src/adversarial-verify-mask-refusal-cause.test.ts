import { afterEach, describe, expect, it } from "vitest";
import {
  OMEGA_ADVERSARIAL_VERIFY_PROTOCOL,
  createModelAdversarialVerifier,
  type AdversarialVerifier
} from "./adversarial-verify.js";
import { ChatCompletionsCompatibleProvider, ProviderRegistry } from "./models.js";
import {
  registerKnownSecretValuesSource,
  resetKnownSecretValuesSourcesForTests
} from "./provider-secret-mask.js";
import { OmegaRuntime } from "./runtime.js";
import { defineTool, ToolRegistry } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec, JsonValue } from "./types.js";

// Synthetic credential value assembled at run time so static secret scanners do not read it as a live key.
// Both providers are Chat Completions adapters over a recording `fetch` with zero network access.
const USER_SECRET = ["sk", "synthetic", "skmask+cause/turn=", "abcdef012345"].join("-");

const SKEPTIC_SYSTEM = "You are an independent skeptic. Reply with a verdict line.";
const PLAIN = {
  instructions: "Follow every workspace verification requirement before answering.",
  userInput: "Check config.txt and summarize its status.",
  toolOutput: "status=ready retries=0",
  finalAnswer: "config.txt reports status=ready."
} as const;

/** The run's `adversarialVerification` receipt, read as the JSON object the runtime records. */
const receiptOf = (output: { readonly metadata?: Record<string, JsonValue> }): Record<string, JsonValue> | undefined =>
  output.metadata?.["adversarialVerification"] as Record<string, JsonValue> | undefined;

afterEach(() => resetKnownSecretValuesSourcesForTests());

function recordingProvider(id: string, reply: (call: number) => Response): { provider: ChatCompletionsCompatibleProvider; bodies: string[] } {
  const bodies: string[] = [];
  const provider = new ChatCompletionsCompatibleProvider({
    id,
    model: `${id}-model`,
    baseUrl: "https://provider.example.invalid/v1",
    fetch: (async (_url: unknown, init?: RequestInit) => {
      bodies.push(String(init?.body ?? ""));
      return reply(bodies.length);
    }) as typeof fetch
  });
  return { provider, bodies };
}

function chatReply(content: string, toolCall?: { id: string; name: string; arguments: Record<string, unknown> }): Response {
  const message: Record<string, unknown> = { role: "assistant", content };
  if (toolCall !== undefined) {
    message["tool_calls"] = [{ id: toolCall.id, type: "function", function: { name: toolCall.name, arguments: JSON.stringify(toolCall.arguments) } }];
  }
  return new Response(JSON.stringify({
    choices: [{ message, finish_reason: toolCall === undefined ? "stop" : "tool_calls" }],
    usage: { prompt_tokens: 10, completion_tokens: 5 }
  }), { status: 200, headers: { "content-type": "application/json" } });
}

/** A model skeptic whose injected `generate` sends the prompt through a recording Chat Completions provider. */
function recordedSkeptic(onError?: "accept" | "block"): { verifier: AdversarialVerifier; bodies: string[] } {
  const skeptic = recordingProvider("skmask-cause-skeptic-provider", () => chatReply("VERDICT: CORRECT"));
  const agent: AgentSpec = { id: "skmask-cause-skeptic", name: "Skeptic", model: skeptic.provider.id, instructions: SKEPTIC_SYSTEM, sandbox: { mode: "none" } };
  const verifier = createModelAdversarialVerifier({
    ...(onError !== undefined ? { onError } : {}),
    generate: async (prompt) => {
      const response = await skeptic.provider.generate({
        agent,
        messages: [{ role: "system", content: SKEPTIC_SYSTEM }, { role: "user", content: prompt }],
        tools: [],
        modalities: ["text"]
      });
      return typeof response.content === "string" ? response.content : JSON.stringify(response.content);
    }
  });
  return { verifier, bodies: skeptic.bodies };
}

/** One agent run: a tool call that reads a fixture, then the final answer, checked by `verifier`. */
async function runWithSkeptic(verifier: AdversarialVerifier, scenario: { instructions: string; userInput: string; toolOutput: string; finalAnswer: string }) {
  const main = recordingProvider("skmask-cause-main-provider", (call) => call === 1
    ? chatReply("", { id: "call-skmask-cause-1", name: "read_config", arguments: { path: "config.txt" } })
    : chatReply(scenario.finalAnswer));
  const tools = new ToolRegistry().register(defineTool({
    name: "read_config",
    description: "Read a synthetic fixture config.",
    inputSchema: { type: "object", properties: { path: { type: "string" } } },
    annotations: { readOnly: true },
    execute: async () => scenario.toolOutput
  }));
  const agent: AgentSpec = {
    id: "skmask-cause-agent", name: "Skmask cause agent", model: main.provider.id,
    instructions: scenario.instructions, tools: ["read_config"], sandbox: { mode: "none" }
  };
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(main.provider), tools, trace, maxTurns: 4, streaming: "off",
    adversarialVerify: { verifier, maxRetries: 0, exhaustion: "deliver_refuted" }
  });
  const output = await runtime.run(agent, { input: scenario.userInput });
  return { output, mainBodies: main.bodies, trace };
}

describe("model skeptic mask-refusal cause", () => {
  it("reports skipped mask_refusal under default onError when a credential source is incomplete and skips generate", async () => {
    registerKnownSecretValuesSource(() => ({ values: [USER_SECRET], complete: false }));
    let generateCalls = 0;
    const verifier = createModelAdversarialVerifier({
      generate: async () => {
        generateCalls += 1;
        return "VERDICT: CORRECT";
      }
    });

    const verdict = await verifier.verify({ task: PLAIN.userInput, claimedSolution: PLAIN.finalAnswer });
    expect(generateCalls).toBe(0);
    expect(verdict).toEqual({
      protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL,
      verdict: "uncertain",
      accept: true,
      verificationUnavailable: "verifier_judgement",
      verifierError: "Error",
      skipped: "mask_refusal"
    });
  });

  it("omits skipped when generate throws an ordinary error or an error with the same message text", async () => {
    for (const thrown of [new Error("provider outage"), new Error("Credential masking withheld protected content.")]) {
      let generateCalls = 0;
      const verifier = createModelAdversarialVerifier({
        generate: async () => {
          generateCalls += 1;
          throw thrown;
        }
      });

      const verdict = await verifier.verify({ task: PLAIN.userInput, claimedSolution: PLAIN.finalAnswer });
      expect(generateCalls).toBe(1);
      expect(verdict).toEqual({
        protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL,
        verdict: "uncertain",
        accept: true,
        verificationUnavailable: "verifier_judgement",
        verifierError: "Error"
      });
      expect(verdict.skipped).toBeUndefined();
      expect(Object.hasOwn(verdict, "skipped")).toBe(false);
    }
  });

  it("reports skipped mask_refusal under onError block when a credential source is incomplete", async () => {
    registerKnownSecretValuesSource(() => ({ values: [USER_SECRET], complete: false }));
    let generateCalls = 0;
    const verifier = createModelAdversarialVerifier({
      onError: "block",
      generate: async () => {
        generateCalls += 1;
        return "VERDICT: CORRECT";
      }
    });

    const verdict = await verifier.verify({ task: PLAIN.userInput, claimedSolution: PLAIN.finalAnswer });
    expect(generateCalls).toBe(0);
    expect(verdict).toEqual({
      protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL,
      verdict: "uncertain",
      accept: false,
      refutation: "adversarial verifier errored (fail-closed)",
      verificationUnavailable: "verifier_judgement",
      verifierError: "Error",
      skipped: "mask_refusal"
    });
  });

  it("records skipped mask_refusal on model.adversarial_verify.accepted under default onError", async () => {
    registerKnownSecretValuesSource(() => ({ values: [USER_SECRET], complete: false }));
    const skeptic = recordedSkeptic();
    const run = await runWithSkeptic(skeptic.verifier, { ...PLAIN, userInput: `${PLAIN.userInput} Use key ${USER_SECRET}.` });

    expect(skeptic.bodies).toHaveLength(0);
    expect(receiptOf(run.output)?.["status"]).toBe("abstained");
    expect(receiptOf(run.output)?.["capability"]).toBe("verifier_judgement");

    const accepted = (await run.trace.list()).filter((event) => event.kind === "model.adversarial_verify.accepted");
    expect(accepted).toHaveLength(1);
    expect(accepted[0]?.data).toMatchObject({
      verificationStatus: "abstained",
      unavailableCapability: "verifier_judgement",
      skipped: "mask_refusal"
    });
  });

  it("omits skipped on model.adversarial_verify.accepted when generate throws an ordinary error", async () => {
    const verifier = createModelAdversarialVerifier({
      generate: async () => {
        throw new Error("upstream timeout");
      }
    });
    const run = await runWithSkeptic(verifier, PLAIN);

    expect(receiptOf(run.output)?.["status"]).toBe("abstained");
    const accepted = (await run.trace.list()).filter((event) => event.kind === "model.adversarial_verify.accepted");
    expect(accepted).toHaveLength(1);
    expect(accepted[0]?.data).toMatchObject({
      verificationStatus: "abstained",
      unavailableCapability: "verifier_judgement"
    });
    expect(Object.hasOwn(accepted[0]!.data, "skipped")).toBe(false);
  });

  it("records skipped mask_refusal on model.adversarial_verify.refuted under onError block", async () => {
    registerKnownSecretValuesSource(() => ({ values: [USER_SECRET], complete: false }));
    const skeptic = recordedSkeptic("block");
    const run = await runWithSkeptic(skeptic.verifier, { ...PLAIN, userInput: `${PLAIN.userInput} Use key ${USER_SECRET}.` });

    expect(skeptic.bodies).toHaveLength(0);
    expect(receiptOf(run.output)?.["status"]).toBe("abstained");

    const refuted = (await run.trace.list()).filter((event) => event.kind === "model.adversarial_verify.refuted");
    expect(refuted).toHaveLength(1);
    expect(refuted[0]?.data).toMatchObject({
      unavailableCapability: "verifier_judgement",
      skipped: "mask_refusal"
    });
  });
});
