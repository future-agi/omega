// GET /studio/v1/threads/{t}/chat: a reply's `preset` (the run preset it ran with) is omitted, never reduced, for a caller who
// cannot read that preset. A caller who can read it, and a server with no authorization handlers, receive the reply unchanged.
import { describe, expect, it } from "vitest";
import { reducePresetReply } from "./mounts/preset-read.js";

const view = () => ({
  protocol: "omega.studio.chat/v1", threadId: "t1", entryId: "helper", leaf: "r1", navigation: [], activeRunId: null, transcriptHash: "h",
  transcript: [
    { role: "user", turn: "u1", text: "hi" },
    { role: "agent", turn: "u1", runId: "r1", status: "succeeded", text: "hello", error: null, toolCalls: [], preset: { id: "p-default", name: "Default", version: 3 } },
    { role: "agent", turn: "u2", runId: "r2", status: "succeeded", text: "again", error: null, toolCalls: [] }
  ]
});

describe("getChat for a caller without assistants:read", () => {
  it("no reply carries preset", async () => {
    const out = await reducePresetReply("getChat", view(), async () => false) as ReturnType<typeof view>;
    expect(JSON.stringify(out)).not.toMatch(/p-default|Default|"preset"/);
    expect(out.transcript.map((message) => message.role)).toEqual(["user", "agent", "agent"]);
    expect(out.transcript[1]).toMatchObject({ runId: "r1", text: "hello" });
  });
  it("control: a caller who can read the preset receives the view unchanged", async () => {
    expect(await reducePresetReply("getChat", view(), async () => true)).toEqual(view());
  });
});
