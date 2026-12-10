import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  assertDockerSmokeGraderShell,
  proveDockerSmokeContainer,
  type DockerSmokeSandbox
} from "./bench-docker-smoke-fixture.js";

/**
 * A stand-in for the real Docker workspace that records what reached the container. It behaves the
 * way the mount-free public-alpha container behaves: nothing exists inside it until this command
 * writes it there, and the only way back out is `readFile`.
 */
function fakeSandbox(options: { readonly graderShell?: "present" | "missing" } = {}): DockerSmokeSandbox & {
  readonly files: Map<string, string>;
  readonly ran: string[];
} {
  const files = new Map<string, string>();
  const ran: string[] = [];
  return {
    files,
    ran,
    async run(command) {
      ran.push([command.command, ...command.args].join(" "));
      if (command.command === "bash" && options.graderShell !== "missing") {
        return { exitCode: 0, stdout: "ok", stderr: "" };
      }
      return { exitCode: 127, stdout: "", stderr: `${command.command}: not found` };
    },
    async writeFile(filePath, content) {
      files.set(filePath, content);
    },
    async readFile(filePath) {
      const value = files.get(filePath);
      if (value === undefined) {
        throw new Error(`Docker read failed for ${filePath}: No such file or directory`);
      }
      return value;
    }
  };
}

describe("Docker smoke fixture", () => {
  let taskDir = "";

  beforeEach(async () => {
    taskDir = await mkdtemp(path.join(tmpdir(), "omega-docker-smoke-fixture-"));
    await writeFile(
      path.join(taskDir, "run-tests.sh"),
      "#!/usr/bin/env bash\nset -euo pipefail\ntest \"$(cat answer.txt)\" = \"omega\"\n",
      "utf8"
    );
  });

  afterEach(async () => {
    await rm(taskDir, { recursive: true, force: true });
  });

  it("accepts an image whose bash answers the probe", async () => {
    const sandbox = fakeSandbox();
    await expect(assertDockerSmokeGraderShell(sandbox, "debian:bookworm-slim")).resolves.toBeUndefined();
    expect(sandbox.ran).toEqual(["bash -lc printf ok"]);
  });

  it("names the image, the grader command and a working alternative when bash is missing", async () => {
    const sandbox = fakeSandbox({ graderShell: "missing" });
    await expect(assertDockerSmokeGraderShell(sandbox, "alpine:latest")).rejects.toThrow(
      /alpine:latest has no bash on PATH/u
    );
    await expect(assertDockerSmokeGraderShell(sandbox, "alpine:latest")).rejects.toThrow(
      /Terminal-Bench runs 'bash run-tests\.sh' inside the container/u
    );
    // The acceptance's negative half: a refusal must not be a licence to fetch or build anything.
    await expect(assertDockerSmokeGraderShell(sandbox, "alpine:latest")).rejects.toThrow(
      /Nothing was built and nothing was pulled/u
    );
  });

  it("seeds the grader and the answer into the container and proves the read-back", async () => {
    const sandbox = fakeSandbox();
    const proof = await proveDockerSmokeContainer({ sandbox, taskDir, expectedAnswer: "omega" });

    expect(proof).toMatchObject({ seeded: ["run-tests.sh", "answer.txt"], roundTripPassed: true, answer: "omega" });
    // The container holds exactly the two public fixture files — never the task directory itself.
    expect([...sandbox.files.keys()].sort()).toEqual(["answer.txt", "run-tests.sh"]);
    expect(sandbox.files.get("run-tests.sh")).toContain("test \"$(cat answer.txt)\" = \"omega\"");
  });

  it("reports a failed round trip honestly rather than throwing", async () => {
    const sandbox = fakeSandbox();
    const original = sandbox.writeFile.bind(sandbox);
    // A container that silently drops the write: the proof must say so, not claim success.
    sandbox.writeFile = async (filePath, content) => {
      if (filePath === "answer.txt") return;
      await original(filePath, content);
    };

    const proof = await proveDockerSmokeContainer({ sandbox, taskDir, expectedAnswer: "omega" });
    expect(proof.roundTripPassed).toBe(false);
    expect(proof.answer).toBe("");
  });
});
