import { describe, expect, it } from "vitest";
import {
  PaginatedStructuredQuery,
  buildMetadataPrependedIndexText,
  type StructuredMemoryRecord,
} from "./paginated-structured-query.js";
import { createBatchedMediaInspectionTool } from "./batched-media-inspection.js";

describe("PaginatedStructuredQuery", () => {
  const records: StructuredMemoryRecord[] = Array.from({ length: 55 }, (_, i) => ({
    id: `rec-${i + 1}`,
    content: `Note ${i + 1} with details`,
    timestamp: `2026-05-${String((i % 28) + 1).padStart(2, "0")}T10:00:00Z`,
    sourceType: i % 2 === 0 ? "email" : "photo",
    category: i % 3 === 0 ? "travel" : "work",
    participants: ["alice", "bob"],
    location: "seattle",
    attachmentIds: i % 2 === 1 ? [`att-${i + 1}`] : [],
  }));

  it("paginates beyond 40 records while returning exact totalMatchingCount and fieldDistributionSummary", () => {
    const q = new PaginatedStructuredQuery(records);
    const page1 = q.query({ limit: 40, offset: 0 });
    expect(page1.items).toHaveLength(40);
    expect(page1.totalMatchingCount).toBe(55);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextOffset).toBe(40);
    expect(page1.fieldDistributionSummary.sourceType).toEqual({ email: 28, photo: 27 });

    const page2 = q.query({ limit: 40, offset: page1.nextOffset ?? 0 });
    expect(page2.items).toHaveLength(15);
    expect(page2.hasMore).toBe(false);
    expect(page2.nextOffset).toBeNull();
  });

  it("prepends structured metadata header within 1024-char index window", () => {
    const text = buildMetadataPrependedIndexText({
      id: "r1",
      content: "x".repeat(1500),
      timestamp: "2026-06-01T08:00:00Z",
      sourceType: "photo",
      participants: ["sam"],
      location: "tokyo",
      attachmentIds: ["img-1"],
    });
    expect(text.length).toBe(1024);
    expect(text.startsWith("[timestamp=2026-06-01T08:00:00Z | sourceType=photo | participants=sam | location=tokyo | attachmentIds=img-1]")).toBe(true);
  });
});

describe("createBatchedMediaInspectionTool", () => {
  it("inspects up to 6 unique attachments in one call and reports truncation beyond batch cap", async () => {
    const tool = createBatchedMediaInspectionTool({
      maxBatchSize: 6,
      resolveAttachment: (id) =>
        id.startsWith("att-")
          ? { id, mimeType: "image/jpeg", timestamp: "2026-06-01T12:00:00Z" }
          : undefined,
      inspectAttachment: (att, q) => ({ summary: `inspected ${att.id} for ${q ?? "general"}` }),
    });

    const out = await tool.execute({
      attachmentIds: ["att-1", "att-2", "att-2", "att-3", "att-4", "att-5", "att-6", "att-7"],
      question: "colors",
    });

    expect(out.requestedCount).toBe(7);
    expect(out.inspectedCount).toBe(6);
    expect(out.truncatedCount).toBe(1);
    expect(out.results).toHaveLength(6);
  });
});
