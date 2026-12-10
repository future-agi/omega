// fi-security P3, the unmanaged fallback of `omega deploy stop|start --local-docker`. A record without a "managed" field is served by
// controlUnmanagedLocked, which `docker stop`s / `docker start`s the container its live entry names. A record can be copied or planted
// (here: written by the test into a fresh temp project directory), and one that simply omits "managed" must not reach, through that
// fallback, a container of this deployment that is not its unmanaged live revision: the deployment's own MANAGED boot (whose stop must
// go through the fenced control path), its Postgres run-store container or its front (both carry the owner, name and prefix labels and
// managed=local-docker, but no revision), or the boot of another revision. Each is refused as LiveRevisionUnproven (the CLI exits 2, as
// the managed path's proof refusal does), with nothing stopped or started and the record unchanged. Scripted Docker, no daemon.
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DockerResult, DockerRunner } from "./docker-runner.js";
import { LiveRevisionUnproven, resumeLocalDocker, stopLocalDocker } from "./local-docker.js";
import { localPostgresNames } from "./local-run-store.js";
import * as records from "./local-record.js";

const NAME = "unmanaged-planted", PREFIX = records.DEFAULT_RESOURCE_PREFIX, ID = "e".repeat(64);
const NAMES = records.localNames(PREFIX, NAME);
const OK: DockerResult = { code: 0, stdout: "", stderr: "" };
let root: string, server: Server, port: number;

beforeEach(async () => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-local-unmanaged-planted-")));
  server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ status: "ok", deployment: { revision: 2 } }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});
afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(root, { recursive: true, force: true });
});

/** A planted record with no "managed" field whose live revision 2 names `container`. */
function plant(container: string): string {
  records.writeLocalRecord(root, { schema: records.LOCAL_RECORD_SCHEMA, name: NAME, prefix: PREFIX, port, volume: NAMES.volume, studio: false,
    current: 2, revisions: [1, 2].map((revision) => ({ revision, image: NAMES.image(revision), container: revision === 2 ? container : NAMES.container(revision),
      createdAt: "2026-11-01T00:00:00Z", status: revision === 2 ? "live" as const : "replaced" as const, bundleSha256: String(revision).repeat(64),
      contentSha256: "c".repeat(64) })) } as records.LocalDeploymentRecord);
  return readFileSync(path.join(root, ".omega", "deploy", "local", NAME, "deployment.json"), "utf8");
}

const owner = () => createHash("sha256").update(root).digest("hex");
/** The labels every container of this deployment carries (runArgs, ensureLocalPostgres, the front), plus any extra. */
const deploymentLabels = (extra: Record<string, string> = {}) => ({ [records.LABELS.managed]: "local-docker", [records.LABELS.prefix]: PREFIX,
  [records.LABELS.name]: NAME, [records.LABELS.owner]: owner(), ...extra });

/** Docker holding one container under `name`: its inspect answers its id, labels and command whatever the format asks for. */
function fakeDocker(name: string, container: { labels: Record<string, string>; cmd: string[] }) {
  const calls: string[][] = [];
  const docker: DockerRunner = async (args) => {
    calls.push([...args]);
    if (args[0] === "container" && args[1] === "inspect") {
      return args.at(-1) === name ? { ...OK, stdout: JSON.stringify({ id: ID, labels: container.labels, cmd: container.cmd }) }
        : { code: 1, stdout: "", stderr: "Error: No such container" };
    }
    return { ...OK, stdout: ID };
  };
  return { docker, calls };
}
const changed = (calls: string[][]) => calls.filter((args) => ["stop", "start", "kill", "rm", "exec", "restart", "run", "create"].includes(args[0]!));
const options = (docker: DockerRunner) => ({ projectRoot: root, name: NAME, docker, healthTimeoutMs: 800, request: { by: "test" } });
const SERVE = ["omega", "serve", "--host", "0.0.0.0"];
const MANAGED_SERVE = [...SERVE, "--revision-mode", "bootstrap", "--revision-control-port", "8788", "--revision-admission-generation", "3"];

describe("an unmanaged stop/start never reaches a container that is not this deployment's unmanaged live revision", () => {
  const refused: [string, () => { name: string; labels: Record<string, string>; cmd: string[] }][] = [
    ["UNMANAGED-PLANTED-MANAGED-BOOT: the deployment's own managed boot of the live revision (its command runs the revision control)",
      () => ({ name: NAMES.container(2), labels: deploymentLabels({ [records.LABELS.revision]: "2" }), cmd: MANAGED_SERVE })],
    ["UNMANAGED-PLANTED-POSTGRES: the deployment's Postgres run-store container (owner, name and prefix labels, no revision)",
      () => ({ name: localPostgresNames(PREFIX, NAME).container, labels: deploymentLabels(), cmd: ["postgres"] })],
    ["UNMANAGED-PLANTED-FRONT: the deployment's front container (owner, name and prefix labels, no revision)",
      () => ({ name: NAMES.front, labels: deploymentLabels(), cmd: SERVE })],
    ["UNMANAGED-PLANTED-OTHER-REVISION: the boot of another revision of this deployment",
      () => ({ name: NAMES.container(1), labels: deploymentLabels({ [records.LABELS.revision]: "1" }), cmd: SERVE })],
    ["UNMANAGED-PLANTED-NOT-LOCAL-DOCKER: a container whose managed label is not local-docker",
      () => ({ name: NAMES.container(2), labels: deploymentLabels({ [records.LABELS.revision]: "2", [records.LABELS.managed]: "other" }), cmd: SERVE })],
    ["UNMANAGED-PLANTED-FOREIGN-OWNER: a container of another project's deployment of the same name",
      () => ({ name: NAMES.container(2), labels: { ...deploymentLabels({ [records.LABELS.revision]: "2" }), [records.LABELS.owner]: "0".repeat(64) }, cmd: SERVE })]
  ];
  for (const [title, make] of refused) {
    it(`${title}: stop and start are refused as LiveRevisionUnproven, nothing is stopped or started and the record is unchanged`, async () => {
      const target = make();
      const before = plant(target.name);
      const fake = fakeDocker(target.name, target);
      for (const control of [stopLocalDocker, resumeLocalDocker]) {
        const error = await control(options(fake.docker)).then(() => undefined, (caught: unknown) => caught);
        expect(error).toBeInstanceOf(LiveRevisionUnproven);
        expect((error as LiveRevisionUnproven).revision).toBe(2);
        // Fixed text: the recorded container name is not echoed.
        expect((error as Error).message).not.toContain(target.name);
      }
      expect(changed(fake.calls)).toEqual([]);
      expect(readFileSync(path.join(root, ".omega", "deploy", "local", NAME, "deployment.json"), "utf8")).toBe(before);
    });
  }

  it("UNMANAGED-PLANTED-CONTROL: the unmanaged boot of the live revision (all labels, no revision control) still stops and starts by its id", async () => {
    plant(NAMES.container(2));
    const fake = fakeDocker(NAMES.container(2), { labels: deploymentLabels({ [records.LABELS.revision]: "2" }), cmd: SERVE });
    expect(await stopLocalDocker(options(fake.docker))).toMatchObject({ complete: true });
    expect(await resumeLocalDocker(options(fake.docker))).toMatchObject({ complete: true });
    expect(changed(fake.calls)).toEqual([["stop", "--time", expect.any(String), ID], ["start", ID]]);
    expect(records.readLocalRecord(root, NAME)?.stopped ?? null).toBeNull();
  });

  it("UNMANAGED-MISSING-CONTAINER-STAYS-EXIT-1: a live container Docker does not hold is still the plain refusal, not LiveRevisionUnproven", async () => {
    plant(NAMES.container(2));
    const fake = fakeDocker("some-other-name", { labels: {}, cmd: [] });
    const error = await stopLocalDocker(options(fake.docker)).then(() => undefined, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(records.LocalDeployError);
    expect(error).not.toBeInstanceOf(LiveRevisionUnproven);
    expect(changed(fake.calls)).toEqual([]);
  });
});
