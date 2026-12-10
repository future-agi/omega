// Messages frames for tokens of nested work: a nested workflow's agent step, an agent-as-tool child and a team member.
// Each frame carries the full namespace; its text is whatever the content lane put on the stored event.
import { describe, expect, it } from "vitest";
import { STUDIO_SUBGRAPH_EVENT_KIND, type JsonObject } from "@omega/studio-protocol";
import { studioModeFrames } from "./frames.js";

const delta = (nodeId: string, text: string, extra: JsonObject = {}): JsonObject => ({
  kind: "workflow.model.stream", nodeId, runtimeRunId: "r1", model: "m", turn: 0, modelStream: { kind: "model.stream.delta", length: text.length, text }, ...extra
});
const subgraph = (ns: string[], event: JsonObject): JsonObject => ({ kind: STUDIO_SUBGRAPH_EVENT_KIND, metadata: { ns, event } });
const messages = (stored: JsonObject, subgraphs = true) => studioModeFrames("run", 1, stored, { modes: ["messages"], subgraphs });

describe("messages frames for nested tokens", () => {
  it("a nested agent step's token has the nested graph's namespace and its lane text", () => {
    const [frame] = messages(subgraph(["outer"], delta("inner", "hello")));
    expect(frame).toMatchObject({ mode: "messages", ns: ["outer"], data: { nodeId: "inner", text: "hello" } });
  });

  it("an agent-as-tool child's token has the tool segment as its namespace", () => {
    const [frame] = messages(delta("agent", "from child", { path: ["tool:call_1"] }));
    expect(frame).toMatchObject({ ns: ["tool:call_1"], data: { nodeId: "agent", text: "from child" } });
  });

  it("a member's token inside a nested graph has the graph's namespace, then the member segment", () => {
    const [frame] = messages(subgraph(["outer"], delta("team", "hi", { path: ["member:m1"] })));
    expect(frame).toMatchObject({ ns: ["outer", "member:m1"], data: { nodeId: "team", text: "hi" } });
  });

  it("a top-level token keeps an empty namespace", () => {
    const [frame] = messages(delta("agent", "top"));
    expect(frame?.ns).toEqual([]);
  });

  it("subgraphs off leaves out a forwarded token but keeps the top-level one", () => {
    expect(messages(delta("agent", "x", { path: ["tool:call_1"] }), false)).toEqual([]);
    expect(messages(delta("agent", "x"), false)).toHaveLength(1);
  });

  it("other modes keep the stored event's own namespace", () => {
    const frames = studioModeFrames("run", 1, delta("agent", "x", { path: ["tool:call_1"] }), { modes: ["events"], subgraphs: false });
    expect(frames).toHaveLength(1);
    expect(frames[0]?.ns).toEqual([]);
  });
});
