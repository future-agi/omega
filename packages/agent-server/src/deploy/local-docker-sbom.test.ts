import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DockerRunner } from "./docker-runner.js";

// The module is loaded by path so a tests-only commit fails an assertion on the base, not collection.
async function load() {
  const modulePath = "./local-docker-sbom.js";
  try { return await import(modulePath) as typeof import("./local-docker-sbom.js"); } catch { return undefined; }
}
const DOC = { format: "omega-sbom/1", node: "22.0.0", runtime: [{ name: "a", version: "1.0.0", license: null }], project: [] };
const TEXT = `${JSON.stringify(DOC)}\n`;
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
let root: string, directory: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-local-sbom-")));
  directory = path.join(root, ".omega", "deploy", "local", "sample");
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, "deployment.json"), JSON.stringify({ schema: "omega-local-deployment/1", name: "sample", prefix: "omega-deploy", port: 43123, volume: "v", studio: false, current: 1,
    revisions: [{ revision: 1, image: "omega-deploy-sample:r1", container: "c", createdAt: "2026-11-01T00:00:00Z", status: "live", bundleSha256: "1".repeat(64), contentSha256: "c".repeat(64),
      sbom: { file: path.join(directory, "sbom-r1.json"), sha256: sha(TEXT), runtimePackages: 1, projectPackages: 0 } }] }));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
const never: DockerRunner = async () => { throw new Error("docker must not run"); };

describe("localDockerSbom", () => {
  it("LDS-01 reads the digest-checked record copy without calling docker", async () => {
    const module = await load();
    expect(module, "local-docker-sbom module").toBeDefined();
    writeFileSync(path.join(directory, "sbom-r1.json"), TEXT);
    const result = await module!.localDockerSbom({ projectRoot: root, name: "sample", docker: never });
    expect(result).toMatchObject({ revision: 1, source: "record", text: TEXT, sha256: sha(TEXT) });
  });

  it("LDS-02 a missing copy is read from the image with a network-less cat, never the workload", async () => {
    const module = await load();
    expect(module, "local-docker-sbom module").toBeDefined();
    const calls: string[][] = [];
    const docker: DockerRunner = async (args) => { calls.push([...args]); return { code: 0, stdout: TEXT, stderr: "" }; };
    const result = await module!.localDockerSbom({ projectRoot: root, name: "sample", docker });
    expect(result?.source).toBe("image");
    expect(calls).toEqual([["run", "--rm", "--network", "none", "--entrypoint", "cat", "omega-deploy-sample:r1", "/srv/omega/sbom/sbom.json"]]);
  });

  it("LDS-03 a tampered copy is not trusted: it is re-read from the image, and a mismatching image is refused", async () => {
    const module = await load();
    expect(module, "local-docker-sbom module").toBeDefined();
    writeFileSync(path.join(directory, "sbom-r1.json"), TEXT.replace("22.0.0", "99.0.0"));
    const docker: DockerRunner = async () => ({ code: 0, stdout: TEXT.replace("22.0.0", "98.0.0"), stderr: "" });
    await expect(module!.localDockerSbom({ projectRoot: root, name: "sample", docker })).rejects.toThrow(/does not match the recorded digest/u);
  });

  it("LDS-04 no deployment gives undefined", async () => {
    const module = await load();
    expect(module, "local-docker-sbom module").toBeDefined();
    await expect(module!.localDockerSbom({ projectRoot: root, name: "absent", docker: never })).resolves.toBeUndefined();
  });
});
