// A scale or env change serves the live revision's image under the new revision's tag. The image is stamped with that
// revision (OMEGA_DEPLOY_REVISION), as a built one is: a managed boot takes its identity from the stamp.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DockerRunner } from "./docker-runner.js";
import { relabelImage } from "./local-images.js";

let root: string;
beforeEach(async () => { root = await mkdtemp(path.join(tmpdir(), "omega-relabel-")); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

describe("relabelImage", () => {
  it("stamps the new revision on the image, in its labels and in OMEGA_DEPLOY_REVISION", async () => {
    let dockerfile = "";
    const calls: string[][] = [];
    const docker: DockerRunner = async (args) => {
      calls.push([...args]);
      if (args[0] === "build") dockerfile = await readFile(path.join(args.at(-1)!, "Dockerfile"), "utf8");
      return { code: 0, stdout: "", stderr: "" };
    };
    await relabelImage(docker, { root, prefix: "omega-deploy", name: "sample" }, "omega-deploy-sample:r1", { image: "omega-deploy-sample:r2", revision: 2, bundleSha256: "b".repeat(64) });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.slice(0, 4)).toEqual(["build", "--force-rm", "--tag", "omega-deploy-sample:r2"]);
    const lines = dockerfile.trim().split("\n");
    expect(lines[0]).toBe("FROM omega-deploy-sample:r1");
    expect(dockerfile).toContain('org.omega.deploy.revision="2"');
    expect(lines).toContain("ENV OMEGA_DEPLOY_REVISION=2");
  });
});
