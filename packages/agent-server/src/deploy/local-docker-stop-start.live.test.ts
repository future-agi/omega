// A managed local deployment stopped and started again against a REAL Docker (run with OMEGA_LIVE_DOCKER=1; DOCKER_HOST or
// DOCKER_CONTEXT pick the daemon). The container runs the built CLI's `omega serve --revision-mode` (the runtime image is rebuilt
// from this workspace, so the serve path under test is the checkout's), and `omega deploy stop|start --local-docker` reach it through
// the fenced control exec. Stop must be confirmed (complete, the record and /health say stopped, the boot keeps running), start must
// be confirmed (complete, /health 200 with stopped null, a run is served again). Before deploymentStopControl was wired into the
// managed serve path, the boot answered 404 not_found to /revision/stop and /revision/resume and neither was ever confirmed.
import { cp, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioClient } from "@omega/studio-protocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawnDocker } from "./docker-runner.js";
import { deployLocalDocker, resumeLocalDocker, stopLocalDocker, type LocalDeployment } from "./local-docker.js";
import { teardownLocalDocker } from "./local-docker-ops.js";
import { readLocalRecord } from "./local-record.js";

const LIVE = process.env.OMEGA_LIVE_DOCKER === "1";
const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const PREFIX = "sstest";
const NAME = "stop-start-live";
const docker = spawnDocker();
let root: string;

describe.runIf(LIVE)("managed local stop and start against a real Docker", () => {
  let deployed: LocalDeployment;
  beforeAll(async () => {
    root = path.join(await mkdtemp(path.join(tmpdir(), "omega-live-stop-start-")), "project");
    await cp(FIXTURE, root, { recursive: true });
  }, 60_000);
  afterAll(async () => {
    if (root !== undefined) {
      await teardownLocalDocker({ projectRoot: root, name: NAME, prefix: PREFIX, docker }).catch(() => undefined);
      await rm(path.dirname(root), { recursive: true, force: true });
    }
  }, 120_000);

  it("stop is confirmed and start is confirmed, and the revision serves /health 200 and a run again", async () => {
    deployed = await deployLocalDocker({ projectPath: root, name: NAME, prefix: PREFIX, docker, rebuildRuntime: true,
      managedRevision: { expectedAdmissionGeneration: 0 } });
    const record = readLocalRecord(root, NAME)!;
    expect(record.managed?.containerId).toMatch(/^[0-9a-f]{64}$/);
    const id = record.managed!.containerId;
    const health = async () => { const response = await fetch(`${deployed.url}/health`); return { status: response.status, body: await response.json() as { stopped?: unknown } }; };
    expect(await health()).toMatchObject({ status: 200, body: { stopped: null } });

    const stopped = await stopLocalDocker({ projectRoot: root, name: NAME, request: { by: "omega deploy", reason: "live proof" } });
    expect(stopped).toMatchObject({ complete: true, replicas: [{ outcome: "stopped" }] });
    expect(readLocalRecord(root, NAME)).toMatchObject({ stopped: { by: "omega deploy" } });
    expect(readLocalRecord(root, NAME)).not.toHaveProperty("pendingDelivery");
    expect((await health()).body.stopped).toMatchObject({ at: expect.any(String), reason: "live proof" });
    // A managed stop pauses the deployment inside the boot: the container keeps running.
    expect((await docker(["container", "inspect", "--format", "{{.State.Running}}", id])).stdout.trim()).toBe("true");

    const resumed = await resumeLocalDocker({ projectRoot: root, name: NAME, request: { by: "omega deploy" } });
    expect(resumed).toMatchObject({ complete: true, replicas: [{ outcome: "resumed" }] });
    expect(readLocalRecord(root, NAME)!.stopped).toBeNull();
    expect(await health()).toMatchObject({ status: 200, body: { stopped: null } });
    const client = new StudioClient({ baseUrl: deployed.url, token: (await readFile(deployed.tokenFile, "utf8")).trim() });
    expect(JSON.stringify((await client.run({ entry: "greet", input: "Again" })).output)).toContain("Hello, Again");
  }, 1_200_000);
});
