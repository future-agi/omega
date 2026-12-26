import { describe, expect, it } from "vitest";
import {
  maybeDownscaleVisionImage,
  readImageDimensions,
  VISION_IMAGE_MAX_BYTES,
  VISION_IMAGE_MAX_EDGE_PX,
} from "./image-downscale.js";

function makePngHeader(width: number, height: number, extraBytes = 0): Buffer {
  const buf = Buffer.alloc(24 + extraBytes, 0);
  // PNG signature
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

function makeJpegHeader(width: number, height: number): Buffer {
  // SOI + SOF0 segment with 11-byte length
  const buf = Buffer.alloc(15, 0);
  buf[0] = 0xff;
  buf[1] = 0xd8;
  buf[2] = 0xff;
  buf[3] = 0xc0; // SOF0
  buf.writeUInt16BE(11, 4);
  buf[6] = 8; // precision
  buf.writeUInt16BE(height, 7);
  buf.writeUInt16BE(width, 9);
  return buf;
}

describe("vision attachment auto-downscale guard", () => {
  it("reads PNG and JPEG dimensions from headers", () => {
    expect(readImageDimensions(makePngHeader(1200, 800), "image/png")).toEqual({
      width: 1200,
      height: 800,
    });
    expect(readImageDimensions(makeJpegHeader(3000, 1500), "image/jpeg")).toEqual({
      width: 3000,
      height: 1500,
    });
  });

  it("passes through normal images without invoking resizer", async () => {
    const small = makePngHeader(800, 600, 100);
    let called = false;
    const res = await maybeDownscaleVisionImage(small, "image/png", {
      resizer: async () => {
        called = true;
        return { bytes: Buffer.from("tiny"), mimeType: "image/jpeg" };
      },
    });
    expect(called).toBe(false);
    expect(res.downscaled).toBe(false);
    expect(res.bytes).toBe(small);
    expect(res.mimeType).toBe("image/png");
  });

  it("downscales images exceeding 2048px longest edge or 2.5 MB when resizer is available", async () => {
    const wide = makePngHeader(VISION_IMAGE_MAX_EDGE_PX + 500, 1000, 200);
    const resWide = await maybeDownscaleVisionImage(wide, "image/png", {
      resizer: async (inp) => {
        expect(inp.maxEdgePx).toBe(VISION_IMAGE_MAX_EDGE_PX);
        expect(inp.maxBytes).toBe(VISION_IMAGE_MAX_BYTES);
        return { bytes: Buffer.alloc(64, 1), mimeType: "image/jpeg" };
      },
    });
    expect(resWide.downscaled).toBe(true);
    expect(resWide.mimeType).toBe("image/jpeg");
    expect(resWide.bytes.length).toBe(64);

    const heavy = makePngHeader(1000, 1000, VISION_IMAGE_MAX_BYTES + 100);
    const resHeavy = await maybeDownscaleVisionImage(heavy, "image/png", {
      resizer: async () => ({ bytes: Buffer.alloc(128, 2), mimeType: "image/jpeg" }),
    });
    expect(resHeavy.downscaled).toBe(true);
    expect(resHeavy.bytes.length).toBe(128);
  });

  it("falls back gracefully to original bytes when resizer is unavailable or fails", async () => {
    const wide = makePngHeader(4096, 2048, 200);
    const res = await maybeDownscaleVisionImage(wide, "image/png", {
      resizer: async () => undefined,
    });
    expect(res.downscaled).toBe(false);
    expect(res.bytes).toBe(wide);
    expect(res.mimeType).toBe("image/png");
  });
});
