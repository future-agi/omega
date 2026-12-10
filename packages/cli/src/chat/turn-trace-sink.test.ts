import { describe, expect, it } from "vitest";
import { InMemoryTraceSink } from "@omega/core";
import { perTurnTraceSink } from "./turn-trace-sink.js";

function sinkWith(count: number): InMemoryTraceSink {
  const sink = new InMemoryTraceSink();
  for (let i = 0; i < count; i += 1) {
    sink.record({ type: "run.start", runId: `r${i}`, at: new Date().toISOString() } as never);
  }
  return sink;
}

describe("per-turn trace sink (OMEGA-QA-046)", () => {
  it("holds only the events recorded after the turn started", () => {
    const session = sinkWith(5);
    expect(perTurnTraceSink(session, 3).events).toHaveLength(2);
    expect(perTurnTraceSink(session, 0).events).toHaveLength(5);
  });

  it("leaves the session trace intact for the other readers of the same window", () => {
    const session = sinkWith(4);
    perTurnTraceSink(session, 2);
    expect(session.events).toHaveLength(4);
  });

  it("returns a sink even for a turn that recorded nothing — a completed turn is still attributable", () => {
    // Returning undefined here is what made `/why` tell the operator to run a turn they had just run.
    expect(perTurnTraceSink(sinkWith(2), 2).events).toHaveLength(0);
    expect(perTurnTraceSink(undefined, 0).events).toHaveLength(0);
  });

  it("tolerates a nonsense start index rather than throwing inside turn settlement", () => {
    const session = sinkWith(3);
    expect(perTurnTraceSink(session, -1).events).toHaveLength(3);
    expect(perTurnTraceSink(session, Number.NaN).events).toHaveLength(3);
  });
});
