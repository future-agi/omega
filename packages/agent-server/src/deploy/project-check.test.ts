import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkDeployProject, DeployProjectError } from "./project-check.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
let root: string;
beforeEach(async () => {
  root = path.join(await mkdtemp(path.join(tmpdir(), "omega-check-")), "project");
  await cp(FIXTURE, root, { recursive: true });
});
afterEach(async () => { await rm(path.dirname(root), { recursive: true, force: true }); });

async function editManifest(edit: (manifest: Record<string, any>) => void): Promise<void> {
  const file = path.join(root, "omega.studio.json");
  const manifest = JSON.parse(await readFile(file, "utf8"));
  edit(manifest);
  await writeFile(file, JSON.stringify(manifest));
}

describe("checkDeployProject", () => {
  it("accepts the fixture project, from its directory or its manifest", () => {
    const checked = checkDeployProject(root);
    expect(checked).toMatchObject({ root, name: "serve-fixture", source: "manifest", thirdPartyDependencies: [], stages: [] });
    expect(checked.entries.map((entry) => entry.id)).toEqual(["greet", "env-probe", "wait"]);
    expect(checkDeployProject(path.join(root, "omega.studio.json")).root).toBe(root);
  });

  it("requires native entries when no foreign candidates exist", async () => {
    await rm(path.join(root, "omega.studio.json"));
    await rm(path.join(root, "entries"), { recursive: true });
    // The deploy's own refusal (the CLI's deploy-command test pins "has no omega.studio.json"), never Studio's
    // NO_ENTRIES_MESSAGE, whose `--workflow <module>` a deploy does not take.
    const refusal = (() => { try { checkDeployProject(root); } catch (error) { return error as Error; } return undefined; })();
    expect(refusal).toBeInstanceOf(DeployProjectError);
    expect(refusal!.message).toBe(`${root} has no omega.studio.json, and no omega.workflow.json or omega.agent.json from omega init, so it has ` +
      "nothing to deploy. Run `omega init` there, or list its entries in omega.studio.json (run omega dev in it to see what it serves).");
    expect(refusal!.message).not.toContain("--workflow");
    await writeFile(path.join(root, "omega.agent.json"), JSON.stringify({ id: "a", name: "A", model: "echo", instructions: "Hi." }));
    expect(checkDeployProject(root)).toMatchObject({ source: "init", entries: [{ id: "agent", kind: "agent", module: "omega.agent.json" }] });
  });

  it.each(["@future-agi/omega-core", "@futureagi/omega-core"])("accepts a release-installed init project with only %s and no lockfile", async (core) => {
    await rm(path.join(root, "omega.studio.json"));
    await writeFile(path.join(root, "omega.agent.json"), JSON.stringify({ id: "a", name: "A", model: "echo", instructions: "Hi." }));
    await writeFile(path.join(root, "package.json"), JSON.stringify({
      name: "init-project", private: true, type: "module", dependencies: { [core]: "^1.0.0" }
    }));
    expect(checkDeployProject(root)).toMatchObject({
      root, source: "init", entries: [{ id: "agent", kind: "agent", module: "omega.agent.json" }],
      thirdPartyDependencies: [core], stages: [], buildKey: false
    });
  });

  it("distinguishes a present empty manifest from a folder with no project", async () => {
    await editManifest((manifest) => { manifest.entries = []; });
    expect(() => checkDeployProject(root)).toThrow("omega.studio.json lists no entries.");
    expect(() => checkDeployProject(root)).not.toThrow("has no omega.studio.json");
  });

  it("refuses a manifest that does not parse, naming where", async () => {
    await editManifest((manifest) => { manifest.entries.push({ id: "Bad Id", kind: "workflow", module: "./x.ts", export: "workflow" }); });
    expect(() => checkDeployProject(root)).toThrow(/needs an id .*\$\.entries\[3\]\.id/);
  });

  it("reports every problem at once: an invalid entry, a missing module and a module outside the project", async () => {
    await editManifest((manifest) => {
      manifest.entries.push({ id: "no-module", kind: "workflow", export: "workflow" });
      manifest.entries.push({ id: "gone", kind: "workflow", module: "./entries/gone.ts", export: "workflow" });
      manifest.entries.push({ id: "outside", kind: "workflow", module: "../elsewhere.ts", export: "workflow" });
    });
    try {
      checkDeployProject(root);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(DeployProjectError);
      const problems = (error as DeployProjectError).problems.join("\n");
      expect(problems).toContain("./entries/gone.ts does not exist");
      expect(problems).toContain("outside the project");
      expect((error as DeployProjectError).problems).toHaveLength(3);
    }
  });

  it("refuses a manifest env file that a bundle never carries, and one that is missing", async () => {
    await writeFile(path.join(root, ".env"), "A=1\n");
    await editManifest((manifest) => { manifest.env = ".env"; });
    expect(() => checkDeployProject(root)).toThrow(/env file \.env, which a bundle never carries.*--secret NAME/s);
    await editManifest((manifest) => { manifest.env = "settings.env"; });
    expect(() => checkDeployProject(root)).toThrow("settings.env, which does not exist");
    await writeFile(path.join(root, "settings.env"), "A=1\n");
    expect(checkDeployProject(root).name).toBe("serve-fixture");
  });

  it("reports package dependencies the runtime does not provide, and refuses them without a lockfile", async () => {
    await writeFile(path.join(root, "package.json"), JSON.stringify({ type: "module", dependencies: { "@omega/core": "*", zod: "^3", "left-pad": "1" } }));
    expect(() => checkDeployProject(root)).toThrow("The project depends on left-pad, zod but has no lockfile");
    await writeFile(path.join(root, "package.json"), JSON.stringify({ type: "module", dependencies: { "@omega/core": "file:../omega/packages/core" } }));
    expect(checkDeployProject(root)).toMatchObject({ thirdPartyDependencies: [], stages: [], buildKey: false });
  });
});
