import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { spawnCommandRunner } from "./command-runner.js";
import { buildComputerUseImage, computerUseImageContext, computerUseImageExists } from "./image.js";
import { existsSync } from "node:fs";

const dockerLive = process.env.OMEGA_COMPUTER_USE_DOCKER_LIVE === "1";

describe("image helpers without a daemon", () => {
  it("points at this checkout's docker/computer-use directory, which holds the Dockerfile", () => {
    expect(existsSync(path.join(computerUseImageContext(), "Dockerfile"))).toBe(true);
  });

  it("reports an image as absent, instead of throwing, when the CLI is not even installed", async () => {
    expect(await computerUseImageExists({ dockerPath: "/nonexistent/docker" })).toBe(false);
  });

  it("builds through the injected runner with the tag and context, and turns a failed build into an error that quotes the tail of stderr", async () => {
    const seen: string[][] = [];
    const runner = async (argv: readonly string[]) => {
      seen.push([...argv]);
      return { code: 1, stdout: new Uint8Array(), stderr: ["l1", "l2", "l3", "l4", "l5", "l6", "no space left"].join("\n"), timedOut: false };
    };
    await expect(buildComputerUseImage({ runner, tag: "t:1", contextDir: "/ctx", dockerPath: "podman" })).rejects.toThrow(
      /docker build of t:1 failed: l3\nl4\nl5\nl6\nno space left$/
    );
    expect(seen).toEqual([["podman", "build", "--tag", "t:1", "/ctx"]]);
  });
});

describe.skipIf(!dockerLive)("image helpers against a real daemon", () => {
  const tag = `omega-el-l04-image:${process.pid}`;

  it("builds a real image from a context directory, finds it afterwards, and surfaces a nonzero build exit", async () => {
    const good = await mkdtemp(path.join(tmpdir(), "omega-img-good-"));
    const bad = await mkdtemp(path.join(tmpdir(), "omega-img-bad-"));
    try {
      await writeFile(path.join(good, "Dockerfile"), "FROM alpine:latest\nRUN echo built > /marker\n");
      await writeFile(path.join(bad, "Dockerfile"), "FROM alpine:latest\nRUN echo failing-step-output && exit 7\n");
      expect(await computerUseImageExists({ tag })).toBe(false);
      await buildComputerUseImage({ tag, contextDir: good });
      expect(await computerUseImageExists({ tag })).toBe(true);
      const run = await spawnCommandRunner(["docker", "run", "--rm", "--network", "none", tag, "cat", "/marker"], { timeoutMs: 60_000 });
      expect(new TextDecoder().decode(run.stdout).trim()).toBe("built");
      await expect(buildComputerUseImage({ tag: `${tag}-bad`, contextDir: bad })).rejects.toThrow(/docker build of .*-bad failed/);
      expect(await computerUseImageExists({ tag: `${tag}-bad` })).toBe(false);
    } finally {
      await spawnCommandRunner(["docker", "rmi", "--force", tag], { timeoutMs: 30_000 });
      await rm(good, { recursive: true, force: true });
      await rm(bad, { recursive: true, force: true });
    }
  }, 300_000);
});
