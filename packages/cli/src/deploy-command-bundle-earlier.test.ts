import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { gzipDeterministic, readTar } from "@omega/agent-server";
import { deployCommand } from "./deploy-command.js";

// flow6 walk (11-10): `omega deploy bundle --out out/b1.tgz`, then `--out out/b2.tgz`, put out/b1.tgz inside b2.tgz,
// so every bundle grew by the ones before it, through a symlinked out folder too; and an --out folder that did not
// exist failed with a bare "ENOENT: no such file or directory, open ...". Paths here are synthetic temp folders.

let directory: string;
let project: string;
beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "omega-bundle-earlier-cli-"));
  project = path.join(directory, "project");
  await mkdir(project, { recursive: true });
  await writeFile(path.join(project, "omega.studio.json"), JSON.stringify({
    name: "bundle-earlier-fixture",
    entries: [{ id: "agent", kind: "agent", module: "./agent.ts", export: "agent" }]
  }));
  await writeFile(path.join(project, "agent.ts"), "export const agent = {};\n");
});
afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

interface Run {
  readonly code: number;
  readonly out: readonly string[];
  readonly err: readonly string[];
}

async function run(output: string, json = false): Promise<Run> {
  const out: string[] = [], err: string[] = [];
  const code = await deployCommand(["bundle", "--project", project, "--out", output, ...(json ? ["--json"] : [])], {
    print: (line) => { out.push(line); }, printError: (line) => { err.push(line); }, env: {}
  });
  return { code, out, err };
}

interface BundleResult {
  readonly files: readonly string[];
  readonly excluded: readonly { readonly path: string; readonly reason: string }[];
}

async function bundleJson(output: string): Promise<{ result: BundleResult; bytes: Buffer }> {
  const { code, out, err } = await run(output, true);
  expect(err).toEqual([]);
  expect(code).toBe(0);
  return { result: JSON.parse(out.join("\n")) as BundleResult, bytes: await readFile(output) };
}

const sourceFiles = ["agent.ts", "omega.studio.json"];

describe("flow6: omega deploy bundle never nests an earlier bundle", () => {
  it("b2 written next to b1 leaves b1 out, names it, and is the same bytes as b1", async () => {
    await mkdir(path.join(project, "out"));
    const b1 = path.join(project, "out", "b1.tgz");
    const b2 = path.join(project, "out", "b2.tgz");
    const first = await run(b1);
    expect(first.code).toBe(0);
    const second = await run(b2);
    expect(second.err).toEqual([]);
    expect(second.code).toBe(0);
    expect(second.out.join("\n")).toContain("out/b1.tgz (earlier bundle; to send it: --allow-secret-file out/b1.tgz)");
    const one = await readFile(b1);
    const two = await readFile(b2);
    expect(readTar(gunzipSync(two)).map((entry) => entry.path)).toEqual(sourceFiles);
    expect(two.length).toBe(one.length);
    expect(two).toEqual(one);
    // A third run rewrites b2 and still leaves both out, b2 as the output and b1 as an earlier bundle.
    const third = await bundleJson(b2);
    expect(third.result.files).toEqual(sourceFiles);
    expect(third.result.excluded).toEqual([
      { path: "out/b1.tgz", reason: "earlier-bundle" },
      { path: "out/b2.tgz", reason: "local-state" }
    ]);
    expect(third.bytes).toEqual(one);
  });

  it("leaves earlier bundles out when --out goes through a symlinked folder outside the project", async () => {
    await mkdir(path.join(project, "out"));
    const outlink = path.join(directory, "outlink");
    await symlink(path.join(project, "out"), outlink, "dir");
    const first = await bundleJson(path.join(outlink, "l1.tgz"));
    expect(first.result.files).toEqual(sourceFiles);
    const second = await bundleJson(path.join(outlink, "l2.tgz"));
    expect(second.result.files).toEqual(sourceFiles);
    expect(second.result.excluded).toEqual([{ path: "out/l1.tgz", reason: "earlier-bundle" }]);
    expect(second.bytes).toEqual(first.bytes);
    const again = await bundleJson(path.join(outlink, "l2.tgz"));
    expect(again.result.files).toEqual(sourceFiles);
    expect(again.result.excluded).toEqual([
      { path: "out/l1.tgz", reason: "earlier-bundle" },
      { path: "out/l2.tgz", reason: "local-state" }
    ]);
    expect(again.bytes).toEqual(first.bytes);
  });

  it("leaves out a copy of an earlier bundle elsewhere in the project", async () => {
    const outside = path.join(directory, "agent.tgz");
    const first = await bundleJson(outside);
    await mkdir(path.join(project, "releases"));
    await writeFile(path.join(project, "releases", "v1.tgz"), first.bytes);
    const second = await bundleJson(outside);
    expect(second.result.files).toEqual(sourceFiles);
    expect(second.result.excluded).toEqual([{ path: "releases/v1.tgz", reason: "earlier-bundle" }]);
    expect(second.bytes).toEqual(first.bytes);
  });

  it("sends an earlier bundle that --allow-secret-file names", async () => {
    const outside = path.join(directory, "agent.tgz");
    const first = await bundleJson(outside);
    await writeFile(path.join(project, "v1.tgz"), first.bytes);
    const out: string[] = [];
    const args = ["bundle", "--project", project, "--out", outside, "--json", "--allow-secret-file", "./v1.tgz"];
    expect(await deployCommand(args, { print: (line) => { out.push(line); }, printError: () => undefined, env: {} })).toBe(0);
    const sent = JSON.parse(out.join("\n")) as BundleResult;
    expect(sent.files).toEqual([...sourceFiles, "v1.tgz"]);
    expect(sent.excluded).toEqual([]);
  });

  it("keeps a user's own archives, even gzip files and ones with a bundle's name", async () => {
    await mkdir(path.join(project, "assets"));
    const plain = Buffer.from("synthetic archive input\n");
    const userGzip = gzipSync(Buffer.from("a user's own data, not a bundle\n".repeat(20)));
    const fixedHeader = gzipDeterministic(Buffer.from("not a tar archive\n".repeat(40)));
    await writeFile(path.join(project, "assets", "b1.tgz"), plain);
    await writeFile(path.join(project, "assets", "data.tgz"), userGzip);
    await writeFile(path.join(project, "assets", "fixed.tgz"), fixedHeader);
    const output = path.join(directory, "agent.tgz");
    const first = await bundleJson(output);
    const kept = ["agent.ts", "assets/b1.tgz", "assets/data.tgz", "assets/fixed.tgz", "omega.studio.json"];
    expect(first.result.files).toEqual(kept);
    expect(first.result.excluded).toEqual([]);
    const entries = readTar(gunzipSync(first.bytes));
    expect(entries.find((entry) => entry.path === "assets/data.tgz")?.data).toEqual(userGzip);
    expect(entries.find((entry) => entry.path === "assets/fixed.tgz")?.data).toEqual(fixedHeader);
  });
});

describe("flow6: omega deploy bundle --out folder", () => {
  it("creates a missing --out folder, as mkdir -p does", async () => {
    const output = path.join(project, "out", "nested", "b1.tgz");
    const result = await run(output);
    expect(result.err).toEqual([]);
    expect(result.code).toBe(0);
    expect((await stat(output)).isFile()).toBe(true);
    expect(result.out[0]).toBe(`Wrote ${output}: project bundle-earlier-fixture, 2 files, ${(await readFile(output)).length} bytes`);
  });

  it("names --out and the folder in plain words when the folder cannot be made", async () => {
    await writeFile(path.join(directory, "blocker"), "a file where a folder would go\n");
    const folder = path.join(directory, "blocker", "sub");
    const output = path.join(folder, "b1.tgz");
    const result = await run(output);
    expect(result.code).toBe(1);
    expect(result.out).toEqual([]);
    const message = result.err.join("\n");
    expect(message).toContain(`--out ${output}`);
    expect(message).toContain(folder);
    // No raw errno text: checked with the (random) temp paths taken out.
    expect(message.split(output).join("").split(folder).join("")).not.toMatch(/\bE[A-Z]{3,}\b|no such file or directory|not a directory/);
  });
});
