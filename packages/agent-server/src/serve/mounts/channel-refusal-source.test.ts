import { describe, expect, it } from "vitest";
import { channelRunFailure, channelRunNotice } from "./channel-send.js";

const policy = { refusal: { kind: "policy" } };
const failed = { kind: "agent", status: "failed", superstep: 2 };
const blocked = { guardrails: [{ action: "blocked" }] };

describe("terminal refusal provenance", () => {
  it.each([
    ["approval summary", { metadata: { failure: "approval_rejected" } }],
    ["step output", { output: blocked }],
    ["tool result", { toolResult: { metadata: { guardrailDenied: true } } }],
  ] as const)("%s without core's terminal field hides names but does not select a cause", (_, fields) => {
    const failure = channelRunFailure({ steps: [{ ...failed, ...fields }] });
    expect(failure).toMatchObject({ refused: true });
    expect(failure.stoppedBy).toBeUndefined();
  });

  it("a blocked outcome in the output alone hides names but does not select a sentence", () => {
    const output = { ...blocked, content: [{ type: "file", filename: "garden.txt", data: "aGk=", mimeType: "text/plain" }] };
    expect(channelRunNotice("failed", { failure: { kind: "step" }, output })).toBe(
      "I could not finish this request because something failed partway through, so the file was not sent. Send your message again to retry.");
  });

  it.each([2, 3])("a refusal superseded on resume stays count-only (last superstep %i)", superstep => {
    const before = { ...failed, nodeId: "review", metadata: policy };
    const after = { kind: "agent", nodeId: "review", status: "succeeded", superstep };
    const failure = channelRunFailure({ steps: [before, after] });
    expect(failure).toMatchObject({ kind: "step", refused: true });
    expect(failure.stoppedBy).toBeUndefined();
  });

  it("the first failure of the terminal superstep selects the cause, not a sibling or an earlier attempt", () => {
    const prior = { ...failed, superstep: 1, metadata: policy };
    const refusal = { ...failed, metadata: policy };
    expect(channelRunFailure({ steps: [prior, failed, refusal] }).stoppedBy).toBeUndefined();
    expect(channelRunFailure({ steps: [prior, refusal, failed], metadata: policy }).stoppedBy).toBe("policy");
  });
});
