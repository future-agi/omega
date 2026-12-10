// The page's self-contained copy of the generative-UI parsers agrees with @omega/studio-protocol's on the same inputs.
import { describe, expect, it } from "vitest";
import * as Protocol from "@omega/studio-protocol";
import * as Page from "./protocol.js";

const deep = (depth: number): unknown => depth === 0 ? 1 : { next: deep(depth - 1) };
const items: unknown[] = [
  null, 3, "ui", [], {}, { type: "ui" }, { type: "ui", id: "a" }, { type: "ui", id: "a", name: "Card", props: {} },
  { type: "ui", id: "a", name: "Card", props: { x: [1, "y", null] }, metadata: { message_id: "m1", merge: true } },
  { type: "ui", id: "a", name: "Card", props: [] }, { type: "ui", id: "a", name: "", props: {} }, { type: "ui", id: "", name: "Card", props: {} },
  { type: "ui", id: "a", name: "Card", props: { n: Number.NaN } }, { type: "ui", id: "a", name: "Card", props: {}, metadata: 3 },
  { type: "ui", id: "a", name: "Card", props: new Date(0) }, { type: "remove-ui", id: "a" }, { type: "remove-ui" },
  { type: "ui", id: "x".repeat(257), name: "Card", props: {} }, { type: "ui", id: "a", name: "Card", props: { big: "x".repeat(1024 * 1024) } }
];
const N = "0123456789abcdef0123456789abcdef";
const frames: unknown[] = [
  null, "omega-ui:size", { type: "omega-ui:size", height: 10 }, { type: "omega-ui:size", height: 10.5 }, { type: "omega-ui:size", height: -1 },
  { type: "omega-ui:size", height: 4001 }, { type: "omega-ui:size", height: 4000, extra: 1 }, { type: "omega-ui:event", name: "go", payload: {} },
  { type: "omega-ui:event", name: "", payload: {} }, { type: "omega-ui:event", name: "go", payload: [] }, { type: "omega-ui:event", name: "go", payload: deep(10) },
  { type: "omega-ui:event", name: "go", payload: { big: "x".repeat(70_000) } }, { type: "omega-ui:error", message: "boom" },
  { type: "omega-ui:error", message: "x".repeat(2001) }, { type: "omega-ui:load", code: "alert(1)" }, { type: "omega-ui:props", name: "a", props: {}, id: "b" },
  { type: "omega-ui:size", height: 10, nonce: N }, { type: "omega-ui:size", height: 10, nonce: "short" }, { type: "omega-ui:size", height: 10, nonce: 5 },
  { type: "omega-ui:size", height: 4001, nonce: N }, { type: "omega-ui:event", name: "go", payload: {}, nonce: N }, { type: "omega-ui:event", name: "go", payload: [], nonce: N },
  { type: "omega-ui:event", name: "go", payload: {}, nonce: N, extra: 1 }, { type: "omega-ui:error", message: "boom", nonce: N }, { type: "omega-ui:error", message: "boom", nonce: N.toUpperCase() },
  { type: "omega-ui:ready", nonce: N }, { type: "omega-ui:ready" }, { type: "omega-ui:ready", nonce: "x" }, { type: "omega-ui:ready", nonce: N, extra: 1 },
  { type: "omega-ui:hello", nonce: N }
];

describe("the page's generative-UI protocol copy", () => {
  it("has the protocol's constants", () => {
    for (const name of ["STUDIO_UI_MESSAGE_TYPE", "STUDIO_UI_REMOVE_TYPE", "STUDIO_UI_PROPS_MESSAGE", "STUDIO_UI_LOAD_MESSAGE", "STUDIO_UI_SIZE_MESSAGE",
      "STUDIO_UI_EVENT_MESSAGE", "STUDIO_UI_ERROR_MESSAGE", "STUDIO_UI_HELLO_MESSAGE", "STUDIO_UI_READY_MESSAGE", "STUDIO_UI_MAX_FRAME_HEIGHT"] as const) {
      expect(Page[name], name).toBe(Protocol[name]);
    }
  });

  it("parses UI items as the protocol does", () => {
    for (const item of items) expect(Page.parseStudioUiItem(item)).toEqual(Protocol.parseStudioUiItem(item));
  });

  it("parses frame messages as the protocol does", () => {
    for (const frame of frames) expect(Page.parseStudioUiFrameMessage(frame)).toEqual(Protocol.parseStudioUiFrameMessage(frame));
  });

  it("reduces as the protocol does", () => {
    const steps = items.map((item) => Page.parseStudioUiItem(item)).filter((item) => item !== undefined);
    let page: Page.StudioUiMessage[] = [];
    let protocol: Protocol.StudioUiMessage[] = [];
    for (const step of [...steps, ...steps.slice().reverse()]) {
      page = Page.reduceStudioUiItems(page, step);
      protocol = Protocol.reduceStudioUiItems(protocol, step);
      expect(page).toEqual(protocol);
    }
  });

  it("accepts the host's props message only in its fixed shape", () => {
    expect(Page.parseStudioUiPropsMessage({ type: "omega-ui:props", name: "Card", props: { a: 1 }, id: "ui_1", nonce: N }))
      .toEqual({ type: "omega-ui:props", name: "Card", props: { a: 1 }, id: "ui_1", nonce: N });
    for (const bad of [null, "omega-ui:props", { type: "omega-ui:props", name: 3, props: {}, id: "x", nonce: N }, { type: "omega-ui:props", name: "a", props: {}, id: "x", code: "1", nonce: N },
      { type: "omega-ui:props", name: "a", props: [], id: "x", nonce: N }, { type: "omega-ui:load", code: "1" }, { type: "omega-ui:props", name: "a", props: {}, id: "x" },
      { type: "omega-ui:props", name: "a", props: {}, id: "x", nonce: "short" }]) {
      expect(Page.parseStudioUiPropsMessage(bad)).toBeUndefined();
    }
  });
});
