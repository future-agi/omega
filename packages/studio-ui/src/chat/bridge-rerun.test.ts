// "Rerun from here" on a message of a LangGraph run: which checkpoint each message maps to, and a refusal in words.
// A message maps to the first replayable checkpoint of the run whose state's messages end with it; own-field reads only.
import { describe, expect, it } from "vitest";
import { StudioClientError, type StudioRunView } from "@omega/studio-protocol/client";
import { bridgeRunMessages, langChainTranscript } from "./langchain-messages.js";
import { messageIndexOf, replayCheckpoints, rerunRefusal } from "./bridge-rerun.js";

const human = { type: "human", content: "hi", id: "m1" };
const ai = { type: "ai", content: "hello", id: "m2" };
const human2 = { type: "human", content: "and you?", id: "m3" };

function checkpoint(id: string, messages: unknown[], sdk: unknown = { threadId: "thread_1", checkpointNs: "", checkpointId: `sdk-${id}` }, entryId = "graph",
  nextNodeIds: readonly string[] = ["agent"]) {
  return { id, phase: "after_superstep", superstep: 0, createdAt: "", completedNodeIds: [], scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds,
    state: { values: { messages }, bridge: { entryId, ...(sdk === null ? {} : { sdkCheckpoint: sdk }) } } };
}

const view = (checkpoints: unknown[], output: unknown = { messages: [human, ai, human2] }): StudioRunView => ({
  id: "run_1", workflowId: "bridge", traceId: "t", status: "succeeded", createdAt: "", updatedAt: "", startedAt: "", endedAt: null,
  output: output as StudioRunView["output"], supersteps: 1, steps: [], checkpoints: checkpoints as StudioRunView["checkpoints"],
  threadId: "thread_1", entryId: "graph"
});

describe("the checkpoint a message reruns from", () => {
  it("is the first checkpoint whose state's messages end with that message", () => {
    const run = view([checkpoint("c1", [human]), checkpoint("c2", [human, ai]), checkpoint("c2b", [human, ai]), checkpoint("c3", [human, ai, human2])]);
    expect([...replayCheckpoints(run, "graph")]).toEqual([[0, "c1"], [1, "c2"], [2, "c3"]]);
  });
  it("leaves out a checkpoint with nothing left to run (a turn's closing reply), taking a later one that has a next step", () => {
    const sdk = (id: string) => ({ threadId: "thread_1", checkpointNs: "", checkpointId: `sdk-${id}` });
    const run = view([checkpoint("c1", [human]), checkpoint("c2", [human, ai], sdk("c2"), "graph", []), checkpoint("c3", [human, ai, human2], sdk("c3"), "graph", [])]);
    expect([...replayCheckpoints(run, "graph")]).toEqual([[0, "c1"]]);
    const later = view([checkpoint("c2", [human, ai], sdk("c2"), "graph", []), checkpoint("c2b", [human, ai])]);
    expect([...replayCheckpoints(later, "graph")]).toEqual([[1, "c2b"]]);
  });
  it("offers nothing for a thread with an empty id, as the server's replay signal requires one", () => {
    const run = { ...view([checkpoint("c1", [human], { threadId: "", checkpointNs: "", checkpointId: "sdk-c1" })]), threadId: "" };
    expect([...replayCheckpoints(run, "graph")]).toEqual([]);
  });
  it("leaves out a message no checkpoint ends with, and one whose newest message is another's", () => {
    const run = view([checkpoint("c1", [human]), checkpoint("c3", [human, ai, { ...human2, id: "other" }])]);
    expect([...replayCheckpoints(run, "graph")]).toEqual([[0, "c1"]]);
  });
  it("matches a message without an id by its content", () => {
    const plain = [{ type: "human", content: "a" }, { type: "ai", content: "b" }];
    const run = view([checkpoint("c1", [plain[0]]), checkpoint("c2", plain)], { messages: plain });
    expect([...replayCheckpoints(run, "graph")]).toEqual([[0, "c1"], [1, "c2"]]);
  });
  it("offers only checkpoints the entry can replay: its own SDK checkpoint of this thread, at the root namespace", () => {
    const run = view([
      checkpoint("c1", [human], null), checkpoint("c2", [human, ai], { threadId: "other", checkpointNs: "", checkpointId: "x" }),
      checkpoint("c3", [human, ai, human2], { threadId: "thread_1", checkpointNs: "sub", checkpointId: "y" })
    ]);
    expect([...replayCheckpoints(run, "graph")]).toEqual([]);
    expect([...replayCheckpoints(view([checkpoint("c1", [human], undefined, "else")]), "graph")]).toEqual([]);
    expect([...replayCheckpoints(view([checkpoint("c1", [human], { threadId: "thread_1", checkpointNs: "", checkpointId: 7 })]), "graph")]).toEqual([]);
  });
  it("is empty for no run, no checkpoints or no thread", () => {
    expect([...replayCheckpoints(undefined, "graph")]).toEqual([]);
    expect([...replayCheckpoints(view([]), "graph")]).toEqual([]);
    expect([...replayCheckpoints({ ...view([checkpoint("c1", [human])]), threadId: null }, "graph")]).toEqual([]);
  });
  it("reads own fields only", () => {
    const inherited = Object.create({ bridge: { entryId: "graph", sdkCheckpoint: { threadId: "thread_1", checkpointNs: "", checkpointId: "z" } } }) as Record<string, unknown>;
    inherited.values = { messages: [human] };
    const run = view([{ ...checkpoint("c1", [human]), state: inherited }]);
    expect([...replayCheckpoints(run, "graph")]).toEqual([]);
  });
  it("names the message's place in the run's messages from its transcript item, tool answers folded into their call", () => {
    const messages = [human, { type: "ai", content: "", id: "m2", tool_calls: [{ name: "f", args: {}, id: "c" }] }, { type: "tool", content: "1", tool_call_id: "c", id: "t1" }, human2];
    const items = langChainTranscript(messages);
    expect(items.map(messageIndexOf)).toEqual([0, 1, 3]);
    expect(bridgeRunMessages(view([], { messages }))).toHaveLength(4);
  });
});

// The match is by place first: a checkpoint maps only to the message at the place its own newest message has.
describe("which message a checkpoint maps to, when messages look alike", () => {
  it("maps the same human text at two places each to its own checkpoint, and never lends one place's checkpoint to the other", () => {
    const hi = { type: "human", content: "hi" };
    const one = { type: "ai", content: "one" };
    const two = { type: "ai", content: "two" };
    const shown = { messages: [hi, one, hi, two] };
    const run = view([checkpoint("c1", [hi]), checkpoint("c2", [hi, one]), checkpoint("c3", [hi, one, hi]), checkpoint("c4", [hi, one, hi, two])], shown);
    expect([...replayCheckpoints(run, "graph")]).toEqual([[0, "c1"], [1, "c2"], [2, "c3"], [3, "c4"]]);
    // Without the first turn's checkpoint, the first "hi" has none: the second's is not borrowed.
    expect([...replayCheckpoints(view([checkpoint("c3", [hi, one, hi])], shown), "graph")]).toEqual([[2, "c3"]]);
  });
  it("keeps equal texts with their own ids apart: a checkpoint ending with the second one never maps to the first", () => {
    const first = { type: "human", content: "hi", id: "h1" };
    const second = { type: "human", content: "hi", id: "h3" };
    const run = view([checkpoint("cx", [second]), checkpoint("c3", [first, ai, second])], { messages: [first, ai, second] });
    expect([...replayCheckpoints(run, "graph")]).toEqual([[2, "c3"]]);
  });
  it("maps two messages that share an id each to the checkpoint at its own place", () => {
    const asked = { type: "human", content: "hi", id: "same" };
    const answered = { type: "ai", content: "hello", id: "same" };
    const run = view([checkpoint("c1", [asked]), checkpoint("c2", [asked, answered])], { messages: [asked, answered] });
    expect([...replayCheckpoints(run, "graph")]).toEqual([[0, "c1"], [1, "c2"]]);
  });
  it("leaves out a message without an id whose checkpoint copy has one (and the reverse) rather than guess, and still maps the rest", () => {
    const plain = [{ type: "human", content: "hi" }, { type: "ai", content: "hello" }];
    const run = view([checkpoint("c1", [{ ...plain[0], id: "m1" }]), checkpoint("c2", [{ ...plain[0], id: "m1" }, plain[1]])], { messages: plain });
    expect([...replayCheckpoints(run, "graph")]).toEqual([[1, "c2"]]);
    const withIds = view([checkpoint("c1", [plain[0]])], { messages: [{ ...plain[0], id: "m1" }, plain[1]] });
    expect([...replayCheckpoints(withIds, "graph")]).toEqual([]);
  });
});

describe("a refused rerun, in the graph view's words", () => {
  it("names the steps that changed and asks to run with the current code", () => {
    const drift = new StudioClientError(409, "drift_not_acknowledged", "code changed", { nodeIds: ["slow", "fast"] });
    expect(rerunRefusal(drift)).toEqual({ text: "slow, fast changed since this turn", drift: true });
    expect(rerunRefusal(new StudioClientError(409, "drift_not_acknowledged", "code changed"))).toEqual({ text: "code changed", drift: true });
  });
  it("says a checkpoint that cannot be forked as the graph view does", () => {
    expect(rerunRefusal(new StudioClientError(409, "checkpoint_not_forkable", "Studio does not hold a native SDK checkpoint")))
      .toEqual({ text: "Can't fork: Studio does not hold a native SDK checkpoint", drift: false });
  });
  it("says any other refusal in one plain line", () => {
    expect(rerunRefusal(new StudioClientError(409, "thread_busy", "Wait"))).toEqual({ text: "Something went wrong: Wait", drift: false });
    expect(rerunRefusal(new Error("offline"))).toEqual({ text: "Something went wrong: offline", drift: false });
  });
});
