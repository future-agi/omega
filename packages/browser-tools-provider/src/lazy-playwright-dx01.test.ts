import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { chromiumExecutableAvailable, resolveChromiumExecutablePath } from "./index.js";

describe("DX-01: lazy Playwright loading in @omega/browser-tools-provider", () => {
  it("contains zero top-level runtime value imports from playwright", () => {
    const indexPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "index.ts");
    const source = readFileSync(indexPath, "utf8");
    const staticValueImports = source
      .split("\n")
      .filter((line) => /^\s*import\s+(?!type\b).*from\s+["']playwright["']/.test(line));
    expect(staticValueImports).toEqual([]);
    expect(source).toContain('await import("playwright")');
  });

  it("capability probes never throw even when no browser exists", () => {
    expect(() =>
      resolveChromiumExecutablePath({
        bundledPath: "/nonexistent/playwright-chromium",
        exists: () => false,
        platform: "linux",
        env: {}
      })
    ).not.toThrow();
    expect(
      resolveChromiumExecutablePath({
        bundledPath: "/nonexistent/playwright-chromium",
        exists: () => false,
        platform: "linux",
        env: {}
      })
    ).toBeUndefined();
    expect(typeof chromiumExecutableAvailable()).toBe("boolean");
  });
});
