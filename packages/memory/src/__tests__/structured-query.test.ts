import { describe, expect, it } from "vitest";
import {
  StructuredMemoryQuery,
  createStructuredMemoryTools,
  type StructuredMemoryRecord,
} from "../structured-query.js";

const SAMPLE_RECORDS: readonly StructuredMemoryRecord[] = [
  {
    id: "r1",
    content: "Booked train ticket to Berlin",
    timestamp: "2026-03-01T09:00:00Z",
    category: "travel",
    tags: ["rail", "europe"],
    metadata: { city: "Berlin", cost: 45 },
  },
  {
    id: "r2",
    content: "Booked hotel in Berlin",
    timestamp: "2026-03-02T14:00:00Z",
    category: "travel",
    tags: ["lodging", "europe"],
    metadata: { city: "Berlin", cost: 180 },
  },
  {
    id: "r3",
    content: "Submitted quarterly expense report",
    timestamp: "2026-03-10T16:30:00Z",
    category: "finance",
    tags: ["report"],
    metadata: { city: "Munich", cost: 0 },
  },
];

describe("StructuredMemoryQuery", () => {
  it("supports exact time-range filtering, counting, aggregation, and distinct values", () => {
    const query = new StructuredMemoryQuery(SAMPLE_RECORDS);

    const earlyMarch = query.filterByTimeRange("2026-03-01T00:00:00Z", "2026-03-05T00:00:00Z");
    expect(earlyMarch.map((r) => r.id)).toEqual(["r1", "r2"]);

    expect(query.countMatching({ category: "travel" })).toBe(2);
    expect(query.distinctValues("city")).toEqual(["Berlin", "Munich"]);
    expect(query.aggregateByField("city")).toEqual([
      { key: "Berlin", count: 2 },
      { key: "Munich", count: 1 },
    ]);
  });

  it("exposes executable structured memory tools", async () => {
    const tools = createStructuredMemoryTools(() => SAMPLE_RECORDS);
    const countTool = tools.find((t) => t.name === "count_matching");
    expect(countTool).toBeDefined();
    const res = await countTool!.execute({ tag: "europe" });
    expect(res).toEqual({ count: 2 });
  });
});
