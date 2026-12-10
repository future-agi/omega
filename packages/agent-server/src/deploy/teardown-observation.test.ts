import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it } from "vitest";
import { teardownLocalDocker } from "./local-docker-ops.js";
import { LABELS, tokenFileOf, writeLocalRecord, type LocalDeploymentRecord } from "./local-record.js";
import type { DockerRunner } from "./docker-runner.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
type Facts = { found: boolean; dataRetained: boolean; nothingFound: boolean };

it.each([
  ["empty", false, false, false, true],
  ["empty", true, false, false, true],
  ["record", false, true, false, false],
  ["container", false, true, false, false],
  ["tagged", false, true, false, false],
  ["untagged", false, true, false, false],
  ["intermediate", false, true, false, false],
  ["volume", false, true, false, false],
  ["volume", true, false, false, false],
  ["retained", true, true, true, false],
  ["record", true, true, false, false],
  ["unknown", true, false, false, false]
] as const)("observes %s with keepData=%s without inferring from empty counts", async (kind, keepData, found, dataRetained, nothingFound) => {
  const root = mkdtempSync(path.join(tmpdir(), "omega-teardown-observed-")); roots.push(root);
  const hasImage = ["tagged", "untagged", "intermediate"].includes(kind);
  // Images alone are not an ownership anchor, even with labels. Give image-only cases a
  // matching project record, not an extra Docker resource that would change their counts.
  if (kind === "record" || kind === "retained" || hasImage) {
    writeLocalRecord(root, { schema: "omega-local-deployment/1", name: "sample", prefix: "omega", port: 3000, volume: "omega-sample-data", studio: false, current: null, revisions: [] } as LocalDeploymentRecord);
    if (kind === "retained") writeFileSync(tokenFileOf(root, "sample"), "a".repeat(43), { mode: 0o600 });
  }
  const labels = {
    [LABELS.managed]: "local-docker", [LABELS.prefix]: "omega", [LABELS.name]: "sample",
    "org.omega.deploy.owner": createHash("sha256").update(realpathSync(root)).digest("hex")
  };
  const containerId = "a".repeat(64);
  const imageId = `sha256:${"b".repeat(64)}`;
  const containerFormat = '{"id":{{json .Id}},"labels":{{json .Config.Labels}}}';
  const imageFormat = '{"id":{{json .Id}},"labels":{{json .Config.Labels}},"tags":{{json .RepoTags}}}';
  const volumeFormat = '{"createdAt":{{json .CreatedAt}},"labels":{{json .Labels}}}';
  const volumeIdentity = JSON.stringify({ createdAt: "2026-11-10T00:00:00Z", labels });
  const calls: string[][] = [];
  let volumeQueries = 0;
  let image = hasImage, container = kind === "container", volume = kind === "volume" || kind === "retained";
  const docker: DockerRunner = async (args) => {
    calls.push([...args]);
    if (args[0] === "network" && args[1] === "ls") return { code: 0, stdout: "", stderr: "" };
    if (args[0] === "container" && args[1] === "ls") return { code: 0, stdout: container ? "omega-sample-r1\n" : "", stderr: "" };
    if (args[0] === "image" && args[1] === "ls") return { code: 0, stdout: image && (kind !== "intermediate" || args.includes("--all")) ? (args.at(-1) === "{{.ID}}" ? imageId : kind === "tagged" ? "omega-sample:r1" : "<none>:<none>") : "", stderr: "" };
    if (args[0] === "volume" && args[1] === "ls") {
      // Mandatory ownership enumeration succeeds; only the later best-effort observations
      // fail in the unknown case. Unknown observation must still not mean an empty namespace.
      volumeQueries += 1;
      if (kind === "unknown" && volumeQueries > 2) return { code: 1, stdout: "", stderr: "fixture observation failure" };
      return { code: 0, stdout: volume ? "omega-sample-data" : "", stderr: "" };
    }
    if (args[0] === "container" && args[1] === "inspect" && container && args.at(-1) === "omega-sample-r1") {
      return { code: 0, stdout: JSON.stringify({ id: containerId, labels }), stderr: "" };
    }
    if (args[0] === "image" && args[1] === "inspect" && image && args.at(-1) === imageId) {
      return { code: 0, stdout: JSON.stringify({ id: imageId, labels, tags: kind === "tagged" ? ["omega-sample:r1"] : [] }), stderr: "" };
    }
    if (args[0] === "volume" && args[1] === "inspect" && volume && args.at(-1) === "omega-sample-data") {
      return { code: 0, stdout: volumeIdentity, stderr: "" };
    }
    if (args[0] === "rm" && container && args.at(-1) === containerId) container = false;
    else if (args[0] === "image" && args[1] === "rm" && image && args.at(-1) === imageId) image = false;
    else if (args[0] === "volume" && args[1] === "rm" && volume && args.at(-1) === "omega-sample-data") volume = false;
    else throw new Error(`Unexpected Docker call: ${args.join(" ")}`);
    return { code: 0, stdout: "", stderr: "" };
  };
  let observed: Facts | undefined;
  let observations = 0;
  const options = { projectRoot: root, name: "sample", prefix: "omega", keepData, docker, onObserved: (facts: Facts) => { observed = facts; observations += 1; } };
  const report = await teardownLocalDocker(options);
  expect(observed).toEqual({ found, dataRetained, nothingFound });
  expect(observations).toBe(1);
  // Observations serve human output only: the JSON report holds what was removed (and the observation facts never join it).
  // One shape: the fields it always had, plus the networks, the token file and the untagged images it removed; no count or name repeats another field.
  expect(Object.keys(report).sort()).toEqual(["containers", "images", "keptData", "networks", "tokenFile", "untaggedImages", "volumes"]);
  // In particular, the matching record for image-only cases must not hide skipped image removal.
  expect(report).toEqual({
    containers: kind === "container" ? ["omega-sample-r1"] : [],
    images: kind === "tagged" ? ["omega-sample:r1"] : [],
    untaggedImages: kind === "untagged" || kind === "intermediate" ? [imageId] : [],
    volumes: kind === "volume" && !keepData ? ["omega-sample-data"] : [],
    networks: [],
    tokenFile: null,
    keptData: keepData
  });
  expect({ container, image, volume }).toEqual({ container: false, image: false, volume: keepData && (kind === "volume" || kind === "retained") });
  const filters = ["--filter", "label=org.omega.deploy.prefix=omega", "--filter", "label=org.omega.deploy.name=sample"];
  const imageQuery = ["image", "ls", "--all", ...filters, "--format", "{{.ID}}"];
  const volumeQuery = ["volume", "ls", ...filters, "--format", "{{.Name}}"];
  const containerQuery = ["container", "ls", "--all", ...filters, "--format", "{{.Names}}"];
  expect(calls).toEqual([
    ["image", "ls", "--all", "--no-trunc", ...filters, "--format", "{{.ID}}"],
    containerQuery,
    ["container", "ls", "--all", "--filter", "name=omega-sample-", "--format", "{{.Names}}"],
    volumeQuery,
    ["volume", "ls", "--filter", "name=omega-sample-data", "--format", "{{.Name}}"],
    ...(kind === "container" ? [["container", "inspect", "--format", containerFormat, "omega-sample-r1"]] : []),
    ...(kind === "volume" || kind === "retained" ? [["volume", "inspect", "--format", volumeFormat, "omega-sample-data"]] : []),
    ["network", "ls", ...filters, "--format", "{{.Name}}"],
    ["network", "ls", "--filter", "name=omega-sample-net", "--format", "{{.Name}}"],
    ...(hasImage ? [["image", "inspect", "--format", imageFormat, imageId]] : []),
    imageQuery,
    ...(keepData ? [volumeQuery] : []),
    ...(kind === "container" ? [["rm", "--force", containerId]] : []),
    ...(hasImage ? [["image", "rm", "--force", "--no-prune", imageId]] : []),
    ...(kind === "volume" && !keepData ? [
      ["volume", "inspect", "--format", volumeFormat, "omega-sample-data"],
      ["volume", "rm", "--force", "omega-sample-data"]
    ] : []),
    imageQuery, containerQuery, volumeQuery
  ]);
});

it("never emits completion facts after failed or partial teardown", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "omega-teardown-observed-")); roots.push(root);
  let observed = false;
  const docker: DockerRunner = async (args) => args[0] === "container" ? { code: 0, stdout: "container", stderr: "" } : { code: 1, stdout: "", stderr: "fixture removal failure" };
  const options = { projectRoot: root, name: "sample", docker, onObserved: () => { observed = true; } };
  await expect(teardownLocalDocker(options)).rejects.toThrow("fixture removal failure");
  expect(observed).toBe(false);
});

it.each([false, true])("the report names the network and the token file it removed, and only what it removed (keepData=%s)", async (keepData) => {
  const root = mkdtempSync(path.join(tmpdir(), "omega-teardown-report-")); roots.push(root);
  writeLocalRecord(root, { schema: "omega-local-deployment/1", name: "sample", prefix: "omega", port: 3000, volume: "omega-sample-data", studio: false, current: null, revisions: [] } as LocalDeploymentRecord);
  writeFileSync(tokenFileOf(root, "sample"), "a".repeat(43), { mode: 0o600 });
  const labels = {
    [LABELS.managed]: "local-docker", [LABELS.prefix]: "omega", [LABELS.name]: "sample",
    "org.omega.deploy.owner": createHash("sha256").update(realpathSync(root)).digest("hex")
  };
  const ids = { container: "a".repeat(64), network: "c".repeat(64), image: `sha256:${"b".repeat(64)}`, dependencies: `sha256:${"d".repeat(64)}` };
  const volumeIdentity = JSON.stringify({ createdAt: "2026-11-10T00:00:00Z", labels });
  let container = true, network = true, volume = true;
  const images = new Set([ids.image, ids.dependencies]);
  const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
  const docker: DockerRunner = async (args) => {
    if (args[0] === "network" && args[1] === "ls") return ok(network ? "omega-sample-net\n" : "");
    if (args[0] === "network" && args[1] === "inspect") return ok(JSON.stringify({ id: ids.network, labels }));
    if (args[0] === "network" && args[1] === "rm" && args.at(-1) === ids.network) { network = false; return ok(); }
    if (args[0] === "container" && args[1] === "ls") return ok(container && !args.includes("name=omega-sample-") ? "omega-sample-r1\n" : "");
    if (args[0] === "container" && args[1] === "inspect") return ok(JSON.stringify({ id: ids.container, labels }));
    if (args[0] === "rm" && args.at(-1) === ids.container) { container = false; return ok(); }
    if (args[0] === "image" && args[1] === "ls") return ok([...images].join("\n"));
    if (args[0] === "image" && args[1] === "inspect") return ok(JSON.stringify({ id: args.at(-1), labels, tags: args.at(-1) === ids.image ? ["omega-sample:r1"] : [] }));
    if (args[0] === "image" && args[1] === "rm") { images.delete(args.at(-1)!); return ok(); }
    if (args[0] === "volume" && args[1] === "ls") return ok(volume ? "omega-sample-data" : "");
    if (args[0] === "volume" && args[1] === "inspect") return ok(volumeIdentity);
    if (args[0] === "volume" && args[1] === "rm") { volume = false; return ok(); }
    throw new Error(`Unexpected Docker call: ${args.join(" ")}`);
  };
  const report = await teardownLocalDocker({ projectRoot: root, name: "sample", prefix: "omega", keepData, docker, onObserved: () => undefined });
  expect(report).toEqual({
    containers: ["omega-sample-r1"],
    // --keep-data keeps the images of a deployment whose record or run store remains.
    // The untagged dependencies image is named by its id; the tagged one by its tag, as before.
    images: keepData ? [] : ["omega-sample:r1"], untaggedImages: keepData ? [] : [ids.dependencies],
    volumes: keepData ? [] : ["omega-sample-data"],
    networks: ["omega-sample-net"],
    tokenFile: keepData ? null : tokenFileOf(root, "sample"),
    keptData: keepData
  });
  expect({ container, network, volume, images: images.size }).toEqual({ container: false, network: false, volume: keepData, images: keepData ? 2 : 0 });
});

