/**
 * LIVE: the `frozen` state against a real cgroup freezer (`docker pause`), two tenants, a restart and
 * recovery. Opt-in: `OMEGA_TEST_LIVE_DOCKER=1` (or the CI live-container job's `OMEGA_SANDBOX_DOCKER_LIVE=1`)
 * and a reachable Docker. The image is `OMEGA_TEST_LIVE_DOCKER_IMAGE`, else the CI job's
 * `OMEGA_TEST_DOCKER_IMAGE`, else `alpine:3.20`. Each workspace is a REAL local
 * provider directory bind-mounted into its own long-running container; commands run with `docker exec`.
 * Set `OMEGA_TEST_LIVE_DOCKER_BASE` to a directory the Docker host can bind-mount (on macOS with Colima,
 * somewhere under your home directory); it defaults to the OS temp directory.
 *
 * What it proves, with the host's own readings (`docker inspect`, the counter file on the host):
 * - a frozen sandbox's background process stops and keeps its memory: the counter does not move while
 *   frozen and continues from the same value after unfreeze (it is not restarted);
 * - work on it is refused with `frozen`, while another tenant's sandbox keeps running and executing;
 * - after a restart, the binding is fenced, and `recover` re-asserts the freeze before it lands `frozen`;
 * - hibernating a frozen sandbox removes its container and keeps its files; destroy leaves nothing.
 */
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createArtifactFs, type ArtifactFS } from "../../harness-os-artifact-fs.js";
import {
  createLocalSandboxProvider,
  type SandboxExecInput,
  type SandboxExecResult,
  type SandboxProvider,
  type SandboxWorkspace
} from "../../harness-os-sandbox.js";
import { createManagedSandbox, type ManagedSandbox } from "./index.js";

const IMAGE = process.env.OMEGA_TEST_LIVE_DOCKER_IMAGE ?? process.env.OMEGA_TEST_DOCKER_IMAGE ?? "alpine:3.20";
const LABEL = "omega.sbcore.live-test";

function dockerAvailable(): boolean {
  if (process.env.OMEGA_TEST_LIVE_DOCKER !== "1" && process.env.OMEGA_SANDBOX_DOCKER_LIVE !== "1") return false;
  try {
    execFileSync("docker", ["version", "--format", "{{.Server.Version}}"], { stdio: "pipe", timeout: 15_000 });
    return true;
  } catch {
    return false;
  }
}

function docker(args: readonly string[], timeoutMs = 60_000): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile("docker", [...args], { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      const code = error === null ? 0 : typeof (error as { code?: unknown }).code === "number" ? ((error as { code: number }).code) : 1;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

const containerOf = (workspace: SandboxWorkspace): string =>
  `omega-sbcore-live-${createHash("sha256").update(workspace.id).digest("hex").slice(0, 16)}`;

async function paused(workspace: SandboxWorkspace): Promise<boolean | undefined> {
  const inspected = await docker(["inspect", "--format", "{{.State.Paused}}", containerOf(workspace)]);
  return inspected.code === 0 ? inspected.stdout.trim() === "true" : undefined;
}

/** The local provider's directories, each with its own long-running container and a real cgroup freeze. */
function containerProvider(base: SandboxProvider): SandboxProvider {
  const uid = typeof process.getuid === "function" ? `${process.getuid()}:${process.getgid?.() ?? 0}` : "1000:1000";
  return new Proxy(base, {
    get(target, prop, receiver) {
      if (prop === "createWorkspace") {
        return async (spec: Parameters<SandboxProvider["createWorkspace"]>[0]) => {
          const workspace = await target.createWorkspace(spec);
          const started = await docker(["run", "-d", "--name", containerOf(workspace), "--label", `${LABEL}=1`, "--user", uid,
            "-v", `${workspace.rootDir}:/workspace`, "-w", "/workspace", IMAGE, "sleep", "86400"]);
          if (started.code !== 0) throw new Error(`docker run failed: ${started.stderr.trim()}`);
          return workspace;
        };
      }
      if (prop === "exec") {
        return async (workspace: SandboxWorkspace, input: SandboxExecInput): Promise<SandboxExecResult> => {
          const startedAt = Date.now();
          const result = await docker(["exec", containerOf(workspace), input.command, ...(input.args ?? [])], input.timeoutMs ?? 60_000);
          const durationMs = Date.now() - startedAt;
          return { exitCode: result.code, stdout: result.stdout, stderr: result.stderr, durationMs, timedOut: false, truncated: false,
            evidence: { command: [input.command, ...(input.args ?? [])], exitCode: result.code, durationMs } };
        };
      }
      if (prop === "supportsWorkspaceFreeze") return true;
      if (prop === "freezeWorkspace") {
        return async (workspace: SandboxWorkspace) => {
          const result = await docker(["pause", containerOf(workspace)]);
          if (result.code !== 0 && !/already paused/i.test(result.stderr)) throw new Error(`docker pause: ${result.stderr.trim()}`);
        };
      }
      if (prop === "unfreezeWorkspace") {
        return async (workspace: SandboxWorkspace) => {
          const result = await docker(["unpause", containerOf(workspace)]);
          if (result.code !== 0 && !/is not paused/i.test(result.stderr)) throw new Error(`docker unpause: ${result.stderr.trim()}`);
        };
      }
      if (prop === "destroyWorkspace") {
        return async (workspace: SandboxWorkspace) => {
          await docker(["rm", "-f", containerOf(workspace)]);
          return target.destroyWorkspace(workspace);
        };
      }
      if (prop === "recoverWorkspaceCleanup") {
        // A destroy with an approved base after a restart cleans up through this path.
        return async (workspace: SandboxWorkspace, options: unknown) => {
          await docker(["rm", "-f", containerOf(workspace)]);
          return (target as unknown as { recoverWorkspaceCleanup(w: SandboxWorkspace, o: unknown): Promise<void> }).recoverWorkspaceCleanup(workspace, options);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    }
  }) as SandboxProvider;
}

// The counter is replaced by rename, so a freeze (or a host read) at any instant sees a whole value:
// `echo > counter` truncates first, and a freeze between the truncate and the write keeps an empty file.
const COUNTER = ["sh", ["-c", "nohup sh -c 'i=0; while :; do i=$((i+1)); echo $i > counter.tmp; mv counter.tmp counter; sleep 0.1; done' >/dev/null 2>&1 &"]] as const;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const counter = (workspace: SandboxWorkspace): number => Number(readFileSync(path.join(workspace.rootDir, "counter"), "utf8").trim());

describe.skipIf(!dockerAvailable())("LIVE managed sandbox freeze on a real cgroup (docker pause)", () => {
  let root: string;
  let baseDir: string;
  let artifacts: ArtifactFS;
  const runtime = (tenantId: string): ManagedSandbox =>
    createManagedSandbox({
      provider: containerProvider(createLocalSandboxProvider({ baseDir })),
      artifacts,
      rootDir: path.join(root, "managed"),
      tenantId
    });

  beforeAll(() => {
    const parent = process.env.OMEGA_TEST_LIVE_DOCKER_BASE ?? os.tmpdir();
    mkdirSync(parent, { recursive: true });
    root = mkdtempSync(path.join(parent, "omega-sbcore-live-"));
    baseDir = path.join(root, "workspaces");
    mkdirSync(baseDir);
    artifacts = createArtifactFs({ root: path.join(root, "artifacts") });
  });

  afterAll(async () => {
    const left = await docker(["ps", "-aq", "--filter", `label=${LABEL}=1`]);
    const ids = left.stdout.split("\n").map((line) => line.trim()).filter(Boolean);
    if (ids.length > 0) await docker(["rm", "-f", ...ids]);
    await rm(root, { recursive: true, force: true });
  });

  it("freezes a running process in memory, keeps the other tenant running, and survives a restart", { timeout: 180_000 }, async () => {
    const a = runtime("tenant-a");
    const b = runtime("tenant-b");
    const sa = await a.allocate({ id: "shared" });
    const sb = await b.allocate({ id: "shared" });
    await a.exec("shared", { command: COUNTER[0], args: [...COUNTER[1]] });
    await b.exec("shared", { command: COUNTER[0], args: [...COUNTER[1]] });
    await sleep(800);
    expect(counter(sa.workspace!)).toBeGreaterThan(0);

    const frozen = await a.freeze("shared");
    expect(frozen.state).toBe("frozen");
    expect(await paused(sa.workspace!)).toBe(true);
    const held = counter(sa.workspace!);
    const otherBefore = counter(sb.workspace!);
    await sleep(1_000);
    expect(counter(sa.workspace!)).toBe(held); // no CPU while frozen
    expect(counter(sb.workspace!)).toBeGreaterThan(otherBefore); // tenant B never stopped
    await expect(a.exec("shared", { command: "true" })).rejects.toMatchObject({ code: "frozen" });
    expect((await b.exec("shared", { command: "echo", args: ["b-runs"] })).stdout.trim()).toBe("b-runs");

    // A restart: the binding is fenced, then recovered back to frozen with the freeze re-asserted.
    const restarted = runtime("tenant-a");
    expect(restarted.get("shared")).toMatchObject({ state: "recovery_required" });
    expect(restarted.get("shared")?.frozenAt).toBe(frozen.frozenAt);
    const recovered = await restarted.recover("shared", { approvedBaseDir: baseDir });
    expect(recovered.state).toBe("frozen");
    expect(await paused(sa.workspace!)).toBe(true);
    expect(counter(sa.workspace!)).toBe(held);

    const thawed = await restarted.unfreeze("shared");
    expect(thawed.state).toBe("active");
    expect(await paused(sa.workspace!)).toBe(false);
    await sleep(800);
    const after = counter(sa.workspace!);
    expect(after).toBeGreaterThan(held); // the same process continued...
    expect(after).toBeLessThan(held + 40); // ...from where it stopped, not from 0
    expect((await restarted.exec("shared", { command: "cat", args: ["counter"] })).exitCode).toBe(0);

    // Hibernate a frozen sandbox: the container goes, the files stay; destroy leaves nothing.
    await b.freeze("shared");
    const parked = await b.hibernate("shared");
    expect(parked.state).toBe("hibernated");
    expect(await paused(sb.workspace!)).toBeUndefined();
    const resumed = await b.resume("shared");
    expect(Number((await b.exec("shared", { command: "cat", args: ["counter"] })).stdout.trim())).toBeGreaterThan(0);
    await b.destroy("shared");
    await restarted.destroy("shared", { approvedBaseDir: baseDir });
    expect(await paused(resumed.workspace!)).toBeUndefined();
    const left = await docker(["ps", "-aq", "--filter", `label=${LABEL}=1`]);
    expect(left.stdout.trim()).toBe("");
  });
});
