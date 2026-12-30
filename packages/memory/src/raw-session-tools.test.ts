import { describe, expect, it } from "vitest";
import { createRawSessionTools } from "./raw-session-tools.js";

describe("createRawSessionTools", () => {
  const tools = createRawSessionTools([
    {
      sessionId: "sess_001",
      timestamp: "2026-01-10T09:00:00Z",
      turns: [
        { role: "user", content: "We scheduled the release review for Friday." },
        { role: "assistant", content: "Noted, release review is on Friday." },
      ],
    },
    {
      sessionId: "sess_002",
      timestamp: "2026-01-20T14:30:00Z",
      turns: [
        { role: "user", content: "Update: release review moved to Monday." },
      ],
    },
  ]);

  it("anchors to latest session timestamp and performs deterministic date/count math", () => {
    expect(tools.latestSessionTimestamp).toBe("2026-01-20T14:30:00Z");
    const calc = tools.calc_dates_and_counts({
      fromDate: "2026-01-10T00:00:00Z",
      toDate: "2026-01-20T00:00:00Z",
      addDays: 5,
      items: ["alpha", "Beta", "alpha"],
    });
    expect(calc.anchorDateUtc).toBe("2026-01-20");
    expect(calc.daysBetween).toBe(10);
    expect(calc.shiftedDateUtc).toBe("2026-01-15");
    expect(calc.itemCount).toBe(3);
    expect(calc.uniqueItemCount).toBe(2);
  });

  it("searches and reads raw sessions losslessly", () => {
    const hits = tools.search_raw_sessions({ query: "release review", role: "user" });
    expect(hits.length).toBe(2);
    const read = tools.read_session({ sessionId: "sess_001", startTurn: 1, endTurn: 2 });
    expect(read.found).toBe(true);
    expect(read.turns).toHaveLength(1);
    expect(read.turns[0]?.role).toBe("assistant");
    expect(read.turns[0]?.turnIndex).toBe(1);
  });
});
