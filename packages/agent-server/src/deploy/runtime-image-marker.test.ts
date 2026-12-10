// A runtime staged from an Omega checkout (`pnpm deploy`) carries a marker beside its CLI manifest, so the CLI in
// the image can tell `omega init` it is a runtime image (@omega/cli cli-origin.ts reads it). A template that copies
// the runtime elsewhere must copy the marker too. A package source is never marked.
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import * as runtimeSource from "./runtime-source.js";

// Read through the module namespace so this file compiles, and fails on its assertions, at RC1.
const exported = runtimeSource as unknown as Record<string, unknown>;
const RUNTIME_IMAGE_MARKER = exported["RUNTIME_IMAGE_MARKER"];
const writeRuntimeImageMarker = exported["writeRuntimeImageMarker"] as ((target: string) => void) | undefined;

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("runtime image marker", () => {
  it("names the staged CLI from its own manifest", () => {
    const target = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-runtime-marker-")));
    roots.push(target);
    writeFileSync(path.join(target, "package.json"), JSON.stringify({ name: "@omega/cli", version: "0.0.1", bin: { omega: "./bin/omega.mjs" } }));
    expect(RUNTIME_IMAGE_MARKER).toBe("omega-runtime-image.json");
    expect(typeof writeRuntimeImageMarker).toBe("function");
    writeRuntimeImageMarker!(target);
    expect(JSON.parse(readFileSync(path.join(target, "omega-runtime-image.json"), "utf8"))).toEqual({
      schemaVersion: 1,
      kind: "omega-runtime-image",
      source: "checkout",
      cli: { name: "@omega/cli", version: "0.0.1" }
    });
  });

  it("buildRuntimeImage writes it for a checkout source only, after linking the @omega packages", () => {
    const source = readFileSync(fileURLToPath(new URL("./runtime-image.ts", import.meta.url)), "utf8");
    expect(source).toMatch(/if \(source\.kind === "checkout"\) \{\s*linkOmegaPackages\(target\);\s*writeRuntimeImageMarker\(target\);\s*\}/);
  });
});
