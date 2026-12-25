/**
 * image-downscale.ts — Automatic vision attachment downscale guard.
 *
 * Keeps user-supplied vision images within provider payload limits (<= 2.5 MB and <= 2048px longest
 * edge) before base64 serialization. Reads PNG, JPEG, GIF, and WebP dimensions with a linear-time
 * header parser (no regexes, no external npm dependencies) and delegates resizing to an optional
 * injectable resizer or native OS image tools (`sips` on macOS, `ffmpeg` on Linux/POSIX), falling
 * back gracefully to original bytes if unavailable.
 */

import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { SupportedImageMime } from "@omega/core";

const execFileAsync = promisify(execFile);

export const VISION_IMAGE_MAX_BYTES = 2_500_000;
export const VISION_IMAGE_MAX_EDGE_PX = 2048;

export interface ImageDimensions {
  readonly width: number;
  readonly height: number;
}

export interface VisionImageResizerInput {
  readonly bytes: Buffer;
  readonly mimeType: SupportedImageMime;
  readonly maxEdgePx: number;
  readonly maxBytes: number;
}

export interface VisionImageResizerOutput {
  readonly bytes: Buffer;
  readonly mimeType: SupportedImageMime;
}

export type VisionImageResizer = (
  input: VisionImageResizerInput,
) => Promise<VisionImageResizerOutput | undefined>;

export interface VisionImageDownscaleResult {
  readonly bytes: Buffer;
  readonly mimeType: SupportedImageMime;
  readonly downscaled: boolean;
  readonly originalBytes: number;
  readonly originalDimensions?: ImageDimensions;
}

/** Read pixel width/height from PNG, JPEG, GIF, or WebP headers without decoding the full image. */
export function readImageDimensions(
  bytes: Buffer,
  mimeType: SupportedImageMime,
): ImageDimensions | undefined {
  if (mimeType === "image/png" && bytes.length >= 24) {
    const width = bytes.readUInt32BE(16);
    const height = bytes.readUInt32BE(20);
    return width > 0 && height > 0 ? { width, height } : undefined;
  }
  if (mimeType === "image/gif" && bytes.length >= 10) {
    const width = bytes.readUInt16LE(6);
    const height = bytes.readUInt16LE(8);
    return width > 0 && height > 0 ? { width, height } : undefined;
  }
  if (mimeType === "image/webp" && bytes.length >= 30) {
    const chunk = bytes.subarray(12, 16).toString("ascii");
    if (chunk === "VP8X") {
      const width = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16));
      const height = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16));
      return width > 0 && height > 0 ? { width, height } : undefined;
    }
    if (chunk === "VP8 " && bytes.length >= 30) {
      const width = bytes.readUInt16LE(26) & 0x3fff;
      const height = bytes.readUInt16LE(28) & 0x3fff;
      return width > 0 && height > 0 ? { width, height } : undefined;
    }
    if (chunk === "VP8L" && bytes.length >= 25) {
      const bits = bytes.readUInt32LE(21);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >> 14) & 0x3fff) + 1;
      return width > 0 && height > 0 ? { width, height } : undefined;
    }
  }
  if (mimeType === "image/jpeg" && bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2;
    while (offset + 4 <= bytes.length) {
      if (bytes[offset] !== 0xff) break;
      while (offset < bytes.length && bytes[offset] === 0xff) offset += 1;
      if (offset >= bytes.length) break;
      const marker = bytes[offset]!;
      offset += 1;
      if (marker === 0xd9 || marker === 0xda) break;
      if (offset + 2 > bytes.length) break;
      const segLen = bytes.readUInt16BE(offset);
      if (segLen < 2 || offset + segLen > bytes.length) break;
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof && segLen >= 7) {
        const height = bytes.readUInt16BE(offset + 3);
        const width = bytes.readUInt16BE(offset + 5);
        return width > 0 && height > 0 ? { width, height } : undefined;
      }
      offset += segLen;
    }
  }
  return undefined;
}

function extForMime(mimeType: SupportedImageMime): string {
  if (mimeType === "image/png") return ".png";
  if (mimeType === "image/webp") return ".webp";
  if (mimeType === "image/gif") return ".gif";
  return ".jpg";
}

async function defaultNativeResizer(
  input: VisionImageResizerInput,
): Promise<VisionImageResizerOutput | undefined> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-img-"));
  const inFile = path.join(dir, `in${extForMime(input.mimeType)}`);
  const outFile = path.join(dir, "out.jpg");
  try {
    await writeFile(inFile, input.bytes);
    if (process.platform === "darwin") {
      for (const quality of ["85", "72", "58"]) {
        try {
          await execFileAsync(
            "sips",
            [
              "-Z",
              String(input.maxEdgePx),
              "-s",
              "format",
              "jpeg",
              "-s",
              "formatOptions",
              quality,
              inFile,
              "--out",
              outFile,
            ],
            { timeout: 10_000 },
          );
          const out = await readFile(outFile);
          if (out.length <= input.maxBytes || quality === "58") {
            return { bytes: out, mimeType: "image/jpeg" };
          }
        } catch {
          return undefined;
        }
      }
      return undefined;
    }
    try {
      const scaleFilter = `scale=min(${input.maxEdgePx}\\,iw):min(${input.maxEdgePx}\\,ih):force_original_aspect_ratio=decrease`;
      await execFileAsync(
        "ffmpeg",
        ["-y", "-v", "error", "-i", inFile, "-vf", scaleFilter, "-q:v", "4", outFile],
        { timeout: 10_000 },
      );
      const out = await readFile(outFile);
      return out.length > 0 ? { bytes: out, mimeType: "image/jpeg" } : undefined;
    } catch {
      return undefined;
    }
  } catch {
    return undefined;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Downscale an oversized vision attachment (> 2.5 MB or > 2048px longest edge) when a resizer is
 * available. Returns the original bytes untouched if already within bounds or if no resizer is
 * installed.
 */
export async function maybeDownscaleVisionImage(
  bytes: Buffer,
  mimeType: SupportedImageMime,
  options?: {
    readonly maxBytes?: number;
    readonly maxEdgePx?: number;
    readonly resizer?: VisionImageResizer;
  },
): Promise<VisionImageDownscaleResult> {
  const maxBytes = options?.maxBytes ?? VISION_IMAGE_MAX_BYTES;
  const maxEdgePx = options?.maxEdgePx ?? VISION_IMAGE_MAX_EDGE_PX;
  const dims = readImageDimensions(bytes, mimeType);
  const exceedsBytes = bytes.length > maxBytes;
  const exceedsEdge = dims !== undefined && Math.max(dims.width, dims.height) > maxEdgePx;
  if (!exceedsBytes && !exceedsEdge) {
    return {
      bytes,
      mimeType,
      downscaled: false,
      originalBytes: bytes.length,
      ...(dims !== undefined ? { originalDimensions: dims } : {}),
    };
  }
  const resizer = options?.resizer ?? defaultNativeResizer;
  try {
    const resized = await resizer({ bytes, mimeType, maxEdgePx, maxBytes });
    if (resized !== undefined && resized.bytes.length > 0 && resized.bytes.length < bytes.length) {
      return {
        bytes: resized.bytes,
        mimeType: resized.mimeType,
        downscaled: true,
        originalBytes: bytes.length,
        ...(dims !== undefined ? { originalDimensions: dims } : {}),
      };
    }
  } catch {
    // Graceful no-op on resize failure.
  }
  return {
    bytes,
    mimeType,
    downscaled: false,
    originalBytes: bytes.length,
    ...(dims !== undefined ? { originalDimensions: dims } : {}),
  };
}
