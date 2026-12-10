// Local Docker URL stability on a real Docker (OMEGA_LIVE_DOCKER=1). Revision 1, revision 2, then revision 1's
// settings again (local Docker has no rollback verb: `omega deploy rollback` needs a control plane, so going back is a
// redeploy of the earlier settings): one URL and port throughout, and it answers. Then the port is held by another
// process after the old revision stops: a short hold is waited out on the same URL; a hold past the bound fails closed,
// names the port, says plainly that no revision runs, and never moves the URL.
import { cp, mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawnDocker, type DockerRunner } from "./docker-runner.js";
import { deployLocalDocker, type LocalDeployment } from "./local-docker.js";
import { localDockerStatus, teardownLocalDocker } from "./local-docker-ops.js";
import { readLocalRecord } from "./local-record.js";

const LIVE = process.env.OMEGA_LIVE_DOCKER === "1";
const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const PREFIX = "sdport";
const NAME = "serve-fixture-port";
const docker = spawnDocker();
let root: string;
const health = async (url: string) => (await (await fetch(`${url}/health`, { signal: AbortSignal.timeout(5_000) })).json()) as { deployment: { revision: number } };
const greeting = (value: string) => ({ SERVE_FIXTURE_GREETING: value });

describe.skipIf(!LIVE)("local Docker keeps one URL across redeploys, going back and a held port", () => {
  let first: LocalDeployment;

  beforeAll(async () => {
    root = path.join(await mkdtemp(path.join(tmpdir(), "omega-live-port-")), "project");
    await cp(FIXTURE, root, { recursive: true });
  }, 60_000);

  afterAll(async () => {
    await teardownLocalDocker({ projectRoot: root, name: NAME, prefix: PREFIX, docker }).catch(() => undefined);
    await rm(path.dirname(root), { recursive: true, force: true });
  }, 300_000);

  it("revision 1, revision 2, then revision 1's settings again: same URL and port, and the URL answers each time", async () => {
    first = await deployLocalDocker({ projectPath: root, name: NAME, prefix: PREFIX, docker, env: greeting("one") });
    expect((await health(first.url)).deployment.revision).toBe(1);
    const second = await deployLocalDocker({ projectPath: root, name: NAME, prefix: PREFIX, docker, env: greeting("two") });
    expect([second.revision, second.url, second.port]).toEqual([2, first.url, first.port]);
    expect((await health(first.url)).deployment.revision).toBe(2);
    const back = await deployLocalDocker({ projectPath: root, name: NAME, prefix: PREFIX, docker, env: greeting("one") });
    expect([back.revision, back.previousRevision, back.url, back.port]).toEqual([3, 2, first.url, first.port]);
    expect((await health(first.url)).deployment.revision).toBe(3);
    expect((await localDockerStatus({ projectRoot: root, name: NAME, docker }))?.url).toBe(first.url);
  }, 1_800_000);

  /** A runner that, once the previous revision is stopped, holds the deployment's port from another process. */
  function holdAfterStop(ms: number) {
    const state: { holder?: Server } = {};
    const runner: DockerRunner = async (args, options) => {
      const result = await docker(args, options);
      if (args[0] === "stop" && state.holder === undefined) {
        state.holder = createServer();
        await new Promise<void>((resolve, reject) => { state.holder!.once("error", reject); state.holder!.listen(first.port, "127.0.0.1", resolve); });
        setTimeout(() => state.holder!.close(), ms).unref();
      }
      return result;
    };
    return { runner, state };
  }

  it("a port held for 4 s after the old revision stops: a bounded wait, then the new revision on the same URL", async () => {
    const hold = holdAfterStop(4_000);
    const deployment = await deployLocalDocker({ projectPath: root, name: NAME, prefix: PREFIX, docker: hold.runner, env: greeting("four"), healthTimeoutMs: 90_000 });
    expect(hold.state.holder, "the port was held when revision 4 started").toBeDefined();
    expect([deployment.revision, deployment.url, deployment.port]).toEqual([4, first.url, first.port]);
    expect((await health(first.url)).deployment.revision).toBe(4);
  }, 1_800_000);

  it("a port held past the bound: fails closed naming the port, says no revision runs, keeps the URL, and recovers", async () => {
    const hold = holdAfterStop(600_000);
    const bounded = { projectPath: root, name: NAME, prefix: PREFIX, docker: hold.runner, env: greeting("five"), healthTimeoutMs: 90_000, portReleaseMs: 2_000 };
    const failure = await deployLocalDocker(bounded).then(() => undefined, (error: unknown) => error as Error);
    const record = readLocalRecord(root, NAME)!;
    console.info("LOCAL-DOCKER-PORT-HELD " + JSON.stringify({ message: failure?.message.slice(0, 600) ?? null, port: record.port, current: record.current }));
    expect(failure?.message).toMatch(new RegExp(`port ${first.port} on 127\\.0\\.0\\.1 is still held by another process`));
    expect(failure?.message).toContain("Revision 4 could not be restarted");
    expect([record.port, record.current], "same URL; the record says nothing is live").toEqual([first.port, null]);
    await new Promise<void>((resolve) => hold.state.holder!.close(() => resolve()));
    const recovered = await deployLocalDocker({ projectPath: root, name: NAME, prefix: PREFIX, docker, env: greeting("six") });
    expect([recovered.url, recovered.port]).toEqual([first.url, first.port]);
    expect((await health(first.url)).deployment.revision).toBe(recovered.revision);
  }, 1_800_000);
});
