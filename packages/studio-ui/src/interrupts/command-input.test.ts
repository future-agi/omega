// The LangGraph Command a resume form builds, pure: goto entries are node names or Sends ({ node, arg }), update is an
// object or key-value pairs (order kept, duplicates allowed); a field that is not valid JSON is one plain problem.
import { describe, expect, it } from "vitest";
import type { StudioGraphDocument } from "@omega/studio-protocol/client";
import { gedge, gnode, graphDoc } from "../graph/map-test-runs.js";
import type { StudioInterrupt } from "@omega/studio-protocol/client";
import { buildCommand, commandNodesOf, commandSendPairsOf, COMMAND_INPUT_FIELD, COMMAND_INPUT_SEND_PAIRS, emptyCommandDraft, resumeRequestFor } from "./command-input.js";

const described: StudioGraphDocument = {
  ...graphDoc([gnode("__start__", "input"), gnode("a", "node"), gnode("b", "node"), gnode("__end__", "output")],
    [gedge("__start__", "a"), gedge("a", "b"), gedge("b", "__end__")]),
  kind: "bridge"
};

describe("the LangGraph Command input builder", () => {
  it("a goto with one name and one Send builds [\"a\", {node:\"b\", input:{...}}], never arg", () => {
    const built = buildCommand({ ...emptyCommandDraft(), goto: [{ send: false, node: "a", arg: "" }, { send: true, node: "b", arg: '{ "topic": "x", "n": 2 }' }] });
    expect(built).toEqual({ ok: true, command: { goto: ["a", { node: "b", input: { topic: "x", n: 2 } }] } });
  });

  it("update pairs keep order and duplicates", () => {
    const built = buildCommand({ ...emptyCommandDraft(), pairs: true,
      rows: [{ key: "messages", value: '"first"' }, { key: "count", value: "1" }, { key: "messages", value: '"second"' }] });
    expect(built).toEqual({ ok: true, command: { update: [["messages", "first"], ["count", 1], ["messages", "second"]] } });
  });

  it("an update object is sent as the object", () => {
    expect(buildCommand({ ...emptyCommandDraft(), object: '{ "count": 1 }' })).toEqual({ ok: true, command: { update: { count: 1 } } });
  });

  it("an empty update object sends no update", () => {
    expect(buildCommand({ ...emptyCommandDraft(), object: " {} " })).toEqual({ ok: true, command: undefined });
  });

  it("a goto node no longer on the graph is not sent", () => {
    expect(buildCommand({ ...emptyCommandDraft(), goto: [{ send: false, node: "gone", arg: "" }] }, ["a", "b"]))
      .toEqual({ ok: false, problem: "Choose the node to go to." });
  });

  it("an empty Command adds no field", () => {
    expect(buildCommand(emptyCommandDraft())).toEqual({ ok: true, command: undefined });
  });

  it("an invalid JSON arg is one plain problem and builds nothing", () => {
    const built = buildCommand({ ...emptyCommandDraft(), goto: [{ send: true, node: "b", arg: "{ topic: x" }] });
    expect(built).toEqual({ ok: false, problem: "The input sent to b is not valid JSON." });
  });

  it("an invalid pair value or a pair with no key is one plain problem", () => {
    expect(buildCommand({ ...emptyCommandDraft(), pairs: true, rows: [{ key: "count", value: "one" }] }))
      .toEqual({ ok: false, problem: "The value for count is not valid JSON." });
    expect(buildCommand({ ...emptyCommandDraft(), pairs: true, rows: [{ key: " ", value: "1" }] }))
      .toEqual({ ok: false, problem: "Each update pair needs a key." });
  });

  it("an update object that is not a JSON object is one plain problem", () => {
    expect(buildCommand({ ...emptyCommandDraft(), object: "[1]" })).toEqual({ ok: false, problem: "The update is not a JSON object." });
  });

  it("goes to the native steps of a LangGraph graph, and offers no Command for other entries", () => {
    expect(commandNodesOf(described)).toEqual(["a", "b"]);
    expect(commandNodesOf({ ...graphDoc([gnode("agent", "agent")], []), kind: "bridge" })).toEqual([]);
    expect(commandNodesOf({ ...described, kind: "workflow" })).toBeUndefined();
    expect(commandNodesOf(undefined)).toBeUndefined();
  });

  it("offers Send and pair rows only for commandInput: \"send-pairs-v1\"; an unknown value counts as absent", () => {
    expect(COMMAND_INPUT_FIELD).toBe("commandInput");
    expect(COMMAND_INPUT_SEND_PAIRS).toBe("send-pairs-v1");
    expect(commandSendPairsOf(described)).toBe(false);
    expect(commandSendPairsOf({ ...described, commandInput: "send-pairs-v1" } as StudioGraphDocument)).toBe(true);
    expect(commandSendPairsOf({ ...described, commandInput: "send-pairs-v2" } as unknown as StudioGraphDocument)).toBe(false);
    expect(commandSendPairsOf({ ...described, commandInput: true } as unknown as StudioGraphDocument)).toBe(false);
    expect(commandSendPairsOf(Object.assign(Object.create({ commandInput: "send-pairs-v1" }), described) as StudioGraphDocument)).toBe(false);
    expect(commandSendPairsOf(undefined)).toBe(false);
  });
});

describe("the resume request a Command answer sends", () => {
  const wait = { runId: "run-a", checkpointId: "cp", key: "langgraph:cp" } as StudioInterrupt;

  it("answers a single interrupt with the bare answer beside goto and update, at the interrupt's checkpoint", () => {
    expect(resumeRequestFor(wait, "yes", { goto: ["a"], update: { note: "n" } }))
      .toEqual({ checkpointId: "cp", command: { resume: "yes", goto: ["a"], update: { note: "n" } } });
  });

  it("answers an interrupt that has an id by that id", () => {
    expect(resumeRequestFor({ ...wait, key: "langgraph:id:i-1" }, "yes", { goto: "a" }))
      .toEqual({ checkpointId: "cp", command: { resume: { "i-1": "yes" }, goto: "a" } });
  });

  it("goes to at most 256 nodes, as the resume route takes", () => {
    const goto = Array.from({ length: 257 }, () => ({ send: false, node: "a", arg: "" }));
    expect(buildCommand({ ...emptyCommandDraft(), goto })).toEqual({ ok: false, problem: "Go to at most 256 nodes." });
    expect(buildCommand({ ...emptyCommandDraft(), goto: goto.slice(1) }).ok).toBe(true);
  });

  it("Send entries count toward the 256 goto items", () => {
    const goto = [...Array.from({ length: 128 }, () => ({ send: false, node: "a", arg: "" })), ...Array.from({ length: 129 }, () => ({ send: true, node: "b", arg: "1" }))];
    expect(buildCommand({ ...emptyCommandDraft(), goto })).toEqual({ ok: false, problem: "Go to at most 256 nodes." });
  });

  it("a goto node name of more than 120 characters is refused, a Send's too", () => {
    const long = "n".repeat(121);
    expect(buildCommand({ ...emptyCommandDraft(), goto: [{ send: false, node: long, arg: "" }] }))
      .toEqual({ ok: false, problem: "A node name to go to has at most 120 characters." });
    expect(buildCommand({ ...emptyCommandDraft(), goto: [{ send: true, node: long, arg: "1" }] }))
      .toEqual({ ok: false, problem: "A node name to go to has at most 120 characters." });
    expect(buildCommand({ ...emptyCommandDraft(), goto: [{ send: false, node: "n".repeat(120), arg: "" }] }).ok).toBe(true);
  });
});
