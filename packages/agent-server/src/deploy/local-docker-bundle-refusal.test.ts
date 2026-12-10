// A project a bundle refuses (here: one with a symbolic link) is refused by `omega deploy --local-docker` with the words
// `omega deploy build` and `omega deploy dockerfile` print (the bundle's own), before any Docker call and before anything is
// written: no lifecycle lock or record directory under .omega/, on a first deploy and on a redeploy alike.

import { existsSync, readdirSync } from "node:fs";
import { cp, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BundleError, bundleProject } from "./bundle.js";
import type { DockerResult, DockerRunner } from "./docker-runner.js";
import { buildLocalDockerImage, localDockerImageContext } from "./image-build.js";
import { deployLocalDocker } from "./local-docker.js";
import { DEFAULT_RESOURCE_PREFIX } from "./local-record.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const OK: DockerResult = { code: 0, stdout: "", stderr: "" };
const NAME = "serve-fixture";

let root: string;
let project: string;
let calls: string[][];
const docker: DockerRunner = async (args) => { calls.push([...args]); return OK; };

/** Every path under `dir`, relative to it, sorted; empty when it does not exist. */
function tree(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, encoding: "utf8" }).sort();
}

/** The message the bundle refuses this project with: the one `omega deploy` prints. */
function bundleRefusal(): string {
  try { bundleProject(project); } catch (error) { if (error instanceof BundleError) return error.message; throw error; }
  throw new Error("the bundle did not refuse the project");
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-local-bundle-refusal-")));
  project = path.join(root, "project");
  await cp(FIXTURE, project, { recursive: true });
  await symlink(path.join(project, "omega.studio.json"), path.join(project, "linked.json"));
  calls = [];
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("a project with a symbolic link", () => {
  it("is refused by a first local deploy with the bundle's words, before any Docker call, writing nothing", async () => {
    const message = bundleRefusal();
    expect(message).toBe("The project has a symbolic link, which a bundle does not follow: linked.json. Copy the file in instead.");
    await expect(deployLocalDocker({ projectPath: project, docker })).rejects.toHaveProperty("message", message);
    expect(calls).toEqual([]);
    expect(existsSync(path.join(project, ".omega"))).toBe(false);
  });

  it("is refused by a redeploy over a local deployment's record the same way, before any Docker call, writing nothing", async () => {
    const directory = path.join(project, ".omega", "deploy", "local", NAME);
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, "deployment.json"), `${JSON.stringify({
      schema: "omega-local-deployment/1", name: NAME, prefix: DEFAULT_RESOURCE_PREFIX, port: 4242, volume: `${DEFAULT_RESOURCE_PREFIX}-${NAME}-data`,
      studio: true, current: null, revisions: []
    }, null, 2)}\n`);
    const before = tree(path.join(project, ".omega"));
    await expect(deployLocalDocker({ projectPath: project, docker })).rejects.toHaveProperty("message", bundleRefusal());
    expect(calls).toEqual([]);
    expect(tree(path.join(project, ".omega"))).toEqual(before);
  });

  it("is refused with the same words by omega deploy build and omega deploy dockerfile, before any Docker call", async () => {
    const message = bundleRefusal();
    await expect(buildLocalDockerImage({ projectPath: project, tag: "registry.example.com/team/agent:1.0", docker })).rejects.toHaveProperty("message", message);
    expect(() => localDockerImageContext({ projectPath: project })).toThrow(new BundleError(message));
    expect(calls).toEqual([]);
    expect(existsSync(path.join(project, ".omega"))).toBe(false);
  });
});
