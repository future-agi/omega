// The attached Docker exec sandbox settles a command when its local client exits, after a short drain of the pipes,
// so a background process that keeps stdout or stderr open does not hold the call. A stand-in `docker` executable
// runs the exec's script with the host's bash, which leaves the background process in the client's place.
import { execFileSync } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TerminalBenchDockerExecSandbox } from "./docker-workspace.js";

let root: string;
let dockerExecutable: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "omega-bench-bgpipe-"));
  dockerExecutable = path.join(root, "docker");
  // `docker exec -i [-e K=V ...] <container> bash -lc <script>`: run <script> here; anything else succeeds silently.
  await writeFile(dockerExecutable, [
    "#!/bin/bash",
    "if [ \"$1\" = exec ]; then",
    "  script=\"${@: -1}\"",
    "  exec bash -c \"$script\"",
    "fi",
    "exit 0"
  ].join("\n"), "utf8");
  await chmod(dockerExecutable, 0o755);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function sandbox(): TerminalBenchDockerExecSandbox {
  return new TerminalBenchDockerExecSandbox({
    containerName: "attached-source",
    dockerExecutable,
    initialCwd: root,
    fallbackCwd: root,
    discoverReadOnlyAssets: false,
    integrityPolicy: { forbiddenPathTokens: [], readOnlyPathTokens: [], readOnlyAssetPathTokens: [] }
  });
}

const killMarked = (marker: string): void => {
  try {
    execFileSync("pkill", ["-x", "-f", marker.replace(".", "\\.")]);
  } catch {
    // no match
  }
};

describe("attached Docker exec: background pipe holders", () => {
  it("returns the shell result of a command that leaves a background process holding the pipes", async () => {
    const marker = "sleep 300.457";
    const started = Date.now();
    try {
      const result = await sandbox().run({ command: "bash", args: ["-c", `${marker} & echo started`], timeoutMs: 60_000 });
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(result.stdout).toBe("started\n");
      expect(result.exitCode).toBe(0);
      expect(result.timedOut).toBe(false);
    } finally {
      killMarked(marker);
    }
  }, 10_000);

  it("keeps the exit code and both streams of a plain command", async () => {
    const result = await sandbox().run({ command: "bash", args: ["-c", "printf 'a\\nb\\n'; printf 'e1\\n' >&2; exit 3"], timeoutMs: 60_000 });
    expect(result.exitCode).toBe(3);
    expect(result.stdout).toBe("a\nb\n");
    expect(result.stderr).toBe("e1\n");
  }, 10_000);

  it("keeps the full output of a command that pauses between lines", async () => {
    const result = await sandbox().run({ command: "bash", args: ["-c", "echo one; sleep 0.1; echo two"], timeoutMs: 60_000 });
    expect(result.stdout).toBe("one\ntwo\n");
    expect(result.exitCode).toBe(0);
  }, 10_000);

  it("reports a cancel with exit code 130", async () => {
    // The stand-in client's own child keeps running after the cancel (a real client's exit ends the exec's stream).
    const marker = "sleep 30.789";
    const controller = new AbortController();
    try {
      const pending = sandbox().run({ command: "bash", args: ["-c", marker], signal: controller.signal, timeoutMs: 60_000 });
      setTimeout(() => controller.abort(), 300);
      const result = await pending;
      expect(result.cancelled).toBe(true);
      expect(result.exitCode).toBe(130);
    } finally {
      killMarked(marker);
    }
  }, 10_000);
});
