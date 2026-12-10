// A managed stop or start whose recorded boot is not proven this deployment's is refused (LiveRevisionUnproven, exit 2). Only when
// Docker says it holds neither the recorded id nor the recorded container name ("No such container") is that refusal the
// missing-container one (LiveContainerMissing, still exit 2). Every other answer keeps the ownership refusal: a recorded id that is
// not a full Docker id, a daemon error, an inspect that throws, a recorded name Docker still holds, a name that is not a plain
// container name (not handed to Docker), or a daemon error for the name. Docker is scripted; nothing is exec'd, stopped or started.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { DockerResult, DockerRunner } from "./docker-runner.js";
import { LiveRevisionUnproven, resumeLocalDocker, stopLocalDocker } from "./local-docker.js";
import { writeControlCredential, writeLocalRecord, type LocalDeploymentRecord } from "./local-record.js";

const NAME = "gone-fixture", PREFIX = "goneproof", ID = "d".repeat(64), CONTAINER = `${PREFIX}-r1`;
const GONE = (target: string): DockerResult => ({ code: 1, stdout: "", stderr: `Error: No such container: ${target}` });
const DAEMON: DockerResult = { code: 1, stdout: "", stderr: "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?" };
const cleanups: string[] = [];
afterEach(async () => { for (const directory of cleanups.splice(0)) await rm(directory, { recursive: true, force: true }); });

async function project(containerId: string, container: string | undefined): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "omega-live-container-gone-"));
  cleanups.push(root);
  const runtime = { deploymentId: NAME, revision: 1, runtimeId: "runtime-one", incarnation: "boot-one" };
  const record: LocalDeploymentRecord = {
    schema: "omega-local-deployment/1", name: NAME, prefix: PREFIX, port: 18131, volume: `${PREFIX}-data`, studio: true, current: 1, stopped: null,
    revisions: [{ revision: 1, ...(container === undefined ? {} : { container }), image: `${PREFIX}:r1`, status: "live", createdAt: "2026-11-16T00:00:00.000Z",
      bundleSha256: "bundle", contentSha256: "content" } as LocalDeploymentRecord["revisions"][number]],
    managed: { containerId, controlUrl: "http://127.0.0.1:8794",
      receipt: { runtime, phase: "active", operationId: `bootstrap-${runtime.incarnation}`, committedAdmissionGeneration: 3 } }
  };
  writeLocalRecord(root, record, 0);
  writeControlCredential(root, NAME, 1, `revision-control-${"c".repeat(43)}`);
  return root;
}

/** Docker whose identity inspect fails the boot proof, and whose `{{.Id}}` inspect answers per target (default: no such container). */
function docker(byTarget: Record<string, DockerResult | "throw">) {
  const calls: string[][] = [];
  const runner: DockerRunner = async (args) => {
    calls.push([...args]);
    if (args[0] !== "container" || args[1] !== "inspect") throw new Error(`Unexpected scripted Docker operation: ${args.join(" ")}`);
    const target = args.at(-1)!, answer = byTarget[target];
    if (args[3] !== "{{.Id}}") return answer === undefined || answer === "throw" ? GONE(target) : answer;
    if (answer === "throw") throw new Error("scripted docker failure");
    return answer ?? GONE(target);
  };
  return { runner, calls, idInspects: () => calls.filter((call) => call[3] === "{{.Id}}").map((call) => call.at(-1)) };
}

async function refusal(root: string, runner: DockerRunner, verb: "stop" | "resume"): Promise<Error> {
  const run = verb === "stop" ? stopLocalDocker({ projectRoot: root, name: NAME, docker: runner, request: { by: "operator", reason: "maintenance" } })
    : resumeLocalDocker({ projectRoot: root, name: NAME, docker: runner });
  const error = await run.then(() => undefined, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(LiveRevisionUnproven);
  return error as Error;
}
const missing = (error: Error) => error.name === "LiveContainerMissing" && (error as { containerMissing?: unknown }).containerMissing === true;

describe("liveContainerGone: the missing-container refusal and the ownership refusals it keeps", () => {
  for (const verb of ["stop", "resume"] as const) {
    it(`${verb}: Docker holds neither the recorded id nor the recorded name, so the refusal names the missing container (the control)`, async () => {
      const root = await project(ID, CONTAINER), fake = docker({});
      const error = await refusal(root, fake.runner, verb);
      expect(missing(error), error.message).toBe(true);
      expect(fake.idInspects()).toEqual([ID, CONTAINER]);
    });
  }
  it("a revision that records no container name: the missing id alone is the missing container", async () => {
    const root = await project(ID, undefined), fake = docker({});
    expect(missing(await refusal(root, fake.runner, "resume"))).toBe(true);
    expect(fake.idInspects()).toEqual([ID]);
  });
  it("a recorded id that is not a full Docker id keeps the ownership refusal and is not inspected", async () => {
    const root = await project("d".repeat(12), CONTAINER), fake = docker({});
    expect(missing(await refusal(root, fake.runner, "resume"))).toBe(false);
    expect(fake.idInspects()).toEqual([]);
  });
  it("a daemon error for the recorded id keeps the ownership refusal", async () => {
    const root = await project(ID, CONTAINER), fake = docker({ [ID]: DAEMON });
    expect(missing(await refusal(root, fake.runner, "resume"))).toBe(false);
  });
  it("an inspect of the recorded id that throws keeps the ownership refusal", async () => {
    const root = await project(ID, CONTAINER), fake = docker({ [ID]: "throw" });
    expect(missing(await refusal(root, fake.runner, "resume"))).toBe(false);
  });
  it("a recorded container name Docker still holds keeps the ownership refusal", async () => {
    const root = await project(ID, CONTAINER), fake = docker({ [CONTAINER]: { code: 0, stdout: "e".repeat(64), stderr: "" } });
    expect(missing(await refusal(root, fake.runner, "resume"))).toBe(false);
    expect(fake.idInspects()).toEqual([ID, CONTAINER]);
  });
  it("a recorded container name that is not a plain container name keeps the ownership refusal and is not handed to Docker", async () => {
    const root = await project(ID, "--format x"), fake = docker({});
    expect(missing(await refusal(root, fake.runner, "resume"))).toBe(false);
    expect(fake.idInspects()).toEqual([ID]);
  });
  it("a daemon error for the recorded container name keeps the ownership refusal", async () => {
    const root = await project(ID, CONTAINER), fake = docker({ [CONTAINER]: DAEMON });
    expect(missing(await refusal(root, fake.runner, "resume"))).toBe(false);
  });
});
