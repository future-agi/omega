import { link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bundleProject } from "./bundle.js";
import { readTar } from "./tar.js";

let directory: string;
let root: string;
let alias: string;
const source = "export const agent = {};\n";
beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "omega-bundle-output-alias-"));
  root = path.join(directory, "project");
  alias = path.join(directory, "project-link");
  await mkdir(root);
  await writeFile(path.join(root, "agent.ts"), source);
  // The directory alias is outside the traversal; no project entry is a symlink.
  await symlink(root, alias, "dir");
});
afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

describe("J23-003-ALIAS: bundle output identity", () => {
  it.each(["output", "project"] as const)("excludes the previous archive when the %s path uses a directory alias", async (aliasedPath) => {
    await mkdir(path.join(root, "assets"));
    const input = Buffer.from("synthetic archive input\n");
    await writeFile(path.join(root, "assets", "agent.tgz"), input);
    const projectPath = aliasedPath === "project" ? alias : root;
    const outputPath = path.join(aliasedPath === "output" ? alias : root, "agent.tgz");
    const first = bundleProject(projectPath, { outputPath });
    expect(first.files.map((file) => file.path)).toEqual(["agent.ts", "assets/agent.tgz"]);
    for (let invocation = 0; invocation < 2; invocation += 1) {
      await writeFile(outputPath, first.archive);
      const next = bundleProject(projectPath, { outputPath });
      const entries = readTar(gunzipSync(next.archive));
      expect(entries.map((entry) => entry.path)).toEqual(["agent.ts", "assets/agent.tgz"]);
      expect(entries.find((entry) => entry.path === "assets/agent.tgz")?.data).toEqual(input);
      expect(next.files.map((file) => file.path)).toEqual(["agent.ts", "assets/agent.tgz"]);
      expect(next.excluded).toEqual([{ path: "agent.tgz", reason: "local-state" }]);
      expect(next.archive).toEqual(first.archive);
      expect(next.sha256).toBe(first.sha256);
      expect(next.contentSha256).toBe(first.contentSha256);
    }
  });

  it.each(["bytes", "files"] as const)("excludes an aliased output before checking the %s limit", async (limit) => {
    const outputPath = path.join(alias, "agent.tgz");
    const options = {
      outputPath,
      ...(limit === "bytes" ? { maxBytes: Buffer.byteLength(source) } : { maxFiles: 1 })
    };
    const first = bundleProject(root, options);
    await writeFile(outputPath, first.archive);
    const second = bundleProject(root, options);
    expect(readTar(gunzipSync(second.archive)).map((entry) => entry.path)).toEqual(["agent.ts"]);
    expect(second.archive).toEqual(first.archive);
  });

  it("recognizes an existing output's hard-linked identity without excluding a separate copy", async () => {
    const outputPath = path.join(directory, "agent.tgz");
    const first = bundleProject(root, { outputPath });
    await writeFile(outputPath, first.archive);
    await link(outputPath, path.join(root, "previous.tgz"));
    await writeFile(path.join(root, "copy.tgz"), first.archive);
    const second = bundleProject(root, { outputPath, leaveOutEarlierBundles: false });
    const entries = readTar(gunzipSync(second.archive));
    expect(entries.map((entry) => entry.path)).toEqual(["agent.ts", "copy.tgz"]);
    expect(entries.find((entry) => entry.path === "copy.tgz")?.data).toEqual(first.archive);
    expect(second.excluded).toEqual([{ path: "previous.tgz", reason: "local-state" }]);
  });

  it("still permits a not-yet-created output parent without changing the source bundle", () => {
    const first = bundleProject(root);
    const next = bundleProject(root, { outputPath: path.join(alias, "not-created", "agent.tgz") });
    expect(next.archive).toEqual(first.archive);
    expect(next.excluded).toEqual([]);
  });
});
