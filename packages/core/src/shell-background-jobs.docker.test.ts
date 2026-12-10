// Background shell jobs on a real DockerSandbox. Runs where `docker` answers, the debian:bookworm-slim image is present
// and a DockerSandbox can run one blocking command; skipped elsewhere. Unprivileged containers only.
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DockerSandbox, RUN_SHELL_JOBS, createBaselineBashTools, createRunShellJobs, type JsonObject, type ToolExecutionContext } from "./index.js";

const IMAGE = "debian:bookworm-slim";
function dockerReady(): boolean {
  try {
    execFileSync("docker", ["image", "inspect", IMAGE], { stdio: "ignore", timeout: 15_000 });
    return true;
  } catch { return false; }
}
let root = "";
const ready = dockerReady() && await dockerSandboxRuns();
/** A DockerSandbox that cannot start a blocking container cannot start a background one either. */
async function dockerSandboxRuns(): Promise<boolean> {
  const probeRoot = await mkdtemp(path.join(os.tmpdir(), "omega-shell-jobs-docker-probe-"));
  try {
    await chmod(probeRoot, 0o777);
    const probe = await new DockerSandbox({ mode: "docker", image: IMAGE, root: probeRoot, network: "none", inheritEnv: false } as never).run({ command: "true", timeoutMs: 60_000 });
    return probe.exitCode === 0;
  } catch { return false; } finally { await rm(probeRoot, { recursive: true, force: true }); }
}
const containers = () => execFileSync("docker", ["ps", "-a", "-q", "--no-trunc", "--filter", `volume=${path.resolve(root)}`], { encoding: "utf8" }).split("\n").filter(Boolean);

describe.skipIf(!ready)("15: background shell jobs on DockerSandbox", { timeout: 120_000 }, () => {
  beforeAll(async () => {
    const base = path.join(process.cwd(), "..", "..", ".omega", "tmp", "sandbox-tests");
    await mkdir(base, { recursive: true });
    root = await mkdtemp(path.join(base, "omega-shell-jobs-docker-"));
    await chmod(root, 0o777);
  });
  afterAll(async () => { if (root !== "") await rm(root, { recursive: true, force: true }); });

  it("15: shell_kill of a docker job leaves no container behind", async () => {
    const sandbox = new DockerSandbox({ mode: "docker", image: IMAGE, root, network: "none", inheritEnv: false, timeoutMs: 600_000 } as never);
    const jobs = createRunShellJobs();
    const tools = new Map(createBaselineBashTools({ backgroundJobs: true, allowNetwork: false, loginShell: false }).map((tool) => [tool.name, tool]));
    const context = { sandbox, [RUN_SHELL_JOBS]: jobs } as unknown as ToolExecutionContext;
    try {
      const started = await tools.get("shell")!.execute({ command: "echo up; sleep 300 & sleep 300", background: true }, context) as JsonObject;
      expect(started.state).toBe("running");
      const deadline = Date.now() + 60_000;
      let seen = "";
      while (Date.now() < deadline && !seen.includes("up")) {
        seen += String((await tools.get("shell_output")!.execute({ jobId: started.jobId!, waitMs: 1_000 }, context) as JsonObject).stdout);
      }
      expect(seen).toContain("up");
      expect(containers().length).toBe(1);
      const killed = await tools.get("shell_kill")!.execute({ jobId: started.jobId! }, context) as JsonObject;
      expect(killed.state).toBe("killed");
      const gone = Date.now() + 30_000;
      while (Date.now() < gone && containers().length > 0) await new Promise((resolve) => setTimeout(resolve, 250));
      expect(containers()).toEqual([]);
    } finally {
      await jobs.reap({ timeoutMs: 10_000 });
    }
  });
});
