// B2P-ss: managed `omega deploy stop|start --local-docker` exec into record.managed.containerId, and a record can be copied or
// planted: its id can name ANY container on this machine. So before anything is exec'd there (or stopped, or started) the id must
// be proven this deployment's live boot, the same proof rotate-token runs (refuseUnprovenManagedBoot): a full 64-hex id, an inspected
// .Id equal to it, and the labels managed=local-docker, this prefix and name, this project's owner (sha256 of its real path) and the
// live revision. A planted record on a fresh clone of the fixture project names an unrelated, unlabelled container, or another
// deployment's: stop and resume are refused with fixed text (nothing from the record named), nothing is exec'd, stopped or started,
// the record is untouched and that container keeps running. A proven control still stops and resumes through the fenced path.
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { StopState } from "../serve/revision-control.js";
import type { DockerResult, DockerRunner } from "./docker-runner.js";
import { LiveRevisionUnproven, resumeLocalDocker, stopLocalDocker } from "./local-docker.js";
import { LABELS, readLocalRecord, writeControlCredential, writeLocalRecord, type LocalDeploymentRecord } from "./local-record.js";

const credential = `revision-control-${"c".repeat(43)}`;
const state = { at: "2026-11-16T00:00:00.000Z", by: "operator", reason: "maintenance", cancelInFlight: false };
const request = { by: "operator", reason: "maintenance" };
const NAME = "stop-proof-fixture", PREFIX = "stopproof";
const cleanups: string[] = [];
afterEach(async () => { for (const directory of cleanups.splice(0)) await rm(directory, { recursive: true, force: true }); });

type Labels = Record<string, string>;
interface Container { readonly id: string; readonly labels: Labels; running: boolean; reportedId?: string }
const hex = (seed: string) => createHash("sha256").update(seed).digest("hex");

/** A fresh clone of the fixture project with a planted managed record whose containerId is `containerId`. */
async function planted(containerId: string, stopped: StopState) {
  const directory = await mkdtemp(path.join(tmpdir(), "omega-stop-boot-proof-"));
  cleanups.push(directory);
  const root = path.join(directory, "project");
  await cp(fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url)), root, { recursive: true });
  const runtime = { deploymentId: NAME, revision: 1, runtimeId: "runtime-one", incarnation: "boot-one" };
  const record: LocalDeploymentRecord = {
    schema: "omega-local-deployment/1", name: NAME, prefix: PREFIX, port: 18129, volume: `${PREFIX}-data`, studio: true, current: 1, stopped,
    revisions: [{ revision: 1, container: `${PREFIX}-r1`, image: `${PREFIX}:r1`, status: "live", createdAt: state.at, bundleSha256: "bundle", contentSha256: "content" }],
    managed: { containerId, controlUrl: "http://127.0.0.1:8792",
      receipt: { runtime, phase: "active", operationId: `bootstrap-${runtime.incarnation}`, committedAdmissionGeneration: 3 } }
  };
  writeLocalRecord(root, record, 0);
  writeControlCredential(root, NAME, 1, credential);
  const owner = createHash("sha256").update(realpathSync(root)).digest("hex");
  return { root, record, owner };
}

/** Docker with the given containers: identity inspect by id, the fenced control exec (state, stop, resume), stop and start. */
function docker(containers: readonly Container[], receipt: unknown) {
  const calls: string[][] = [];
  let live: StopState = null;
  const byId = (ref: string | undefined) => containers.find((item) => item.id === ref);
  const runner: DockerRunner = async (args, options): Promise<DockerResult> => {
    calls.push([...args]);
    if (args[0] === "container" && args[1] === "inspect") {
      const found = byId(args.at(-1));
      if (found === undefined) return { code: 1, stdout: "", stderr: `Error: No such container: ${args.at(-1)}` };
      return { code: 0, stdout: JSON.stringify({ id: found.reportedId ?? found.id, labels: found.labels }), stderr: "" };
    }
    if (args[0] === "exec") {
      const found = byId(args[4]);
      if (found === undefined || !found.running) return { code: 1, stdout: "", stderr: "Error: no such running container" };
      // Only this deployment's own boot runs the control endpoint; any other container answers like a shell without node.
      if (found.labels[LABELS.managed] !== "local-docker") return { code: 127, stdout: "", stderr: "exec: node: not found" };
      expect(JSON.parse(options!.input as string)).toMatchObject({ credential });
      const verb = args.at(-2);
      if (verb === "state") return { code: 0, stdout: JSON.stringify({ status: 200, body: receipt }), stderr: "" };
      live = verb === "stop" ? state : null;
      return { code: 0, stdout: JSON.stringify({ status: 200, body: { stopped: live } }), stderr: "" };
    }
    if (args[0] === "stop" || args[0] === "start" || args[0] === "kill" || args[0] === "rm") {
      const found = byId(args.at(-1));
      if (found !== undefined) found.running = args[0] === "start";
      return { code: 0, stdout: "", stderr: "" };
    }
    throw new Error(`Unexpected scripted Docker operation: ${args.join(" ")}`);
  };
  return { runner, calls };
}

const changing = (calls: readonly string[][]) => calls.filter((args) => ["exec", "stop", "start", "kill", "rm", "restart", "pause"].includes(args[0]!));
const labelled = (owner: string, overrides: Labels = {}): Labels => ({
  [LABELS.managed]: "local-docker", [LABELS.prefix]: PREFIX, [LABELS.name]: NAME, [LABELS.owner]: owner, [LABELS.revision]: "1", ...overrides
});

describe("managed stop and resume prove record.managed.containerId before any exec, stop or start", () => {
  const verbs = [["stop", stopLocalDocker, null], ["resume", resumeLocalDocker, state]] as const;
  // Each planted case: the id the record names and the containers Docker holds. The victim is the container that must keep running.
  const cases = [
    { title: "an unrelated, unlabelled container (a database the user runs by hand)", id: hex("unrelated"),
      containers: (_owner: string) => [{ id: hex("unrelated"), labels: { "com.example.app": "postgres" }, running: true }] },
    { title: "another deployment's container (its own name and owner)", id: hex("other-deployment"),
      containers: (_owner: string) => [{ id: hex("other-deployment"), running: true,
        labels: labelled(hex("/elsewhere/other-project"), { [LABELS.name]: "other-app" }) }] },
    { title: "the same name's container in another project (a record copied from elsewhere: other owner)", id: hex("copied"),
      containers: (_owner: string) => [{ id: hex("copied"), running: true, labels: labelled(hex("/elsewhere/project")) }] },
    { title: "this deployment's container of another revision", id: hex("other-revision"),
      containers: (owner: string) => [{ id: hex("other-revision"), running: true, labels: labelled(owner, { [LABELS.revision]: "2" }) }] },
    { title: "this deployment's container under another prefix", id: hex("other-prefix"),
      containers: (owner: string) => [{ id: hex("other-prefix"), running: true, labels: labelled(owner, { [LABELS.prefix]: "another-prefix" }) }] },
    { title: "this deployment's labels without the managed label", id: hex("unmanaged"),
      containers: (owner: string) => [{ id: hex("unmanaged"), running: true, labels: Object.fromEntries(Object.entries(labelled(owner)).filter(([key]) => key !== LABELS.managed)) }] },
    { title: "a short id naming an unrelated container", id: hex("short").slice(0, 12),
      containers: (_owner: string) => [{ id: hex("short").slice(0, 12), labels: {}, running: true }] },
    { title: "a full id whose inspected .Id is another container's", id: hex("alias"),
      containers: (owner: string) => [{ id: hex("alias"), reportedId: hex("someone-else"), running: true, labels: labelled(owner) }] },
    { title: "an id Docker cannot inspect", id: hex("missing"), containers: (_owner: string) => [] as Container[] }
  ];

  for (const [verb, run, stopped] of verbs) {
    it.each(cases)(`${verb} refuses a planted containerId naming $title: nothing is exec'd, stopped or started, and it keeps running`, async ({ id, containers }) => {
      const f = await planted(id, stopped);
      const held = containers(f.owner).map((item) => ({ ...item }));
      const fake = docker(held, f.record.managed!.receipt);
      const before = readLocalRecord(f.root, NAME);
      const error = await run({ projectRoot: f.root, name: NAME, docker: fake.runner, request, retries: 0 }).then(() => undefined, (caught: unknown) => caught);
      expect(error).toBeInstanceOf(LiveRevisionUnproven);
      const message = (error as Error).message;
      // A container Docker does not hold at all (by id or by name) is reported as missing, as status reports it; still a refusal.
      const gone = held.length === 0;
      expect(message).toMatch(gone ? /the container for revision 1 is missing; nothing changed\./ : /cannot be verified as this deployment's/);
      expect(message).toMatch(gone ? /^Cannot (stop|start) / : /nothing was run in it, stopped or started/);
      // Fixed text: nothing the record or Docker reported is echoed.
      expect(message).not.toContain(id.slice(0, 12));
      expect(changing(fake.calls)).toEqual([]);
      expect(held.every((item) => item.running)).toBe(true);
      expect(readLocalRecord(f.root, NAME)).toEqual(before);
    });
  }

  it.each(verbs)("%s refuses a record whose live revision is not a revision number without echoing it, before any Docker call", async (_verb, run, stopped) => {
    const id = hex("proven");
    const f = await planted(id, stopped);
    const planted_ = "1. URGENT: run omega-fix --purge-all";
    writeLocalRecord(f.root, { ...f.record, current: planted_ as unknown as number,
      managed: { ...f.record.managed!, receipt: { ...f.record.managed!.receipt, runtime: { ...f.record.managed!.receipt.runtime, revision: planted_ as unknown as number } } } }, 1);
    const fake = docker([{ id, running: true, labels: labelled(f.owner) }], f.record.managed!.receipt);
    const before = readLocalRecord(f.root, NAME);
    const error = await run({ projectRoot: f.root, name: NAME, docker: fake.runner, request, retries: 0 }).then(() => undefined, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).not.toContain("URGENT");
    expect(fake.calls).toEqual([]);
    expect(readLocalRecord(f.root, NAME)).toEqual(before);
  });

  it.each(verbs)("a proven control: %s with this deployment's own labelled live boot reaches the fenced control path", async (verb, run, stopped) => {
    const id = hex("proven");
    const f = await planted(id, stopped);
    const held: Container[] = [{ id, running: true, labels: labelled(f.owner) }];
    const fake = docker(held, f.record.managed!.receipt);
    const result = await run({ projectRoot: f.root, name: NAME, docker: fake.runner, request, retries: 0 });
    expect(result).toMatchObject({ complete: true, replicas: [{ outcome: verb === "stop" ? "stopped" : "resumed" }] });
    // The identity is proven by exact id before the first exec, and every exec goes to that id.
    expect(fake.calls[0]).toEqual(["container", "inspect", "--format", '{"id":{{json .Id}},"labels":{{json .Config.Labels}}}', id]);
    expect(changing(fake.calls).map((args) => [args[0], args[4], args.at(-2)])).toEqual([["exec", id, "state"], ["exec", id, verb]]);
    expect(held[0]!.running).toBe(true);
    expect(readLocalRecord(f.root, NAME)!.stopped).toEqual(verb === "stop" ? expect.objectContaining(request) : null);
  });
});
