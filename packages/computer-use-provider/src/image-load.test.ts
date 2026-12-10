import { existsSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const { fileURLToPath } = vi.hoisted(() => ({
  fileURLToPath: vi.fn(() => {
    throw new Error("fileURLToPath must not run while importing the image module");
  })
}));

vi.mock("node:url", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:url")>(),
  fileURLToPath
}));

afterEach(() => {
  vi.doUnmock("node:url");
  vi.resetModules();
});

describe("image module loading", () => {
  it("imports without computing the image context path", async () => {
    vi.resetModules();
    await expect(import("./image.js")).resolves.toHaveProperty("buildComputerUseImage");
    expect(fileURLToPath).not.toHaveBeenCalled();
  });

  it("computes an image context containing the Dockerfile when called", async () => {
    // doUnmock is deliberately not hoisted; this import must use the real node:url even after
    // the preceding import failed. Resetting modules prevents reuse of either import's state.
    vi.doUnmock("node:url");
    vi.resetModules();
    const { computerUseImageContext } = await import("./image.js");
    expect(existsSync(path.join(computerUseImageContext(), "Dockerfile"))).toBe(true);
  });
});
