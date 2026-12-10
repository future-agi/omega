/**
 * Tests for the machine-exec sandbox provider - THE DOOR into a per-tenant machine.
 *
 * The claim under test, end to end and against real infrastructure:
 *
 *   a. `packages/core/provisioners/machine-images/omega-agent.Dockerfile` builds an AGENT-READY image (node, git,
 *      python3, a C toolchain, the built Omega runtime and the `omega` CLI inside).
 *   b. The REAL machine plane (warm pool + command driver + the shipped reference provisioner)
 *      boots a machine from that image and binds it to tenant `acme`.
 *   c. `createMachineExecSandboxProvider` on that machine passes the SAME executed conformance
 *      suite the local and container providers pass - `report.failed === 0`, no case skipped.
 *   d. AGENT-SHAPED WORK runs inside the machine: interpreters answer, a seeded node script
 *      executes, git makes a real commit, an artifact comes out hash-verified, `omega --version`
 *      answers from inside the room. A timed-out exec is killed INSIDE the machine, not just on
 *      the host side of the docker CLI.
 *   e. Workspace confinement is enforced at the provider API (and the NON-isolation of two
 *      workspaces inside one machine is asserted honestly, because that is the documented truth).
 *   f. `pool.release()` destroys the machine; the container is provably gone.
 *
 * Docker-dependent throughout: the whole live block skips LOUDLY when Docker is absent
 * (`OMEGA_MACHINE_EXEC_DOCKER_TEST=0` forces the skip; `=1`, set in CI, makes a missing Docker a failure). Cleanup is label-scoped to THIS run's
 * ownership nonce, so no unrelated container is ever touched. The built image is deliberately
 * kept (it is the docker layer cache that makes the next run cheap); it carries the
 * `omega.multinode.demo=1` label for identification.
 */
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, describe, expect, it } from "vitest";

import { createArtifactFs } from "./harness-os-artifact-fs.js";
import { createGroundTruthContract } from "./harness-os-contracts.js";
import type { MemoryEvent } from "./harness-os-memory-event-log.js";
import {
  createCommandPlanExecutor,
  OMEGA_AGENT_TASK_PROTOCOL,
  OMEGA_MANAGED_TASK_LINEAGE_PROTOCOL,
  type ManagedTaskExecutionContext,
  type ManagedTaskRecord,
  type ManagedVerifyInput,
  type TaskStepResult
} from "./harness-os-managed-agents.js";
import { createCommandOracle, createRealityHarness } from "./harness-os-reality-harness.js";
import {
  CORE_CONFORMANCE_CASES,
  runSandboxConformance
} from "./harness-os/sandbox-conformance/index.js";
import type { SandboxProvider } from "./harness-os-sandbox.js";
import {
  createCommandMachineDriver,
  createMachineExecSandboxProvider,
  createMachineJsonlStore,
  createWarmMachinePool,
  type MachineClaim,
  type WarmMachinePool
} from "./harness-os-machine.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..", "..");
const REFERENCE_PROVISIONER = path.resolve(HERE, "..", "provisioners", "docker-machine.mjs");
// Resolved from the provisioner's own directory, not from the repo root. The image template and the
// provisioner that boots it move together and ship together (`@omega/core` packs `provisioners`), so
// anchoring here is what stops the next relocation from silently breaking this build.
const DOCKERFILE = path.resolve(HERE, "..", "provisioners", "machine-images", "omega-agent.Dockerfile");
/** Stable tag: the docker layer cache under it is what keeps re-runs cheap. */
const IMAGE_TAG = "omega-agent:multinode-a1";
const RUN_NONCE = `omega-machine-exec-test-${Date.now().toString(36)}`;

function docker(args: readonly string[], timeout = 120_000): string {
  return execFileSync("docker", [...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout
  }).trim();
}

function dockerAvailable(): boolean {
  if (process.env["OMEGA_MACHINE_EXEC_DOCKER_TEST"] === "0") {
    return false;
  }
  try {
    docker(["version", "--format", "{{.Server.Version}}"], 15_000);
    return true;
  } catch {
    return false;
  }
}

const liveEnabled = dockerAvailable();

describe.skipIf(!liveEnabled)("machine-exec: the door into a per-tenant machine", () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), "omega-machine-exec-"));
  let pool: WarmMachinePool | undefined;
  let claim: MachineClaim | undefined;
  let provider: SandboxProvider | undefined;

  afterAll(async () => {
    // Belt: release through the plane, so the durable record reaches `terminated` too.
    if (pool !== undefined && claim !== undefined) {
      await pool.release(claim.record.machineId).catch(() => undefined);
    }
    // Braces: label-scoped removal of anything this RUN's nonce created, even on failure. Never
    // touches the owner's unrelated containers (the filter is this run's unique nonce).
    try {
      const ids = docker(["ps", "-aq", "--filter", `label=omega.machine.nonce=${RUN_NONCE}`], 60_000)
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      if (ids.length > 0) {
        execFileSync("docker", ["rm", "-f", ...ids], { stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 });
      }
    } catch {
      // Best effort.
    }
    rmSync(stateDir, { recursive: true, force: true });
  }, 300_000);

  it("a. builds the agent-ready image for real (docker build, layer-cached across runs)", async () => {
    // Long uncached builds must leave the worker free to acknowledge Vitest's task-update RPCs.
    // Keep the real Docker build and its existing deadline; blocking here exceeds the RPC deadline.
    await promisify(execFile)(
      "docker",
      ["build", "-f", DOCKERFILE, "-t", IMAGE_TAG, REPO_ROOT],
      { timeout: 2_100_000 }
    );
    const inspected = docker(["image", "inspect", IMAGE_TAG, "--format", "{{.Id}}"]);
    expect(inspected).toMatch(/^sha256:/u);
  }, 2_400_000);

  it("b. boots a machine from that image through the REAL pool and claims it for acme", async () => {
    const driver = createCommandMachineDriver({
      command: process.execPath,
      args: [REFERENCE_PROVISIONER],
      isolationClass: "container",
      kind: "docker-reference",
      timeoutMs: 180_000
    });
    const store = createMachineJsonlStore({ filePath: path.join(stateDir, "machines.jsonl") });
    pool = createWarmMachinePool({
      driver,
      store,
      ownershipNonce: RUN_NONCE,
      policies: [{ templateId: IMAGE_TAG, region: "local", minWarm: 0, maxWarm: 2 }],
      provisionTimeoutMs: 180_000
    });
    claim = await pool.claim("acme", { templateId: IMAGE_TAG, region: "local" });
    expect(claim.record.tenantId).toBe("acme");
    expect(claim.record.state).toBe("bound");
    expect(claim.record.providerRef).toBeTruthy();

    provider = createMachineExecSandboxProvider({ machine: claim.record });
    expect(provider.kind).toBe("machine-exec");
    // The workspace is INSIDE the machine, not on the host: the capability must be absent.
    expect(provider.supportsHostWorkspaceFilesystem).toBeUndefined();
  }, 300_000);

  it("c. passes the SAME executed conformance suite the local and container providers pass", async () => {
    expect(provider).toBeDefined();
    const report = await runSandboxConformance(provider as SandboxProvider, {
      label: "machine-exec",
      timeoutKillMs: 3_000
    });
    // Vacuous-pass guard: every core case actually ran.
    expect(report.cases.length).toBe(CORE_CONFORMANCE_CASES.length);
    const failures = report.cases
      .filter((c) => !c.ok)
      .map((c) => `${c.name}: ${c.detail}`)
      .join(" | ");
    expect(report.failed, failures).toBe(0);
    expect(report.kind).toBe("machine-exec");
  }, 600_000);

  it("d. runs AGENT-SHAPED work inside the machine", async () => {
    expect(provider).toBeDefined();
    const p = provider as SandboxProvider;
    const ws = await p.createWorkspace({
      prefix: "agent",
      files: {
        "data/input.txt": "21\n",
        "hello.mjs":
          "import { readFileSync } from 'node:fs';\n" +
          "const n = Number(readFileSync('data/input.txt', 'utf8').trim());\n" +
          "console.log(`agent:${n * 2}`);\n"
      }
    });
    try {
      // The interpreters the image promises are really there, answering from inside the room.
      const node = await p.exec(ws, { command: "node", args: ["--version"] });
      expect(node.exitCode, node.stderr).toBe(0);
      expect(node.stdout).toMatch(/^v22\./u);
      const git = await p.exec(ws, { command: "git", args: ["--version"] });
      expect(git.exitCode, git.stderr).toBe(0);
      expect(git.stdout).toMatch(/git version/u);
      const python = await p.exec(ws, { command: "python3", args: ["--version"] });
      expect(python.exitCode, python.stderr).toBe(0);
      expect(`${python.stdout}${python.stderr}`).toMatch(/Python 3/u);

      // A seeded script runs against a seeded data file - files and exec share one workspace.
      const ran = await p.exec(ws, { command: "node", args: ["hello.mjs"] });
      expect(ran.exitCode, ran.stderr).toBe(0);
      expect(ran.stdout.trim()).toBe("agent:42");

      // A REAL git commit in the workspace.
      const committed = await p.exec(ws, {
        command: "sh",
        args: [
          "-c",
          "git init -q . && git add -A && " +
            'git -c user.email=agent@omega.local -c user.name="Omega Agent" commit -q -m "agent work" && ' +
            "git rev-parse HEAD"
        ]
      });
      expect(committed.exitCode, committed.stderr).toBe(0);
      expect(committed.stdout.trim()).toMatch(/^[0-9a-f]{40}$/u);

      // An artifact produced by in-machine work comes out hash-verified.
      const wrote = await p.exec(ws, {
        command: "sh",
        args: ["-c", "mkdir -p out && node hello.mjs > out/result.txt"]
      });
      expect(wrote.exitCode, wrote.stderr).toBe(0);
      const artifactRoot = mkdtempSync(path.join(os.tmpdir(), "omega-machine-exec-artifacts-"));
      try {
        const artifactFs = createArtifactFs({ root: artifactRoot });
        const refs = await p.collectArtifacts(ws, ["out/result.txt"], artifactFs, { label: "nightly-report" });
        expect(refs.length).toBe(1);
        expect(refs[0]!.metadata).toMatchObject({ relativePath: "out/result.txt", sourceLabel: "nightly-report" });
        expect(await artifactFs.getText(refs[0]!)).toBe("agent:42\n");
        expect((await artifactFs.verify(refs[0]!)).status).toBe("verified");
      } finally {
        rmSync(artifactRoot, { recursive: true, force: true });
      }

      // The omega CLI made it into the image; it must answer from inside the machine.
      const omega = await p.exec(ws, { command: "omega", args: ["--version"], timeoutMs: 60_000 });
      expect(omega.exitCode, omega.stderr).toBe(0);
      expect(omega.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/u);
    } finally {
      await p.destroyWorkspace(ws).catch(() => undefined);
    }
  }, 600_000);

  it("d2. a timed-out exec is killed INSIDE the machine, not merely abandoned there", async () => {
    expect(provider).toBeDefined();
    expect(claim).toBeDefined();
    const p = provider as SandboxProvider;
    const containerRef = (claim as MachineClaim).record.providerRef as string;
    const ws = await p.createWorkspace();
    try {
      const startedAt = Date.now();
      const result = await p.exec(ws, { command: "sh", args: ["-c", "sleep 507"], timeoutMs: 1_500 });
      const elapsed = Date.now() - startedAt;
      expect(result.timedOut).toBe(true);
      expect(result.exitCode).not.toBe(0);
      expect(result.signal).toBeDefined();
      expect(elapsed).toBeLessThan(20_000);
      // The decisive half: the process is gone INSIDE the container. exec() awaits the
      // in-container group kill before resolving, so this scan is deterministic, not a race.
      const survivors = docker([
        "exec",
        containerRef,
        "sh",
        "-c",
        'for d in /proc/[0-9]*; do tr "\\0" " " < "$d/cmdline" 2>/dev/null; echo; done'
      ]);
      expect(survivors).not.toContain("sleep 507");
    } finally {
      await p.destroyWorkspace(ws).catch(() => undefined);
    }
  }, 120_000);

  it("e. two workspaces in ONE machine: the provider API confines each to its own root", async () => {
    expect(provider).toBeDefined();
    const p = provider as SandboxProvider;
    const wsA = await p.createWorkspace({ prefix: "wsa", files: { "secret-a.txt": "tenant-file-A" } });
    const wsB = await p.createWorkspace({ prefix: "wsb", files: { "own-b.txt": "tenant-file-B" } });
    const aDirName = path.posix.basename(wsA.rootDir);
    try {
      // Relative traversal out of B is rejected at the API: exec cwd...
      await expect(
        p.exec(wsB, { command: "true", cwd: `../${aDirName}` })
      ).rejects.toMatchObject({ code: "path_escape" });
      // ...artifact patterns (a `../` literal matches nothing, exactly like the local provider)...
      const artifactRoot = mkdtempSync(path.join(os.tmpdir(), "omega-machine-exec-iso-"));
      try {
        const artifactFs = createArtifactFs({ root: artifactRoot });
        expect(await p.collectArtifacts(wsB, [`../${aDirName}/secret-a.txt`], artifactFs)).toHaveLength(0);
        // ...and a glob walk from B never leaves B's root.
        expect(await p.collectArtifacts(wsB, ["**/secret-a.txt"], artifactFs)).toHaveLength(0);
      } finally {
        rmSync(artifactRoot, { recursive: true, force: true });
      }

      // HONESTY CLAUSE: within one machine the filesystem is shared - code running in the room CAN
      // read a sibling workspace by absolute path. That is the documented boundary (the tenant
      // boundary is the machine), and this assertion keeps the docs from overclaiming.
      const shared = await p.exec(wsB, { command: "cat", args: [`${wsA.rootDir}/secret-a.txt`] });
      expect(shared.exitCode).toBe(0);
      expect(shared.stdout).toBe("tenant-file-A");

      // destroyWorkspace removes ONLY its own directory; the sibling and the machine survive.
      await p.destroyWorkspace(wsB);
      const bGone = await p.exec(wsA, { command: "sh", args: ["-c", `[ -e ${wsB.rootDir} ] && echo present || echo absent`] });
      expect(bGone.stdout.trim()).toBe("absent");
      const aIntact = await p.exec(wsA, { command: "cat", args: ["secret-a.txt"] });
      expect(aIntact.exitCode).toBe(0);
      expect(aIntact.stdout).toBe("tenant-file-A");
    } finally {
      await p.destroyWorkspace(wsA).catch(() => undefined);
      await p.destroyWorkspace(wsB).catch(() => undefined);
    }
  }, 300_000);

  it("e2. BINARY BYTES through the door: seed + collect round-trip is byte-identical, hash-proven", async () => {
    expect(provider).toBeDefined();
    const p = provider as SandboxProvider;
    // Deliberately hostile payload: embedded NULs, bytes >0x7F, an invalid-UTF8 sequence, and a
    // random body — anything a text-assuming pipe would corrupt.
    const payload = Buffer.concat([
      Buffer.from([0x00, 0xff, 0xfe, 0x80, 0x7f, 0x00]),
      randomBytes(4096),
      Buffer.from([0x00]),
      Buffer.from("tail-after-nul-💥", "utf8"),
      Buffer.from([0xc3, 0x28])
    ]);
    const sha = createHash("sha256").update(payload).digest("hex");
    const ws = await p.createWorkspace({ prefix: "bin", files: { "data/blob.bin": payload } });
    const artifactRoot = mkdtempSync(path.join(os.tmpdir(), "omega-machine-exec-bin-"));
    try {
      // The bytes AT REST inside the machine hash to the seeded payload (seeding was binary-safe)…
      const inMachine = await p.exec(ws, {
        command: "sh",
        args: ["-c", 'sha256sum -- data/blob.bin | cut -d" " -f1']
      });
      expect(inMachine.exitCode, inMachine.stderr).toBe(0);
      expect(inMachine.stdout.trim()).toBe(sha);
      // …and the harvest back out is byte-identical (collection was binary-safe too).
      const artifactFs = createArtifactFs({ root: artifactRoot });
      const refs = await p.collectArtifacts(ws, ["data/blob.bin"], artifactFs);
      expect(refs).toHaveLength(1);
      expect(refs[0]?.sha256).toBe(sha);
      const collected = Buffer.from(await artifactFs.get(refs[0]!));
      expect(collected.length).toBe(payload.length);
      expect(collected.equals(payload)).toBe(true);
    } finally {
      rmSync(artifactRoot, { recursive: true, force: true });
      await p.destroyWorkspace(ws).catch(() => undefined);
    }
  }, 120_000);

  it("e3. verification completion: the declared artifact intent turns the host-argv false negative into an honest in-venue pass", async () => {
    expect(provider).toBeDefined();
    expect(claim).toBeDefined();
    const p = provider as SandboxProvider;
    const containerRef = (claim as MachineClaim).record.providerRef as string;
    const ws = await p.createWorkspace({ prefix: "verify" });
    const artifactRoot = mkdtempSync(path.join(os.tmpdir(), "omega-machine-exec-verify-"));
    const marker = "oracle-truth-through-the-machine-door\n";
    const markerSha = createHash("sha256").update(marker, "utf8").digest("hex");
    try {
      const artifactFs = createArtifactFs({ root: artifactRoot });
      // THE one pre-registered strong execution oracle, exactly as `createHarnessOs` wires it: argv
      // from subject metadata, executed by the REAL command oracle (child_process on this host).
      const reality = createRealityHarness();
      reality.register(
        createCommandOracle({
          id: "harness-os-command-oracle",
          commandOf: (oracleCtx) => {
            const command = oracleCtx.subject.metadata?.["command"];
            return Array.isArray(command) && command.length > 0 && command.every((part) => typeof part === "string")
              ? { command: command as string[] }
              : undefined;
          }
        })
      );
      const contract = createGroundTruthContract({
        subjectKind: "managed-step",
        requiredTrustTier: "strong",
        allowedOracleKinds: ["execution"]
      });

      const verifyInputs: ManagedVerifyInput[] = [];
      const hostArgvExitCodes: (number | null)[] = [];
      const inVenueStatuses: string[] = [];
      const committed: TaskStepResult[] = [];
      let memorySequence = 0;
      const task: ManagedTaskRecord = {
        protocol: OMEGA_AGENT_TASK_PROTOCOL,
        id: "task-machine-verify",
        agentId: "managed-machine-verify-agent",
        ownerAccountId: "account-machine-verify",
        title: "Machine-venue verification completion",
        status: "running",
        cursor: 0,
        input: {
          kind: "command-plan",
          steps: [
            {
              command: "sh",
              args: ["-c", `printf '%s' "$1" > out.txt`, "sh", marker],
              expectArtifact: "out.txt"
            }
          ]
        },
        lineage: {
          protocol: OMEGA_MANAGED_TASK_LINEAGE_PROTOCOL,
          treeId: "tree-machine-verify",
          rootTaskId: "task-machine-verify",
          nodeId: "root",
          kind: "root",
          depth: 0,
          childOrdinal: 0,
          path: ["root"]
        },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        stepResults: [],
        spend: { costUsd: 0, tokens: 0 },
        metadata: {}
      } as unknown as ManagedTaskRecord;
      const ctx = {
        task,
        spec: {
          id: task.agentId,
          sandboxPolicy: { kind: "container" },
          approvalPolicy: { riskyActions: "deny" }
        },
        workspace: ws,
        sandbox: p,
        artifacts: artifactFs,
        appendMemory: () => ({ id: `memory-${++memorySequence}` }) as MemoryEvent,
        requestApproval: async () => ({ status: "approved" as const }),
        commitStep: async (step: TaskStepResult) => {
          committed.push(step);
        },
        // The EE host realization this core seam exists for, mirrored faithfully: when the venue is a
        // machine and the declarative intent is present, hand the SAME strong oracle an argv that
        // reaches the real venue (docker exec, positional parameters — the task-authored path is never
        // interpolated into script text). Everything still goes THROUGH the one reality harness.
        verify: async (input: ManagedVerifyInput) => {
          verifyInputs.push(input);
          // The historical host argv, run for real on THIS host: the demonstrated false negative.
          const hostRun = spawnSync(input.command[0]!, input.command.slice(1), {
            stdio: ["ignore", "pipe", "pipe"],
            timeout: 30_000
          });
          hostArgvExitCodes.push(hostRun.status);
          if (input.artifact === undefined) {
            throw new Error("machine-venue verify without declarative artifact intent");
          }
          const abs = `${ws.rootDir}/${input.artifact.relativePath}`;
          // NOTE (executed finding): POSIX `test` has NO `--` end-of-options — `test -f -- "$1"` is a
          // three-argument form whose $2 is not a binary primary and FAILS even for an existing file.
          // The positional-parameter quoting alone is the injection guard: `test -f "$1"` is safe for
          // any path (including one starting with `-`, the two-argument unary form).
          const existsArgv = ["docker", "exec", containerRef, "sh", "-c", 'test -f "$1"', "sh", abs];
          const existsReceipt = await reality.verify({
            subject: {
              kind: "managed-step",
              id: `${input.subjectId}:exists`,
              metadata: { command: existsArgv, venue: "machine", machineRef: containerRef }
            },
            contract
          });
          inVenueStatuses.push(existsReceipt.status);
          if (input.artifact.sha256 === undefined) {
            return existsReceipt;
          }
          const contentArgv = [
            "docker",
            "exec",
            containerRef,
            "sh",
            "-c",
            'test "$(sha256sum -- "$1" | cut -d" " -f1)" = "$2"',
            "sh",
            abs,
            input.artifact.sha256
          ];
          const contentReceipt = await reality.verify({
            subject: {
              kind: "managed-step",
              id: input.subjectId,
              metadata: { command: contentArgv, venue: "machine", machineRef: containerRef }
            },
            contract
          });
          inVenueStatuses.push(contentReceipt.status);
          return contentReceipt;
        }
      } as unknown as ManagedTaskExecutionContext;

      const outcome = await createCommandPlanExecutor().executeTask(ctx);

      // The task COMPLETES: the machine-venue artifact check passed honestly, in the venue.
      expect(outcome.kind).toBe("completed");
      expect(committed).toHaveLength(1);
      expect(committed[0]?.status).toBe("passed");
      expect(committed[0]?.receiptStatus).toBe("passed");
      // The harvest ran IN-MACHINE and the store holds the exact marker bytes.
      expect(committed[0]?.artifactRefs[0]?.sha256).toBe(markerSha);
      // The executor sent BOTH realizations: the byte-identical host argv AND the declarative intent.
      expect(verifyInputs).toHaveLength(1);
      expect(verifyInputs[0]?.command[0]).toBe(process.execPath);
      expect(verifyInputs[0]?.command[1]).toBe("-e");
      expect(verifyInputs[0]?.command[3]).toBe(`${ws.rootDir}/out.txt`);
      expect(verifyInputs[0]?.artifact).toEqual({ relativePath: "out.txt", sha256: markerSha });
      // The demonstrated false negative: the host argv, executed for real on the host, exits nonzero
      // (the workspace root exists only INSIDE the machine) — exactly what failed receipts silently
      // recorded before this seam.
      expect(hostArgvExitCodes).toEqual([1]);
      // Both in-venue realizations passed through the SAME strong oracle: exists AND content.
      expect(inVenueStatuses).toEqual(["passed", "passed"]);
    } finally {
      rmSync(artifactRoot, { recursive: true, force: true });
      await p.destroyWorkspace(ws).catch(() => undefined);
    }
  }, 300_000);

  it("f. release() destroys the machine: the container is provably gone", async () => {
    expect(pool).toBeDefined();
    expect(claim).toBeDefined();
    const machineId = (claim as MachineClaim).record.machineId;
    await (pool as WarmMachinePool).release(machineId);
    const remaining = docker(["ps", "-aq", "--filter", `label=omega.machine.id=${machineId}`], 60_000);
    expect(remaining).toBe("");
    // And the door now says so instead of pretending: a fresh workspace cannot be created.
    await expect((provider as SandboxProvider).createWorkspace()).rejects.toThrowError();
  }, 300_000);
});

describe.skipIf(liveEnabled)("machine-exec (skipped)", () => {
  it("reports loudly that the door was NOT proven against a real machine in this run", () => {
    // eslint-disable-next-line no-console
    console.warn(
      "[machine-exec] LIVE PROOF SKIPPED: Docker is unavailable (or OMEGA_MACHINE_EXEC_DOCKER_TEST=0). " +
        "The agent image was NOT built and the machine-exec provider was NOT exercised in this run."
    );
    // CI sets OMEGA_MACHINE_EXEC_DOCKER_TEST=1: there the live proof is REQUIRED, so a missing Docker
    // daemon fails the run instead of skipping it.
    expect(
      process.env["OMEGA_MACHINE_EXEC_DOCKER_TEST"],
      "OMEGA_MACHINE_EXEC_DOCKER_TEST=1 requires the live machine-exec proof, but Docker is unavailable"
    ).not.toBe("1");
    expect(liveEnabled).toBe(false);
  });
});
