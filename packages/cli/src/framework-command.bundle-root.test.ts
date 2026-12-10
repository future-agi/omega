import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { agent } from "@omega/core";
import { describe, expect, it } from "vitest";
import { frameworkCommand } from "./framework-command.js";

describe("framework selected bundle root", () => {
  for (const command of ["check", "commands", "status"]) {
    for (const damage of ["modified", "missing"]) {
      it(`${command} detects ${damage} entries in the selected copy while the original remains intact`, async () => {
        await withCopiedBundle(async ({ copiedManifest, copiedAgent, originalAgent, agentEntry }) => {
          const originalBytes = await readFile(originalAgent, "utf8");
          if (damage === "modified") {
            const spec = JSON.parse(await readFile(copiedAgent, "utf8"));
            spec.instructions = "Changed only in the selected bundle copy.";
            await writeFile(copiedAgent, JSON.stringify(spec), "utf8");
          } else {
            await rm(copiedAgent);
          }

          const checked = await runFrameworkCommand([command, copiedManifest, "--json"]);

          expect(checked.code).toBe(1);
          expect(checked.output.result.passed).toBe(false);
          expect(checked.output.result.issues).toEqual(expect.arrayContaining([
            expect.objectContaining({
              filePath: agentEntry,
              message: expect.stringContaining(damage === "modified" ? "Fingerprint mismatch" : "Manifest file is missing")
            })
          ]));
          expect(await readFile(originalAgent, "utf8")).toBe(originalBytes);
        });
      });
    }
  }

  it("checks the original generated bundle in place", async () => {
    await withCopiedBundle(async ({ originalManifest }) => {
      const checked = await runFrameworkCommand(["check", originalManifest, "--json"]);
      expect(checked.code).toBe(0);
      expect(checked.output.result).toMatchObject({ passed: true, errors: 0 });
    });
  });

  it("checks a healthy relocated bundle after the original is removed", async () => {
    await withCopiedBundle(async ({ copiedManifest, originalDir }) => {
      await rm(originalDir, { recursive: true });
      const checked = await runFrameworkCommand(["check", copiedManifest, "--json"]);
      expect(checked.code).toBe(0);
      expect(checked.output.result).toMatchObject({ passed: true, errors: 0 });
    });
  });
});

interface CopiedBundle {
  readonly originalManifest: string;
  readonly copiedManifest: string;
  readonly originalDir: string;
  readonly originalAgent: string;
  readonly copiedAgent: string;
  readonly agentEntry: string;
}

async function withCopiedBundle(run: (bundle: CopiedBundle) => Promise<void>): Promise<void> {
  const cwd = process.cwd();
  const tmp = await mkdtemp(path.join(tmpdir(), "omega-framework-selected-root-"));
  try {
    const project = path.join(tmp, "project");
    await mkdir(project);
    process.chdir(project);
    const source = agent({
      id: "selected-root-agent",
      name: "Selected Root Agent",
      instructions: "Use this bundle's own files.",
      model: "echo",
      memory: false
    });
    await writeFile("omega.agent.json", JSON.stringify(source.spec), "utf8");
    const bundled = await runFrameworkCommand([
      "bundle", "--spec", "omega.agent.json", "--out-dir", "dist/bundle", "--json"
    ]);
    expect(bundled.code).toBe(0);
    const originalManifest = path.resolve(bundled.output.manifestPath);
    const originalDir = path.dirname(originalManifest);
    const manifest = JSON.parse(await readFile(originalManifest, "utf8"));
    const entry = manifest.files.find((file: { kind: string; path: string }) => file.kind === "agent_spec");
    expect(entry).toBeDefined();
    expect(entry.path).toMatch(/^dist\/bundle\/agents\//);
    const copiedDir = path.join(tmp, "relocated");
    await cp(originalDir, copiedDir, { recursive: true });
    await run({
      originalManifest,
      copiedManifest: path.join(copiedDir, "omega.framework.json"),
      originalDir,
      originalAgent: path.resolve(entry.path),
      copiedAgent: path.join(copiedDir, path.relative("dist/bundle", entry.path)),
      agentEntry: entry.path
    });
  } finally {
    process.chdir(cwd);
    await rm(tmp, { recursive: true, force: true });
  }
}

async function runFrameworkCommand(args: string[]): Promise<{ code: number; output: any }> {
  const chunks: string[] = [];
  const code = await frameworkCommand(args, {
    stdout: { write: (chunk: string) => { chunks.push(chunk); } }
  });
  return { code, output: JSON.parse(chunks.join("")) };
}
