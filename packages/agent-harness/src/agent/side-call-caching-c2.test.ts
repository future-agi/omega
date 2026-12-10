// C2: organ side calls (metacognition monitor, model skeptic). Fixture providers only, never live inference.
// Step 0 (root cause), pinned below: a side call is its own single-call request and shares no prefix with the agent's
// request, so it cannot warm or spoil the agent's cache; what changes the agent's prefix is the review's outcome
// (a compact or fresh start rewrites the transcript). `sideCallCaching` (on unless `false`) gives the side calls cache marks, a right-sized
// output allowance and a per-run budget. With `false`, the parity allowance and no cache marks.
import { describe, expect, it } from "vitest";
import {
  AnthropicMessagesProvider, modelCapabilitySetFrom,
  type ModelProvider, type ModelRequest, type RuntimeContextManager
} from "@omega/core";
import { buildOrgans } from "./organs.js";
import { fullProfile } from "./profiles.js";

const INPUT = { task: "Fix the range bound", claimedSolution: "Fixed the bound and ran the tests.", evidence: "range.test.ts passed" };

function organsWith(provider: ModelProvider, sideCallCaching?: unknown) {
  const base = fullProfile().organs;
  return buildOrgans({ provider, organs: (sideCallCaching === undefined ? base : { ...base, sideCallCaching }) as typeof base, env: {} });
}

async function monitor(manager: RuntimeContextManager) {
  return manager.reviewTurn({
    turn: 4, anchor: { systemPrompt: "Follow the task.", goal: INPUT.task, constraints: [] },
    messages: [{ role: "user", content: INPUT.task }], estTokens: 9000,
    repeatCount: 4, repeatedToolKey: "check-range", turnsSinceCoreProgress: 4,
    rotSignals: [], sandboxId: "fixture", lastAction: "check range"
  });
}

async function skeptic(organs: ReturnType<typeof organsWith>) {
  const config = organs.adversarialVerify!;
  if (!("verifier" in config)) throw new Error("Expected the default model skeptic");
  return config.verifier.verify(INPUT);
}

function capture(effort: "yes" | "no" | "unknown" = "unknown") {
  const seen: ModelRequest[] = [];
  const provider: ModelProvider = {
    id: "capture", supports: ["text"], honorsMaxOutputTokens: true,
    capabilities: modelCapabilitySetFrom({ reasoningEffort: effort }, "endpoint"),
    async generate(request) {
      seen.push(request);
      return { content: request.agent.id === "harness-skeptic" ? "VERDICT: CORRECT" : '{"confidence":0.9,"rationale":"checked"}' };
    }
  };
  return { provider, seen };
}

function anthropic() {
  const bodies: Record<string, unknown>[] = [];
  const fetchImpl: typeof fetch = async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return Response.json({ id: "m", type: "message", role: "assistant", content: [{ type: "text", text: "VERDICT: CORRECT" }], stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 10 } });
  };
  const provider = new AnthropicMessagesProvider({ id: "fixture-route", model: "fixture-model", baseUrl: "https://fixture.invalid/v1", apiKey: "fixture", fetch: fetchImpl, authMode: "apiKey", token: () => "fixture", maxTokens: 32000 });
  Object.defineProperty(provider, "stream", { value: undefined });
  return { provider, bodies };
}

const hasCacheMark = (body: unknown): boolean => JSON.stringify(body).includes('"cache_control"');

describe("C2 side calls: option false is the pre-default behavior (control)", () => {
  it("sends the parity allowance and no cache marks, when the option is false", async () => {
    for (const option of [false]) {
      const { provider, bodies } = anthropic();
      Object.defineProperty(provider, "capabilities", { value: modelCapabilitySetFrom({ reasoningEffort: "unknown" }, "endpoint") });
      const organs = organsWith(provider, option);
      await skeptic(organs);
      await monitor(organs.contextManager!);
      expect(bodies).toHaveLength(2);
      expect(bodies.map((body) => body["max_tokens"])).toEqual([16384, 16384]);
      expect(bodies.some(hasCacheMark)).toBe(false);
    }
  });

  it("a side call leaves the agent's own request prefix alone (the root cause is not the side call)", async () => {
    const { provider, bodies } = anthropic();
    const main: ModelRequest = {
      agent: { id: "main", name: "Main", instructions: "Answer the task.", model: provider.id },
      messages: [{ role: "user", content: "q1" }, { role: "assistant", content: "a1" }, { role: "user", content: "q2" }],
      tools: [], modalities: ["text"]
    };
    await provider.generate(main);
    await skeptic(organsWith(provider));
    await provider.generate({ ...main, messages: [...main.messages, { role: "assistant", content: "a2" }, { role: "user", content: "q3" }] });
    const [before, , after] = bodies as { system: unknown; messages: unknown[] }[];
    expect(JSON.stringify(after!.system)).toBe(JSON.stringify(before!.system));
    expect(JSON.stringify(after!.messages.slice(0, 2))).toBe(JSON.stringify(before!.messages.slice(0, 2)));
  });
});

describe("C2 side calls: sideCallCaching", () => {
  it("(a) marks the side calls' stable prefix for the cache", async () => {
    const { provider, bodies } = anthropic();
    const organs = organsWith(provider, true);
    await skeptic(organs);
    await monitor(organs.contextManager!);
    expect(bodies).toHaveLength(2);
    expect(bodies.every(hasCacheMark)).toBe(true);
  });

  it("(c) right-sizes the output allowance by side-call kind, and keeps a reasoning route's allowance", async () => {
    const plain = capture("no");
    const organs = organsWith(plain.provider, true);
    await skeptic(organs);
    await monitor(organs.contextManager!);
    const byAgent = Object.fromEntries(plain.seen.map((request) => [request.agent.id, request.maxOutputTokens]));
    expect(byAgent["harness-metacognition"]).toBe(1024);
    expect(byAgent["harness-skeptic"]).toBe(4096);

    const reasoning = capture("yes");
    const reasoningOrgans = organsWith(reasoning.provider, true);
    await skeptic(reasoningOrgans);
    await monitor(reasoningOrgans.contextManager!);
    expect(reasoning.seen.map((request) => request.maxOutputTokens)).toEqual([4096, 4096]);
  });

  it("(d) stops further side calls at the budget and says so", async () => {
    const { provider, seen } = capture();
    const events: unknown[] = [];
    const organs = organsWith(provider, { budget: 2, onSideCall: (event: unknown) => events.push(event) });
    expect((await skeptic(organs)).accept).toBe(true);
    expect((await skeptic(organs)).accept).toBe(true);
    const refused = await skeptic(organs);
    expect(seen).toHaveLength(2);
    expect(refused).toMatchObject({ accept: false, verificationUnavailable: "verifier_judgement" });
    expect(events).toEqual([
      expect.objectContaining({ status: "sent", used: 1, budget: 2 }),
      expect.objectContaining({ status: "sent", used: 2, budget: 2 }),
      expect.objectContaining({ status: "refused", used: 2, budget: 2 })
    ]);
    expect(organs.sideCalls?.snapshot()).toMatchObject({ used: 2, refused: 1, budget: 2 });
  });
});

describe("C2 side calls: the option changes cost, not behavior", () => {
  it("gives the same verdict, confidence source and decision on a scripted fixture, on and off", async () => {
    const outcome = async (option: unknown) => {
      const { provider } = capture("no");
      const organs = organsWith(provider, option);
      const review = await monitor(organs.contextManager!);
      return { verdict: await skeptic(organs), fokSource: review.fokSource, decision: review.decision };
    };
    expect(await outcome(true)).toEqual(await outcome(undefined));
  });
});
