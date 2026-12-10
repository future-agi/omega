// The local deployer with dependencies, against a scripted docker (no Docker needed): a project with npm
// dependencies gets a dependency image built FROM the runtime and its revision FROM that; a redeploy with the
// same lockfile reuses it and installs nothing; a project the stages cannot build is refused before docker
// is called at all; an `omega init` project deploys FROM the runtime; and a runtime that cannot serve the
// project's build key or Node major is refused with the fix, or rebuilt when it is the deployer's own tag.

import { createHash } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DockerResult, DockerRunner } from "./docker-runner.js";
import { DEFAULT_RUNTIME_IMAGE, RUNTIME_CONTRACT_LABEL, RUNTIME_IMAGE_LABEL } from "./dockerfile.js";
import { deployLocalDocker } from "./local-docker.js";
import { readLocalRecord } from "./local-record.js";
import { DEPENDENCY_KEY_LABEL } from "./stages/generator.js";

const SERVE_FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const DEPS = fileURLToPath(new URL("./deps/fixtures/", import.meta.url));
const OK: DockerResult = { code: 0, stdout: "", stderr: "" };
const SBOM = { format: "omega-sbom/1", node: "22.23.3", runtime: [{ name: "@omega/cli", version: "0.0.1", license: null }], project: [{ name: "zod", version: "3.25.76", license: "MIT" }] };

interface Image { readonly labels: Record<string, string>; readonly env?: readonly string[] }
interface Build { readonly tag: string; readonly dockerfile: string; readonly files: Record<string, string> }

/** A docker that keeps the images it builds: their labels come from the Dockerfile's LABEL lines. */
function fakeDocker(images: Map<string, Image>, builds: Build[], calls: string[][]): DockerRunner {
  const containers = new Map<string, Record<string, string>>();
  return async (args) => {
    calls.push([...args]);
    if (args[0] === "build") {
      const context = args.at(-1)!;
      const tag = args[args.indexOf("--tag") + 1]!;
      const dockerfile = readFileSync(path.join(context, "Dockerfile"), "utf8");
      const files: Record<string, string> = {};
      for (const name of ["stages/node/package.json", "stages/node/package-lock.json"]) {
        try { files[name] = readFileSync(path.join(context, name), "utf8"); } catch { /* not in this context */ }
      }
      builds.push({ tag, dockerfile, files });
      const labels: Record<string, string> = {};
      for (const match of dockerfile.matchAll(/([a-z0-9.-]+)="([^"]*)"/g)) labels[match[1]!] = match[2]!;
      images.set(tag, { labels });
      return OK;
    }
    if (args[0] === "image" && args[1] === "inspect") {
      const ref = args.at(-1)!;
      const image = images.get(ref);
      if (image === undefined) return { code: 1, stdout: "[]\n", stderr: `Error response from daemon: No such image: ${ref}\n` };
      const at = args.indexOf("--format");
      if (at > 0) return { ...OK, stdout: `${image.labels[DEPENDENCY_KEY_LABEL] ?? ""}\n` };
      return { ...OK, stdout: JSON.stringify([{ Id: `sha256:${ref}`, Config: { Labels: image.labels, Env: image.env ?? [] } }]) };
    }
    if (args[0] === "image" && args[1] === "ls" && !args.includes("--filter")) {
      return { ...OK, stdout: [...images.keys()].filter((tag) => tag.startsWith(`${args[2]}:`)).join("\n") };
    }
    if (args[0] === "container" && args[1] === "inspect" && args[2] === "--format" && args[3]?.startsWith('{"id"')) {
      // A container this docker started answers with the labels the deployer gave it (--label), so a redeploy's
      // live-container check (refuseForeignLiveContainer) reads this deployment's own managed/prefix/name/owner/revision back.
      const labels = containers.get(args.at(-1)!);
      if (labels !== undefined) return { ...OK, stdout: JSON.stringify({ id: createHash("sha256").update(args.at(-1)!).digest("hex"), labels }) };
    }
    if (args[0] === "container" && args[1] === "inspect") return { ...OK, stdout: "true 0\n" };
    if (args[0] === "run" && args.includes("--rm")) return { ...OK, stdout: `${JSON.stringify(SBOM)}\n` };
    if (args[0] === "run" && args.includes("--name")) {
      const labels: Record<string, string> = {};
      args.forEach((arg, at) => { if (arg === "--label") { const [key, ...value] = args[at + 1]!.split("="); labels[key!] = value.join("="); } });
      containers.set(args[args.indexOf("--name") + 1]!, labels);
    }
    return OK;
  };
}

const runtime = (contract: string, env: string[] = ["NODE_VERSION=22.23.3"]): Image => ({ labels: { [RUNTIME_IMAGE_LABEL]: "serve", [RUNTIME_CONTRACT_LABEL]: contract }, env });

let root: string;
let server: Server;
let port: number;
let revision = 1;

beforeEach(async () => {
  root = path.join(await mkdtemp(path.join(tmpdir(), "omega-local-deps-")), "project");
  await cp(SERVE_FIXTURE, root, { recursive: true });
  revision = 1;
  server = createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(req.url === "/health" ? JSON.stringify({ status: "ok", worker: "ready", deployment: { name: "fixture", revision } }) : JSON.stringify({ entries: [] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});

afterEach(async () => {
  await new Promise((resolve) => server.close(resolve));
  await rm(path.dirname(root), { recursive: true, force: true });
});

async function withNpmDependencies(): Promise<void> {
  await cp(path.join(DEPS, "package.fixture.json"), path.join(root, "package.json"));
  await cp(path.join(DEPS, "npm-lock.fixture.json"), path.join(root, "package-lock.json"));
}

describe("deployLocalDocker with dependencies", () => {
  it("builds the dependency image FROM the runtime once, and the revisions FROM it; a redeploy with the same lockfile reuses it", async () => {
    await withNpmDependencies();
    const images = new Map<string, Image>([[DEFAULT_RUNTIME_IMAGE, runtime("4")]]);
    const builds: Build[] = [];
    const calls: string[][] = [];
    const docker = fakeDocker(images, builds, calls);
    const lines: string[] = [];
    const first = await deployLocalDocker({ projectPath: root, name: "fixture", prefix: "sdunit", port, docker, log: (line) => { lines.push(line); } });
    const depsTag = first.dependencies!.image;
    expect(depsTag).toMatch(/^sdunit-fixture:deps-[0-9a-f]{16}$/);
    expect(first.dependencies).toMatchObject({ reused: false, summaries: [expect.stringMatching(/^npm: 1 production dependency from package-lock\.json/)] });
    expect(first.dependencies!.installSeconds).toBeGreaterThanOrEqual(0);
    expect(builds.map((build) => build.tag)).toEqual([depsTag, "sdunit-fixture:r1"]);
    expect(builds[0]!.dockerfile.split("\n").find((line) => line.startsWith("FROM"))).toBe(`FROM ${DEFAULT_RUNTIME_IMAGE} AS base`);
    expect(builds[0]!.dockerfile).toContain("org.omega.deploy.prefix=\"sdunit\"");
    // What the stage gets: package.json and the lockfile with the runtime packages pruned, never the source.
    expect(JSON.parse(builds[0]!.files["stages/node/package.json"]!).dependencies).toEqual({ zod: "^3.23.8" });
    expect(builds[0]!.files["stages/node/package-lock.json"]).not.toContain("@omega/");
    expect(builds[1]!.dockerfile.split("\n").find((line) => line.startsWith("FROM"))).toBe(`FROM ${depsTag}`);
    expect(first.sbom).toMatchObject({ runtimePackages: 1, projectPackages: 1 });
    expect(JSON.parse(await readFile(first.sbom.file, "utf8"))).toEqual(SBOM);
    expect(lines).toContain(`Building the dependency image ${depsTag}`);

    revision = 2;
    await writeFile(path.join(root, "entries", "extra.ts"), "export const note = 'a source change, not a dependency change';\n");
    const second = await deployLocalDocker({ projectPath: root, name: "fixture", prefix: "sdunit", port, docker, log: (line) => { lines.push(line); } });
    expect(second.dependencies).toMatchObject({ image: depsTag, key: first.dependencies!.key, reused: true, installSeconds: null });
    expect(builds.map((build) => build.tag)).toEqual([depsTag, "sdunit-fixture:r1", "sdunit-fixture:r2"]);
    expect(builds[2]!.dockerfile).toContain(`FROM ${depsTag}\n`);
    expect(lines).toContain(`Reusing the dependency image ${depsTag} (nothing changed since it was built)`);
    expect(readLocalRecord(root, "fixture")!.revisions.map((item) => [item.revision, item.dependencies?.reused, item.sbom?.projectPackages]))
      .toEqual([[1, false, 1], [2, true, 1]]);
    // The image both revisions are built on is kept; nothing removed it.
    expect(calls.filter((call) => call[0] === "image" && call[1] === "rm" && call[2] === depsTag)).toEqual([]);
  });

  it("refuses a project whose dependencies have no lockfile, or a lockfile that disagrees, before calling docker", async () => {
    await cp(path.join(DEPS, "package.fixture.json"), path.join(root, "package.json"));
    const calls: string[][] = [];
    const docker = fakeDocker(new Map([[DEFAULT_RUNTIME_IMAGE, runtime("4")]]), [], calls);
    await expect(deployLocalDocker({ projectPath: root, name: "fixture", prefix: "sdunit", port, docker }))
      .rejects.toThrow("has no lockfile (package-lock.json, pnpm-lock.yaml or yarn.lock), so a deploy cannot install exactly what you tested. Run `npm install`");
    await cp(path.join(DEPS, "pnpm-lock.fixture.yaml"), path.join(root, "pnpm-lock.yaml"));
    const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
    pkg.dependencies.zod = "^3.25.0";
    await writeFile(path.join(root, "package.json"), JSON.stringify(pkg));
    await expect(deployLocalDocker({ projectPath: root, name: "fixture", prefix: "sdunit", port, docker }))
      .rejects.toThrow("pnpm-lock.yaml does not match package.json (zod is ^3.25.0 in package.json dependencies and ^3.23.8 in the lockfile). Run `pnpm install`");
    expect(calls).toEqual([]);
  });

  it("deploys an omega init project (no omega.studio.json) FROM the runtime, with its @omega link left to the runtime", async () => {
    await rm(path.join(root, "omega.studio.json"));
    await writeFile(path.join(root, "omega.agent.json"), JSON.stringify({ id: "init1", name: "Init1", instructions: "Help.", model: "echo" }));
    await writeFile(path.join(root, "package.json"), JSON.stringify({ name: "init1", type: "module", dependencies: { "@omega/core": "file:../omega/packages/core" } }));
    const builds: Build[] = [];
    const lines: string[] = [];
    const deployed = await deployLocalDocker({
      projectPath: root, name: "fixture", prefix: "sdunit", port, docker: fakeDocker(new Map([[DEFAULT_RUNTIME_IMAGE, runtime("4")]]), builds, []), log: (line) => { lines.push(line); }
    });
    expect(deployed.dependencies).toBeNull();
    expect(builds.map((build) => build.tag)).toEqual(["sdunit-fixture:r1"]);
    expect(builds[0]!.dockerfile).toContain(`FROM ${DEFAULT_RUNTIME_IMAGE}\n`);
    expect(lines).toContain("No omega.studio.json: serving the omega init entries agent, as omega dev does");
  });

  it.each([false, true])("requires a non-root-readable named runtime with usesBuildKey=%s", async (usesBuildKey) => {
    const named = "acme/omega-runtime:3";
    const calls: string[][] = [];
    if (usesBuildKey) {
      const manifest = JSON.parse(await readFile(path.join(root, "omega.studio.json"), "utf8"));
      await writeFile(path.join(root, "omega.studio.json"), JSON.stringify({ ...manifest, build: { systemPackages: ["jq"] } }));
    }
    await expect(deployLocalDocker({
      projectPath: root, name: "fixture", prefix: "sdunit", port, runtimeImage: named,
      docker: fakeDocker(new Map([[named, runtime("3")]]), [], calls)
    })).rejects.toThrow(`The runtime image ${named} was built for an older omega serve (its org.omega.runtime.contract label is below 4, so its files may be unreadable by its non-root user). Pass --rebuild-runtime`);
    expect(calls.filter((call) => call[0] === "build" || (call[0] === "image" && call[1] === "rm"))).toEqual([]);
  });

  it("refuses a named runtime on another Node major, and picks the -node24 tag for build.node 24", async () => {
    const manifest = JSON.parse(await readFile(path.join(root, "omega.studio.json"), "utf8"));
    await writeFile(path.join(root, "omega.studio.json"), JSON.stringify({ ...manifest, build: { node: 24 } }));
    const named = "acme/omega-runtime:3";
    await expect(deployLocalDocker({
      projectPath: root, name: "fixture", prefix: "sdunit", port, runtimeImage: named, docker: fakeDocker(new Map([[named, runtime("4")]]), [], [])
    })).rejects.toThrow(`The runtime image ${named} runs Node 22.23.3, and omega.studio.json build.node asks for 24. Pass --rebuild-runtime`);
    const builds: Build[] = [];
    const deployed = await deployLocalDocker({
      projectPath: root, name: "fixture", prefix: "sdunit", port,
      docker: fakeDocker(new Map([[`${DEFAULT_RUNTIME_IMAGE}-node24`, runtime("4", ["NODE_VERSION=24.11.1"])]]), builds, [])
    });
    expect(deployed.runtimeImage).toBe(`${DEFAULT_RUNTIME_IMAGE}-node24`);
    expect(builds[0]!.dockerfile).toContain(`FROM ${DEFAULT_RUNTIME_IMAGE}-node24\n`);
  });

  it("refuses a build key that is not valid, with every problem, before calling docker", async () => {
    const manifest = JSON.parse(await readFile(path.join(root, "omega.studio.json"), "utf8"));
    await writeFile(path.join(root, "omega.studio.json"), JSON.stringify({ ...manifest, build: { node: 20, dockerfileLines: ["FROM alpine", "ENV API_KEY=abc"] } }));
    const calls: string[][] = [];
    const deploying = deployLocalDocker({ projectPath: root, name: "fixture", prefix: "sdunit", port, docker: fakeDocker(new Map(), [], calls) });
    await expect(deploying).rejects.toThrow("build.node is 20");
    await expect(deploying).rejects.toThrow("build.dockerfileLines[0]: FROM would start another image");
    await expect(deploying).rejects.toThrow("build.dockerfileLines[1]: ENV API_KEY puts a value in the image");
    expect(calls).toEqual([]);
  });
});
