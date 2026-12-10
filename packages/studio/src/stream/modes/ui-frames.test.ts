// A generative UI item a Python graph pushed (push_ui_message) reaches Studio as a `studio.custom` stored event; the
// stream view carries it as its own `ui` frame kind, in order, and keeps LangGraph's `custom` frame unchanged. Pure.
import { describe, expect, it } from "vitest";
import type { JsonObject, StudioStreamMode } from "@omega/studio-protocol";
import { studioModeFrames } from "./frames.js";

const UI: JsonObject = { type: "ui", id: "u1", name: "weather", props: { city: "Paris" }, metadata: { message_id: "m1" } };
const REMOVE: JsonObject = { type: "remove-ui", id: "u1" };
const custom = (data: unknown, ns?: string[]): JsonObject => ({ kind: "studio.custom", metadata: { name: "langgraph", data: data as JsonObject, ...(ns === undefined ? {} : { ns }) } });
const frames = (stored: JsonObject, modes: string[]) =>
  studioModeFrames("run1", 3, stored, { modes: modes as StudioStreamMode[], subgraphs: true }).map(({ mode, ns, data }) => ({ mode, ns, data }));

describe("UI messages in stream modes", () => {
  it("a custom event carrying a ui item gives a ui frame with the item, beside the unchanged custom frame", () => {
    expect(frames(custom(UI, ["review:t1"]), ["custom", "ui"])).toEqual([
      { mode: "custom", ns: ["review:t1"], data: { name: "langgraph", data: UI } },
      { mode: "ui", ns: ["review:t1"], data: UI }
    ]);
  });

  it("a remove-ui item gives a ui frame too", () => {
    expect(frames(custom(REMOVE), ["ui"])).toEqual([{ mode: "ui", ns: null, data: REMOVE }]);
  });

  it("ordinary custom data and malformed ui items give no ui frame", () => {
    expect(frames(custom({ stage: "check" }), ["custom", "ui"]).map((frame) => frame.mode)).toEqual(["custom"]);
    expect(frames(custom({ type: "ui", id: 7 }), ["ui"])).toEqual([]);
    expect(frames(custom(UI), ["custom"]).map((frame) => frame.mode)).toEqual(["custom"]);
  });
});
