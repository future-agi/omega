// Real projects on a real Docker (run with OMEGA_LIVE_DOCKER=1; OMEGA_EVIDENCE_DIR receives what it saw).
// It builds a runtime from this workspace into its own tag, then: an `omega init` project goes through the real
// CLI (init, then deploy --local-docker) and a run of it answers, timed as J1.local; a project importing
// openai and zod from an npm lockfile builds, its entry imports both inside the container, and a redeploy
// with the same lockfile reuses the dependency image (its layers read back from Docker) while the same tree
// gives the same bundle digest; pnpm and Yarn 1 lockfiles install through corepack; a build key installs a
// system package on Node 24; a project with no lockfile or a stale one is refused before Docker builds
// anything. Every deployment is torn down, the runtimes it built are removed, and nothing labelled is left.

import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { StudioClient } from "@omega/studio-protocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bundleProject } from "./bundle.js";
import { spawnDocker } from "./docker-runner.js";
import { DEFAULT_BASE_IMAGE, DEFAULT_RUNTIME_IMAGE } from "./dockerfile.js";
import { deployLocalDocker, type LocalDeployment } from "./local-docker.js";
import { teardownLocalDocker } from "./local-docker-ops.js";
import { buildRuntimeImage } from "./runtime-image.js";
import { runtimeSource } from "./runtime-source.js";

const LIVE = process.env.OMEGA_LIVE_DOCKER === "1";
const EVIDENCE = process.env.OMEGA_EVIDENCE_DIR;
const PREFIX = "sdpkg";
const RUNTIME = "sdpkg-runtime:local";
const NODE24_RUNTIME = `${DEFAULT_RUNTIME_IMAGE}-node24`;
const docker = spawnDocker();
const exec = promisify(execFile);
const source = runtimeSource();
if (source.kind !== "checkout") throw new Error("the live packaging test runs in an Omega checkout");
const workspace = source.root;
const cli = path.join(workspace, "packages", "cli", "dist", "index.js");
let work: string;
const torn: Array<{ root: string; name: string }> = [];

async function evidence(name: string, value: unknown): Promise<void> {
  if (EVIDENCE === undefined) return;
  await mkdir(EVIDENCE, { recursive: true });
  // A Studio link with a token in its fragment is never written down (a deploy's own link carries none).
  const text = typeof value === "string" ? value : `${JSON.stringify(value, null, 2)}\n`;
  await writeFile(path.join(EVIDENCE, name), text.replace(/#t=[A-Za-z0-9_-]+/g, "#t=<redacted>"));
}

const lines = (text: string) => text.split("\n").map((line) => line.trim()).filter((line) => line !== "");
const layers = async (image: string) => JSON.parse((await docker(["image", "inspect", "--format", "{{json .RootFS.Layers}}", image])).stdout) as string[];
const history = async (image: string) => (await docker(["history", "--no-trunc", "--format", "{{.ID}}\t{{.Size}}\t{{.CreatedBy}}", image])).stdout;
const env = () => ({ ...process.env, CI: "true", COREPACK_ENABLE_DOWNLOAD_PROMPT: "0", COREPACK_HOME: path.join(work, "corepack") });

/** A project whose one workflow entry runs `probe.ts`'s tool (the tool's body is the project's own code). */
async function project(name: string, files: Record<string, string>, studio: Record<string, unknown> = {}): Promise<string> {
  const root = path.join(work, name);
  await mkdir(path.join(root, "entries"), { recursive: true });
  // The @omega link points at a checkout the image does not have, as `omega init` writes outside this repository.
  await mkdir(path.join(work, "omega-checkout", "packages", "core"), { recursive: true });
  await writeFile(path.join(work, "omega-checkout", "packages", "core", "package.json"), JSON.stringify({ name: "@omega/core", version: "0.0.1", type: "module" }));
  await writeFile(path.join(root, "omega.studio.json"), JSON.stringify({
    name, entries: [{ id: "probe", kind: "workflow", module: "./entries/probe.ts", export: "workflow" }], ...studio
  }, null, 2));
  for (const [file, text] of Object.entries(files)) await writeFile(path.join(root, file), text);
  return root;
}

const probeEntry = (imports: string, body: string) => `${imports}
import { createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, tool, toolStep } from "@omega/core";
const probe = tool({ name: "probe", description: "Report what this image gives the project's code.", inputSchema: {}, execute: async () => (${body}) });
export const workflow = defineWorkflow({ id: "probe", name: "Probe", steps: [inputStep("input"), toolStep("probe", probe), outputStep("final")] });
export const app = createOmega({ trace: new InMemoryTraceSink() });
`;

async function runProbe(deployed: LocalDeployment): Promise<Record<string, unknown>> {
  const client = new StudioClient({ baseUrl: deployed.url, token: (await readFile(deployed.tokenFile, "utf8")).trim() });
  const run = await client.run({ entry: "probe", input: {} });
  expect(run.status).toBe("succeeded");
  // A tool step's output is the tool call's result: what the tool returned is its `content`.
  const step = (run.steps as unknown as ReadonlyArray<{ nodeId: string; output?: { ok?: boolean; content?: unknown } }>).find((item) => item.nodeId === "probe");
  expect(step?.output?.ok).toBe(true);
  return step!.output!.content as Record<string, unknown>;
}

async function deploy(root: string, name: string, extra: Partial<Parameters<typeof deployLocalDocker>[0]> = {}): Promise<{ deployed: LocalDeployment; log: string[]; ms: number }> {
  if (!torn.some((item) => item.name === name)) torn.push({ root, name });
  const log: string[] = [];
  const started = performance.now();
  const deployed = await deployLocalDocker({ projectPath: root, name, prefix: PREFIX, runtimeImage: RUNTIME, docker, log: (line) => { log.push(line); }, ...extra });
  return { deployed, log, ms: Math.round(performance.now() - started) };
}

describe.skipIf(!LIVE)("real projects deploy to a real Docker", () => {
  beforeAll(async () => {
    work = await mkdtemp(path.join(tmpdir(), "omega-live-packaging-"));
    const started = performance.now();
    await buildRuntimeImage({ docker, image: RUNTIME, baseImage: DEFAULT_BASE_IMAGE, workspaceRoot: workspace, because: "requested" });
    await evidence("runtime-build.json", { image: RUNTIME, from: DEFAULT_BASE_IMAGE, workspace: "this worktree", ms: Math.round(performance.now() - started) });
  }, 900_000);

  afterAll(async () => {
    for (const item of torn) await teardownLocalDocker({ projectRoot: item.root, name: item.name, prefix: PREFIX, docker }).catch(() => undefined);
    for (const image of [RUNTIME, NODE24_RUNTIME]) await docker(["image", "rm", image]);
    const left = await docker(["image", "ls", "--all", "--filter", `label=org.omega.deploy.prefix=${PREFIX}`, "--format", "{{.ID}}"]);
    await evidence("teardown.json", { labelledImagesLeft: lines(left.stdout), runtimesRemoved: [RUNTIME, NODE24_RUNTIME] });
    await rm(work, { recursive: true, force: true });
  }, 600_000);

  it("J1.local: omega init, then omega deploy --local-docker, then a run answers", async () => {
    const root = path.join(work, "init-live");
    const t0 = performance.now();
    await exec(process.execPath, [cli, "init", root, "--name", "Init Live", "--model", "echo", "--json"], { cwd: work, env: env(), timeout: 120_000 });
    const t1 = performance.now();
    torn.push({ root, name: "init-live" });
    const deployedOut = await exec(process.execPath, [cli, "deploy", "--local-docker", "--project", root, "--prefix", PREFIX, "--runtime-image", RUNTIME, "--json"],
      { cwd: root, env: env(), timeout: 600_000, maxBuffer: 16 * 1024 * 1024 });
    const t2 = performance.now();
    const deployed = JSON.parse(deployedOut.stdout) as LocalDeployment;
    expect(deployed).toMatchObject({ name: "init-live", revision: 1, dependencies: null });
    expect(deployed.entries.map((entry) => `${entry.id}:${entry.status}`)).toEqual(["workflow:ready", "agent:ready"]);
    expect(await (await fetch(`${deployed.url}/health`)).json()).toEqual({ status: "ok", worker: "ready", deployment: { name: "init-live", revision: 1 } });
    const client = new StudioClient({ baseUrl: deployed.url, token: (await readFile(deployed.tokenFile, "utf8")).trim() });
    const run = await client.run({ entry: "workflow", input: "hello" });
    const t3 = performance.now();
    const error = (run.output as { error?: string } | null)?.error ?? null;
    // The deployed server answers: the agent node runs with the tools and skills omega.capabilities.json declares
    // (Studio registers them for a JSON entry, as `omega run` does), so the agent contract passes and the echo
    // model answers. The scaffold then asks for a human approval before any external action; approving it ends
    // the run. A contract refusal, a module that does not resolve in the image or a silent server fails here.
    expect(error).toBeNull();
    expect(["succeeded", "waiting"]).toContain(run.status);
    type Step = { nodeId: string; kind: string; status: string; output?: unknown };
    const agentStep = (run.steps as unknown as Step[]).find((step) => step.kind === "agent");
    expect(agentStep).toMatchObject({ status: "succeeded" });
    expect(JSON.stringify(agentStep!.output)).toContain("hello");
    let finished = run;
    const approvals: Array<{ nodeId: string }> = [];
    while (finished.status === "waiting" && approvals.length < 5) {
      const pending = finished.approvals?.[0];
      expect(pending).toBeDefined();
      approvals.push({ nodeId: pending!.nodeId });
      finished = await client.resume(finished.id, { checkpointId: finished.checkpoints.at(-1)!.id, approval: { nodeId: pending!.nodeId, approved: true } });
    }
    expect(finished.status).toBe("succeeded");
    const t4 = performance.now();
    const receipt = {
      journey: "J1", step: "J1.local", commands: ["omega init <dir> --model echo", "omega deploy --local-docker"], clicks: 0,
      ms: Math.round(t3 - t0), parts: { init: Math.round(t1 - t0), deploy: Math.round(t2 - t1), firstRun: Math.round(t3 - t2), approvals: Math.round(t4 - t3) },
      browser: null, tenant: null, runStatus: run.status, runError: error, agentStep: { nodeId: agentStep!.nodeId, status: agentStep!.status },
      approved: approvals, finalStatus: finished.status, finalOutput: finished.output,
      host: "Mac, Colima default", note: "warm runtime (built in beforeAll), no dependencies: an omega init project installs none; the scaffold's tools are declared stubs (status stubbed)"
    };
    await evidence("J1.local-receipt.json", receipt);
    await evidence("init-deploy.json", { deployed, run: { id: run.id, status: run.status, error, steps: run.steps }, finished: { status: finished.status, steps: finished.steps } });
  }, 900_000);

  it("a project importing openai and zod builds; its entry imports both inside the container; an unchanged lockfile reuses the dependency image", async () => {
    const pkg = { name: "deps-live", private: true, type: "module", dependencies: { "@omega/core": "file:../omega-checkout/packages/core", openai: "4.104.0", zod: "3.25.76" }, devDependencies: { typescript: "5.9.3" } };
    const root = await project("deps-live", {
      "package.json": JSON.stringify(pkg, null, 2),
      "entries/probe.ts": probeEntry('import { createRequire } from "node:module";\nimport OpenAI from "openai";\nimport { z } from "zod";',
        `{ openai: typeof new OpenAI({ apiKey: "unused", baseURL: "http://127.0.0.1:9/v1" }).chat.completions.create, openaiFrom: createRequire(import.meta.url).resolve("openai"), zod: z.object({ name: z.string() }).parse({ name: "parsed" }).name, zodFrom: createRequire(import.meta.url).resolve("zod") }`)
    });
    await exec("npm", ["install", "--package-lock-only", "--no-audit", "--no-fund"], { cwd: root, env: env(), timeout: 300_000 });
    const sameTree = [bundleProject(root).sha256, bundleProject(root).sha256];
    expect(sameTree[0]).toBe(sameTree[1]);

    const first = await deploy(root, "deps-live");
    expect(first.deployed.dependencies).toMatchObject({ reused: false });
    expect(first.deployed.dependencies!.summaries[0]).toMatch(/^npm: 2 production dependencies from package-lock\.json/);
    expect(first.deployed.dependencies!.installSeconds).toBeGreaterThan(0);
    const probe = await runProbe(first.deployed);
    // Read now: a later redeploy removes revision 1's image.
    const historyR1 = await history(first.deployed.image);
    expect(historyR1.trim()).not.toBe("");
    expect(probe).toMatchObject({ openai: "function", openaiFrom: expect.stringMatching(/^\/srv\/omega\/app\/node_modules\/openai\//), zod: "parsed", zodFrom: expect.stringMatching(/^\/srv\/omega\/app\/node_modules\/zod\//) });
    const installed = lines((await docker(["exec", first.deployed.container, "ls", "-A", "/srv/omega/app/node_modules"])).stdout);
    expect(installed).toContain("openai");
    expect(installed).toContain("zod");
    expect(installed).not.toContain("typescript");
    expect(installed).not.toContain("@omega");
    const sbom = JSON.parse(await readFile(first.deployed.sbom.file, "utf8")) as { project: Array<{ name: string; version: string }>; runtime: Array<{ name: string }> };
    expect(sbom.project).toEqual(expect.arrayContaining([expect.objectContaining({ name: "openai", version: "4.104.0" }), expect.objectContaining({ name: "zod", version: "3.25.76" })]));
    expect(sbom.project.map((item) => item.name)).not.toContain("typescript");
    expect(sbom.runtime.map((item) => item.name)).toContain("@omega/agent-server");
    expect(lines((await docker(["exec", first.deployed.container, "cat", "/srv/omega/sbom/sbom.json"])).stdout).join("")).toBe((await readFile(first.deployed.sbom.file, "utf8")).trim());

    // A source change, the same lockfile: the dependency image is reused and nothing is installed.
    await writeFile(path.join(root, "entries", "note.ts"), "export const note = 'source only';\n");
    const second = await deploy(root, "deps-live");
    expect(second.deployed.dependencies).toMatchObject({ image: first.deployed.dependencies!.image, key: first.deployed.dependencies!.key, reused: true, installSeconds: null });
    expect(second.log).toContain(`Reusing the dependency image ${first.deployed.dependencies!.image} (nothing changed since it was built)`);
    const depsLayers = await layers(first.deployed.dependencies!.image);
    const r1 = await layers(first.deployed.image);
    const r2 = await layers(second.deployed.image);
    expect(r1.slice(0, depsLayers.length)).toEqual(depsLayers);
    expect(r2.slice(0, depsLayers.length)).toEqual(depsLayers);
    expect(await runProbe(second.deployed)).toMatchObject({ openai: "function", zod: "parsed" });
    const historyR2 = await history(second.deployed.image);
    expect(historyR2.trim()).not.toBe("");

    // The same tree again: the same bundle digest, the same dependency image.
    const third = await deploy(root, "deps-live");
    expect(third.deployed.bundle.sha256).toBe(second.deployed.bundle.sha256);
    expect(third.deployed.dependencies).toMatchObject({ reused: true, key: first.deployed.dependencies!.key });
    await evidence("deps-live.json", {
      deploys: [first, second, third].map((item, index) => ({
        revision: index + 1, ms: item.ms, bundleSha256: item.deployed.bundle.sha256, dependencies: item.deployed.dependencies, sbom: item.deployed.sbom
      })),
      probe, installedInImage: installed, dependencyImageLayers: depsLayers, r1Layers: r1, r2Layers: r2,
      sameTreeBundleDigests: sameTree, log: { first: first.log, second: second.log }
    });
    await evidence("deps-live-docker-history.txt", [
      `# docker history ${first.deployed.dependencies!.image}`, await history(first.deployed.dependencies!.image),
      `# docker history ${first.deployed.image} (read right after revision 1 deployed)`, historyR1,
      `# docker history ${second.deployed.image} (read right after revision 2 deployed)`, historyR2
    ].join("\n"));
  }, 1_800_000);

  it("pnpm and Yarn 1 lockfiles install through corepack in the stage", async () => {
    const results: Record<string, unknown> = {};
    for (const [manager, write] of [
      ["pnpm", ["corepack", ["pnpm@9.15.9", "install", "--lockfile-only"]]],
      ["yarn", ["corepack", ["yarn@1.22.22", "install", "--ignore-scripts", "--cache-folder", "yarn-cache"]]]
    ] as const) {
      const pkg = { name: `${manager}-live`, private: true, type: "module", dependencies: { "@omega/core": "file:../omega-checkout/packages/core", zod: "3.25.76" } };
      const root = await project(`${manager}-live`, {
        "package.json": JSON.stringify(pkg, null, 2),
        "entries/probe.ts": probeEntry('import { createRequire } from "node:module";\nimport { z } from "zod";',
          `{ zod: z.string().parse("${manager}"), zodFrom: createRequire(import.meta.url).resolve("zod") }`)
      });
      await exec(write[0], [...write[1]], { cwd: root, env: env(), timeout: 300_000 });
      await rm(path.join(root, "yarn-cache"), { recursive: true, force: true });
      const { deployed, ms } = await deploy(root, `${manager}-live`);
      expect(deployed.dependencies!.summaries[0]).toMatch(new RegExp(`^${manager} ${manager === "pnpm" ? "9\\.15\\.9" : "1\\.22\\.22"}: 1 production dependency`));
      expect(await runProbe(deployed)).toMatchObject({ zod: manager, zodFrom: expect.stringMatching(/^\/srv\/omega\/app\/node_modules\/(zod|\.pnpm)\//) });
      results[manager] = { ms, dependencies: deployed.dependencies, sbom: deployed.sbom, bundleExcluded: deployed.bundle.excluded };
    }
    await evidence("pnpm-yarn-live.json", results);
  }, 1_800_000);

  it("a build key installs a system package and runs Node 24", async () => {
    const root = await project("build-live", {
      "entries/probe.ts": probeEntry('import { execFileSync } from "node:child_process";\nimport { readFileSync } from "node:fs";',
        '{ node: process.versions.node, jq: execFileSync("jq", ["--version"], { encoding: "utf8" }).trim(), marker: readFileSync("/srv/omega/build-marker.txt", "utf8").trim() }')
    }, { build: { node: 24, systemPackages: ["jq"], dockerfileLines: ["RUN jq --version > /srv/omega/build-marker.txt"] } });
    const { deployed, log, ms } = await deploy(root, "build-live", { runtimeImage: DEFAULT_RUNTIME_IMAGE });
    expect(deployed.runtimeImage).toBe(NODE24_RUNTIME);
    expect(deployed.runtimeBuilt).toBe(true);
    expect(deployed.dependencies!.summaries).toEqual(["system: 1 system package(s) (jq) and 1 extra Dockerfile line(s)"]);
    const probe = await runProbe(deployed);
    expect(String(probe.node)).toMatch(/^24\./);
    expect(probe.jq).toMatch(/^jq-1\./);
    expect(probe.marker).toBe(probe.jq);
    await evidence("build-key-live.json", { ms, probe, dependencies: deployed.dependencies, runtimeImage: deployed.runtimeImage, log });
  }, 1_800_000);

  it("refuses a project with no lockfile, and one whose lockfile disagrees, before Docker builds anything", async () => {
    const root = await project("refused-live", {
      "package.json": JSON.stringify({ name: "refused-live", type: "module", dependencies: { zod: "3.25.76" } }),
      "entries/probe.ts": probeEntry("", "{}")
    });
    const refusedImages = async () => lines((await docker(["image", "ls", "--all", "--filter", "reference=sdpkg-refused-live*", "--quiet"])).stdout)
      .concat(lines((await docker(["image", "ls", "--all", "--filter", "label=org.omega.deploy.name=refused-live", "--quiet"])).stdout));
    const noLockfile = await deploy(root, "refused-live").then(() => "deployed", (error: Error) => error.message);
    expect(noLockfile).toContain("Run `npm install` to write package-lock.json, then deploy again.");
    await exec("npm", ["install", "--package-lock-only", "--no-audit", "--no-fund"], { cwd: root, env: env(), timeout: 300_000 });
    await writeFile(path.join(root, "package.json"), JSON.stringify({ name: "refused-live", type: "module", dependencies: { zod: "3.24.0" } }));
    const stale = await deploy(root, "refused-live").then(() => "deployed", (error: Error) => error.message);
    expect(stale).toBe("package-lock.json does not match package.json (zod is 3.24.0 in package.json dependencies and 3.25.76 in the lockfile). " +
      "Run `npm install` to update the lockfile, then deploy again.");
    expect(await refusedImages()).toEqual([]);
    await evidence("refusals-live.json", { noLockfile, staleLockfile: stale, imagesOfTheRefusedDeployment: await refusedImages() });
  }, 600_000);
});
