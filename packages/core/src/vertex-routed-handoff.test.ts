import { describe, expect, it } from "vitest";
import { agent, createOmega } from "./framework.js";
import { createVertexGeminiStreamingProvider } from "./vertex-gemini-stream.js";

// Known issue "Routed handoffs on Vertex AI are not tested in CI": a routed hop replays the source's omega_handoff call
// in the target's history while the target declares no such tool. These tests send that hop to the real Vertex Gemini
// provider code, with a recorded-shape stand-in for the wire that refuses what Vertex refuses. No key, no network.
async function replayModule() {
  return await import("./testing/vertex-gemini-replay.js");
}

function apps(fetchImpl: typeof fetch) {
  const provider = createVertexGeminiStreamingProvider({ project: "p", location: "global", model: "gemini-3.5-flash", tokenSource: async () => "t", fetch: fetchImpl });
  const triage = agent({ id: "triage", name: "Triage desk", instructions: "Hand billing questions to billing.", model: "vertex:gemini-3.5-flash", tools: [], handoffs: ["billing"] });
  const billing = agent({ id: "billing", name: "Billing", instructions: "Answer billing questions.", model: "vertex:gemini-3.5-flash", tools: [] });
  return createOmega({ providers: [provider], agents: [triage, billing] });
}

describe("routed handoffs on Vertex AI (native Gemini wire, recorded shapes)", () => {
  it("routes triage to billing and every request is one Vertex accepts", async () => {
    const { createVertexGeminiReplay, geminiWireProblems } = await replayModule();
    const replay = createVertexGeminiReplay((view) =>
      view.tools.includes("omega_handoff")
        ? { functionCall: { name: "omega_handoff", args: { agent: "billing", reason: "duplicate charge" }, thoughtSignature: "sig-recorded" } }
        : { text: "Refund of the duplicate charge is on its way." }
    );
    const result = await apps(replay.fetch).run("triage", "I was charged twice for March.", { maxHandoffs: 1 });
    expect(result.metadata?.handoffChain).toEqual(["triage", "billing"]);
    expect(replay.requests).toHaveLength(2);
    for (const view of replay.requests) expect(geminiWireProblems(view)).toEqual([]);
    expect(JSON.stringify(result.content)).toContain("Refund");
  });

  it("declares omega_handoff to the source only, and replays the call with its function response to the target", async () => {
    const { createVertexGeminiReplay } = await replayModule();
    const replay = createVertexGeminiReplay((view) =>
      view.tools.includes("omega_handoff")
        ? { functionCall: { name: "omega_handoff", args: { agent: "billing", reason: "duplicate charge" }, thoughtSignature: "sig-recorded" } }
        : { text: "done" }
    );
    await apps(replay.fetch).run("triage", "I was charged twice for March.", { maxHandoffs: 1 });
    const [source, target] = replay.requests;
    expect(source!.tools).toEqual(["ask_agent", "ask_agent_result", "omega_handoff"]); // and the ask tools of an app with other agents
    expect(target!.tools).toEqual(["ask_agent", "ask_agent_result"]);
    expect(target!.system).toContain("Answer billing questions.");
    const replayed = target!.contents.flatMap((turn) => turn.parts).filter((part) => part.functionCall !== undefined);
    expect(replayed.map((part) => part.functionCall!.name)).toEqual(["omega_handoff"]);
    expect(replayed.every((part) => typeof part.thoughtSignature === "string" && part.thoughtSignature.length > 0)).toBe(true);
    const answered = target!.contents.flatMap((turn) => turn.parts).filter((part) => part.functionResponse !== undefined);
    expect(answered.map((part) => part.functionResponse!.name)).toEqual(["omega_handoff"]);
    const last = target!.contents[target!.contents.length - 1]!;
    expect(last.role).toBe("user");
    expect(last.parts.map((part) => part.text ?? "").join("")).toContain("Handoff context: duplicate charge");
  });

  it("the stand-in refuses a replayed handoff call that no function response answers", async () => {
    const { geminiWireProblems } = await replayModule();
    const view = {
      stream: true,
      system: "",
      tools: [],
      contents: [
        { role: "user", parts: [{ text: "hi" }] },
        { role: "model", parts: [{ functionCall: { name: "omega_handoff", args: {} } }] },
        { role: "user", parts: [{ text: "Continue this task." }] }
      ]
    };
    expect(geminiWireProblems(view).join(" ")).toContain("is not answered");
  });
});
