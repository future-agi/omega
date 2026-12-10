// The executed verifier on a routed boot: a hard per-task budget over an OpenAI-compatible route.
//
// Measured on a routed `omega os serve` boot (2026-10-25): the managed deployment gives the workspace agent a
// block-mode budget with no reserveOutputTokens; the executed verifier's contract call sets no maxOutputTokens; the
// route declared no output limit, so the ledger sent `max_tokens` 1,024; gemini-3.5-flash spent 842-982 of it
// reasoning and the contract came back cut off (finish_reason `length`). extractContract threw "verification-contract
// extractor returned malformed output", the strict verifier refuted the agent's work with the withheld text, all four
// attempts repeated it, and the run ended AdversarialVerificationExhaustedError.
//
// This row is that chain with no network: the wire answers the no-tools contract request cut off below 2,048 tokens
// (a 1,024 cap can never fit it; the same boot measured 1,035-2,878 reasoning tokens when uncapped) and in full
// otherwise. It uses only names that exist before the fix.
import { describe, expect, it } from "vitest";
import { OmegaRuntime } from "./runtime.js";
import { ProviderRegistry, createProviderFromModel } from "./models.js";
import { ToolRegistry } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import { createSpendBudgetLedger, createSpendBudgetedModelProvider, type OmegaSpendBudgetPolicy } from "./spend-budget.js";
import type { AgentSpec, Sandbox, SandboxCommandResult } from "./index.js";

const MODEL = "openrouter:google/gemini-3.5-flash";
const TASK = "Run `omega --dry-run`; for input `unchanged`, stdout must be exactly `unchanged`.";
const CONTRACT = JSON.stringify({
  deliverables: [],
  statedCheck: null,
  properties: [{ kind: "io_example", driver: "omega --dry-run", input: "unchanged", expectedOutput: "unchanged" }],
  requiredMechanisms: [TASK],
  mechanismGroundings: [{ mechanism: TASK, check: { kind: "property", index: 0 } }],
  sizeLimits: []
});
/** Below this cap the model's thinking leaves no room for the contract (measured: at most 1,024 never fits). */
const CONTRACT_FITS_AT = 2_048;
// A managed deployment's default per-task budget on a routed boot: tokens and dollars, no reserveOutputTokens.
const POLICY: OmegaSpendBudgetPolicy = {
  mode: "block",
  maxRunTokens: 500_000,
  maxRunUsd: 2,
  priceTable: { [MODEL]: { inputPerMillionUsd: 1.5, outputPerMillionUsd: 9 } }
};

interface WireRequest {
  readonly contract: boolean;
  readonly stream: boolean;
  readonly maxTokens: number | undefined;
  readonly tools: number;
}

function jsonReply(content: string, finishReason: string, completionTokens: number, reasoningTokens: number): Response {
  return new Response(
    JSON.stringify({
      id: "gen-1",
      model: "google/gemini-3.5-flash",
      choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: finishReason }],
      usage: {
        prompt_tokens: 900,
        completion_tokens: completionTokens,
        total_tokens: 900 + completionTokens,
        completion_tokens_details: { reasoning_tokens: reasoningTokens }
      }
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
}

function sseReply(content: string): Response {
  const chunks = [
    { choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 600, completion_tokens: 40, total_tokens: 640 } }
  ];
  return new Response(`${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`, {
    status: 200,
    headers: { "content-type": "text/event-stream" }
  });
}

/** A wire shaped like gemini-3.5-flash through OpenRouter, recording every request it answered. */
function geminiFlashWire() {
  const requests: WireRequest[] = [];
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      readonly max_tokens?: number;
      readonly stream?: boolean;
      readonly tools?: readonly unknown[];
      readonly messages?: ReadonlyArray<{ readonly content?: unknown }>;
    };
    const contract = (body.messages ?? []).some(
      (message) => typeof message.content === "string" && message.content.includes("verification-contract extractor")
    );
    requests.push({ contract, stream: body.stream === true, maxTokens: body.max_tokens, tools: body.tools?.length ?? 0 });
    if (contract) {
      const cap = body.max_tokens;
      return cap !== undefined && cap < CONTRACT_FITS_AT
        ? jsonReply(CONTRACT.slice(0, 120), "length", cap - 4, cap - 120)
        // The executed verifier's internal calls stream (generateViaStream), so the contract extraction arrives as SSE.
        : body.stream === true ? sseReply(CONTRACT) : jsonReply(CONTRACT, "stop", 1_300, 1_050);
    }
    const answer = "Ran `omega --dry-run` with input `unchanged`; stdout is exactly `unchanged`.";
    return body.stream === true ? sseReply(answer) : jsonReply(answer, "stop", 40, 0);
  }) as unknown as typeof fetch;
  return { requests, fetchImpl };
}

/** An isolated-attempt sandbox whose property check passes, as a disposable verifier container would. */
function verifierSandboxFixture() {
  const state = { attempts: 0, disposals: 0, propertyRuns: 0 };
  const sandbox: Sandbox = {
    mode: "docker",
    async run(command): Promise<SandboxCommandResult> {
      const script = command.args?.at(-1) ?? "";
      if (script.includes("OMEGA_V_SNAPSHOT=")) {
        return { exitCode: 0, stdout: "OMEGA_V_SNAPSHOT=/tmp/omega-executed-spec.route-budget\n", stderr: "", timedOut: false };
      }
      if (script.includes("canonical_d=")) {
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
      }
      if (script.includes("OMEGA_PROP=")) {
        state.propertyRuns += 1;
        return { exitCode: 0, stdout: "OMEGA_V_OK\n", stderr: "", timedOut: false };
      }
      return { exitCode: 1, stdout: "unexpected verifier command", stderr: "", timedOut: false };
    },
    async readFile() { return ""; },
    async writeFile() {},
    async listFiles() { return []; },
    async beginExecutedVerificationAttempt() {
      state.attempts += 1;
      return { sandbox, workspaceRoot: "/app", dispose: async () => { state.disposals += 1; } };
    }
  };
  const agentSandbox: Sandbox = {
    ...sandbox,
    async run() {
      throw new Error("host-owned verifier checks must not use the agent sandbox view");
    }
  };
  return { sandbox, agentSandbox, state };
}

const agent: AgentSpec = {
  id: "workspace-agent",
  name: "Workspace agent",
  instructions: "Solve it.",
  model: MODEL,
  tools: [],
  sandbox: { mode: "local", root: "/tmp" }
};

describe("executed verifier under a routed boot's hard budget on openrouter:google/gemini-3.5-flash", () => {
  it("verifies the root account on the first attempt, with the contract request sent at max_tokens 8,192", async () => {
    const wire = geminiFlashWire();
    const fixture = verifierSandboxFixture();
    // A shared ledger is how a routed boot binds the provider (the executor's hard spend ledger): the runtime refuses
    // a hard budget with a verifier over an unbound provider.
    const provider = createSpendBudgetedModelProvider(
      createProviderFromModel(MODEL, { apiKey: "k", env: { OMEGA_MODEL_RETRY: "off" }, fetch: wire.fetchImpl }),
      createSpendBudgetLedger({ policy: POLICY })
    );
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry(),
      trace,
      spendBudget: POLICY,
      sandboxFactory: () => fixture.agentSandbox,
      executedVerifierSandboxFactory: () => fixture.sandbox,
      // The strict profile: an extraction failure refutes (fail-closed) instead of abstaining. Three repair rounds,
      // so four attempts, as on the measured boot.
      adversarialVerify: { mode: "executed_spec", onError: "block", maxRetries: 3 }
    });

    const output = await runtime.run(agent, { input: TASK, sessionId: "executed-verifier-route-budget" });

    expect(output.metadata?.adversarialVerification).toMatchObject({ status: "verified", mode: "executed_spec" });
    const kinds = trace.events.map((event) => event.kind);
    expect(kinds.filter((kind) => kind === "model.adversarial_verify.refuted")).toHaveLength(0);
    expect(kinds.filter((kind) => kind === "model.adversarial_verify.accepted")).toHaveLength(1);
    expect(kinds).not.toContain("model.adversarial_verify.exhausted");

    const contractRequests = wire.requests.filter((request) => request.contract);
    expect(contractRequests).toEqual([{ contract: true, stream: true, maxTokens: 8_192, tools: 0 }]);
    // No repair retry: one agent turn, one contract extraction, one isolated attempt that ran the property.
    expect(wire.requests.filter((request) => !request.contract)).toHaveLength(1);
    expect(fixture.state).toEqual({ attempts: 1, disposals: 1, propertyRuns: 1 });

    // Every call the ledger reserved, the agent's own turn included, got the route-derived allowance.
    const reserved = trace.events.filter((event) => event.kind === "model.spend_budget.reserved");
    expect(reserved.length).toBeGreaterThanOrEqual(2);
    for (const event of reserved) {
      expect((event.data as { maxOutputTokens?: number }).maxOutputTokens).toBe(8_192);
    }
    expect(wire.requests.every((request) => request.maxTokens === 8_192)).toBe(true);
  });
});
