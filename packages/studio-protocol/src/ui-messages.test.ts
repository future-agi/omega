import { describe, expect, it } from "vitest";
import {
  parseStudioUiFrameMessage, parseStudioUiItem, reduceStudioUiItems, studioUiMessagesFor, STUDIO_UI_MAX_FRAME_HEIGHT,
  type StudioUiMessage
} from "./ui-messages.js";
import { parseStudioStreamModes, STUDIO_STREAM_MODES } from "./stream-modes.js";

const msg = (id: string, props: Record<string, unknown> = {}, metadata: Record<string, unknown> = {}, name = "card"): StudioUiMessage =>
  ({ type: "ui", id, name, props, metadata }) as StudioUiMessage;

describe("parseStudioUiItem", () => {
  it("accepts a ui item and defaults metadata to {}", () => {
    expect(parseStudioUiItem({ type: "ui", id: "a", name: "card", props: { x: 1 } })).toEqual({ type: "ui", id: "a", name: "card", props: { x: 1 }, metadata: {} });
    expect(parseStudioUiItem({ type: "ui", id: "a", name: "card", props: {}, metadata: { message_id: "m1" } })?.metadata).toEqual({ message_id: "m1" });
  });
  it("accepts remove-ui with an id", () => {
    expect(parseStudioUiItem({ type: "remove-ui", id: "a" })).toEqual({ type: "remove-ui", id: "a" });
  });
  it("refuses junk", () => {
    for (const junk of [null, undefined, 3, "ui", [], {}, { type: "other", id: "a" }, { type: "ui" }]) expect(parseStudioUiItem(junk), JSON.stringify(junk)).toBeUndefined();
  });
  it("refuses a missing or blank id or name", () => {
    expect(parseStudioUiItem({ type: "ui", name: "card", props: {} })).toBeUndefined();
    expect(parseStudioUiItem({ type: "ui", id: "", name: "card", props: {} })).toBeUndefined();
    expect(parseStudioUiItem({ type: "ui", id: "a", props: {} })).toBeUndefined();
    expect(parseStudioUiItem({ type: "ui", id: "a", name: "", props: {} })).toBeUndefined();
    expect(parseStudioUiItem({ type: "remove-ui" })).toBeUndefined();
    expect(parseStudioUiItem({ type: "remove-ui", id: 4 })).toBeUndefined();
  });
  it("refuses non-object props and metadata", () => {
    for (const props of ["x", 1, [], null]) expect(parseStudioUiItem({ type: "ui", id: "a", name: "card", props }), JSON.stringify(props)).toBeUndefined();
    expect(parseStudioUiItem({ type: "ui", id: "a", name: "card", props: {}, metadata: [] })).toBeUndefined();
  });
  it("refuses oversize items (props over 1 MiB, id or name over 256 chars)", () => {
    expect(parseStudioUiItem({ type: "ui", id: "a", name: "card", props: { big: "x".repeat(1_100_000) } })).toBeUndefined();
    expect(parseStudioUiItem({ type: "ui", id: "a".repeat(300), name: "card", props: {} })).toBeUndefined();
    expect(parseStudioUiItem({ type: "ui", id: "a", name: "n".repeat(300), props: {} })).toBeUndefined();
  });
});

describe("reduceStudioUiItems", () => {
  it("appends new ids in order", () => {
    const out = reduceStudioUiItems(reduceStudioUiItems([], msg("a")), msg("b"));
    expect(out.map((m) => m.id)).toEqual(["a", "b"]);
  });
  it("replaces by id in place, props replaced unless metadata.merge", () => {
    const start = [msg("a", { x: 1, y: 1 }), msg("b")];
    const out = reduceStudioUiItems(start, msg("a", { x: 2 }));
    expect(out.map((m) => m.id)).toEqual(["a", "b"]);
    expect(out[0]!.props).toEqual({ x: 2 });
  });
  it("merges props when metadata.merge is true", () => {
    const out = reduceStudioUiItems([msg("a", { x: 1, y: 1 })], msg("a", { x: 2, z: 3 }, { merge: true }));
    expect(out).toHaveLength(1);
    expect(out[0]!.props).toEqual({ x: 2, y: 1, z: 3 });
  });
  it("removes by id, and an unknown remove changes nothing", () => {
    const start = [msg("a"), msg("b")];
    expect(reduceStudioUiItems(start, { type: "remove-ui", id: "a" }).map((m) => m.id)).toEqual(["b"]);
    expect(reduceStudioUiItems(start, { type: "remove-ui", id: "zz" }).map((m) => m.id)).toEqual(["a", "b"]);
  });
  it("does not mutate its input", () => {
    const start = Object.freeze([msg("a")]);
    expect(reduceStudioUiItems(start, msg("b"))).toHaveLength(2);
    expect(start).toHaveLength(1);
  });
});

describe("studioUiMessagesFor", () => {
  it("returns the messages whose metadata.message_id matches, in list order", () => {
    const items = [msg("a", {}, { message_id: "m1" }), msg("b", {}, { message_id: "m2" }), msg("c", {}, { message_id: "m1" }), msg("d")];
    expect(studioUiMessagesFor(items, "m1").map((m) => m.id)).toEqual(["a", "c"]);
    expect(studioUiMessagesFor(items, "m2").map((m) => m.id)).toEqual(["b"]);
    expect(studioUiMessagesFor(items, "none")).toEqual([]);
  });
});

const N = "0123456789abcdef0123456789abcdef";
describe("parseStudioUiFrameMessage", () => {
  it("accepts a size in whole pixels 0..max", () => {
    expect(parseStudioUiFrameMessage({ type: "omega-ui:size", height: 120, nonce: N })).toEqual({ type: "omega-ui:size", height: 120, nonce: N });
    expect(parseStudioUiFrameMessage({ type: "omega-ui:size", height: 0, nonce: N })).toEqual({ type: "omega-ui:size", height: 0, nonce: N });
    expect(parseStudioUiFrameMessage({ type: "omega-ui:size", height: STUDIO_UI_MAX_FRAME_HEIGHT, nonce: N })?.type).toBe("omega-ui:size");
  });
  it("refuses sizes out of bounds, fractional or not numbers", () => {
    for (const height of [-1, STUDIO_UI_MAX_FRAME_HEIGHT + 1, 1.5, NaN, Infinity, "10", null]) {
      expect(parseStudioUiFrameMessage({ type: "omega-ui:size", height, nonce: N }), String(height)).toBeUndefined();
    }
  });
  it("accepts an event with a name and JSON object payload", () => {
    expect(parseStudioUiFrameMessage({ type: "omega-ui:event", name: "pick", payload: { a: [1, "x", null] }, nonce: N }))
      .toEqual({ type: "omega-ui:event", name: "pick", payload: { a: [1, "x", null] }, nonce: N });
  });
  it("refuses events with a blank or long name, oversize payload, or non-object / non-JSON payload", () => {
    const ev = (name: unknown, payload: unknown) => parseStudioUiFrameMessage({ type: "omega-ui:event", name, payload, nonce: N });
    expect(ev("", {})).toBeUndefined();
    expect(ev("n".repeat(200), {})).toBeUndefined();
    expect(ev(5, {})).toBeUndefined();
    expect(ev("pick", { big: "x".repeat(70_000) })).toBeUndefined();
    expect(ev("pick", [])).toBeUndefined();
    expect(ev("pick", "text")).toBeUndefined();
    expect(ev("pick", { f: () => 1 })).toBeUndefined();
    expect(ev("pick", { u: undefined, n: NaN })).toBeUndefined();
    const cyclic: Record<string, unknown> = {}; cyclic.self = cyclic;
    expect(ev("pick", cyclic)).toBeUndefined();
  });
  it("accepts an error with a short message and refuses a long or non-string one", () => {
    expect(parseStudioUiFrameMessage({ type: "omega-ui:error", message: "boom", nonce: N })).toEqual({ type: "omega-ui:error", message: "boom", nonce: N });
    expect(parseStudioUiFrameMessage({ type: "omega-ui:error", message: "x".repeat(5000), nonce: N })).toBeUndefined();
    expect(parseStudioUiFrameMessage({ type: "omega-ui:error", message: 1, nonce: N })).toBeUndefined();
  });
  it("refuses unknown types (including host-to-frame ones), extra keys, and non-objects", () => {
    expect(parseStudioUiFrameMessage({ type: "omega-ui:load", code: "1" })).toBeUndefined();
    expect(parseStudioUiFrameMessage({ type: "omega-ui:props", name: "a", props: {}, id: "x" })).toBeUndefined();
    expect(parseStudioUiFrameMessage({ type: "nope" })).toBeUndefined();
    expect(parseStudioUiFrameMessage({ type: "omega-ui:size", height: 5, extra: 1, nonce: N })).toBeUndefined();
    expect(parseStudioUiFrameMessage({ type: "omega-ui:event", name: "a", payload: {}, token: "t", nonce: N })).toBeUndefined();
    expect(parseStudioUiFrameMessage({ type: "omega-ui:error", message: "m", stack: "s", nonce: N })).toBeUndefined();
    for (const junk of [null, undefined, "omega-ui:size", 4, [], {}]) expect(parseStudioUiFrameMessage(junk)).toBeUndefined();
  });
});

describe("the ui stream mode (decision: a StudioStreamMode of its own, named \"ui\")", () => {
  it("is one of the stream modes and parses from ?streamMode=ui", () => {
    expect(STUDIO_STREAM_MODES).toContain("ui");
    expect(parseStudioStreamModes(new URLSearchParams("streamMode=custom,ui"))?.modes).toEqual(["custom", "ui"]);
  });
});

describe("parseStudioUiFrameMessage nonce", () => {
  const nonce = "0123456789abcdef0123456789abcdef";
  it("carries the nonce on size, event and error messages, and refuses them without one", () => {
    expect(parseStudioUiFrameMessage({ type: "omega-ui:size", height: 9, nonce })).toEqual({ type: "omega-ui:size", height: 9, nonce });
    expect(parseStudioUiFrameMessage({ type: "omega-ui:event", name: "go", payload: {}, nonce })).toEqual({ type: "omega-ui:event", name: "go", payload: {}, nonce });
    expect(parseStudioUiFrameMessage({ type: "omega-ui:error", message: "boom", nonce })).toEqual({ type: "omega-ui:error", message: "boom", nonce });
    for (const bare of [{ type: "omega-ui:size", height: 9 }, { type: "omega-ui:event", name: "go", payload: {} }, { type: "omega-ui:error", message: "boom" }]) {
      expect(parseStudioUiFrameMessage(bare)).toBeUndefined();
    }
  });
  it("refuses a nonce that is not 32 lowercase hex characters", () => {
    for (const bad of ["", "abc", nonce.toUpperCase(), `${nonce}0`, 5, null]) {
      expect(parseStudioUiFrameMessage({ type: "omega-ui:size", height: 9, nonce: bad }), String(bad)).toBeUndefined();
    }
  });
  it("parses the frame's ready reply as its nonce alone", () => {
    expect(parseStudioUiFrameMessage({ type: "omega-ui:ready", nonce })).toEqual({ type: "omega-ui:ready", nonce });
    expect(parseStudioUiFrameMessage({ type: "omega-ui:ready" })).toBeUndefined();
    expect(parseStudioUiFrameMessage({ type: "omega-ui:ready", nonce, extra: 1 })).toBeUndefined();
  });
});
