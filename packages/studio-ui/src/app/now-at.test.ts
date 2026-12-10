// The phone's Now at strip names where the shown run is: the running step, else a waiting, paused or failed one, else the last done.

import { describe, expect, it } from "vitest";
import type { StudioGraphNode } from "@omega/studio-protocol/client";
import { nowAt } from "./now-at.js";

const node = (id: string, label: string | null = null, parentId: string | null = null) => ({ id, localId: id, label, parentId }) as unknown as StudioGraphNode;
const GRAPH = { nodes: [node("input"), node("lookup_order"), node("reply", "Write the reply"), node("child", null, "lookup_order")] };

describe("nowAt", () => {
  it("is undefined before a run, and before any step ran", () => {
    expect(nowAt(GRAPH, undefined)).toBeUndefined();
    expect(nowAt(undefined, { input: "done" })).toBeUndefined();
    expect(nowAt(GRAPH, { input: "not-run", reply: "not-run" })).toBeUndefined();
  });
  it("prefers the running step, then a waiting one, then a failed one", () => {
    expect(nowAt(GRAPH, { input: "done", lookup_order: "running", reply: "not-run" })).toEqual({ nodeId: "lookup_order", name: "Lookup order", status: "running" });
    expect(nowAt(GRAPH, { input: "done", lookup_order: "done", reply: "waiting" })).toEqual({ nodeId: "reply", name: "Write the reply", status: "waiting" });
    expect(nowAt(GRAPH, { input: "done", lookup_order: "failed", reply: "not-run" })?.status).toBe("failed");
  });
  it("is the last step done when the run is over, and reads only top-level steps", () => {
    expect(nowAt(GRAPH, { input: "done", lookup_order: "done", reply: "done", child: "running" })).toEqual({ nodeId: "reply", name: "Write the reply", status: "done" });
  });
  it("reads only the status a run gave, never one inherited", () => {
    const statuses = Object.create({ reply: "running" }) as Record<string, "running">;
    expect(nowAt(GRAPH, statuses)).toBeUndefined();
  });
});
