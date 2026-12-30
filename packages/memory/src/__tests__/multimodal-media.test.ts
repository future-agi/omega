import { describe, expect, it } from "vitest";
import { createMediaInspectionTool, type MultimodalMemoryAttachment } from "../multimodal-media.js";

describe("createMediaInspectionTool", () => {
  it("resolves typed media attachments and invokes the pluggable inspector", async () => {
    const attachments = new Map<string, MultimodalMemoryAttachment>([
      [
        "img-42",
        {
          id: "img-42",
          kind: "image",
          uri: "file:///media/receipt.png",
          timestamp: "2026-04-01T12:00:00Z",
          location: "Zurich",
          caption: "Receipt from coffee shop",
        },
      ],
    ]);

    const tool = createMediaInspectionTool(
      (id) => attachments.get(id),
      async ({ attachment, question }) => ({
        attachmentId: attachment.id,
        kind: attachment.kind,
        uri: attachment.uri,
        summary: `Inspected ${attachment.caption} for: ${question ?? "general"}`,
      }),
    );

    const res = await tool.execute({ attachmentId: "img-42", question: "What is the total?" });
    expect(res.attachmentId).toBe("img-42");
    expect(res.kind).toBe("image");
    expect(res.summary).toContain("Receipt from coffee shop");
  });
});
