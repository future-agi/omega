import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { createTerminalBenchDockerWorkspaceSmokeTask, type TerminalBenchTask } from "@omega/bench";
import { benchDockerPlanCommand, terminalBenchDockerWorkspaceOptionsFromArgs } from "./bench-docker-command.js";

describe("bench Docker CLI commands", () => {
  it("rejects Docker Compose planning as typed inconclusive without printing private paths", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-docker-plan-"));
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);

    try {
      const smoke = await createTerminalBenchDockerWorkspaceSmokeTask({
        baseDir: tmp,
        image: "node:22.18.0",
        composeSidecar: true,
        containerWorkdir: "/app"
      });

      let failure: unknown;
      try {
        await benchDockerPlanCommand([
          smoke.taskDir,
          "--compose",
          "--compose-service",
          smoke.composeService!,
          "--compose-dependency-service",
          smoke.composeSidecarService!,
          "--compose-wait-dependencies",
          "--compose-wait-timeout-sec",
          "30",
          "--json"
        ]);
      } catch (error) {
        failure = error;
      }

      expect(failure).toMatchObject({
        name: "TerminalBenchDockerVerificationInconclusiveError",
        code: "omega-sandbox-executed-verification-inconclusive/v0",
        reason: "workspace-shape-unsupported"
      });
      expect(String((failure as Error | undefined)?.message ?? "")).not.toContain(smoke.taskDir);
      expect(writes).toEqual([]);
    } finally {
      writeSpy.mockRestore();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("keeps Dockerfile build defaults in the shared option parser", () => {
    const task = {
      paths: {
        dockerfile: "/tmp/task/Dockerfile"
      }
    } as TerminalBenchTask;

    expect(terminalBenchDockerWorkspaceOptionsFromArgs(task, [])).toMatchObject({
      build: true,
      network: "none",
      removeImageOnDispose: false
    });
    expect(terminalBenchDockerWorkspaceOptionsFromArgs(task, ["--docker-image", "node:22.18.0"])).toMatchObject({
      image: "node:22.18.0",
      build: false,
      network: "none"
    });
  });

  // GATE-CT-002 — the help and the parser must name the SAME flag. docker-plan's help line
  // documented no image flag at all while its sibling documented `--image`, and the parser read a
  // third spelling. An operator who copies the documented invocation must get the flag that is read.
  it("documents --image on both docker subcommands, and reads what it documents", () => {
    const help = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "cli-main.ts"), "utf8");
    const planLine = help.split("\n").find((line) => line.includes("omega bench docker-plan <taskDir>"));
    const smokeLine = help.split("\n").find((line) => line.includes("omega bench docker-smoke "));
    expect(planLine, "docker-plan must have a help line").toBeDefined();
    expect(smokeLine, "docker-smoke must have a help line").toBeDefined();
    expect(planLine).toContain("--image");
    expect(smokeLine).toContain("--image");

    // The flag the help names is the flag the shared parser resolves.
    const task = { paths: { dockerfile: "/tmp/task/Dockerfile" } } as TerminalBenchTask;
    expect(terminalBenchDockerWorkspaceOptionsFromArgs(task, ["--image", "node:22.18.0"])).toMatchObject({
      image: "node:22.18.0"
    });
  });

  // GATE-CT-001 — `--image` is what `omega bench --help` documents and what docker-smoke reads.
  // docker-plan read only `--docker-image`, so `--image` resolved to "no image at all" and the run
  // was refused for omitting the very image it had been given.
  it("reads --image as the documented alias of --docker-image in the shared option parser", () => {
    const task = { paths: { dockerfile: "/tmp/task/Dockerfile" } } as TerminalBenchTask;

    expect(terminalBenchDockerWorkspaceOptionsFromArgs(task, ["--image", "debian:bookworm-slim"])).toMatchObject({
      image: "debian:bookworm-slim",
      build: false
    });
    // An explicit --docker-image still wins when both are present, so no existing invocation moves.
    expect(
      terminalBenchDockerWorkspaceOptionsFromArgs(task, ["--image", "alpine:latest", "--docker-image", "node:22.18.0"])
    ).toMatchObject({ image: "node:22.18.0", build: false });
  });
});
