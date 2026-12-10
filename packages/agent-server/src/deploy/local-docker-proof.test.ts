// localDeploymentOwnedHere: a record in the project may be a clone's, so the names in it are trusted only when this Docker host holds
// the live revision's container AND image with this deployment's labels and this project's owner hash. In-test fake DockerRunner and a
// real temporary project with a record written through writeLocalRecord; no daemon.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DockerResult, DockerRunner } from "./docker-runner.js";
import { localDeploymentOwnedHere } from "./local-docker-proof.js";
import { DEFAULT_RESOURCE_PREFIX, LABELS, LOCAL_RECORD_SCHEMA, recordDirectory, writeLocalRecord, type LocalDeploymentRecord } from "./local-record.js";

const NAME = "proof-app";
const PREFIX = DEFAULT_RESOURCE_PREFIX;
const CONTAINER = "a".repeat(64);
const IMAGE = `sha256:${"b".repeat(64)}`;
const CONTAINER_NAME = `${PREFIX}-${NAME}-r1`;
const IMAGE_TAG = `${PREFIX}-${NAME}:r1`;
const ownerOf = (directory: string) => createHash("sha256").update(realpathSync(directory)).digest("hex");

type Labels = Record<string, string>;
/** `image` is the image id a container runs (a container's `.Image`); it defaults to the held image's id. */
interface Item { readonly id: string; readonly labels: Labels; readonly image?: string }

let temporary: string;
let project: string;
beforeEach(() => {
  temporary = mkdtempSync(path.join(tmpdir(), "omega-proof-"));
  project = path.join(temporary, "project");
  mkdirSync(project, { recursive: true });
});
afterEach(() => { rmSync(temporary, { recursive: true, force: true }); });

function record(overrides: Partial<LocalDeploymentRecord> = {}): LocalDeploymentRecord {
  return {
    schema: LOCAL_RECORD_SCHEMA, name: NAME, prefix: PREFIX, port: 18099, volume: `${PREFIX}-${NAME}-data`, studio: false, current: 1,
    revisions: [{ revision: 1, image: IMAGE_TAG, container: CONTAINER_NAME, createdAt: "2026-01-01T00:00:00.000Z", status: "live",
      environment: { env: {}, secrets: ["AWS_SECRET_ACCESS_KEY"] } }],
    ...overrides
  } as LocalDeploymentRecord;
}
/** Writes the record, replacing one planted earlier (a rewrite names the generation it replaces). */
const plant = (overrides: Partial<LocalDeploymentRecord> = {}) => {
  const file = path.join(recordDirectory(project, NAME), "deployment.json");
  const before = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as LocalDeploymentRecord).generation ?? 0 : 0;
  writeLocalRecord(project, record(overrides), before);
};

function labelsFor(owner: string, extra: Labels = {}): Labels {
  return { [LABELS.managed]: "local-docker", [LABELS.prefix]: PREFIX, [LABELS.name]: NAME, [LABELS.owner]: owner, [LABELS.revision]: "1", ...extra };
}

/** A fake Docker holding the named containers and images; it answers only the read-only inspections the proof makes. */
function fakeDocker(held: { containers?: Record<string, Item>; images?: Record<string, Item> }, behavior?: (args: readonly string[]) => DockerResult | Promise<DockerResult> | undefined) {
  const calls: string[][] = [];
  const docker: DockerRunner = async (args) => {
    calls.push([...args]);
    const scripted = behavior?.(args);
    if (scripted !== undefined) return scripted;
    const [kind, verb] = args;
    const table = kind === "container" ? held.containers : kind === "image" ? held.images : undefined;
    if (verb !== "inspect" || table === undefined) throw new Error(`Unexpected Docker call: ${args.join(" ")}`);
    const item = table[args.at(-1)!];
    if (item === undefined) return { code: 1, stdout: "", stderr: `Error: No such ${kind}: ${args.at(-1)}` };
    return { code: 0, stdout: JSON.stringify({ id: item.id, labels: item.labels, ...(kind === "container" ? { image: item.image ?? IMAGE } : {}) }), stderr: "" };
  };
  return { docker, calls };
}
const owned = (owner = ownerOf(project)) => ({
  containers: { [CONTAINER_NAME]: { id: CONTAINER, labels: labelsFor(owner) } },
  images: { [IMAGE_TAG]: { id: IMAGE, labels: labelsFor(owner) } }
});
const proof = (docker: DockerRunner) => localDeploymentOwnedHere({ projectRoot: project, name: NAME, docker });

describe("localDeploymentOwnedHere", () => {
  it("(a) a record that names a secret but has no matching container on this Docker host is not owned", async () => {
    plant();
    const fake = fakeDocker({});
    expect(await proof(fake.docker)).toBe(false);
    // It stopped at the missing container and never went on to the image.
    expect(fake.calls.map((args) => args[0])).toEqual(["container"]);
  });

  it("(b) the same record with an owned container and an owned image is owned", async () => {
    plant();
    const fake = fakeDocker(owned());
    expect(await proof(fake.docker)).toBe(true);
    expect(fake.calls.map((args) => `${args[0]} ${args[1]} ${args.at(-1)}`)).toEqual([`container inspect ${CONTAINER_NAME}`, `image inspect ${IMAGE_TAG}`]);
  });

  it("(c) a container that matches while its image lacks the owner label is not owned", async () => {
    plant();
    const { [LABELS.owner]: _dropped, ...withoutOwner } = labelsFor(ownerOf(project));
    expect(await proof(fakeDocker({ ...owned(), images: { [IMAGE_TAG]: { id: IMAGE, labels: withoutOwner } } }).docker)).toBe(false);
    // ... and one that carries another project's owner hash is no better.
    expect(await proof(fakeDocker({ ...owned(), images: { [IMAGE_TAG]: { id: IMAGE, labels: labelsFor(ownerOf(temporary)) } } }).docker)).toBe(false);
    // An image that is gone entirely.
    expect(await proof(fakeDocker({ containers: owned().containers }).docker)).toBe(false);
    // Control: the same fake with the owner label on the image is owned.
    expect(await proof(fakeDocker(owned()).docker)).toBe(true);
  });

  it("(c2) a container that is not the live revision's own, or that runs another image, is not owned", async () => {
    plant();
    const owner = ownerOf(project);
    // Another revision's container (a parked one, the front): its revision label is not the live revision.
    expect(await proof(fakeDocker({ ...owned(), containers: { [CONTAINER_NAME]: { id: CONTAINER, labels: labelsFor(owner, { [LABELS.revision]: "2" }) } } }).docker)).toBe(false);
    const { [LABELS.revision]: _gone, ...noRevision } = labelsFor(owner);
    expect(await proof(fakeDocker({ ...owned(), containers: { [CONTAINER_NAME]: { id: CONTAINER, labels: noRevision } } }).docker)).toBe(false);
    // A container that runs some other image than the one checked: the two proofs would be about different things.
    expect(await proof(fakeDocker({ ...owned(), containers: { [CONTAINER_NAME]: { id: CONTAINER, labels: labelsFor(owner), image: `sha256:${"c".repeat(64)}` } } }).docker)).toBe(false);
    expect(await proof(fakeDocker(owned()).docker)).toBe(true);
  });

  it("(d) a container carrying another project root's owner hash is not owned, even with an owned image", async () => {
    plant();
    const other = path.join(temporary, "other-checkout");
    mkdirSync(other);
    expect(ownerOf(other)).not.toBe(ownerOf(project));
    expect(await proof(fakeDocker({ ...owned(), containers: { [CONTAINER_NAME]: { id: CONTAINER, labels: labelsFor(ownerOf(other)) } } }).docker)).toBe(false);
    // The same containers and images, asked about from the other root's record, are not that root's.
    expect(await localDeploymentOwnedHere({ projectRoot: other, name: NAME, docker: fakeDocker(owned()).docker })).toBe(false);
  });

  it("(e) a container without the managed label, with another managed value, prefix or name is not owned", async () => {
    plant();
    const base = labelsFor(ownerOf(project));
    const { [LABELS.managed]: _managed, ...unmanaged } = base;
    const variants: Record<string, Labels> = {
      "no managed label": unmanaged,
      "managed by something else": { ...base, [LABELS.managed]: "compose" },
      "another prefix": { ...base, [LABELS.prefix]: "someone-else" },
      "another name": { ...base, [LABELS.name]: "other-app" },
      "no prefix label": Object.fromEntries(Object.entries(base).filter(([key]) => key !== LABELS.prefix)),
      "no name label": Object.fromEntries(Object.entries(base).filter(([key]) => key !== LABELS.name)),
      "no labels at all": {}
    };
    for (const [why, labels] of Object.entries(variants)) {
      expect(await proof(fakeDocker({ ...owned(), containers: { [CONTAINER_NAME]: { id: CONTAINER, labels } } }).docker), why).toBe(false);
    }
    // The image is held to the same prefix and name.
    for (const labels of [{ ...base, [LABELS.prefix]: "someone-else" }, { ...base, [LABELS.name]: "other-app" }]) {
      expect(await proof(fakeDocker({ ...owned(), images: { [IMAGE_TAG]: { id: IMAGE, labels } } }).docker)).toBe(false);
    }
    // A record whose own prefix is not the default is proven by that prefix's labels, not the default's.
    plant({ prefix: "custom" });
    expect(await proof(fakeDocker(owned()).docker)).toBe(false);
  });

  describe("(f) a record that cannot vouch for anything", () => {
    it("has no live revision (current null)", async () => {
      plant({ current: null });
      const fake = fakeDocker(owned());
      expect(await proof(fake.docker)).toBe(false);
      expect(fake.calls).toEqual([]);
    });

    it("names a live revision that is not among its revisions, or has no container or image", async () => {
      plant({ current: 7 });
      expect(await proof(fakeDocker(owned()).docker)).toBe(false);
      plant({ revisions: [{ ...record().revisions[0]!, container: "" }] });
      expect(await proof(fakeDocker(owned()).docker)).toBe(false);
      plant({ revisions: [{ ...record().revisions[0]!, image: "" }] });
      expect(await proof(fakeDocker(owned()).docker)).toBe(false);
    });

    it("does not exist", async () => {
      const fake = fakeDocker(owned());
      expect(await proof(fake.docker)).toBe(false);
      expect(fake.calls).toEqual([]);
    });

    it("cannot be read", async () => {
      plant();
      writeFileSync(path.join(recordDirectory(project, NAME), "deployment.json"), "{ not json");
      const fake = fakeDocker(owned());
      expect(await proof(fake.docker)).toBe(false);
      expect(fake.calls).toEqual([]);
      writeFileSync(path.join(recordDirectory(project, NAME), "deployment.json"), JSON.stringify({ schema: "something-else/9" }));
      expect(await proof(fakeDocker(owned()).docker)).toBe(false);
    });

    it("lives in a project that does not exist", async () => {
      expect(await localDeploymentOwnedHere({ projectRoot: path.join(temporary, "missing"), name: NAME, docker: fakeDocker(owned()).docker })).toBe(false);
    });
  });

  it("(g) a Docker that throws, rejects, fails or answers nonsense proves nothing", async () => {
    plant();
    const answers: Record<string, (args: readonly string[]) => DockerResult | Promise<DockerResult>> = {
      "throws": () => { throw new Error("cannot connect to the Docker daemon"); },
      "rejects": () => Promise.reject(new Error("spawn docker ENOENT")),
      "non-zero for the container": (args) => ({ code: 125, stdout: args[0] === "container" ? JSON.stringify({ id: CONTAINER, labels: labelsFor(ownerOf(project)) }) : "", stderr: "daemon error" }),
      "non-zero for the image": (args) => args[0] === "image" ? { code: 1, stdout: JSON.stringify({ id: IMAGE, labels: labelsFor(ownerOf(project)) }), stderr: "boom" }
        : { code: 0, stdout: JSON.stringify({ id: CONTAINER, labels: labelsFor(ownerOf(project)) }), stderr: "" },
      "output that is not JSON": () => ({ code: 0, stdout: "not json", stderr: "" }),
      "empty output": () => ({ code: 0, stdout: "", stderr: "" }),
      "labels null": () => ({ code: 0, stdout: JSON.stringify({ id: CONTAINER, labels: null }), stderr: "" }),
      "labels an array": () => ({ code: 0, stdout: JSON.stringify({ id: CONTAINER, labels: [] }), stderr: "" })
    };
    for (const [why, answer] of Object.entries(answers)) {
      expect(await proof(fakeDocker(owned(), answer).docker), why).toBe(false);
    }
  });

  it("(h) an id Docker would not give (not 64 hex) proves nothing", async () => {
    plant();
    const labels = labelsFor(ownerOf(project));
    for (const id of ["abc123", "a".repeat(63), "a".repeat(65), "A".repeat(64), "g".repeat(64), `sha256:${"a".repeat(64)}`, "", `${"a".repeat(63)}\n`]) {
      expect(await proof(fakeDocker({ ...owned(), containers: { [CONTAINER_NAME]: { id, labels } } }).docker), `container id ${JSON.stringify(id)}`).toBe(false);
    }
    // An image id is sha256:<64 hex>; a bare hex, a short or a non-hex one is refused.
    for (const id of [IMAGE.slice("sha256:".length), `sha256:${"b".repeat(63)}`, `sha256:${"z".repeat(64)}`, "sha256:", "latest"]) {
      expect(await proof(fakeDocker({ ...owned(), images: { [IMAGE_TAG]: { id, labels } } }).docker), `image id ${JSON.stringify(id)}`).toBe(false);
    }
    // A non-string id.
    expect(await proof(fakeDocker(owned(), () => ({ code: 0, stdout: JSON.stringify({ id: 7, labels }), stderr: "" })).docker)).toBe(false);
  });

  it("issues only read-only inspections of the record's own container and image", async () => {
    plant();
    const fakes = [fakeDocker({}), fakeDocker(owned()), fakeDocker({ containers: owned().containers }),
      fakeDocker(owned(), () => ({ code: 1, stdout: "", stderr: "" }))];
    for (const fake of fakes) await proof(fake.docker);
    const calls = fakes.flatMap((fake) => fake.calls);
    expect(calls.length).toBeGreaterThan(0);
    for (const args of calls) {
      expect(["container", "image"]).toContain(args[0]);
      expect(args[1]).toBe("inspect");
      expect([CONTAINER_NAME, IMAGE_TAG]).toContain(args.at(-1));
      // Nothing that changes Docker, and no shell: the reference is its own final argument.
      expect(args).not.toContain("rm");
      expect(args).not.toContain("run");
      expect(args.slice(2, 4)).toEqual(["--format", args[0] === "image" ? '{"id":{{json .Id}},"labels":{{json .Config.Labels}}}'
        : '{"id":{{json .Id}},"image":{{json .Image}},"labels":{{json .Config.Labels}}}']);
    }
  });

  it("never reads a secret value: the record names carry no value and none appears in the calls", async () => {
    plant();
    const fake = fakeDocker(owned());
    expect(await proof(fake.docker)).toBe(true);
    expect(JSON.stringify(fake.calls)).not.toContain("AWS_SECRET_ACCESS_KEY");
  });
});
