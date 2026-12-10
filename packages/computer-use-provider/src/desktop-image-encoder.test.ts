import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const dockerfile = readFileSync(new URL("../../../docker/computer-use/Dockerfile", import.meta.url), "utf8");
const instructions = dockerfile
  .split("\n")
  .filter((line) => !line.trimStart().startsWith("#"))
  .join("\n");

/**
 * The desktop image carries one encoder for the pushed-frame capture (x11grab in, MJPEG or PNG out through a
 * pipe). The distribution's ffmpeg package pulls in hundreds of megabytes of codecs, filters and graphics
 * libraries the capture never uses, so the image builds a minimal one from a pinned source tarball instead.
 */
describe("computer-use desktop image encoder", () => {
  it("does not install the distribution ffmpeg package", () => {
    expect(instructions).not.toMatch(/^\s*ffmpeg\s*\\?\s*$/m);
    expect(instructions).not.toMatch(/apt-get install[^\n]*\bffmpeg\b/);
  });

  it("builds ffmpeg from a source tarball pinned by a sha256 that the build checks", () => {
    expect(instructions).toMatch(/ARG FFMPEG_SHA256=[0-9a-f]{64}\b/);
    expect(instructions).toMatch(/sha256sum -c/);
    expect(instructions).toContain("${FFMPEG_SHA256}");
  });

  it("enables only the x11grab input, the MJPEG and PNG encoders and the pipe output", () => {
    expect(instructions).toContain("--disable-everything");
    expect(instructions).toContain("--disable-autodetect");
    expect(instructions).toMatch(/--enable-indev=xcbgrab\b/);
    expect(instructions).toMatch(/--enable-encoder=mjpeg,png\b/);
    expect(instructions).toMatch(/--enable-muxer=image2pipe\b/);
    expect(instructions).toMatch(/--enable-protocol=pipe\b/);
    expect(instructions).not.toMatch(/--enable-(gpl|nonfree|libx26[45]|libvpx)/);
  });

  it("copies only the built ffmpeg binary into the runtime image", () => {
    expect(instructions).toMatch(/COPY --from=encoder \/opt\/ffmpeg\/bin\/ffmpeg \/usr\/local\/bin\/ffmpeg/);
  });
});
