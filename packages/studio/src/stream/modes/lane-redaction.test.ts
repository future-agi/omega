// The content lane's cross-piece redaction over hand-built event sequences: pure, nothing is mocked. What a
// redactor holds is the possible start of a manifest env value, so only an answer that completes without a
// failure may release it; a failed or retracted answer never sends it, and a new answer never inherits it.
// Every test but the completed case fails on the round-1 lane, which released held text on `failed` and ignored `retracted`.
import { describe, expect, it } from "vitest";
import { REDACTED_PLACEHOLDER, type AgentWorkflowStreamEvent } from "@omega/core";
import { STUDIO_SUBGRAPH_EVENT_KIND, type JsonObject } from "@omega/studio-protocol";
import { StudioSecretValues } from "../../http/redaction.js";
import { createLaneRedaction } from "./lane-redaction.js";
import { studioModeFrames } from "./frames.js";

const SECRET = "QF4X-lane-value-0123456789";

type Step = readonly [kind: string, text?: string];
const stored = ([kind, text]: Step): JsonObject => ({
  kind: "workflow.model.stream", nodeId: "echo", runtimeRunId: "agent-run-1", turn: 0, model: "m",
  modelStream: { kind: `model.stream.${kind}`, ...(text === undefined ? {} : { text }) }
});
const event = (step: Step) => stored(step) as unknown as AgentWorkflowStreamEvent;
const textOf = (out: AgentWorkflowStreamEvent): string | undefined => {
  const inner = (out.kind as string) === STUDIO_SUBGRAPH_EVENT_KIND ? (out.metadata as { event: Record<string, unknown> }).event : out;
  return (inner.modelStream as { text?: string }).text;
};

/** The text each event carries after the lane, in order (undefined where it carries none). */
function lane(steps: readonly Step[], wrap: (e: AgentWorkflowStreamEvent) => AgentWorkflowStreamEvent = (e) => e): Array<string | undefined> {
  const redact = createLaneRedaction(new StudioSecretValues([SECRET]));
  return steps.map((step) => textOf(redact(wrap(event(step)))));
}

/** The longest start of the value found in any text the lane let out. */
const longestPrefix = (texts: ReadonlyArray<string | undefined>): number => {
  const all = texts.filter((t): t is string => t !== undefined).join("\u0000");
  for (let k = SECRET.length; k > 0; k -= 1) if (all.includes(SECRET.slice(0, k))) return k;
  return 0;
};

describe("content lane redaction across one answer's pieces", () => {
  it("an answer that fails part-way through a value sends no character of it, before or on the failure", () => {
    const out = lane([["started"], ["delta", `key=${SECRET.slice(0, 10)}`], ["delta", SECRET.slice(10, -3)], ["failed"]]);
    expect(out).toEqual([undefined, "key=", "", undefined]);
    expect(longestPrefix(out)).toBe(0);
  });

  it("after a failure the answer sends no more text (core fails the call whatever follows), so no later piece of a value escapes", () => {
    const out = lane([["delta", `key=${SECRET.slice(0, 10)}`], ["failed"], ["delta", SECRET.slice(10, 16)], ["delta", `${SECRET.slice(16)} end`], ["completed"]]);
    expect(out).toEqual(["key=", undefined, "", "", undefined]);
    for (const piece of [SECRET.slice(10, 16), SECRET.slice(16)]) expect(out.some((text) => text?.includes(piece))).toBe(false);
    expect(longestPrefix(out)).toBe(0);
  });

  it("a retracted draft drops what it held, and the next route's answer starts clean (nothing glued in front of it)", () => {
    const out = lane([
      ["started"], ["started"], ["delta", `key=${SECRET.slice(0, 12)}`], ["delta", SECRET.slice(12, -3)], ["retracted"],
      ["started"], ["delta", `key=${SECRET.slice(0, 12)}`], ["delta", `${SECRET.slice(12)} end`], ["completed"]
    ]);
    expect(out).toEqual([undefined, undefined, "key=", "", undefined, undefined, "key=", `${REDACTED_PLACEHOLDER} end`, undefined]);
    expect(longestPrefix(out)).toBe(0);
    // Without a started between them, the retraction alone keeps the old draft's held start out of the new one.
    expect(lane([["delta", `key=${SECRET.slice(0, 12)}`], ["retracted"], ["delta", "plain answer"], ["completed"]]))
      .toEqual(["key=", undefined, "plain answer", undefined]);
  });

  it("a new answer under the same run and turn never inherits what a failed one held", () => {
    const out = lane([["delta", `key=${SECRET.slice(0, 10)}`], ["failed"], ["started"], ["delta", "second try"], ["completed"]]);
    expect(out).toEqual(["key=", undefined, undefined, "second try", undefined]);
    expect(longestPrefix(out)).toBe(0);
  });

  it("an answer that completes still releases a held possible start, redacted, on its completed event", () => {
    expect(lane([["delta", "thanks, QF"], ["completed"]])).toEqual(["thanks, ", "QF"]);
    expect(lane([["delta", `key=${SECRET.slice(0, 10)}`], ["delta", `${SECRET.slice(10)}`], ["completed"]]))
      .toEqual(["key=", REDACTED_PLACEHOLDER, undefined]);
  });

  it("a nested graph's answer (studio.subgraph) follows the same rules", () => {
    const wrap = (inner: AgentWorkflowStreamEvent) => ({
      kind: STUDIO_SUBGRAPH_EVENT_KIND, metadata: { ns: ["inner"], event: inner }
    }) as unknown as AgentWorkflowStreamEvent;
    const failed = lane([["delta", `n=${SECRET.slice(0, 9)}`], ["failed"]], wrap);
    expect(failed).toEqual(["n=", undefined]);
    const retracted = lane([["delta", `n=${SECRET.slice(0, 9)}`], ["retracted"], ["delta", "n=ok"], ["completed"]], wrap);
    expect(retracted).toEqual(["n=", undefined, "n=ok", undefined]);
    expect(longestPrefix([...failed, ...retracted])).toBe(0);
  });

  it("messages mode turns a retraction into one frame with no text, on the same call and turn as the draft it withdraws", () => {
    const request = { modes: ["messages"] as const, subgraphs: true };
    // A delta, then the retraction, then nothing for a failure (it carries no text).
    const draft = studioModeFrames("run1", 3, stored(["delta", "key="]), request);
    const retraction = studioModeFrames("run1", 4, stored(["retracted"]), request);
    expect(draft.map((frame) => frame.data)).toEqual([{ nodeId: "echo", text: "key=", model: "m", turn: 0, callId: "agent-run-1" }]);
    expect(retraction.map((frame) => frame.data)).toEqual([{ nodeId: "echo", text: null, model: "m", turn: 0, callId: "agent-run-1", retracted: true }]);
    expect(studioModeFrames("run1", 5, stored(["failed"]), request)).toEqual([]);
  });
});
