// The deployment bearer authenticates the control listener; the project worker must never receive it,
// whether the environment was given explicitly or captured from the process by a prepared revision.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioDevStore, StudioWorkerHost } from "@omega/studio";
import { afterEach, describe, expect, it, vi } from "vitest";
import { prepareAgentServerRevision } from "./agent-server-revision.js";
import { startAgentServer } from "./agent-server.js";
import type { RevisionActivationRequest } from "./revision-control.js";
import { mintServeToken, SERVE_TOKEN_ENV } from "./token.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega", import.meta.url));
const DEPLOYMENT = "worker-token-scrub-fixture";
const cleanups: Array<() => void | Promise<unknown>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function scratchStore() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "worker-token-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return path.join(dir, "studio.sqlite");
}

function captureWorkerEnv(): () => NodeJS.ProcessEnv | undefined {
  const start = StudioWorkerHost.start;
  let env: NodeJS.ProcessEnv | undefined;
  vi.spyOn(StudioWorkerHost, "start").mockImplementation(async (...args) => {
    env = { ...(args[0] as { env?: NodeJS.ProcessEnv }).env };
    return start.apply(StudioWorkerHost, args);
  });
  return () => env;
}

describe("the project worker never receives the deployment bearer", () => {
  it("an explicit environment carrying the bearer reaches the worker without it", async () => {
    const workerEnv = captureWorkerEnv();
    const handle = await startAgentServer({
      projectPath: FIXTURE, port: 0, token: mintServeToken(), storePath: await scratchStore(),
      env: { PATH: process.env.PATH, SERVE_FIXTURE_GREETING: "explicit", [SERVE_TOKEN_ENV]: mintServeToken() }
    });
    cleanups.push(() => handle.close());
    expect(workerEnv()).toMatchObject({ SERVE_FIXTURE_GREETING: "explicit" });
    expect(Object.hasOwn(workerEnv()!, SERVE_TOKEN_ENV)).toBe(false);
  });

  it("a prepared revision with env omitted keeps the deployment stamp but never passes the bearer", async () => {
    vi.stubEnv(SERVE_TOKEN_ENV, mintServeToken());
    vi.stubEnv("OMEGA_DEPLOY_NAME", DEPLOYMENT);
    vi.stubEnv("OMEGA_DEPLOY_REVISION", "1");
    const location = await scratchStore();
    const store = await StudioDevStore.open({ location });
    cleanups.push(() => store.close());
    const old = { deploymentId: DEPLOYMENT, revision: 1, runtimeId: "old-process", incarnation: "old-boot" };
    store.revisionOwnership.register(old, 300_000);
    store.revisionOwnership.activate(old, 0, 1);
    const workerEnv = captureWorkerEnv();
    const prepared = prepareAgentServerRevision({
      projectPath: FIXTURE, storePath: location, host: "127.0.0.1", port: 0, token: "fixture-only-ack-bearer", graceMs: 8_000
    });
    cleanups.push(() => prepared.close());
    const ready = await prepared.ready();
    expect(ready.runtime).toBeDefined();
    const request: RevisionActivationRequest = { operationId: "scrub-one", runtime: ready.runtime!, expectedAdmissionGeneration: 1 };
    await prepared.activate(request);
    expect(workerEnv()).toMatchObject({ OMEGA_DEPLOY_NAME: DEPLOYMENT, OMEGA_DEPLOY_REVISION: "1" });
    expect(Object.hasOwn(workerEnv()!, SERVE_TOKEN_ENV)).toBe(false);
  });
});
