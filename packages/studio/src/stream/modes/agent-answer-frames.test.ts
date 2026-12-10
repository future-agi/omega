// An Omega agent entry in the `messages` and `messages-tuple` stream modes: a model that streams gives one frame per delta, and
// a model that answers in one piece gives the answer as one frame when the agent's step ends, so a chat client shows the reply
// either way. Pure: studioModeFrames with the per-stream answer tracker.
import { describe, expect, it } from "vitest";
import type { JsonObject, StudioStreamMode } from "@omega/studio-protocol";
import { createAgentAnswerTracker } from "./agent-answer.js";
import { primeAgentAnswers, studioModeFrames, tracksAgentAnswers } from "./frames.js";

const MODES: readonly StudioStreamMode[] = ["messages", "messages-tuple"];
const started = (nodeId: string): JsonObject => ({ kind: "workflow.step.started", nodeId, nodeKind: "agent" });
const delta = (nodeId: string, text: string): JsonObject => ({
  kind: "workflow.model.stream", nodeId, nodeKind: "agent", runtimeRunId: "run_1", model: "stub", turn: 0, modelStream: { kind: "model.stream.delta", text }
});
const finished = (nodeId: string, content: string, extra: JsonObject = {}): JsonObject => ({
  kind: "workflow.step.finished", nodeId, nodeKind: "agent", step: { status: "succeeded", output: { id: "run_1", agentId: nodeId, content, toolResults: [] } }, ...extra
});

function serve(events: readonly JsonObject[], modes: readonly StudioStreamMode[] = MODES) {
  const tracker = createAgentAnswerTracker();
  return events.flatMap((event, seq) => studioModeFrames("run1", seq, event, { modes, subgraphs: true }, tracker)).map(({ mode, data }) => ({ mode, data }));
}

describe("agent answers in the messages modes", () => {
  it("a model that does not stream gives its answer as one frame in each mode, when the step ends", () => {
    const frames = serve([started("support"), finished("support", "Echo: hi")]);
    expect(frames).toEqual([
      { mode: "messages", data: { nodeId: "support", text: "Echo: hi", model: null, turn: null, callId: "run_1" } },
      { mode: "messages-tuple", data: [{ type: "AIMessageChunk", content: "Echo: hi", id: "run_1" }, { langgraph_node: "support" }] }
    ]);
  });

  it("a model that streams gives one frame per delta and nothing more when the step ends", () => {
    const frames = serve([started("streamer"), delta("streamer", "The "), delta("streamer", "fox."), finished("streamer", "The fox.")], ["messages-tuple"]);
    expect(frames.map((frame) => (frame.data as JsonObject[])[0]!.content)).toEqual(["The ", "fox."]);
  });

  it("primes a resumed stream to send a pending whole reply, never a second copy of streamed text", () => {
    const request = { modes: MODES, subgraphs: true };
    const tracker = createAgentAnswerTracker();
    primeAgentAnswers(tracker, started("support"));
    expect(studioModeFrames("run1", 2, finished("support", "Echo: hi"), request, tracker).map(({ mode }) => mode)).toEqual(MODES);
    primeAgentAnswers(tracker, started("streamer"));
    primeAgentAnswers(tracker, delta("streamer", "The fox."));
    expect(studioModeFrames("run1", 5, finished("streamer", "The fox."), request, tracker)).toEqual([]);
  });

  it("does not synthesize whole replies when the content lane is disabled", () => {
    const request = { modes: MODES, subgraphs: true };
    const tracker = tracksAgentAnswers(request, "off") ? createAgentAnswerTracker() : undefined;
    expect(studioModeFrames("run1", 1, started("support"), request, tracker)).toEqual([]);
    expect(studioModeFrames("run1", 2, finished("support", "Echo: hi"), request, tracker)).toEqual([]);
  });

  it("each agent step gives its own answer, and an empty answer gives none", () => {
    const frames = serve([started("a"), finished("a", "one"), started("b"), finished("b", ""), started("c"), finished("c", "three")], ["messages-tuple"]);
    expect(frames.map((frame) => (frame.data as JsonObject[])[0]!.content)).toEqual(["one", "three"]);
  });

  it("only agent output is an answer: an input step, a final step, a failed step and an output step that passes an agent's output on, and a bridge step give none", () => {
    const input: JsonObject = { kind: "workflow.step.finished", nodeId: "input", step: { status: "succeeded", output: { messages: [] } } };
    const final: JsonObject = { kind: "workflow.step.finished", nodeId: "final", step: { status: "succeeded", output: "text" } };
    const failed: JsonObject = { kind: "workflow.step.finished", nodeId: "a", step: { status: "failed", output: { id: "r", agentId: "a", content: "x" } } };
    const relay: JsonObject = { kind: "workflow.step.finished", nodeId: "relay", nodeKind: "output", step: { status: "succeeded", output: { id: "r", agentId: "a", content: "x" } } };
    expect(serve([started("input"), input, started("final"), final, started("relay"), relay, started("a"), failed, started("b"), finished("b", "x", { metadata: { langgraphNative: true } })])).toEqual([]);
  });

  it("the other modes are unchanged, and a stream with no tracker gives no answer frame", () => {
    expect(serve([started("support"), finished("support", "Echo: hi")], ["updates"]).map((frame) => frame.mode)).toEqual(["updates"]);
    expect(studioModeFrames("run1", 1, finished("support", "Echo: hi"), { modes: MODES, subgraphs: true })).toEqual([]);
  });

  it("an agent output wrapped in a command (a tool's goto or update, a handoff) still gives its answer as one frame", () => {
    const wrapped = (nodeId: string, content: string): JsonObject => ({
      kind: "workflow.step.finished", nodeId, nodeKind: "agent",
      step: { status: "succeeded", output: { omegaCommand: { goto: ["next"], update: { id: "run_1", agentId: nodeId, content, toolResults: [] }, toolUpdate: { note: "x" } } } }
    });
    expect(serve([started("support"), wrapped("support", "Echo: hi")], ["messages-tuple"]).map((frame) => (frame.data as JsonObject[])[0]!.content)).toEqual(["Echo: hi"]);
  });

  it("the chunks of a model that streams in several turns (a tool call between) join to the final text, and the step's end adds nothing", () => {
    const turn = (text: string, index: number): JsonObject => ({ ...delta("tooler", text), turn: index });
    const frames = serve([started("tooler"), turn("Let me ", 0), turn("check. ", 0), turn("It is ", 1), turn("sunny.", 1), finished("tooler", "Let me check. It is sunny.")], ["messages-tuple"]);
    expect(frames.map((frame) => (frame.data as JsonObject[])[0]!.content).join("")).toBe("Let me check. It is sunny.");
    expect(frames).toHaveLength(4);
  });
});
