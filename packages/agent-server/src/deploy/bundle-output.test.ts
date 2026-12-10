import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bundleProject } from "./bundle.js";
import { readTar } from "./tar.js";

let directory: string;
let root: string;
const source = "export const agent = {};\n";
beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "omega-bundle-output-"));
  root = path.join(directory, "project");
  await mkdir(root);
  await writeFile(path.join(root, "agent.ts"), source);
});
afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

describe("J23-003: bundle output exclusion", () => {
  it("keeps the previous output out of the actual tar without dropping archive inputs", async () => {
    await mkdir(path.join(root, "assets"));
    const input = Buffer.from("synthetic archive input\n");
    await writeFile(path.join(root, "assets", "agent.tgz"), input);
    const outputPath = path.join(root, "agent.tgz");
    // A variable keeps these tests type-compatible with BASE's BundleLimits too.
    const options = { outputPath, maxFiles: 20 };
    const first = bundleProject(root, options);
    await writeFile(outputPath, first.archive);
    const second = bundleProject(root, options);
    const entries = readTar(gunzipSync(second.archive));
    expect(entries.map((entry) => entry.path)).toEqual(["agent.ts", "assets/agent.tgz"]);
    expect(entries.find((entry) => entry.path === "assets/agent.tgz")?.data).toEqual(input);
    expect(second.excluded).toEqual([{ path: "agent.tgz", reason: "local-state" }]);
    expect(second.archive).toEqual(first.archive);
    expect(second.contentSha256).toBe(first.contentSha256);
  });

  it.each(["bytes", "files"] as const)("does not count the previous output against the %s limit", async (limit) => {
    const outputPath = path.join(root, "agent.tgz");
    const options = {
      outputPath,
      ...(limit === "bytes" ? { maxBytes: Buffer.byteLength(source) } : { maxFiles: 1 })
    };
    const first = bundleProject(root, options);
    await writeFile(outputPath, first.archive);
    const second = bundleProject(root, options);
    expect(second.files.map((file) => file.path)).toEqual(["agent.ts"]);
    expect(second.archive).toEqual(first.archive);
  });

  it("keeps normal archive inputs with no output option or an outside destination", async () => {
    await writeFile(path.join(root, "agent.tgz"), "synthetic archive input\n");
    const normal = bundleProject(root);
    const options = { outputPath: path.join(directory, "agent.tgz"), maxFiles: 20 };
    const outside = bundleProject(root, options);
    expect(normal.files.map((file) => file.path)).toEqual(["agent.tgz", "agent.ts"]);
    expect(outside.archive).toEqual(normal.archive);
    expect(outside.excluded).toEqual([]);
  });

  it("still refuses a symbolic link even when it is the requested output", async () => {
    const outputPath = path.join(root, "agent.tgz");
    await symlink(path.join(root, "agent.ts"), outputPath);
    const options = { outputPath, maxFiles: 20 };
    expect(() => bundleProject(root, options)).toThrow("symbolic link");
  });
});
