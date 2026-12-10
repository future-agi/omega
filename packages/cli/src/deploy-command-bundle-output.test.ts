import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { deployCommand } from "./deploy-command.js";

let directory: string;
let project: string;
beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "omega-bundle-output-cli-"));
  project = path.join(directory, "project");
  await mkdir(path.join(project, "assets"), { recursive: true });
  await writeFile(path.join(project, "omega.studio.json"), JSON.stringify({
    name: "bundle-output-fixture",
    entries: [{ id: "agent", kind: "agent", module: "./agent.ts", export: "agent" }]
  }));
  await writeFile(path.join(project, "agent.ts"), "export const agent = {};\n");
  // An unrelated archive input, even with the output's basename, must remain bundled.
  await writeFile(path.join(project, "assets", "agent.tgz"), "synthetic archive input\n");
});
afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

interface BundleResult {
  readonly out: string;
  readonly sha256: string;
  readonly contentSha256: string;
  readonly files: readonly string[];
  readonly excluded: readonly { readonly path: string; readonly reason: string }[];
}

async function bundle(projectPath: string, output: string): Promise<{ result: BundleResult; bytes: Buffer }> {
  const out: string[] = [], err: string[] = [];
  const code = await deployCommand(["bundle", "--project", projectPath, "--out", output, "--json"], {
    print: (line) => { out.push(line); }, printError: (line) => { err.push(line); }, env: {}
  });
  expect(err).toEqual([]);
  expect(code).toBe(0);
  const result = JSON.parse(out.join("\n")) as BundleResult;
  const bytes = await readFile(result.out);
  expect(createHash("sha256").update(bytes).digest("hex")).toBe(result.sha256);
  return { result, bytes };
}

const sourceFiles = ["agent.ts", "assets/agent.tgz", "omega.studio.json"];

describe("J23-003: repeated omega deploy bundle", () => {
  it.each(["agent.tgz", "out/agent.tgz", "dist/agent.tgz", "dist/bundle"])("does not embed its previous %s output", async (relativeOutput) => {
    const output = path.join(project, relativeOutput);
    await mkdir(path.dirname(output), { recursive: true });
    // Relative CLI arguments still resolve from cwd, not from --project. No global chdir is needed.
    const outputArgument = path.relative(process.cwd(), output);
    const projectArgument = path.relative(process.cwd(), project);
    const first = await bundle(projectArgument, outputArgument);
    expect(first.result.files).toEqual(sourceFiles);
    const expectedExclusionPath = relativeOutput.startsWith("dist/") ? "dist/" : relativeOutput;
    for (let invocation = 0; invocation < 2; invocation += 1) {
      const next = await bundle(projectArgument, outputArgument);
      expect(next.result.files).toEqual(sourceFiles);
      expect(next.result.excluded).toContainEqual({ path: expectedExclusionPath, reason: "local-state" });
      expect(next.result.sha256).toBe(first.result.sha256);
      expect(next.result.contentSha256).toBe(first.result.contentSha256);
      expect(next.bytes).toEqual(first.bytes);
    }
  });

  it("excludes an in-project output when --project names the manifest", async () => {
    const manifest = path.join(project, "omega.studio.json");
    const output = path.join(project, "agent.tgz");
    const first = await bundle(manifest, output);
    const second = await bundle(manifest, output);
    expect(second.result.files).toEqual(sourceFiles);
    expect(second.bytes).toEqual(first.bytes);
  });

  it("keeps an ordinary project archive when --out is outside the project", async () => {
    await writeFile(path.join(project, "agent.tgz"), "another synthetic archive input\n");
    const output = path.join(directory, "agent.tgz");
    const first = await bundle(project, output);
    const second = await bundle(project, output);
    expect(second.result.files).toEqual(["agent.tgz", ...sourceFiles]);
    expect(second.result.excluded).toEqual([]);
    expect(second.bytes).toEqual(first.bytes);
  });
});
