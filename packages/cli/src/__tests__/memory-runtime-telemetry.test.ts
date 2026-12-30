import { describe, expect, it } from "vitest";
import { createMemoryRuntimeTelemetryBridge } from "../memory-runtime-telemetry.js";

describe("createMemoryRuntimeTelemetryBridge", () => {
  it("streams memory:distilled, memory:compact_retrieved, and memory:media_inspected events", () => {
    const bridge = createMemoryRuntimeTelemetryBridge();
    const seen: string[] = [];
    const unsub = bridge.subscribe((ev) => seen.push(ev.type));

    bridge.emitDistilled({ episodeId: "ep-1", originalStepCount: 10, stateNodeCount: 2, learningCount: 1, compressionRatio: 5 });
    bridge.emitCompactRetrieved({ query: "status", charCount: 220, stateNodeCount: 2, learningCount: 1 });
    bridge.emitMediaInspected({ attachmentId: "img-1", kind: "image", summaryLength: 48 });
    unsub();

    expect(seen).toEqual(["memory:distilled", "memory:compact_retrieved", "memory:media_inspected"]);
    expect(bridge.getRecentEvents()).toHaveLength(3);
  });
});
