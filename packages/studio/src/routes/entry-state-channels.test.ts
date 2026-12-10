// The entry view lists the shared state channels a native workflow declares, each with its reducer's name, so Studio's
// state editor can say what a write to a channel does. A function reducer is named "custom". Other entries carry none.
import { describe, expect, it } from "vitest";
import { checkResponse, studioOpenApiDocument } from "@omega/studio-protocol";
import type { StudioProjectEntry } from "../project/types.js";
import { studioEntryView } from "./entries.js";

const entry = (kind: string): StudioProjectEntry => ({ id: "flow", kind, label: "Flow", source: { module: "./flow.ts", export: "default" } });
const viewOf = (kind: string, workflow: unknown) => studioEntryView({
  executions: new Map(workflow === undefined ? [] : [["flow", { fixture: { workflow } }]]), defaultEntryId: null, fingerprints: new Map()
} as unknown as Parameters<typeof studioEntryView>[0], entry(kind));
const channelsOf = (view: object): unknown => (Object.hasOwn(view, "stateChannels") ? (view as { stateChannels?: unknown }).stateChannels : undefined);

describe("entry view state channels", () => {
  it("lists each declared channel with its reducer, in declaration order", () => {
    const view = viewOf("workflow", { state: { channels: { log: { reducer: "append" }, score: { reducer: "sum", default: 0 }, pick: { reducer: () => 1 } } } });
    expect(channelsOf(view)).toEqual([{ name: "log", reducer: "append" }, { name: "score", reducer: "sum" }, { name: "pick", reducer: "custom" }]);
    expect(checkResponse(studioOpenApiDocument(), "get", "/studio/v1/entries/{entryId}", 200, "application/json", JSON.stringify(view)).ok).toBe(true);
  });
  it("carries a channel's own description when the workflow gives one, and none otherwise", () => {
    const view = viewOf("workflow", { state: { channels: { log: { reducer: "append", description: "Everything said so far" }, score: { reducer: "sum", description: "  " }, pick: { reducer: "last", description: 3 } } } });
    expect(channelsOf(view)).toEqual([{ name: "log", reducer: "append", description: "Everything said so far" }, { name: "score", reducer: "sum" }, { name: "pick", reducer: "last" }]);
    expect(checkResponse(studioOpenApiDocument(), "get", "/studio/v1/entries/{entryId}", 200, "application/json", JSON.stringify(view)).ok).toBe(true);
  });
  it("omits the field when the workflow declares no state, or the entry has no execution", () => {
    expect(Object.hasOwn(viewOf("workflow", { nodes: [] }), "stateChannels")).toBe(false);
    expect(Object.hasOwn(viewOf("workflow", { state: { channels: {} } }), "stateChannels")).toBe(false);
    expect(Object.hasOwn(viewOf("workflow", undefined), "stateChannels")).toBe(false);
  });
  it("reads own properties only", () => {
    const inherited = Object.create({ state: { channels: { log: { reducer: "append" } } } });
    expect(Object.hasOwn(viewOf("workflow", inherited), "stateChannels")).toBe(false);
    const channels = Object.create({ log: { reducer: "append" } });
    expect(Object.hasOwn(viewOf("workflow", { state: { channels } }), "stateChannels")).toBe(false);
  });
});
