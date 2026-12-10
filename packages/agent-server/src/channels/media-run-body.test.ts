import { describe, expect, it } from "vitest";
import { CHANNEL_RUN_BODY_BYTES } from "../serve/mounts/channel-run-body.js";
import { INBOUND_FILE_MAX_BYTES, INBOUND_FILE_MAX_COUNT, INBOUND_FILE_MESSAGE_MAX_BYTES } from "./inbound-files.js";
import { MEDIA_RUN_BODY_BYTES, runBodyFits } from "./media-run-body.js";

const MiB = 1024 * 1024;

describe("media run body size", () => {
  it("is the channel run-body limit (16 MiB), and counts the encoded input", () => {
    expect(MEDIA_RUN_BODY_BYTES).toBe(CHANNEL_RUN_BODY_BYTES);
    expect(runBodyFits("hello")).toBe(true);
    expect(runBodyFits([{ type: "text", text: "x".repeat(MEDIA_RUN_BODY_BYTES) }])).toBe(false);
    const file = (bytes: number) => [{ type: "file" as const, data: Buffer.alloc(bytes).toString("base64"), mimeType: "application/pdf" }];
    expect(runBodyFits(file(11 * MiB))).toBe(true);
    expect(runBodyFits(file(12 * MiB))).toBe(false);
  });

  it("the Slack and Teams file budget always fits: the largest message the defaults admit, as base64 with its JSON", () => {
    expect(INBOUND_FILE_MAX_BYTES).toBeLessThanOrEqual(INBOUND_FILE_MESSAGE_MAX_BYTES);
    // Files at the per-file cap until the message budget runs out, each with the longest kept filename, after the longest
    // text a 200,000-byte webhook body can carry.
    const sizes: number[] = [];
    for (let left = INBOUND_FILE_MESSAGE_MAX_BYTES, i = 0; i < INBOUND_FILE_MAX_COUNT && left > 0; i += 1) {
      const bytes = Math.min(INBOUND_FILE_MAX_BYTES, left); sizes.push(bytes); left -= bytes;
    }
    const input = [{ type: "text" as const, text: "x".repeat(200_000) }, ...sizes.map((bytes) => ({
      type: "file" as const, data: Buffer.alloc(bytes, 255).toString("base64"), mimeType: "application/pdf", filename: "\u{1F600}".repeat(255)
    }))];
    expect(runBodyFits(input)).toBe(true);
  });
});
