import { describe, expect, it } from "vitest";
import { OmegaRuntime, ProviderRegistry, RuntimeContextManager, ToolRegistry, defineTool } from "./index.js";
import { createMetacognitionFromProvider } from "./metacognition-port.js";
import { createVertexGeminiStreamingProvider } from "./vertex-gemini-stream.js";

/** The native route streams internal calls: answer its stream URL with the same reply as one SSE chunk. */
const vertexReply = (url: unknown, reply: unknown): Response => String(url).includes(":streamGenerateContent")
  ? new Response(`data: ${JSON.stringify(reply)}\n\n`, { headers: { "content-type": "text/event-stream" } })
  : Response.json(reply);

const options = { serviceAccount: { client_email: "fixture@example.invalid", private_key: "unused" },
  project: "fixture", location: "global", model: "gemini-3.5-flash", reasoningEffort: "medium", tokenSource: async () => "fixture-token" };
const judgeInstructions = "Assess current evidence for the task. Preserve the stated criteria.";

describe("current metacognition evidence reaches the native provider", () => {
  it.each([undefined, "TASK_POLICY: preserve the task scope"])("keeps the provider item cap with anchor %s", async (anchor) => {
    let requestText = "";
    const provider = createVertexGeminiStreamingProvider({ ...options, fetch: async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      requestText = JSON.stringify(body["contents"]);
      return Response.json({ candidates: [{ content: { parts: [{ text: '{"confidence":0.8,"rationale":"Current evidence observed."}' }] }, finishReason: "STOP" }] });
    } });
    const port = createMetacognitionFromProvider(provider, { id: "monitor", name: "Monitor", model: provider.id, instructions: judgeInstructions });
    await port.assessConfidence("Keep the current goal", {
      admitted: [
        ...Array.from({ length: 10 }, (_, i) => `DIRECT_OBS_${i}: evidence`),
        ...(anchor === undefined ? [] : [anchor, anchor]),
      ],
      ...(anchor === undefined ? {} : { anchor }),
      lastAction: "inspect_fixture",
    });
    expect(requestText.match(/DIRECT_OBS_/g)).toHaveLength(anchor === undefined ? 8 : 7);
    for (let i = 0; i < 10; i++) {
      if (i >= (anchor === undefined ? 2 : 3)) expect(requestText).toContain(`DIRECT_OBS_${i}:`);
      else expect(requestText).not.toContain(`DIRECT_OBS_${i}:`);
    }
    if (anchor !== undefined) expect(requestText.match(/TASK_POLICY:/g)).toHaveLength(1);
  });

  it("uses recent evidence, pins the structured task policy, and never sends the system prompt", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const provider = createVertexGeminiStreamingProvider({ ...options, fetch: async (url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      bodies.push(body);
      const currentEvidence = JSON.stringify(body).includes("OBS_19: source verified");
      const text = JSON.stringify({ confidence: currentEvidence ? 0.8 : 0.1, rationale: currentEvidence ? "Current evidence observed" : "No current source evidence" });
      return vertexReply(url, { candidates: [{ content: { parts: [{ text }] }, finishReason: "STOP" }] });
    } });
    const manager = new RuntimeContextManager({ windowMax: 100_000,
      thresholds: { compactAtTokenFraction: 0.9, consolidateAtEpisodicPressure: 1_000_000,
        stuckRepeatCount: 4, stallTurns: 6, maxFreshStarts: 3, lowConfidence: 0.6 },
      metacognition: createMetacognitionFromProvider(provider, {
        id: "monitor", name: "Monitor", instructions: judgeInstructions, model: provider.id,
      }),
    });
    const result = await manager.reviewTurn({ turn: 10,
      anchor: { systemPrompt: "SYSTEM_PROMPT: you are a careful workspace agent.", goal: "CURRENT_GOAL: review the workspace",
        constraints: ["TASK_POLICY: only cite observed source evidence."] },
      messages: [
        { role: "system", content: "SYSTEM_PROMPT: you are a careful workspace agent." },
        ...Array.from({ length: 20 }, (_, i) => ({ role: "user" as const, content: `OBS_${String(i).padStart(2, "0")}: ${i === 19 ? "source verified" : "historical observation"}` })),
      ],
      // A second identical turn is the trouble signal that earns a model FOK call.
      estTokens: 200, recallCoverage: 1, rotSignals: [], repeatedToolKey: "file_read", repeatCount: 2, turnsSinceCoreProgress: 0,
      sandboxId: "fixture", lastAction: "file_read", lastOutcome: "file_read: ok",
    });
    expect(result.fok).toBe(0.9);
    expect(result.fokSource).toBe("model");
    expect(result.decision.action).toBe("continue");
    expect(bodies).toHaveLength(1);
    expect(bodies[0]?.["systemInstruction"]).toEqual({ parts: [{ text: judgeInstructions }] });
    const text = JSON.stringify(bodies[0]?.["contents"]);
    expect(text).toContain("CURRENT_GOAL: review the workspace");
    expect(text).toContain("TASK_POLICY: only cite observed source evidence.");
    expect(text.match(/TASK_POLICY:/g)).toHaveLength(1);
    expect(JSON.stringify(bodies[0])).not.toContain("SYSTEM_PROMPT:");
    for (let i = 0; i < 20; i++) {
      if (i >= 13) expect(text).toContain(`OBS_${i}:`);
      else expect(text).not.toContain(`OBS_${String(i).padStart(2, "0")}:`);
    }
    expect(bodies[0]?.["generationConfig"]).toMatchObject({ thinkingConfig: { thinkingLevel: "MEDIUM" } });
  });

  it("reports the current runtime tools and their real result statuses to the monitor", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    let memberTurns = 0;
    let toolsRun = 0;
    const provider = createVertexGeminiStreamingProvider({ ...options, fetch: async (url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>; bodies.push(body);
      const monitor = JSON.stringify(body["systemInstruction"]).includes(judgeInstructions);
      const parts = monitor
        ? [{ text: '{"confidence":0.8,"rationale":"Current fixture read is visible."}' }]
        : ++memberTurns === 1 ? [{ functionCall: { name: "inspect_fixture", args: {} } }] : [{ text: "Finished from the observed fixture." }];
      const chunk = { candidates: [{ content: { role: "model", parts }, finishReason: "STOP" }] };
      return String(url).includes(":streamGenerateContent")
        ? new Response(`data: ${JSON.stringify(chunk)}\n\n`, { headers: { "content-type": "text/event-stream" } })
        : Response.json(chunk);
    } });
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(defineTool({ name: "inspect_fixture", description: "Read the fixture", inputSchema: { type: "object", properties: {} },
        execute: async () => { toolsRun++; return { finding: "LATEST_RUNTIME_EVIDENCE" }; } })),
      // "always" (the ablation opt-out) makes a one-tool healthy run consult the monitor, so the
      // evidence it is handed can be asserted directly.
      contextManager: new RuntimeContextManager({ windowMax: 100_000, metacognitionTrigger: "always",
        metacognition: createMetacognitionFromProvider(provider, { id: "monitor", name: "Monitor", model: provider.id, instructions: judgeInstructions }) }),
    });
    await runtime.run({ id: "member", name: "Member", model: provider.id, instructions: "Inspect the fixture first.",
      tools: ["inspect_fixture"], sandbox: { mode: "none" } }, { input: "CURRENT_RUNTIME_GOAL" });
    const monitorBody = bodies.find((body) => JSON.stringify(body["systemInstruction"]).includes(judgeInstructions));
    expect(toolsRun).toBe(1);
    expect(bodies).toHaveLength(3);
    const text = JSON.stringify(monitorBody?.["contents"]);
    expect(text).toContain("Last action: inspect_fixture");
    expect(text).toContain("Last outcome: inspect_fixture: ok");
    expect(text).toContain("LATEST_RUNTIME_EVIDENCE");
    expect(text.match(/LATEST_RUNTIME_EVIDENCE/g)).toHaveLength(1);
    expect(text).toContain("CURRENT_RUNTIME_GOAL");
  });
});
