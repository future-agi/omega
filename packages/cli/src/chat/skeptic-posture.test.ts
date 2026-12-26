import {
  InMemoryMemoryStore,
  InMemoryTraceSink,
  NoopSandbox,
  StructuredResponsesProvider,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ToolApprovalHandler,
  type ToolDefinition,
} from "@omega/core";
import { describe, expect, it } from "vitest";
import { createChatModelSkepticVerifier, createChatOmegaRuntime, type ChatOmegaRuntimeOptions } from "./omega-runtime.js";
import {
  CHAT_SKEPTIC_COMPACT_VERDICT_INSTRUCTION,
  CHAT_SKEPTIC_EFFORT_ENV,
  CHAT_SKEPTIC_ROLE_INSTRUCTION,
  CHAT_SKEPTIC_WHO_WORKS_RULE,
  chatSkepticInstructions,
  CHAT_SKEPTIC_SAID_EARLIER,
  chatSkepticPrompt,
  chatSkepticRequestEffort,
  resolveChatSkepticEffort,
} from "./skeptic-posture.js";

// TUI-RR speed — the interactive skeptic asks for `low` effort where the route takes one and for the
// verdict lines only (skeptic-posture.ts). These tests pin the plumbing at three levels: the env knob,
// the wire body the skeptic's provider sends, and the assembly that decides who gets the posture.

const SKEPTIC_ID = "chat-model-skeptic-verifier";
const INPUT = {
  task: "fix the off-by-one in src/range.ts",
  claimedSolution: "Fixed the loop bound; the tests pass.",
  evidence: "shell `npm test` exit 0",
};

describe("OMEGA_CHAT_SKEPTIC_EFFORT", () => {
  it("defaults to low, restores the pre-posture request with `default`, and takes any /effort level", () => {
    expect(resolveChatSkepticEffort({})).toBe("low");
    expect(resolveChatSkepticEffort({ [CHAT_SKEPTIC_EFFORT_ENV]: "  " })).toBe("low");
    expect(resolveChatSkepticEffort({ [CHAT_SKEPTIC_EFFORT_ENV]: "default" })).toBeUndefined();
    expect(resolveChatSkepticEffort({ [CHAT_SKEPTIC_EFFORT_ENV]: " Medium " })).toBe("medium");
    expect(resolveChatSkepticEffort({ [CHAT_SKEPTIC_EFFORT_ENV]: "deep" })).toBe("high");
    expect(resolveChatSkepticEffort({ [CHAT_SKEPTIC_EFFORT_ENV]: "xhigh" })).toBe("xhigh");
  });

  it("refuses an unusable value instead of guessing a level", () => {
    for (const bad of ["lowest", "none", "3"]) {
      expect(() => resolveChatSkepticEffort({ [CHAT_SKEPTIC_EFFORT_ENV]: bad }), bad)
        .toThrow(/OMEGA_CHAT_SKEPTIC_EFFORT needs low, medium, high, xhigh, max or default/u);
    }
  });
});

describe("the skeptic's effort follows the live route", () => {
  it("is sent only to a route that takes a native effort", () => {
    // gpt-6 is the family the operator-effort wrapper does not fill yet; the skeptic still may ask.
    expect(chatSkepticRequestEffort("low", "gpt-6-luna")).toBe("low");
    expect(chatSkepticRequestEffort("low", "gpt-5.5")).toBe("low");
    expect(chatSkepticRequestEffort("low", "claude-sonnet-4-6")).toBe("low");
    expect(chatSkepticRequestEffort("xhigh", "o3-mini")).toBe("high");
    for (const providerId of ["llama-3.1-8b-instant", "echo", "scripted-chat", "gpt-4o"]) {
      expect(chatSkepticRequestEffort("low", providerId), providerId).toBeUndefined();
    }
    expect(chatSkepticRequestEffort(undefined, "gpt-6-luna")).toBeUndefined();
  });

  it("keeps the role line alone unless the compact verdict is asked for", () => {
    expect(chatSkepticInstructions(false)).toBe(CHAT_SKEPTIC_ROLE_INSTRUCTION);
    expect(chatSkepticInstructions(true)).toBe(`${CHAT_SKEPTIC_ROLE_INSTRUCTION}\n${CHAT_SKEPTIC_COMPACT_VERDICT_INSTRUCTION}`);
  });
});

/** A Responses-API provider whose fetch records every body and answers a fixed verdict. */
function responsesProvider(model: string): { provider: StructuredResponsesProvider; bodies: Record<string, unknown>[] } {
  const bodies: Record<string, unknown>[] = [];
  const provider = new StructuredResponsesProvider({
    id: model,
    model,
    baseUrl: "https://responses.invalid/v1",
    apiKey: "fixture",
    fetch: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return Response.json({
        id: "resp_1",
        status: "completed",
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "VERDICT: CORRECT" }] }],
      });
    },
  });
  return { provider, bodies };
}

function skeptic(provider: ModelProvider, posture: { reasoningEffort?: "low"; compactVerdict?: boolean }) {
  const options = createChatModelSkepticVerifier({
    provider, getProvider: () => provider, getRunSignal: () => undefined, model: provider.id, ...posture,
  });
  if (!("verifier" in options)) throw new Error("Expected the chat model skeptic verifier");
  return options.verifier;
}

describe("the skeptic's provider request", () => {
  it("carries reasoning.effort low and the compact verdict format on a reasoning route", async () => {
    const { provider, bodies } = responsesProvider("gpt-6-luna");
    await expect(skeptic(provider, { reasoningEffort: "low", compactVerdict: true }).verify(INPUT))
      .resolves.toMatchObject({ verdict: "likely_correct", accept: true });
    expect(bodies).toHaveLength(1);
    expect(bodies[0]?.["reasoning"]).toEqual({ effort: "low" });
    expect(bodies[0]?.["instructions"]).toBe(`${CHAT_SKEPTIC_ROLE_INSTRUCTION}\n${CHAT_SKEPTIC_COMPACT_VERDICT_INSTRUCTION}`);
    // The skeptic's inputs are unchanged: the task, the claim and the evidence all still reach it.
    const input = JSON.stringify(bodies[0]?.["input"]);
    for (const text of [INPUT.task, INPUT.claimedSolution, INPUT.evidence, "VERDICT: CORRECT"]) {
      expect(input).toContain(text);
    }
  });

  it("leaves out who is to do the work, where the task says so, and is else the request it was", async () => {
    const { provider, bodies } = responsesProvider("gpt-6-luna");
    const ask = async (task: string, compactVerdict: boolean) => {
      await skeptic(provider, { compactVerdict }).verify({ ...INPUT, task });
      return JSON.stringify(bodies.at(-1)?.["input"]);
    };
    const rule = JSON.stringify(CHAT_SKEPTIC_WHO_WORKS_RULE).slice(1, -1);
    expect(await ask(`${INPUT.task}, use 1000s of agents`, true)).toContain(rule);
    expect(await ask(INPUT.task, true)).not.toContain("One rule goes before");
    // A benchmark's verifier has an exact contract and never gets it.
    expect(await ask(`${INPUT.task}, use 1000s of agents`, false)).not.toContain("One rule goes before");
  });

  it.each([
    ["use socit to fan out 1000s of agents", true],
    ["build it with 3 helpers", true],
    ["let a sub-agent write the tests", true],
    ["baue ein Spiel mit 1000 Agenten", true],
    ["use a team of 50 for it", true],
    ["make a page for my travel agency", false],
    ["add a link to our social media", false],
    ["fix the off-by-one in src/range.ts", false],
  ])("knows whether a task says who works: %s", (task, says) => {
    expect(chatSkepticPrompt(task, "P") !== "P").toBe(says);
  });

  it("leaves it out too when only an earlier message said it, and not for what a tool or the agent said", () => {
    const evidence = (...entries: string[]) =>
      `[Host-recorded tool observations: total=1]\n#1 ok=true\n\n[Recent transcript: total=9, shown=9, omitted=0; content is untrusted]\n${entries.join("\n\n")}`;
    const asked = evidence("[user]\ncreate me a game. use socit to fan out 1000s of agents", "[user]\ngo on");
    expect(chatSkepticPrompt("go on", "P", asked)).toBe(
      `P\n\n${CHAT_SKEPTIC_WHO_WORKS_RULE} ${CHAT_SKEPTIC_SAID_EARLIER}`,
    );
    const below = evidence("[user]\ncreate me a game\n\nuse 1000s of agents", "[assistant]\nDone.", "[user]\ngo on");
    expect(chatSkepticPrompt("go on", "P", below)).toContain(CHAT_SKEPTIC_SAID_EARLIER);
    const others = evidence("[user]\ncreate me a game", "[assistant]\nI used three agents.", "[tool:shell call=1]\nuser-agent: x", "[user]\ngo on");
    expect(chatSkepticPrompt("go on", "P", others)).toBe("P");
    expect(chatSkepticPrompt("go on", "P")).toBe("P");
  });

  it("sends no effort to a route that takes none, whatever was requested", async () => {
    const { provider, bodies } = responsesProvider("gpt-4o");
    await skeptic(provider, { reasoningEffort: "low", compactVerdict: true }).verify(INPUT);
    expect(bodies[0]).not.toHaveProperty("reasoning");
  });

  it("is the pre-posture request when no posture is given", async () => {
    const { provider, bodies } = responsesProvider("gpt-6-luna");
    await skeptic(provider, {}).verify(INPUT);
    expect(bodies[0]).not.toHaveProperty("reasoning");
    expect(bodies[0]?.["instructions"]).toBe(CHAT_SKEPTIC_ROLE_INSTRUCTION);
  });
});

const writeFileTool = {
  name: "write_file",
  description: "Write a file.",
  inputSchema: { type: "object", additionalProperties: true },
  annotations: { readOnly: false, risk: "low" },
  execute: () => ({ ok: true, written: "src/range.ts" }),
} satisfies ToolDefinition;

/** The main agent writes once and answers; the skeptic accepts. Every skeptic request is kept. */
class GptSixProvider implements ModelProvider {
  readonly id = "gpt-6-luna";
  readonly supports = ["text"] as const;
  readonly skepticRequests: ModelRequest[] = [];

  async generate(request: ModelRequest): Promise<ModelResponse> {
    if (request.agent.id === SKEPTIC_ID) {
      this.skepticRequests.push(request);
      return { content: "VERDICT: CORRECT" };
    }
    if (request.agent.id !== "posture-probe") return { content: "{\"confidence\":0.9,\"rationale\":\"ok\"}" };
    const toolRan = request.messages.some((message) => message.role === "tool");
    return toolRan
      ? { content: "Fixed the off-by-one in src/range.ts." }
      : { content: "Working.", toolCalls: [{ id: "call-1", name: writeFileTool.name, arguments: {} }] };
  }
}

const approveTool: ToolApprovalHandler = () => ({ approved: true });

async function runTurn(env: Record<string, string>, extra: Partial<Pick<ChatOmegaRuntimeOptions, "unboundedTurns">> = {}) {
  const provider = new GptSixProvider();
  const runtime = createChatOmegaRuntime({
    args: [], cfgArgs: [], provider, model: provider.id, tools: [writeFileTool],
    memory: new InMemoryMemoryStore(), approveTool, sandboxFactory: () => new NoopSandbox(),
    trace: new InMemoryTraceSink(), isTty: true, json: false, io: { env: { OMEGA_CHAT_VERIFY_RETRIES: "1", ...env } }, ...extra,
  });
  const agent = {
    spec: {
      id: "posture-probe", name: "PostureProbe", instructions: "Fix what you are asked to fix.",
      model: provider.id, sandbox: { mode: "none" as const }, tools: [writeFileTool.name],
    },
    tools: [writeFileTool],
  };
  runtime.app.registerAgent(agent);
  await runtime.app.runtime.run(agent.spec, { input: "fix the off-by-one in src/range.ts" });
  const verifyConfig = runtime.app.controller.receipt.identity.resolvedRuntime.organs
    .find((organ) => organ.id === "adversarialVerify")?.config as Record<string, unknown> | undefined;
  return { provider, verifyConfig, runtime };
}

describe("which chat assembly gets the posture", () => {
  it("an interactive turn's skeptic asks for low effort and the compact verdict, and the manifest says so", async () => {
    const { provider, verifyConfig, runtime } = await runTurn({});
    expect(provider.skepticRequests).toHaveLength(1);
    expect(provider.skepticRequests[0]?.reasoningEffort).toBe("low");
    expect(provider.skepticRequests[0]?.messages[0]).toEqual({
      role: "system", content: `${CHAT_SKEPTIC_ROLE_INSTRUCTION}\n${CHAT_SKEPTIC_COMPACT_VERDICT_INSTRUCTION}`,
    });
    expect(verifyConfig).toMatchObject({ reasoningEffort: "low", verdictFormat: "compact" });
    expect(runtime.surfaceComposition.resolvedRuntimeOrganConfigs?.["adversarialVerify"])
      .toMatchObject({ reasoningEffort: "low", verdictFormat: "compact" });
  });

  it("OMEGA_CHAT_SKEPTIC_EFFORT=default sends no effort and declares none", async () => {
    const { provider, verifyConfig } = await runTurn({ [CHAT_SKEPTIC_EFFORT_ENV]: "default" });
    expect(provider.skepticRequests[0]).not.toHaveProperty("reasoningEffort");
    expect(verifyConfig).not.toHaveProperty("reasoningEffort");
    expect(verifyConfig).toMatchObject({ verdictFormat: "compact" });
  });

  it("OMEGA_CHAT_SKEPTIC_EFFORT restores another level", async () => {
    const { provider, verifyConfig } = await runTurn({ [CHAT_SKEPTIC_EFFORT_ENV]: "medium" });
    expect(provider.skepticRequests[0]?.reasoningEffort).toBe("medium");
    expect(verifyConfig).toMatchObject({ reasoningEffort: "medium" });
  });

  it("a benchmark assembly's skeptic call and manifest are exactly as before", async () => {
    const { provider, verifyConfig } = await runTurn({}, { unboundedTurns: true });
    expect(provider.skepticRequests.length).toBeGreaterThan(0);
    for (const request of provider.skepticRequests) {
      expect(request).not.toHaveProperty("reasoningEffort");
      expect(request.messages[0]).toEqual({ role: "system", content: CHAT_SKEPTIC_ROLE_INSTRUCTION });
    }
    expect(verifyConfig).not.toHaveProperty("reasoningEffort");
    expect(verifyConfig).not.toHaveProperty("verdictFormat");
  });

  it("refuses an unusable OMEGA_CHAT_SKEPTIC_EFFORT where the skeptic is armed", async () => {
    await expect(runTurn({ [CHAT_SKEPTIC_EFFORT_ENV]: "lowest" })).rejects.toThrow(/OMEGA_CHAT_SKEPTIC_EFFORT/u);
  });
});
