// What `omega deploy teardown --local-docker` shows before it asks: the deployment's containers, every image tag (and the untagged
// images), the run store volume, the access token and the network, read from Docker without removing or changing anything.
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import * as ops from "./local-docker-ops.js";
import { LABELS, readLocalRecord, tokenFileOf, writeLocalRecord, type LocalDeploymentRecord } from "./local-record.js";
import type { DockerRunner } from "./docker-runner.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const TAGS_BY_IMAGE: ReadonlyArray<readonly [string, readonly string[]]> = [
  [`sha256:${"1".repeat(64)}`, ["omega-sample:r6", "omega-sample:r7"]], // an env set re-tags: two tags, one image
  [`sha256:${"2".repeat(64)}`, ["omega-sample:r5"]],
  [`sha256:${"3".repeat(64)}`, ["omega-sample-deps:k1"]],
  [`sha256:${"4".repeat(64)}`, []], // untagged
  [`sha256:${"5".repeat(64)}`, []]
];

function setup() {
  const root = mkdtempSync(path.join(tmpdir(), "omega-teardown-preview-")); roots.push(root);
  writeLocalRecord(root, { schema: "omega-local-deployment/1", name: "sample", prefix: "omega", port: 3000, volume: "omega-sample-data", studio: false, current: 7,
    revisions: [] } as unknown as LocalDeploymentRecord);
  writeFileSync(tokenFileOf(root, "sample"), "a".repeat(43), { mode: 0o600 });
  const labels = { [LABELS.managed]: "local-docker", [LABELS.prefix]: "omega", [LABELS.name]: "sample", "org.omega.deploy.owner": createHash("sha256").update(realpathSync(root)).digest("hex") };
  const calls: string[][] = [];
  const containerId = "a".repeat(64), networkId = "b".repeat(64);
  const docker: DockerRunner = async (args) => {
    calls.push([...args]);
    const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });
    if (args[0] === "image" && args[1] === "ls") return ok(TAGS_BY_IMAGE.flatMap(([id, tags]) => Array.from({ length: Math.max(1, tags.length) }, () => id)).join("\n"));
    if (args[0] === "image" && args[1] === "inspect") {
      const found = TAGS_BY_IMAGE.find(([id]) => id === args.at(-1));
      return found === undefined ? { code: 1, stdout: "", stderr: "No such image" } : ok(JSON.stringify({ id: found[0], labels, tags: found[1] }));
    }
    if (args[0] === "container" && args[1] === "ls") return ok(args.includes("{{.Names}}") ? "omega-sample-r7\nomega-sample-front\n" : "");
    if (args[0] === "container" && args[1] === "inspect") {
      const front = args.at(-1) === "omega-sample-front";
      return ok(JSON.stringify({ id: front ? "c".repeat(64) : containerId, labels: front ? { ...labels, "org.omega.deploy.role": "front" } : labels }));
    }
    if (args[0] === "volume" && args[1] === "ls") return ok("omega-sample-data\n");
    if (args[0] === "volume" && args[1] === "inspect") return ok(JSON.stringify({ createdAt: "2026-11-10T00:00:00Z", labels }));
    if (args[0] === "network" && args[1] === "ls") return ok("omega-sample-net\n");
    if (args[0] === "network" && args[1] === "inspect") return ok(JSON.stringify({ id: networkId, labels }));
    throw new Error(`Unexpected Docker call: ${args.join(" ")}`);
  };
  return { root, docker, calls };
}

describe("previewTeardownLocalDocker", () => {
  it("is exported, and names every container, every image tag, the untagged images, the run store volume, the network and the token file", async () => {
    expect(ops).toHaveProperty("previewTeardownLocalDocker");
    const { root, docker } = setup();
    const preview = await (ops as unknown as { previewTeardownLocalDocker: (options: object) => Promise<Record<string, unknown>> })
      .previewTeardownLocalDocker({ projectRoot: root, name: "sample", prefix: "omega", docker });
    expect(preview).toEqual({
      found: true, containers: ["omega-sample-r7", "omega-sample-front"], images: ["omega-sample:r6", "omega-sample:r7", "omega-sample:r5", "omega-sample-deps:k1"],
      untaggedImages: 2, untaggedImageIds: [`sha256:${"4".repeat(64)}`, `sha256:${"5".repeat(64)}`], volumes: ["omega-sample-data"], runStoreVolume: "omega-sample-data", networks: ["omega-sample-net"], tokenFile: tokenFileOf(root, "sample")
    });
  });

  it("changes nothing: no removal call, the record and the token stay", async () => {
    const { root, docker, calls } = setup();
    await (ops as unknown as { previewTeardownLocalDocker: (options: object) => Promise<unknown> }).previewTeardownLocalDocker({ projectRoot: root, name: "sample", prefix: "omega", docker });
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.filter((args) => args[0] === "rm" || args.includes("rm") || args.includes("prune") || args.includes("stop"))).toEqual([]);
    expect(readLocalRecord(root, "sample")).toBeDefined();
    expect(existsSync(tokenFileOf(root, "sample"))).toBe(true);
  });
});

describe("the teardown report names the tag of every image it removed", () => {
  it("lists each tag of an image that carries several, and the count of tags removed equals the tags that were present", async () => {
    const { root, docker } = setup();
    const report = await ops.teardownLocalDocker({ projectRoot: root, name: "sample", prefix: "omega", docker: async (args) => {
      if (args[0] === "image" && args[1] === "rm") return { code: 0, stdout: "", stderr: "" };
      if (args[0] === "rm" || args[0] === "network" && args[1] === "rm" || args[0] === "volume" && args[1] === "rm") return { code: 0, stdout: "", stderr: "" };
      return docker(args);
    } });
    expect(report.images).toEqual(["omega-sample:r6", "omega-sample:r7", "omega-sample:r5", "omega-sample-deps:k1"]);
    expect(report.untaggedImages).toEqual([`sha256:${"4".repeat(64)}`, `sha256:${"5".repeat(64)}`]);
  });
});
