// UI messages from the thread state's `ui` key and the custom stream, grouped under the chat message each names.
import { describe, expect, it } from "vitest";
import type { StudioModeFrame } from "@omega/studio-protocol";
import { uiMessagesByChatMessage } from "./ui-by-message.js";

const ui = (id: string, messageId: string | undefined, props: object = {}, extra: object = {}) =>
  ({ type: "ui", id, name: "Card", props, metadata: { ...(messageId === undefined ? {} : { message_id: messageId }), ...extra } });
const frame = (seq: number, data: unknown, mode = "custom"): StudioModeFrame =>
  ({ mode, runId: "run_1", seq, ns: null, data } as StudioModeFrame);
const ids = (list: readonly { id: string }[] | undefined) => (list ?? []).map((item) => item.id);

describe("uiMessagesByChatMessage", () => {
  it("groups the state's ui messages under metadata.message_id, in order", () => {
    const { byMessage, loose } = uiMessagesByChatMessage({ ui: [ui("a", "m1"), ui("b", "m2"), ui("c", "m1")] });
    expect(ids(byMessage.get("m1"))).toEqual(["a", "c"]);
    expect(ids(byMessage.get("m2"))).toEqual(["b"]);
    expect(loose).toEqual([]);
  });

  it("keeps messages without a message_id apart as loose, in order", () => {
    const { byMessage, loose } = uiMessagesByChatMessage({ ui: [ui("a", undefined), ui("b", "m1"), ui("c", undefined)] });
    expect(ids(loose)).toEqual(["a", "c"]);
    expect([...byMessage.keys()]).toEqual(["m1"]);
  });

  it("applies custom stream frames in order: a new id appends, a repeated id replaces, remove-ui drops", () => {
    const { byMessage } = uiMessagesByChatMessage({
      frames: [frame(1, ui("a", "m1", { n: 1 })), frame(2, ui("b", "m1")), frame(3, ui("a", "m1", { n: 2 })), frame(4, { type: "remove-ui", id: "b" })]
    });
    expect(ids(byMessage.get("m1"))).toEqual(["a"]);
    expect(byMessage.get("m1")?.[0]?.props).toEqual({ n: 2 });
  });

  it("merges props when the replacing message says metadata.merge", () => {
    const { byMessage } = uiMessagesByChatMessage({ frames: [frame(1, ui("a", "m1", { x: 1, y: 1 })), frame(2, ui("a", "m1", { y: 2 }, { merge: true }))] });
    expect(byMessage.get("m1")?.[0]?.props).toEqual({ x: 1, y: 2 });
  });

  it("applies frames on top of the state's ui, and ignores non-custom frames and non-ui data", () => {
    const { byMessage } = uiMessagesByChatMessage({
      ui: [ui("a", "m1")],
      frames: [frame(1, ui("z", "m1"), "updates"), frame(2, { name: "other", data: 1 }), frame(3, "text"), frame(4, ui("b", "m1"))]
    });
    expect(ids(byMessage.get("m1"))).toEqual(["a", "b"]);
  });

  it("ignores malformed ui entries in state", () => {
    const { byMessage, loose } = uiMessagesByChatMessage({ ui: [null, 3, { type: "ui" }, ui("a", "m1")] });
    expect(ids(byMessage.get("m1"))).toEqual(["a"]);
    expect(loose).toEqual([]);
    expect(uiMessagesByChatMessage({ ui: "nope" }).byMessage.size).toBe(0);
    expect(uiMessagesByChatMessage({}).byMessage.size).toBe(0);
  });
});
