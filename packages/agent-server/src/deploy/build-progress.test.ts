import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import { buildProgress } from "./build-progress.js";
import { buildProjectImage, ensureDependencyImage } from "./local-images.js";
import { ensureRuntime, chooseRuntime } from "./local-runtime.js";
import { buildRuntimeImage } from "./runtime-image.js";
import { RUNTIME_CONTRACT, RUNTIME_CONTRACT_LABEL, RUNTIME_IMAGE_LABEL } from "./dockerfile.js";
import type { DockerRunner } from "./docker-runner.js";
import type { ProjectBundle } from "./bundle.js";

vi.mock("./runtime-source.js", () => ({
  runtimeSource: () => ({ kind: "installed", root: "/synthetic" }),
  describeRuntimeSource: () => "synthetic runtime", stagingParent: () => tmpdir(), runtimeEntry: () => "index.js",
  stageRuntime: async (_source: unknown, target: string) => { mkdirSync(target); writeFileSync(path.join(target, "index.js"), ""); }
}));
const roots: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

it.each(["runtime", "dependency", "project"])("streams distinct numbered BuildKit steps from the %s build with --force-rm and unchanged build timeouts", async (kind) => {
  const root = mkdtempSync(path.join(tmpdir(), "omega-build-progress-")); roots.push(root);
  const logs: string[] = [];
  let clock = 0, built = false;
  vi.spyOn(Date, "now").mockImplementation(() => clock);
  const docker: DockerRunner = async (args, options) => {
    if (args[0] === "build") {
      expect(args.slice(0, 4)).toEqual(["build", "--force-rm", "--tag", expect.any(String)]);
      expect(args).toHaveLength(5);
      expect(options?.timeoutMs).toBe(kind === "project" ? 600_000 : 900_000);
      options?.onLine?.("#1 [internal] load build definition from Dockerfile");
      options?.onLine?.("#2 [internal] load build context");
      options?.onLine?.("#3 [node 1/3] FROM node:22");
      options?.onLine?.("#3 0.2 arbitrary command output");
      options?.onLine?.("#3 DONE 0.5s");
      options?.onLine?.("#4 [node 2/3] COPY . .");
      clock = 2_000;
      options?.onLine?.("#5 [node 3/3] RUN npm ci --omit=dev --loglevel=warn");
      expect(logs.at(-1)).toBe("#5 [node 3/3] RUN npm ci --omit=dev --loglevel=warn");
      // A quiet install may emit nothing else before it completes; no timer or later line is required.
      clock = 60_000;
      options?.onLine?.("#5 [node 3/3] RUN npm ci --omit=dev --loglevel=warn");
      options?.onLine?.("#5 DONE 58.0s");
      options?.onLine?.("unstructured build output");
      built = true;
      return { code: 0, stdout: "", stderr: "" };
    }
    if (kind === "runtime" && built) return { code: 0, stdout: JSON.stringify([{ Id: "runtime-id", Config: { Labels: { [RUNTIME_IMAGE_LABEL]: "serve", [RUNTIME_CONTRACT_LABEL]: RUNTIME_CONTRACT } } }]), stderr: "" };
    return { code: 1, stdout: "", stderr: "No such image" };
  };
  const log = (line: string) => { logs.push(line); };
  if (kind === "runtime") await ensureRuntime({ docker, choice: chooseRuntime({}), log });
  else if (kind === "dependency") await ensureDependencyImage({ docker, ref: { root, prefix: "omega", name: "sample" }, runtimeImage: "runtime", runtimeId: "id", plans: [{ id: "fixture", files: {}, key: "fixture", summary: "fixture dependencies" }], log });
  else await (buildProjectImage as (docker: DockerRunner, root: string, bundle: ProjectBundle, plan: Parameters<typeof buildProjectImage>[3], log: (line: string) => void) => Promise<void>)(docker, root,
    { archive: Buffer.from("fixture"), sha256: "digest" } as ProjectBundle,
    { image: "sample:r1", from: "runtime", name: "sample", revision: 1, studio: false, prefix: "omega" }, log);
  expect(logs.filter((line) => line.startsWith("#"))).toEqual(["#3 [node 1/3] FROM node:22", "#4 [node 2/3] COPY . .", "#5 [node 3/3] RUN npm ci --omit=dev --loglevel=warn"]);
  expect(logs).not.toContain("unstructured build output");
});

it("deduplicates numbered headers and rejects internal steps, command output and control characters", () => {
  vi.spyOn(Date, "now").mockReturnValue(0);
  const logs: string[] = [], progress = buildProgress((line) => { logs.push(line); });
  const first = "#3 [1/2] FROM node:22", second = "#4 [2/2] RUN npm ci";
  for (const line of ["#1 [internal] load build definition from Dockerfile", "#2 [auth] pull token", first, first,
    "#3 0.2 command output", "#3 DONE 0.2s", "#4 [2/2] RUN bad\u001b[2J", "#4 [2/2] RUN bad\rtext", "#4 [2/2] RUN bad\u009b2J", second, second, first]) progress(line);
  expect(logs).toEqual([first, second]);
});

it("runtime's existing raw onLine callback remains available to library callers", async () => {
  const lines: string[] = [];
  await buildRuntimeImage({ image: "runtime", baseImage: "node:22", onLine: (line) => { lines.push(line); }, docker: async (_args, options) => {
    options?.onLine?.("raw library callback"); return { code: 0, stdout: "", stderr: "" };
  } });
  expect(lines).toEqual(["raw library callback"]);
});
