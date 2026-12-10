// localDeploymentOwnedHere with `missingLiveContainer` (a plain redeploy in place of a live container removed by hand): the live
// revision's image proves it only when Docker answers "No such container" for the record's managed id, the recorded container name and
// that id's parked name, and the image carries this deployment's labels, this project's owner, the live revision and the recorded
// bundle. A held reference, a daemon error, a record with no managed authority and a mislabelled image prove nothing. Fake Docker.
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DockerResult, DockerRunner } from "./docker-runner.js";
import { localDeploymentOwnedHere } from "./local-docker-proof.js";
import { DEFAULT_RESOURCE_PREFIX, LABELS, LOCAL_RECORD_SCHEMA, writeLocalRecord, type LocalDeploymentRecord } from "./local-record.js";

const NAME = "proof-app", PREFIX = DEFAULT_RESOURCE_PREFIX, ID = "a".repeat(64), IMAGE = `sha256:${"b".repeat(64)}`;
const CONTAINER = `${PREFIX}-${NAME}-r1`, PARKED = `${CONTAINER}-retired-${ID.slice(0, 8)}`, TAG = `${PREFIX}-${NAME}:r1`, BUNDLE = "c".repeat(64);
let temporary: string, project: string;
beforeEach(() => { temporary = mkdtempSync(path.join(tmpdir(), "omega-proof-missing-")); project = path.join(temporary, "project"); mkdirSync(project); });
afterEach(() => { rmSync(temporary, { recursive: true, force: true }); });

const owner = () => createHash("sha256").update(realpathSync(project)).digest("hex");
function plant(managed = true): void {
  writeLocalRecord(project, {
    schema: LOCAL_RECORD_SCHEMA, name: NAME, prefix: PREFIX, port: 18099, volume: `${PREFIX}-${NAME}-data`, studio: false, current: 1,
    revisions: [{ revision: 1, image: TAG, container: CONTAINER, bundleSha256: BUNDLE, createdAt: "2026-01-01T00:00:00.000Z", status: "live",
      environment: { env: {}, secrets: ["API_KEY"] } }],
    ...(managed ? { managed: { containerId: ID, controlUrl: "http://127.0.0.1:8794", receipt: { runtime: { deploymentId: NAME, revision: 1, runtimeId: "r", incarnation: "i" },
      phase: "active", operationId: "bootstrap-i", committedAdmissionGeneration: 1 } } } : {})
  } as LocalDeploymentRecord, 0);
}
const imageLabels = (extra: Record<string, string> = {}) => ({ [LABELS.managed]: "local-docker", [LABELS.prefix]: PREFIX, [LABELS.name]: NAME,
  [LABELS.owner]: owner(), [LABELS.revision]: "1", [LABELS.bundle]: BUNDLE, ...extra });
/** No container under any reference unless `held` answers for it; the image answers with `labels`. */
function docker(held: Record<string, DockerResult> = {}, labels: Record<string, string> = imageLabels()) {
  const calls: string[][] = [];
  const runner: DockerRunner = async (args) => {
    calls.push([...args]);
    const target = args.at(-1)!;
    if (args[0] === "image") return { code: 0, stdout: JSON.stringify({ id: IMAGE, labels }), stderr: "" };
    return held[target] ?? { code: 1, stdout: "", stderr: `Error: No such container: ${target}` };
  };
  return { runner, calls };
}
const proof = (runner: DockerRunner, missingLiveContainer = true) => localDeploymentOwnedHere({ projectRoot: project, name: NAME, docker: runner, missingLiveContainer });

describe("localDeploymentOwnedHere for a plain redeploy in place of a missing live container", () => {
  it("proves the live revision by its image when Docker holds nothing under its id, name or parked name", async () => {
    plant();
    const fake = docker();
    expect(await proof(fake.runner)).toBe(true);
    expect(fake.calls.filter((args) => args[3] === "{{.Id}}").map((args) => args.at(-1))).toEqual([ID, CONTAINER, PARKED]);
  });
  it("without the option the missing container proves nothing (the control)", async () => {
    plant();
    expect(await proof(docker().runner, false)).toBe(false);
  });
  for (const reference of [ID, CONTAINER, PARKED]) {
    it(`a container Docker holds under ${reference === ID ? "the managed id" : reference === CONTAINER ? "the recorded name" : "the parked name"} proves nothing`, async () => {
      plant();
      expect(await proof(docker({ [reference]: { code: 0, stdout: "e".repeat(64), stderr: "" } }).runner)).toBe(false);
    });
  }
  it("a daemon error for the recorded name proves nothing", async () => {
    plant();
    expect(await proof(docker({ [CONTAINER]: { code: 1, stdout: "", stderr: "Cannot connect to the Docker daemon" } }).runner)).toBe(false);
  });
  it("a record with no managed authority proves nothing", async () => {
    plant(false);
    expect(await proof(docker().runner)).toBe(false);
  });
  for (const [why, extra] of [["another revision", { [LABELS.revision]: "2" }], ["another bundle", { [LABELS.bundle]: "d".repeat(64) }],
    ["another owner", { [LABELS.owner]: "f".repeat(64) }], ["another name", { [LABELS.name]: "other-app" }]] as const) {
    it(`an image labelled with ${why} proves nothing`, async () => {
      plant();
      expect(await proof(docker({}, imageLabels(extra)).runner)).toBe(false);
    });
  }
});
