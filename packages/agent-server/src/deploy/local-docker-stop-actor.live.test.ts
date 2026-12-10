// The actor a managed local stop and start record, against a REAL Docker (run with OMEGA_LIVE_DOCKER=1; DOCKER_HOST or DOCKER_CONTEXT
// pick the daemon). The container runs the built CLI's `omega serve --revision-mode` (the runtime image is rebuilt from this workspace,
// so the serve path under test is the checkout's), and stopLocalDocker / resumeLocalDocker reach it through the fenced control exec.
// A stop or resume that arrives through the revision control path is recorded under `revision-control:` + its `by`
// (revisionControlActor in serve/revision-control.ts, applied in managed-revision-server.ts), never the bare `by` a caller sent, so the
// audit trail tells a control-path stop from one a Studio user made through the deployment API. This proves it end to end: the boot's
// stop reply (the fan-out's replica state) carries exactly that actor, and the deployment.stop and deployment.resume receipts the boot
// wrote (GET /studio/v1/receipts with the deployment's token) name exactly that actor too. The local record keeps the caller's bare `by`
// (it is the host's own note of the request, written before dispatch), which the stop/start live test already asserts.
import { cp, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawnDocker } from "./docker-runner.js";
import { deployLocalDocker, resumeLocalDocker, stopLocalDocker } from "./local-docker.js";
import { teardownLocalDocker } from "./local-docker-ops.js";
import { readLocalRecord } from "./local-record.js";
import { revisionControlActor } from "../serve/revision-control.js";

const LIVE = process.env.OMEGA_LIVE_DOCKER === "1";
const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const PREFIX = "ffitem2";
const NAME = "ffitem2-actor-live";
// A `by` no other path would produce, so a receipt naming it can only be this test's control-path stop or resume.
const BY = "ffitem-2 live actor";
const ACTOR = "revision-control:ffitem-2 live actor";
const docker = spawnDocker();
let root: string;

interface ListedReceipt { readonly action: string; readonly actor: string; readonly operationId: string }

describe.runIf(LIVE)("the actor a managed local stop and start record through the control path, against a real Docker", () => {
  beforeAll(async () => {
    root = path.join(await mkdtemp(path.join(tmpdir(), "omega-live-stop-actor-")), "project");
    await cp(FIXTURE, root, { recursive: true });
  }, 60_000);
  afterAll(async () => {
    if (root !== undefined) {
      await teardownLocalDocker({ projectRoot: root, name: NAME, prefix: PREFIX, docker }).catch(() => undefined);
      await rm(path.dirname(root), { recursive: true, force: true });
    }
  }, 120_000);

  it("records exactly revision-control:<by> in the stop reply and in the deployment.stop and deployment.resume receipts", async () => {
    // The literal is the contract; the helper must agree with it, so a change to either is caught here.
    expect(revisionControlActor(BY)).toBe(ACTOR);
    const deployed = await deployLocalDocker({ projectPath: root, name: NAME, prefix: PREFIX, docker, rebuildRuntime: true,
      managedRevision: { expectedAdmissionGeneration: 0 } });
    expect(readLocalRecord(root, NAME)!.managed?.containerId).toMatch(/^[0-9a-f]{64}$/);
    const token = (await readFile(deployed.tokenFile, "utf8")).trim();
    const receipts = async (): Promise<readonly ListedReceipt[]> => {
      const response = await fetch(`${deployed.url}/studio/v1/receipts?limit=1000`, { headers: { authorization: `Bearer ${token}` } });
      expect(response.status).toBe(200);
      return ((await response.json()) as { receipts: readonly ListedReceipt[] }).receipts;
    };
    const deploymentReceipts = async () => (await receipts()).filter((receipt) => receipt.action.startsWith("deployment."));
    expect(await deploymentReceipts()).toEqual([]);

    const stopped = await stopLocalDocker({ projectRoot: root, name: NAME, request: { by: BY, reason: "live actor proof" } });
    expect(stopped).toMatchObject({ complete: true, replicas: [{ outcome: "stopped" }] });
    // The boot's own reply: the stop state it recorded, actor and all.
    expect(stopped.replicas[0]!.state!.by).toBe(ACTOR);
    // The host's record keeps the request's bare `by`: it is written before dispatch, not copied from the reply.
    expect(readLocalRecord(root, NAME)!.stopped?.by).toBe(BY);

    const resumed = await resumeLocalDocker({ projectRoot: root, name: NAME, request: { by: BY } });
    expect(resumed).toMatchObject({ complete: true, replicas: [{ outcome: "resumed" }] });
    expect(readLocalRecord(root, NAME)!.stopped).toBeNull();

    // The audit trail, newest first: the resume, then the stop (owed stop receipts are settled before a resume's), both under the
    // control-path actor and neither under the bare `by`.
    const audited = await deploymentReceipts();
    console.log(`[receipts] ${JSON.stringify(audited.map(({ action, actor, operationId }) => ({ action, actor, operationId })))}`);
    expect(audited.map(({ action, actor, operationId }) => ({ action, actor, operationId }))).toEqual([
      { action: "deployment.resume", actor: ACTOR, operationId: "resumeDeployment" },
      { action: "deployment.stop", actor: ACTOR, operationId: "stopDeployment" }
    ]);
  }, 1_200_000);
});
