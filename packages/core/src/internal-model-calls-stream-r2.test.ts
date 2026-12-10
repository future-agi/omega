// The review output cap holds through router and fallback composites over generate-only layers; a verifier's
// error label never throws and never carries message text; and the remaining internal calls stream.
import { describe, expect, it } from "vitest";
import { createModelAdversarialVerifier, OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, type AdversarialVerifier } from "./adversarial-verify.js";
import { runExecutedRealityGate } from "./executed-reality-gate.js";
import { modelRouter } from "./framework.js";
import { createInternalReviewModelProvider, createMetacognitionFromProvider } from "./metacognition-port.js";
import { memoryExtractionCompletionFromProvider } from "./memory-extraction-provider.js";
import { withModelFallbacks } from "./model-fallbacks.js";
import { ProviderRegistry } from "./models.js";
import { createModelSupportJudge } from "./research-grounding.js";
import { OmegaRuntime } from "./runtime.js";
import { createSemanticDistillerFromProvider } from "./semantic-distiller-port.js";
import { createModelBidderProvider } from "./society-default-bidder.js";
import { formSociety } from "./society-emergence.js";
import { decomposeSocietyGoal } from "./society-goal-planner.js";
import { createSpendBudgetLedger, createSpendBudgetedModelProvider } from "./spend-budget.js";
import { collectModelStream } from "./streaming.js";
import { ToolRegistry } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import { llmNodeDecomposer } from "./verified-tree-society-adapter.js";
import type { AgentSpec, ModelProvider, ModelRequest, ModelResponse, ModelStreamEvent } from "./types.js";

const judge: AgentSpec = { id: "judge", name: "judge", instructions: "Judge.", model: "recording" };
const request = (id = "judge"): ModelRequest => ({ agent: { ...judge, id }, messages: [{ role: "user", content: "hi" }], tools: [], modalities: ["text"] });

interface Call { readonly method: "generate" | "stream"; readonly agentId: string; readonly cap: number | undefined }

/** Records which method each request reached and its output cap; stream() answers with one completed event. */
function recordingProvider(reply: (request: ModelRequest) => string): ModelProvider & { calls: Call[] } {
  const calls: Call[] = [];
  return {
    id: "recording",
    supports: ["text"],
    calls,
    async generate(request) {
      calls.push({ method: "generate", agentId: request.agent.id, cap: request.maxOutputTokens });
      return { content: reply(request) };
    },
    async *stream(request): AsyncIterable<ModelStreamEvent> {
      calls.push({ method: "stream", agentId: request.agent.id, cap: request.maxOutputTokens });
      yield { kind: "model.stream.completed", response: { content: reply(request) } };
    }
  };
}

/** A caller's layer that replaces only generate (a meter): `Object.create(transport, { generate })`, stream inherited. */
function generateOnlyLeaf(transport: ModelProvider, id: string): ModelProvider & { generated: (number | undefined)[] } {
  const generated: (number | undefined)[] = [];
  const leaf = Object.create(transport, {
    id: { value: id },
    honorsMaxOutputTokens: { value: true },
    generated: { value: generated },
    generate: { value: (input: ModelRequest) => { generated.push(input.maxOutputTokens); return transport.generate(input); } }
  }) as ModelProvider & { generated: (number | undefined)[] };
  return leaf;
}

const ASSESSMENT = '{"confidence":0.7,"rationale":"checked"}';

describe("the review output cap holds through router and fallback composites over generate-only layers", () => {
  it("a router over a generate-only leaf: the review provider's stream() reaches the leaf's generate with the review cap", async () => {
    const transport = recordingProvider(() => ASSESSMENT);
    const leaf = generateOnlyLeaf(transport, "leaf");
    const review = createInternalReviewModelProvider(modelRouter({ providers: [leaf] }));
    expect(review.stream).toBeTypeOf("function");
    const response = await collectModelStream(review.stream!(request()));
    expect(response.content).toBe(ASSESSMENT);
    expect(leaf.generated).toEqual([16_384]);
    expect(transport.calls).toEqual([{ method: "generate", agentId: "judge", cap: 16_384 }]);
  });

  it("a fallback over generate-only leaves: the review provider's stream() reaches the primary's generate with the review cap", async () => {
    const transport = recordingProvider(() => ASSESSMENT);
    const primary = generateOnlyLeaf(transport, "primary");
    const secondary = generateOnlyLeaf(transport, "secondary");
    const review = createInternalReviewModelProvider(withModelFallbacks(primary, [secondary]));
    expect(review.stream).toBeTypeOf("function");
    const response = await collectModelStream(review.stream!(request()));
    expect(response.content).toBe(ASSESSMENT);
    expect(primary.generated).toEqual([16_384]);
    expect(secondary.generated).toEqual([]);
    expect(transport.calls).toEqual([{ method: "generate", agentId: "judge", cap: 16_384 }]);
  });

  it("the confidence check through a router or a fallback over a generate-only leaf applies the review cap and never streams past it", async () => {
    for (const build of [
      (leaf: ModelProvider) => modelRouter({ providers: [leaf] }),
      (leaf: ModelProvider) => withModelFallbacks(leaf, [])
    ]) {
      const transport = recordingProvider(() => ASSESSMENT);
      const leaf = generateOnlyLeaf(transport, "leaf");
      const port = createMetacognitionFromProvider(build(leaf), { ...judge, id: "meta" });
      expect(await port.assessConfidence("goal", { admitted: [], lastAction: "read" })).toEqual({ confidence: 0.7, rationale: "checked" });
      expect(leaf.generated).toEqual([16_384]);
      expect(transport.calls.map((call) => call.method)).toEqual(["generate"]);
    }
  });
});

describe("a custom verifier's verifierError reaches the trace only as a class and code", () => {
  class DoneProvider implements ModelProvider {
    readonly id = "done-model";
    readonly supports = ["text"] as const;
    calls = 0;
    async generate(): Promise<ModelResponse> {
      this.calls += 1;
      return { content: `answer attempt ${this.calls}` };
    }
  }
  const agent: AgentSpec = { id: "v-agent", name: "V", instructions: "Solve it.", model: "done-model", tools: [], sandbox: { mode: "none" } };

  async function refutedData(verifierError: string): Promise<Record<string, unknown>[]> {
    let n = 0;
    const verifier: AdversarialVerifier = {
      async verify() {
        n += 1;
        return n === 1
          ? { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_wrong", accept: false, refutation: "off-by-one", verifierError }
          : { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_correct", accept: true };
      }
    };
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new DoneProvider()), tools: new ToolRegistry(), trace, maxTurns: 6,
      adversarialVerify: { verifier, exhaustion: "fail_closed" }
    });
    await runtime.run(agent, { input: "do it", sessionId: "verifier-error" });
    const events = await trace.list();
    expect(JSON.stringify(events)).not.toContain("sk-live-0123456789");
    return events.filter((event) => event.kind === "model.adversarial_verify.refuted").map((event) => event.data as Record<string, unknown>);
  }

  it("message text from a custom verifier is dropped; a class and code is kept", async () => {
    const dropped = await refutedData("Error: token sk-live-0123456789 rejected by https://vendor.invalid/v1");
    expect(dropped.length).toBe(1);
    expect(Object.hasOwn(dropped[0]!, "verifierError")).toBe(false);
    const kept = await refutedData("TypeError UND_ERR_SOCKET");
    expect(kept.map((data) => data["verifierError"])).toEqual(["TypeError UND_ERR_SOCKET"]);
  });
});

describe("the verifier's error label never throws, so a hostile error still degrades the organ", () => {
  const input = { task: "t", claimedSolution: "s" } as never;
  const abstained = (verifierError: string) => ({
    protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "uncertain", accept: true, verificationUnavailable: "verifier_judgement", verifierError
  });

  it("a Proxy error whose every trap throws", async () => {
    const trap = () => { throw new Error("trap"); };
    const hostile = new Proxy(new TypeError("fetch failed"), { get: trap, getOwnPropertyDescriptor: trap, getPrototypeOf: trap, has: trap, ownKeys: trap });
    const verifier = createModelAdversarialVerifier({ generate: async () => { throw hostile; } });
    expect(await verifier.verify(input)).toEqual(abstained("Error"));
    const blocked = await createModelAdversarialVerifier({ generate: async () => { throw hostile; }, onError: "block" }).verify(input);
    expect(blocked).toMatchObject({ accept: false, verdict: "uncertain", verificationUnavailable: "verifier_judgement", verifierError: "Error" });
  });

  it("an error whose name, code and cause are throwing accessors", async () => {
    const error = new TypeError("fetch failed");
    for (const key of ["name", "code", "cause"]) Object.defineProperty(error, key, { get() { throw new Error(`${key} getter`); } });
    const verifier = createModelAdversarialVerifier({ generate: async () => { throw error; } });
    expect(await verifier.verify(input)).toEqual(abstained("Error"));
  });

  it("an inherited class name and an own or cause code still label the error", async () => {
    const socket = Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }) });
    expect(await createModelAdversarialVerifier({ generate: async () => { throw socket; } }).verify(input)).toEqual(abstained("TypeError UND_ERR_SOCKET"));
    const own = Object.assign(new RangeError("x"), { code: "ERR_OUT_OF_RANGE" });
    expect(await createModelAdversarialVerifier({ generate: async () => { throw own; } }).verify(input)).toEqual(abstained("RangeError ERR_OUT_OF_RANGE"));
  });
});

const methodsOf = (provider: { calls: Call[] }, agentId: string): string[] =>
  provider.calls.filter((call) => call.agentId === agentId).map((call) => call.method);

describe("the remaining internal calls stream: reality gate, society, distiller and research grounding", () => {
  it("the reality verifier and refuter call stream() to author their check script", async () => {
    const provider = recordingProvider(() => "```bash\necho 'REALITY_VERDICT: PASS'\n```");
    const execute = async () => ({ exitCode: 0, stdout: "REALITY_VERDICT: PASS\n", stderr: "" });
    await runExecutedRealityGate({ instruction: "Print the verdict.", model: provider, execute });
    await runExecutedRealityGate({ instruction: "Print the verdict.", model: provider, execute, stance: "refute" });
    expect(methodsOf(provider, "omega-reality-verifier")).toEqual(["stream"]);
    expect(methodsOf(provider, "omega-reality-refuter")).toEqual(["stream"]);
  });

  it("emergence bids, the model bidder, the society goal planner and the tree decomposer call stream()", async () => {
    const bids = recordingProvider(() => '{"fitScore":70,"rationale":"fits"}');
    await formSociety({ goal: "Write the report.", candidates: [{ id: "c1", name: "Writer", capabilities: "prose" }],
      roles: [{ name: "writer", description: "writes the report" }], provider: bids });
    expect(methodsOf(bids, "society-emergence-orchestrator")).toEqual(["stream"]);

    const asked = recordingProvider(() => '{"scores":[{"id":"c1","fitScore":70,"rationale":"fits"}]}');
    const bidder = createModelBidderProvider(asked, { candidates: [{ id: "c1", name: "Qux", capabilities: "zzz" }] });
    await bidder.generate({ ...request("bidder"), messages: [{ role: "user", content:
      "GOAL: Plan the vwxy.\nROLE: vwxy\nROLE DESCRIPTION: does vwxy\nCANDIDATE ID: c1" }] });
    expect(methodsOf(asked, "bidder")).toEqual(["stream"]);

    const planner = recordingProvider(() => JSON.stringify({ mode: "society", rationale: "two steps", subtasks: [
      { id: "one", objective: "Gather the facts", role: "explore", dependsOn: [], successCriterion: "facts" },
      { id: "two", objective: "Write the report", role: "implement", dependsOn: ["one"], successCriterion: "report" }
    ] }));
    await decomposeSocietyGoal({ taskInstruction: "Gather the facts, then write the report.", model: planner,
      preferDecomposition: true, refuseInstructionDecomposition: true });
    expect(methodsOf(planner, "society-goal-planner")).toEqual(["stream"]);

    const tree = recordingProvider(() => '[{"goal":"one. Done when: x"},{"goal":"two. Done when: y"}]');
    await llmNodeDecomposer({ model: tree })({ id: "n1", goal: "Do it.", depth: 0 } as never);
    expect(methodsOf(tree, "omega-tree-decomposer")).toEqual(["stream"]);
  });

  it("semantic distillation and the citation judge call stream()", async () => {
    const distiller = recordingProvider(() => '[{"lesson":"set upstream","sourceIds":["e1"],"importance":0.7}]');
    await createSemanticDistillerFromProvider(distiller, { ...judge, id: "distiller" }).distill([{ id: "e1", content: "push rejected" }], "goal");
    expect(methodsOf(distiller, "distiller")).toEqual(["stream"]);
    const citations = recordingProvider(() => "SUPPORTED. It says so.");
    expect(await createModelSupportJudge(citations)("The sky is blue.", "The sky is blue.")).toBe("supported");
    expect(methodsOf(citations, "omega-citation-judge")).toEqual(["stream"]);
  });
});

describe("a provider bound to a blocking spend ledger keeps generate for the internal calls that check one", () => {
  // A free, hard-budget-capable recording provider with stream(), wrapped in a blocking ledger: the wrapper
  // has stream() too, so only the sites' ledger rule (`stream: spendBudgetLedgerForProvider(p) === undefined`)
  // keeps them on generate.
  const budgeted = (reply: (request: ModelRequest) => string) => {
    const physical = Object.assign(recordingProvider(reply), {
      billing: "free" as const,
      honorsMaxOutputTokens: true,
      hardBudget: { estimateInputTokens: () => 10 }
    });
    const ledger = createSpendBudgetLedger({ policy: { maxRunTokens: 1_000_000, reserveOutputTokens: 1_024 } });
    const provider = createSpendBudgetedModelProvider(physical, ledger);
    expect(provider.stream).toBeTypeOf("function");
    return { physical, provider };
  };

  const sites: readonly { readonly name: string; readonly agentId: string; readonly reply: string; readonly run: (provider: ModelProvider) => Promise<unknown> }[] = [
    { name: "memory extraction", agentId: "omega-memory-extractor", reply: '{"facts":[]}',
      run: (provider) => memoryExtractionCompletionFromProvider(provider)("Extract the facts.") },
    { name: "the society goal planner", agentId: "society-goal-planner", reply: JSON.stringify({ mode: "society", rationale: "two steps", subtasks: [
      { id: "one", objective: "Gather the facts", role: "explore", dependsOn: [], successCriterion: "facts" },
      { id: "two", objective: "Write the report", role: "implement", dependsOn: ["one"], successCriterion: "report" }
    ] }), run: (model) => decomposeSocietyGoal({ taskInstruction: "Gather the facts, then write the report.", model,
      preferDecomposition: true, refuseInstructionDecomposition: true }) },
    { name: "semantic distillation", agentId: "distiller", reply: '[{"lesson":"set upstream","sourceIds":["e1"],"importance":0.7}]',
      run: (provider) => createSemanticDistillerFromProvider(provider, { ...judge, id: "distiller" }).distill([{ id: "e1", content: "push rejected" }], "goal") }
  ];

  it.each(sites)("$name calls generate(), not stream()", async ({ agentId, reply, run }) => {
    const { physical, provider } = budgeted(() => reply);
    await run(provider);
    expect(methodsOf(physical, agentId)).toEqual(["generate"]);
  });
});
