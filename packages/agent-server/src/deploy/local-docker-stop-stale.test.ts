// A managed stop or resume the runtime refuses as stale_operation (409: its opSeq is not above the highest one that boot has seen) was
// NOT applied: the revision-control server refuses it before it consumes the sequence or calls stop/resume (serve/revision-control.ts).
// So the record's stopped value must say what it said before the refused operation, not what the operation asked for: a stop writes
// pending with `stopped` before dispatch, and a stale refusal must not leave that behind on a deployment that is still serving.
// Deterministic fake Docker transport, REAL revisionControlExec validation; the stale reply is the server's own 409 body.
import { createHash } from "node:crypto";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StopState } from "../serve/revision-control.js";
import type { DockerResult, DockerRunner } from "./docker-runner.js";
import { resumeLocalDocker, stopLocalDocker } from "./local-docker.js";
import { LABELS, readLocalRecord, writeControlCredential, writeLocalRecord, type LocalDeploymentRecord } from "./local-record.js";

vi.mock("./health-wait.js", () => ({ waitForHealth: vi.fn(async () => ({ status: "ok" })) }));

// Synthetic per-revision credential.
const credential = `revision-control-${"c".repeat(43)}`;
const cleanups: string[] = [];
afterEach(async () => { for (const directory of cleanups.splice(0)) await rm(directory, { recursive: true, force: true }); });
const state = { at: "2026-11-16T00:00:00.000Z", by: "operator", reason: "maintenance", cancelInFlight: false };
const request = { by: "operator", reason: "maintenance" };

/** A settled managed deployment whose record says `stopped` (or carries no stopped key at all, for `"absent"`). */
async function fixture(stopped: StopState | "absent") {
  const directory = await mkdtemp(path.join(tmpdir(), "omega-stop-stale-"));
  cleanups.push(directory);
  const root = path.join(directory, "project");
  await cp(fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url)), root, { recursive: true });
  const runtime = { deploymentId: "stop-stale-fixture", revision: 1, runtimeId: "runtime-one", incarnation: "boot-one" };
  const record: LocalDeploymentRecord = {
    schema: "omega-local-deployment/1", name: runtime.deploymentId, prefix: "stopstale", port: 18129,
    volume: "stopstale-data", studio: true, current: 1, ...(stopped === "absent" ? {} : { stopped }),
    revisions: [{ revision: 1, container: "stopstale-r1", image: "stopstale:r1", status: "live", createdAt: state.at,
      bundleSha256: "bundle", contentSha256: "content" }],
    managed: { containerId: "a".repeat(64), controlUrl: "http://127.0.0.1:8791",
      receipt: { runtime, phase: "active", operationId: `bootstrap-${runtime.incarnation}`, committedAdmissionGeneration: 3 } }
  };
  writeLocalRecord(root, record, 0);
  writeControlCredential(root, record.name, 1, credential);
  return { root, record };
}

/** The boot answers its identity inspect and state read as a genuine live boot does, and every stop or resume with the server's stale refusal. */
function staleDocker(f: Awaited<ReturnType<typeof fixture>>): { docker: DockerRunner; mutations: string[] } {
  const mutations: string[] = [];
  const docker: DockerRunner = async (args) => {
    if (args[0] === "container" && args[1] === "inspect" && args.at(-1) === f.record.managed!.containerId) {
      return { code: 0, stdout: JSON.stringify({ id: args.at(-1), labels: {
        [LABELS.managed]: "local-docker", [LABELS.prefix]: f.record.prefix, [LABELS.name]: f.record.name,
        [LABELS.owner]: createHash("sha256").update(realpathSync(f.root)).digest("hex"),
        [LABELS.revision]: String(f.record.managed!.receipt.runtime.revision) } }), stderr: "" };
    }
    if (args[0] === "exec" && args.at(-2) === "state") return { code: 0, stdout: JSON.stringify({ status: 200, body: f.record.managed!.receipt }), stderr: "" };
    if (args[0] === "exec" && (args.at(-2) === "stop" || args.at(-2) === "resume")) {
      mutations.push(args.at(-2)!);
      return { code: 0, stdout: JSON.stringify({ status: 409, body: { error: "stale_operation" } }), stderr: "" } satisfies DockerResult;
    }
    throw new Error(`Unexpected Docker call: ${args.slice(0, 2).join(" ")}`);
  };
  return { docker, mutations };
}

describe("a stop or resume refused as stale_operation leaves the record's stopped value as the runtime still has it", () => {
  for (const before of [null, "absent"] as const) {
    it(`STALE-STOP-SERVING (${before === null ? "stopped: null" : "no stopped key"}): a stale stop of a serving deployment does not record it as stopped`, async () => {
      const f = await fixture(before), fake = staleDocker(f);
      const result = await stopLocalDocker({ projectRoot: f.root, name: f.record.name, docker: fake.docker, request, retries: 0 });
      expect(result).toMatchObject({ complete: false, replicas: [{ outcome: "refused" }] });
      expect(fake.mutations).toEqual(["stop"]);
      const held = readLocalRecord(f.root, f.record.name)!;
      expect(held.stopped ?? null).toBeNull();
      expect(held.pendingDelivery ?? null).toBeNull();
    });
  }

  it("STALE-STOP-STOPPED: a stale stop of a deployment already recorded stopped keeps that stop, unchanged", async () => {
    const f = await fixture(state), fake = staleDocker(f);
    const result = await stopLocalDocker({ projectRoot: f.root, name: f.record.name, docker: fake.docker, request: { by: "someone-else" }, retries: 0 });
    expect(result).toMatchObject({ complete: false, replicas: [{ outcome: "refused" }] });
    const held = readLocalRecord(f.root, f.record.name)!;
    expect(held.stopped).toEqual(state);
    expect(held.pendingDelivery ?? null).toBeNull();
  });

  it("STALE-RESUME: a stale resume of a stopped deployment keeps it recorded stopped", async () => {
    const f = await fixture(state), fake = staleDocker(f);
    const result = await resumeLocalDocker({ projectRoot: f.root, name: f.record.name, docker: fake.docker, request, retries: 0 });
    expect(result).toMatchObject({ complete: false, replicas: [{ outcome: "refused" }] });
    expect(fake.mutations).toEqual(["resume"]);
    const held = readLocalRecord(f.root, f.record.name)!;
    expect(held.stopped).toEqual(state);
    expect(held.pendingDelivery ?? null).toBeNull();
  });
});
