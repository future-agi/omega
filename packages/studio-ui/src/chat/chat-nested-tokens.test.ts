// The chat's live reply is the top-level answer only: tokens of a tool's child agent or a team member never enter it.
import { describe, expect, it } from "vitest";
import { applyChatFrame, liveReply } from "./chat-model.js";

const frame = (data: unknown) => ({ event: "workflow.model.stream", data: JSON.stringify(data) });
const delta = (text: string, path?: string[]) =>
  frame({ kind: "workflow.model.stream", turn: 1, ...(path === undefined ? {} : { path }), modelStream: { kind: "model.stream.delta", content: { length: text.length }, text } });

describe("chat live reply and nested tokens", () => {
  it("leaves out a forwarded tool or member token, keeps the top-level ones", () => {
    let live = liveReply("run_1");
    live = applyChatFrame(live, delta("Hello "));
    const before = live;
    expect(applyChatFrame(live, delta("child words", ["tool:c1"]))).toBe(before);
    expect(applyChatFrame(live, delta("member words", ["member:m1"]))).toBe(before);
    live = applyChatFrame(live, delta("there", []));
    expect(live.text).toBe("Hello there");
  });
});
