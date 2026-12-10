import { cp, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { DockerRunner } from "./docker-runner.js";
import { DEFAULT_RUNTIME_IMAGE, RUNTIME_CONTRACT, RUNTIME_CONTRACT_LABEL, RUNTIME_IMAGE_LABEL } from "./dockerfile.js";
import { ReleaseCommandFailed, RELEASE_STREAM_LINES } from "./local-docker-release.js";
import { readLocalReleaseLog } from "./local-docker-buildlog.js";
import { deployLocalDocker } from "./local-docker.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const SBOM = { format: "omega-sbom/1", node: "22.23.3", runtime: [{ name: "@omega/cli", version: "0.0.1", license: null }], project: [] };
let temporary: string;
let projectRoot: string;
beforeEach(async () => {
  temporary = await mkdtemp(path.join(tmpdir(), "omega-release-environment-"));
  projectRoot = path.join(await realpath(temporary), "api's project");
  await cp(FIXTURE, projectRoot, { recursive: true });
});
afterEach(async () => { await rm(temporary, { recursive: true, force: true }); });

async function release(environment?: string, outputLines = 0) {
  const name = environment === undefined ? "api" : `api-${environment}`;
  const deploymentEnvironment = environment === undefined ? {} : { deploymentEnvironment: { environment, environmentOf: "api" } };
  const progress: string[] = [];
  const releaseRuns: (readonly string[])[] = [];
  let volume: { name: string; labels: Record<string, string> } | undefined;
  const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
  const docker: DockerRunner = async (args, options) => {
    const [command, action] = args;
    if (command === "volume" && action === "create") {
      const labels = Object.fromEntries(args.filter((_, index) => args[index - 1] === "--label").map((label) => label.split("=", 2)));
      volume = { name: args.at(-1)!, labels };
      return ok(volume.name);
    }
    if (command === "volume" && action === "ls") return ok(volume?.name);
    if (command === "volume" && action === "inspect" && volume !== undefined) {
      return ok(JSON.stringify(args.some((arg) => arg.includes(".CreatedAt")) ? { createdAt: "sample", labels: volume.labels } : volume.labels));
    }
    if (action === "ls" && (command === "container" || command === "image" || command === "network")) return ok();
    if (command === "image" && action === "inspect" && args.at(-1) === DEFAULT_RUNTIME_IMAGE) {
      return ok(JSON.stringify([{ Id: "sha256:runtime", Config: { Labels: { [RUNTIME_IMAGE_LABEL]: "serve", [RUNTIME_CONTRACT_LABEL]: RUNTIME_CONTRACT }, Env: ["NODE_VERSION=22.23.3"] } }]));
    }
    if (command === "build") return ok();
    if (command === "run" && args.includes("cat")) return ok(JSON.stringify(SBOM));
    if (command === "network" && action === "inspect") return { code: 1, stdout: "", stderr: "No such network" };
    if (command === "run" && args.includes("sh")) {
      releaseRuns.push(args);
      for (let index = 0; index < outputLines; index += 1) options?.onLine?.(`line ${index}`);
      return { code: 7, stdout: "", stderr: "" };
    }
    throw new Error(`Unexpected Docker call: ${args.join(" ")}`);
  };
  await expect(deployLocalDocker({ projectPath: projectRoot, name, ...deploymentEnvironment, docker, port: 43151,
    releaseCommand: "exit 7", log: (line) => progress.push(line) })).rejects.toBeInstanceOf(ReleaseCommandFailed);
  expect(releaseRuns).toHaveLength(1);
  return { name, progress, args: releaseRuns[0]! };
}

it("passes the selected environment to the release container as a reserved Docker setting", async () => {
  const { args } = await release("staging");
  expect(args.filter((_, index) => args[index - 1] === "--env")).toEqual(["OMEGA_DEPLOY_ENV=staging"]);
});

it("omits the environment setting from an unscoped release container", async () => {
  const { args } = await release();
  expect(args.some((arg) => arg.startsWith("OMEGA_DEPLOY_ENV"))).toBe(false);
});

it("directs truncated release output to the log for the original deployment selectors", async () => {
  const { name, progress } = await release("staging", RELEASE_STREAM_LINES + 2);
  const quotedRoot = `'${projectRoot.replace(/'/gu, "'\\''")}'`;
  expect(progress.filter((line) => line.includes("more in omega deploy logs"))).toEqual([
    `| … (more in omega deploy logs --local-docker --project ${quotedRoot} --name api --env-name staging --release)`
  ]);
  const kept = readLocalReleaseLog({ projectRoot, name });
  expect(kept).toMatchObject({ revision: 1 });
  expect(kept?.lines).toContain(`line ${RELEASE_STREAM_LINES + 1}`);
});
