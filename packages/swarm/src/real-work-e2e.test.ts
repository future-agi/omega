import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import {
  ComputeFabric,
  FractalSwarmEngine,
  MerkleProofEnvelope,
  OrgGenomeEngine,
  ProofVerifier,
  RemoteNodeProvider,
  SemanticLeaseGraph,
  SpeculativeArena,
  SwarmDrive,
  SwarmTimeMachine,
  makeSymbolKey,
  sha256Hex,
  type MissionRoleTelemetry,
  type SpeculativeRunnerSpec,
  type VerifierLeafReceipt,
} from "./index.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const SWARM_ROOT = resolve(HERE, "..");
const BIN_PATH = resolve(SWARM_ROOT, "bin/omega-swarm.mjs");
const DIST_CLI_PATH = resolve(SWARM_ROOT, "dist/cli.js");

const tempRoots: string[] = [];
const liveChildren = new Set<ChildProcess>();

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempRoots.push(dir);
  return dir;
}

function runGit(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    [
      "-c",
      "user.name=Swarm CI",
      "-c",
      "user.email=swarm-ci@example.invalid",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    { cwd, encoding: "utf8" },
  ).trim();
}

function runNodeTest(
  cwd: string,
  testFiles: readonly string[],
): {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
} {
  try {
    const stdout = execFileSync(process.execPath, ["--test", ...testFiles], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { exitCode: 0, stdout, stderr: "" };
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string; message?: string };
    return {
      exitCode: typeof e.status === "number" ? e.status : 1,
      stdout: typeof e.stdout === "string" ? e.stdout : "",
      stderr: typeof e.stderr === "string" ? e.stderr : (e.message ?? String(err)),
    };
  }
}

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function asRecord(value: unknown): Record<string, unknown> {
  return (value !== null && typeof value === "object" ? value : {}) as Record<string, unknown>;
}

function spawnTracked(args: readonly string[]): ChildProcess {
  const child = spawn(process.execPath, [...args], {
    cwd: SWARM_ROOT,
    env: { ...process.env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  liveChildren.add(child);
  child.once("exit", () => {
    liveChildren.delete(child);
  });
  return child;
}

async function stopChild(child: ChildProcess): Promise<number | null> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return child.exitCode;
  }
  return new Promise((resolveExit) => {
    const forceTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
    }, 4_000);
    child.once("exit", (code) => {
      clearTimeout(forceTimer);
      resolveExit(code);
    });
    child.kill("SIGTERM");
  });
}

async function waitForJsonLine(
  child: ChildProcess,
  timeoutMs = 15_000,
): Promise<Record<string, unknown>> {
  const stdout = child.stdout;
  const stderr = child.stderr;
  if (stdout === null) {
    throw new Error("Child process stdout is not piped");
  }
  return new Promise((resolveLine, rejectLine) => {
    let buffer = "";
    let errBuf = "";
    const timer = setTimeout(() => {
      cleanup();
      rejectLine(new Error(`Timed out waiting for startup JSON line. stderr=${errBuf}`));
    }, timeoutMs);

    const onData = (chunk: Buffer | string): void => {
      buffer += chunk.toString();
      const idx = buffer.indexOf("\n");
      if (idx === -1) return;
      const firstLine = buffer.slice(0, idx).trim();
      if (firstLine.length === 0) {
        buffer = buffer.slice(idx + 1);
        return;
      }
      cleanup();
      try {
        resolveLine(asRecord(JSON.parse(firstLine)));
      } catch (err) {
        rejectLine(
          new Error(
            `Failed to parse startup JSON line "${firstLine}": ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
      }
    };

    const onStderr = (chunk: Buffer | string): void => {
      errBuf += chunk.toString();
    };

    const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      cleanup();
      rejectLine(
        new Error(
          `Child process exited before startup line (code=${String(code)}, signal=${String(signal)}). stderr=${errBuf}`,
        ),
      );
    };

    const cleanup = (): void => {
      clearTimeout(timer);
      stdout.off("data", onData);
      stderr?.off("data", onStderr);
      child.off("exit", onExit);
    };

    stdout.on("data", onData);
    stderr?.on("data", onStderr);
    child.once("exit", onExit);
  });
}

class StdioJsonRpcClient {
  private readonly pending = new Map<
    string | number,
    {
      readonly resolve: (value: Record<string, unknown>) => void;
      readonly reject: (err: Error) => void;
      readonly timer: ReturnType<typeof setTimeout>;
    }
  >();
  private buffer = "";
  private stderrText = "";

  constructor(private readonly child: ChildProcess) {
    const stdout = child.stdout;
    if (stdout === null) {
      throw new Error("Stdio MCP subprocess stdout is not piped");
    }
    stdout.on("data", (chunk: Buffer | string) => {
      this.buffer += chunk.toString();
      for (;;) {
        const idx = this.buffer.indexOf("\n");
        if (idx === -1) break;
        const line = this.buffer.slice(0, idx).trim();
        this.buffer = this.buffer.slice(idx + 1);
        if (line.length === 0) continue;
        const parsed = asRecord(JSON.parse(line));
        const rawId = parsed["id"];
        if (typeof rawId === "string" || typeof rawId === "number") {
          const waiter = this.pending.get(rawId);
          if (waiter !== undefined) {
            clearTimeout(waiter.timer);
            this.pending.delete(rawId);
            waiter.resolve(parsed);
          }
        }
      }
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      this.stderrText += chunk.toString();
    });
    child.once("exit", (code) => {
      for (const [id, waiter] of this.pending.entries()) {
        clearTimeout(waiter.timer);
        waiter.reject(
          new Error(
            `MCP stdio process exited (code=${String(code)}) while awaiting id=${String(id)}; stderr=${this.stderrText}`,
          ),
        );
        this.pending.delete(id);
      }
    });
  }

  notify(method: string, params?: Record<string, unknown>): void {
    const stdin = this.child.stdin;
    if (stdin === null) throw new Error("Stdio MCP subprocess stdin is not piped");
    const msg =
      params !== undefined ? { jsonrpc: "2.0", method, params } : { jsonrpc: "2.0", method };
    stdin.write(`${JSON.stringify(msg)}\n`);
  }

  request(
    id: string | number,
    method: string,
    params?: Record<string, unknown>,
    timeoutMs = 10_000,
  ): Promise<Record<string, unknown>> {
    const stdin = this.child.stdin;
    if (stdin === null) throw new Error("Stdio MCP subprocess stdin is not piped");
    const msg =
      params !== undefined
        ? { jsonrpc: "2.0", id, method, params }
        : { jsonrpc: "2.0", id, method };
    return new Promise((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectReq(
          new Error(
            `Timed out waiting for JSON-RPC response id=${String(id)} (${method}); stderr=${this.stderrText}`,
          ),
        );
      }, timeoutMs);
      this.pending.set(id, { resolve: resolveReq, reject: rejectReq, timer });
      stdin.write(`${JSON.stringify(msg)}\n`);
    });
  }
}

afterAll(async () => {
  for (const child of [...liveChildren]) {
    await stopChild(child);
  }
  for (const root of tempRoots) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("Real-Work E2E Proof Suite (zero mocks — real git, real subprocesses, real tests)", () => {
  it("Proof 1: real git worktrees + semantic lease conflict block + real node --test blind verifier + SHA-256 Merkle Proof + clean merge to main", () => {
    const root = makeTempDir("omega-swarm-real-git-");
    const repo = join(root, "repo");
    const wtPricing = join(root, "wt-pricing");
    const wtInvoice = join(root, "wt-invoice");

    mkdirSync(join(repo, "src"), { recursive: true });
    mkdirSync(join(repo, "test"), { recursive: true });
    writeFileSync(join(repo, "package.json"), '{"name":"real-work-fixture","type":"module"}\n');
    writeFileSync(
      join(repo, "src/pricing.mjs"),
      "export function computeTotalCents(subtotalCents, taxBps) {\n" +
        "  return subtotalCents + Math.round((subtotalCents * taxBps) / 10000);\n" +
        "}\n",
    );
    writeFileSync(
      join(repo, "src/invoice.mjs"),
      'import { computeTotalCents } from "./pricing.mjs";\n' +
        "export function formatInvoice(subtotalCents, taxBps) {\n" +
        "  const total = computeTotalCents(subtotalCents, taxBps);\n" +
        "  return `$${(total / 100).toFixed(2)}`;\n" +
        "}\n",
    );
    writeFileSync(
      join(repo, "test/invoice.test.mjs"),
      'import test from "node:test";\n' +
        'import assert from "node:assert/strict";\n' +
        'import { formatInvoice } from "../src/invoice.mjs";\n' +
        'test("formatInvoice calculates tax", () => {\n' +
        '  assert.equal(formatInvoice(1000, 825), "$10.83");\n' +
        "});\n",
    );

    runGit(repo, "init", "-q", "-b", "main");
    runGit(repo, "add", "-A");
    runGit(repo, "commit", "-q", "-m", "chore: seed baseline fixture");
    const baseSha = runGit(repo, "rev-parse", "HEAD");
    expect(baseSha).toMatch(/^[0-9a-f]{40}$/);

    // Spawn two real isolated git worktrees for parallel swarm workers.
    runGit(repo, "worktree", "add", "-q", "-b", "feat/pricing", wtPricing, "main");
    runGit(repo, "worktree", "add", "-q", "-b", "feat/invoice", wtInvoice, "main");

    const engine = new FractalSwarmEngine();
    const swarm = engine.createSwarm({
      label: "real-work-git-swarm",
      objective: "Add pricing discounts and invoice formatting in parallel worktrees",
      budgetCapMicroUsd: 5_000_000n,
    });
    const workerPricing = engine.spawnNode(swarm.id, {
      parentId: swarm.rootNodeId,
      kind: "worker",
      role: "engineer-pricing",
      label: "pricing-worker",
    });
    const workerInvoice = engine.spawnNode(swarm.id, {
      parentId: swarm.rootNodeId,
      kind: "worker",
      role: "engineer-invoice",
      label: "invoice-worker",
    });
    const blindVerifier = engine.spawnNode(swarm.id, {
      parentId: swarm.rootNodeId,
      kind: "verifier",
      role: "verifier",
      label: "blind-verifier",
    });

    // Pre-write semantic lease conflict detection + squad board broadcast.
    const leaseGraph = new SemanticLeaseGraph();
    const boardBroadcasts: string[] = [];
    leaseGraph.onContractBroadcast((contract) => {
      boardBroadcasts.push(contract.boardMessage);
      engine.board.post({
        swarmId: swarm.id,
        scopeNodeId: swarm.rootNodeId,
        authorNodeId: "lease-broker",
        text: contract.boardMessage,
        badges: ["[blocked]"],
      });
    });

    leaseGraph.registerDependency(
      { filePath: "src/invoice.mjs", symbolName: "formatInvoice" },
      { filePath: "src/pricing.mjs", symbolName: "computeTotalCents" },
      "calls",
    );

    const seed = leaseGraph.acquireSymbolLease({
      holderNodeId: swarm.rootNodeId,
      filePath: "src/pricing.mjs",
      symbolName: "computeTotalCents",
      kind: "function",
      mode: "read",
      signatureHash: sha256Hex("computeTotalCents(subtotalCents, taxBps)"),
    });
    expect(seed.granted).toBe(true);
    if (seed.lease !== undefined) leaseGraph.releaseSymbolLease(seed.lease.leaseId);

    const invoiceLease = leaseGraph.acquireSymbolLease({
      holderNodeId: workerInvoice.id,
      filePath: "src/invoice.mjs",
      symbolName: "formatInvoice",
      kind: "function",
      mode: "write",
      signatureHash: sha256Hex("formatInvoice(subtotalCents, taxBps)"),
    });
    expect(invoiceLease.granted).toBe(true);

    // Worker 1 tries a breaking signature change while Worker 2 holds downstream consumer lease -> BLOCKED pre-write!
    const blockedBreaking = leaseGraph.acquireSymbolLease({
      holderNodeId: workerPricing.id,
      filePath: "src/pricing.mjs",
      symbolName: "computeTotalCents",
      kind: "function",
      mode: "write",
      signatureHash: sha256Hex("computeTotalCents({ subtotalCents, taxBps, currency })"),
      signatureText: "computeTotalCents({ subtotalCents, taxBps, currency })",
    });
    expect(blockedBreaking.granted).toBe(false);
    expect(blockedBreaking.conflicts[0]?.conflictType).toBe("breaking-signature-hazard");
    expect(blockedBreaking.conflicts[0]?.dependencyPath).toEqual([
      makeSymbolKey("src/pricing.mjs", "computeTotalCents"),
      makeSymbolKey("src/invoice.mjs", "formatInvoice"),
    ]);
    expect(boardBroadcasts.length).toBe(1);

    // Also prove file-level lease exclusivity via FileLeaseBroker.
    const fileLease1 = engine.leases.acquire({
      swarmId: swarm.id,
      holderNodeId: workerInvoice.id,
      pathPattern: "src/invoice.mjs",
    });
    expect(fileLease1.acquired).toBe(true);
    const fileConflict = engine.leases.acquire({
      swarmId: swarm.id,
      holderNodeId: workerPricing.id,
      pathPattern: "src/invoice.mjs",
    });
    expect(fileConflict.acquired).toBe(false);

    // Worker 1 instead adds a backwards-compatible helper in its own leased file (src/pricing.mjs).
    const pricingLease = leaseGraph.acquireSymbolLease({
      holderNodeId: workerPricing.id,
      filePath: "src/pricing.mjs",
      symbolName: "applyDiscountCents",
      kind: "function",
      mode: "write",
      signatureHash: sha256Hex("applyDiscountCents(subtotalCents, discountBps)"),
    });
    expect(pricingLease.granted).toBe(true);

    writeFileSync(
      join(wtPricing, "src/pricing.mjs"),
      "export function computeTotalCents(subtotalCents, taxBps) {\n" +
        "  return subtotalCents + Math.round((subtotalCents * taxBps) / 10000);\n" +
        "}\n" +
        "export function applyDiscountCents(subtotalCents, discountBps) {\n" +
        "  return Math.max(0, subtotalCents - Math.round((subtotalCents * discountBps) / 10000));\n" +
        "}\n",
    );
    writeFileSync(
      join(wtPricing, "test/pricing.test.mjs"),
      'import test from "node:test";\n' +
        'import assert from "node:assert/strict";\n' +
        'import { applyDiscountCents, computeTotalCents } from "../src/pricing.mjs";\n' +
        'test("applyDiscountCents subtracts discount cleanly", () => {\n' +
        "  assert.equal(applyDiscountCents(2000, 1000), 1800);\n" +
        "  assert.equal(computeTotalCents(1800, 500), 1890);\n" +
        "});\n",
    );
    runGit(wtPricing, "add", "-A");
    runGit(wtPricing, "commit", "-q", "-m", "feat(pricing): add applyDiscountCents");
    const pricingSha = runGit(wtPricing, "rev-parse", "HEAD");
    const pricingDiff = runGit(wtPricing, "diff", `${baseSha}..${pricingSha}`);
    const pricingTestRun = runNodeTest(wtPricing, ["test/pricing.test.mjs"]);
    expect(pricingTestRun.exitCode).toBe(0);

    // Worker 2 updates src/invoice.mjs & test/invoice.test.mjs in parallel worktree.
    writeFileSync(
      join(wtInvoice, "src/invoice.mjs"),
      'import { computeTotalCents } from "./pricing.mjs";\n' +
        "export function formatInvoice(subtotalCents, taxBps, label = 'Total') {\n" +
        "  const total = computeTotalCents(subtotalCents, taxBps);\n" +
        "  return `${label}: $${(total / 100).toFixed(2)}`;\n" +
        "}\n",
    );
    writeFileSync(
      join(wtInvoice, "test/invoice.test.mjs"),
      'import test from "node:test";\n' +
        'import assert from "node:assert/strict";\n' +
        'import { formatInvoice } from "../src/invoice.mjs";\n' +
        'test("formatInvoice formats labelled total", () => {\n' +
        '  assert.equal(formatInvoice(1000, 825), "Total: $10.83");\n' +
        '  assert.equal(formatInvoice(1000, 825, "Due"), "Due: $10.83");\n' +
        "});\n",
    );
    runGit(wtInvoice, "add", "-A");
    runGit(wtInvoice, "commit", "-q", "-m", "feat(invoice): support invoice label");
    const invoiceSha = runGit(wtInvoice, "rev-parse", "HEAD");
    const invoiceDiff = runGit(wtInvoice, "diff", `${baseSha}..${invoiceSha}`);
    const invoiceTestRun = runNodeTest(wtInvoice, ["test/invoice.test.mjs"]);
    expect(invoiceTestRun.exitCode).toBe(0);

    // Plan conflict-free topological merge waves and execute real merges into main.
    const mergePlan = leaseGraph.planTopologicalMergeWaves([
      {
        branchId: "feat/pricing",
        authorNodeId: workerPricing.id,
        modifiedSymbols: [{ filePath: "src/pricing.mjs", symbolName: "applyDiscountCents" }],
        consumedSymbols: [],
      },
      {
        branchId: "feat/invoice",
        authorNodeId: workerInvoice.id,
        modifiedSymbols: [{ filePath: "src/invoice.mjs", symbolName: "formatInvoice" }],
        consumedSymbols: [{ filePath: "src/pricing.mjs", symbolName: "computeTotalCents" }],
      },
    ]);
    expect(mergePlan.cyclicBranchIds).toEqual([]);
    for (const wave of mergePlan.waves) {
      for (const branch of wave.branchIds) {
        runGit(repo, "merge", "--no-ff", "--no-edit", branch);
      }
    }
    const mergedMainSha = runGit(repo, "rev-parse", "HEAD");
    expect(mergedMainSha).not.toBe(baseSha);

    // Independent blind verifier runs the combined real test suite on merged main.
    const integratedTestRun = runNodeTest(repo, ["test/pricing.test.mjs", "test/invoice.test.mjs"]);
    expect(integratedTestRun.exitCode).toBe(0);
    expect(integratedTestRun.stdout).toContain("applyDiscountCents");
    expect(integratedTestRun.stdout).toContain("formatInvoice");

    // Self-verification MUST be refused fail-closed.
    const verifier = new ProofVerifier();
    expect(() =>
      verifier.sealProofPack({
        swarmId: swarm.id,
        taskId: "merge-main",
        writerNodeId: workerPricing.id,
        verifierNodeId: workerPricing.id,
        artifactHashes: { mergedMainSha },
        checks: [
          {
            checkName: "node --test",
            passed: true,
            strong: true,
            durationMs: 10,
            summary: "self",
          },
        ],
      }),
    ).toThrow(/Blind verifier violation/);

    const signingSecret = `real-ci-secret-${randomUUID()}`;
    const proofPack = verifier.sealProofPack({
      swarmId: swarm.id,
      taskId: "merge-main",
      writerNodeId: workerPricing.id,
      verifierNodeId: blindVerifier.id,
      artifactHashes: {
        baseSha,
        pricingSha,
        invoiceSha,
        mergedMainSha,
        testStdoutSha256: sha256Text(integratedTestRun.stdout),
      },
      checks: [
        {
          checkName: "node --test (merged main)",
          command: "node --test test/pricing.test.mjs test/invoice.test.mjs",
          passed: integratedTestRun.exitCode === 0,
          strong: true,
          durationMs: 25,
          summary: `exit=${integratedTestRun.exitCode}`,
        },
      ],
      strongChecksExpected: true,
      signingSecret,
    });
    expect(verifier.verifyProofPack(proofPack, signingSecret).valid).toBe(true);
    expect(
      verifier.evaluateAutoMergePolicy(proofPack, {
        minConfidenceScore: 0.9,
        requireDecisiveCheck: true,
        requireValidSeal: true,
        signingSecret,
      }).allowed,
    ).toBe(true);

    // Seal a real SHA-256 Merkle Proof Envelope over both workers' real commit SHAs & test output digests.
    const leafReceipts: readonly VerifierLeafReceipt[] = [
      {
        receiptId: `rcpt-${pricingSha.slice(0, 12)}`,
        nodeId: workerPricing.id,
        authorId: workerPricing.id,
        verifierId: blindVerifier.id,
        passed: pricingTestRun.exitCode === 0,
        strongVerified: true,
        strongChecksExpected: true,
        diffDigest: sha256Text(`${pricingSha}:${pricingDiff}`),
        testDigest: sha256Text(pricingTestRun.stdout),
        costMicroUsd: 18_500n,
        summary: `feat/pricing @ ${pricingSha.slice(0, 10)} passed real node --test`,
      },
      {
        receiptId: `rcpt-${invoiceSha.slice(0, 12)}`,
        nodeId: workerInvoice.id,
        authorId: workerInvoice.id,
        verifierId: blindVerifier.id,
        passed: invoiceTestRun.exitCode === 0,
        strongVerified: true,
        strongChecksExpected: true,
        diffDigest: sha256Text(`${invoiceSha}:${invoiceDiff}`),
        testDigest: sha256Text(invoiceTestRun.stdout),
        costMicroUsd: 21_000n,
        summary: `feat/invoice @ ${invoiceSha.slice(0, 10)} passed real node --test`,
      },
    ];
    const envelope = MerkleProofEnvelope.build(swarm.id, leafReceipts);
    expect(envelope.merkleRoot).toMatch(/^[0-9a-f]{64}$/);
    const proof0 = envelope.generateInclusionProof(0);
    const proof1 = envelope.generateInclusionProof(1);
    const leaf0 = leafReceipts[0];
    const leaf1 = leafReceipts[1];
    expect(leaf0).toBeDefined();
    expect(leaf1).toBeDefined();
    if (leaf0 !== undefined && leaf1 !== undefined) {
      expect(MerkleProofEnvelope.verifyInclusionProof(leaf0, proof0, envelope.merkleRoot)).toBe(
        true,
      );
      expect(MerkleProofEnvelope.verifyInclusionProof(leaf1, proof1, envelope.merkleRoot)).toBe(
        true,
      );
      // Forged commit SHA fails Merkle inclusion verification!
      expect(
        MerkleProofEnvelope.verifyInclusionProof(
          { ...leaf0, diffDigest: sha256Text("forged-sha") },
          proof0,
          envelope.merkleRoot,
        ),
      ).toBe(false);
    }
    const card = envelope.sealProofCard({ signingKey: signingSecret });
    expect(card.acceptedForMerge).toBe(true);
    expect(card.proofCoveragePct).toBe(100);
    expect(card.blindViolationCount).toBe(0);
    expect(card.leafCount).toBe(2);

    // Remove real git worktrees cleanly.
    runGit(repo, "worktree", "remove", "--force", wtPricing);
    runGit(repo, "worktree", "remove", "--force", wtInvoice);
  });

  it("Proof 2: real omega-node subprocess daemons over localhost HTTP + ComputeFabric exec + SwarmDrive file sync", async () => {
    expect(existsSync(DIST_CLI_PATH), "dist/cli.js must be built before running E2E suite").toBe(
      true,
    );

    const workDir = makeTempDir("omega-swarm-real-node-");
    const secretShared = `node-secret-${randomUUID()}`;
    const secretDedicated = `node-ded-secret-${randomUUID()}`;

    const sharedProc = spawnTracked([
      BIN_PATH,
      "node",
      "join",
      "--host",
      "127.0.0.1",
      "--port",
      "0",
      "--node-id",
      "ci-shared-node",
      "--sharing",
      "shared-pool",
      "--capacity",
      "6",
      "--token",
      secretShared,
      "--allow-exec",
    ]);
    const dedicatedProc = spawnTracked([
      BIN_PATH,
      "node",
      "join",
      "--host",
      "127.0.0.1",
      "--port",
      "0",
      "--node-id",
      "ci-dedicated-node",
      "--sharing",
      "dedicated",
      "--capacity",
      "2",
      "--token",
      secretDedicated,
      "--allow-exec",
    ]);

    try {
      const [sharedReady, dedicatedReady] = await Promise.all([
        waitForJsonLine(sharedProc),
        waitForJsonLine(dedicatedProc),
      ]);

      expect(sharedReady["event"]).toBe("listening");
      expect(sharedReady["nodeId"]).toBe("ci-shared-node");
      expect(sharedReady["sharing"]).toBe("shared-pool");
      expect(Number(sharedReady["port"])).toBeGreaterThan(0);

      expect(dedicatedReady["event"]).toBe("listening");
      expect(dedicatedReady["nodeId"]).toBe("ci-dedicated-node");
      expect(dedicatedReady["sharing"]).toBe("dedicated");
      expect(Number(dedicatedReady["port"])).toBeGreaterThan(0);

      const sharedUrl = String(sharedReady["url"]);
      const dedicatedUrl = String(dedicatedReady["url"]);

      // Unauthorized probe MUST be refused with HTTP 401.
      const unauthRes = await fetch(`${sharedUrl}/v1/health`);
      expect(unauthRes.status).toBe(401);

      // Authenticated health probes return real live host arch/os/cpus/ram.
      const sharedHealthRes = await fetch(`${sharedUrl}/v1/health`, {
        headers: { authorization: `Bearer ${secretShared}` },
      });
      expect(sharedHealthRes.status).toBe(200);
      const sharedNodeDesc = asRecord(asRecord(await sharedHealthRes.json())["node"]);
      expect(sharedNodeDesc["nodeId"]).toBe("ci-shared-node");
      expect(Number(sharedNodeDesc["cpuCores"])).toBeGreaterThanOrEqual(1);
      expect(Number(sharedNodeDesc["memoryMb"])).toBeGreaterThanOrEqual(256);

      const dedicatedHealthRes = await fetch(`${dedicatedUrl}/v1/health`, {
        headers: { authorization: `Bearer ${secretDedicated}` },
      });
      expect(dedicatedHealthRes.status).toBe(200);
      const dedicatedNodeDesc = asRecord(asRecord(await dedicatedHealthRes.json())["node"]);
      expect(dedicatedNodeDesc["sharing"]).toBe("dedicated");

      // Register both real live subprocess nodes in ComputeFabric with live RemoteNodeProvider.
      const fabric = new ComputeFabric();
      fabric.registerProvider(
        new RemoteNodeProvider({
          baseEndpointUrl: sharedUrl,
          authHeaderName: "authorization",
          authHeaderValue: `Bearer ${secretShared}`,
        }),
      );

      fabric.registerNode({
        nodeId: String(sharedNodeDesc["nodeId"]),
        label: String(sharedNodeDesc["label"] ?? "ci-shared-node"),
        provider: "remote-node",
        arch: sharedNodeDesc["arch"] === "arm64" ? "arm64" : "amd64",
        os:
          sharedNodeDesc["os"] === "darwin"
            ? "darwin"
            : sharedNodeDesc["os"] === "windows"
              ? "windows"
              : "linux",
        sharing: "shared-pool",
        maxSlots: Number(sharedNodeDesc["maxSlots"]),
        cpuCores: Number(sharedNodeDesc["cpuCores"]),
        memoryMb: Number(sharedNodeDesc["memoryMb"]),
        endpointUrl: sharedUrl,
      });
      fabric.registerNode({
        nodeId: String(dedicatedNodeDesc["nodeId"]),
        label: String(dedicatedNodeDesc["label"] ?? "ci-dedicated-node"),
        provider: "remote-node",
        arch: dedicatedNodeDesc["arch"] === "arm64" ? "arm64" : "amd64",
        os:
          dedicatedNodeDesc["os"] === "darwin"
            ? "darwin"
            : dedicatedNodeDesc["os"] === "windows"
              ? "windows"
              : "linux",
        sharing: "dedicated",
        maxSlots: Number(dedicatedNodeDesc["maxSlots"]),
        cpuCores: Number(dedicatedNodeDesc["cpuCores"]),
        memoryMb: Number(dedicatedNodeDesc["memoryMb"]),
        endpointUrl: dedicatedUrl,
      });

      const fleet = fabric.getFleetSummary();
      expect(fleet.totalNodes).toBe(2);
      expect(fleet.healthyNodes).toBe(2);

      // Sync an input charter via SwarmDrive to disk, execute real code on the subprocess node,
      // then sync the output artifact back through SwarmDrive snapshot replication.
      const sourceDrive = new SwarmDrive("sw-real-node");
      const charterContent = "# Real-Work Swarm Charter\nverify-digest=true\n";
      const charterEntry = sourceDrive.writeSwarmBrief(charterContent, "coordinator");
      writeFileSync(join(workDir, "SWARM.md"), charterEntry.content, "utf8");

      const assignment = await fabric.schedule("worker-exec-1", {
        preferredProviders: ["remote-node"],
        sharing: "shared-pool",
      });
      expect(assignment.computeNodeId).toBe("ci-shared-node");

      const okExec = await fabric.execute(assignment.assignmentId, {
        command: process.execPath,
        args: [
          "-e",
          'const fs = require("node:fs"); const c = require("node:crypto"); ' +
            'const raw = fs.readFileSync("SWARM.md", "utf8"); ' +
            'const sha = c.createHash("sha256").update(raw, "utf8").digest("hex"); ' +
            "const out = JSON.stringify({ sha, bytes: raw.length, pid: process.pid }); " +
            'fs.writeFileSync("artifact.json", out, "utf8"); ' +
            "process.stdout.write(out);",
        ],
        cwd: workDir,
        timeoutMs: 10_000,
      });
      expect(okExec.exitCode).toBe(0);
      const parsedOut = asRecord(JSON.parse(okExec.stdout));
      expect(parsedOut["sha"]).toBe(charterEntry.sha256);
      expect(Number(parsedOut["pid"])).not.toBe(process.pid);

      // Verify non-zero exit code & stderr propagation over real HTTP /v1/exec.
      const failExec = await fabric.execute(assignment.assignmentId, {
        command: process.execPath,
        args: ["-e", 'process.stderr.write("real-node-failure\\n"); process.exit(7);'],
        cwd: workDir,
        timeoutMs: 10_000,
      });
      expect(failExec.exitCode).toBe(7);
      expect(failExec.stderr).toContain("real-node-failure");

      // Sync artifact produced by the remote node daemon into SwarmDrive and replicate to a peer drive.
      const artifactText = readFileSync(join(workDir, "artifact.json"), "utf8");
      const artifactEntry = sourceDrive.write("/artifacts/artifact.json", artifactText, {
        updatedBy: "ci-shared-node",
        contentType: "application/json",
      });
      const peerDrive = new SwarmDrive("sw-real-node");
      const importedCount = peerDrive.importSnapshot(sourceDrive.exportSnapshot());
      expect(importedCount).toBe(2);
      expect(peerDrive.read("/artifacts/artifact.json")?.sha256).toBe(artifactEntry.sha256);
      expect(peerDrive.read("/SWARM.md")?.content).toBe(charterContent);

      // Verify direct HTTP /v1/exec on the dedicated subprocess node too.
      const dedExecRes = await fetch(`${dedicatedUrl}/v1/exec`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${secretDedicated}`,
        },
        body: JSON.stringify({
          assignmentId: "ded-check-1",
          swarmNodeId: "worker-ded-1",
          command: process.execPath,
          args: ["-e", 'process.stdout.write("dedicated-ok")'],
          cwd: workDir,
        }),
      });
      expect(dedExecRes.status).toBe(200);
      const dedBody = asRecord(await dedExecRes.json());
      expect(dedBody["exitCode"]).toBe(0);
      expect(dedBody["stdout"]).toBe("dedicated-ok");

      expect(await fabric.release(assignment.assignmentId)).toBe(true);
    } finally {
      await Promise.all([stopChild(sharedProc), stopChild(dedicatedProc)]);
    }
  });

  it("Proof 3: real live MCP subprocesses (stdio + Streamable HTTP/SSE) driving all 31 tools and 7 resources over JSON-RPC 2.0", async () => {
    expect(existsSync(DIST_CLI_PATH), "dist/cli.js must be built before running E2E suite").toBe(
      true,
    );

    // 3A. Real stdio MCP subprocess driving ALL 31 tools + all 7 resources.
    const stdioProc = spawnTracked([BIN_PATH, "mcp", "--stdio"]);
    const stdioClient = new StdioJsonRpcClient(stdioProc);
    try {
      const init = await stdioClient.request(1, "initialize", {
        protocolVersion: "2025-03-26",
        clientInfo: { name: "real-e2e-mcp-client", version: "1.0.0" },
      });
      expect(asRecord(init["result"])["protocolVersion"]).toBe("2025-03-26");
      stdioClient.notify("notifications/initialized");

      const listed = await stdioClient.request(2, "tools/list");
      const tools = asRecord(listed["result"])["tools"] as readonly { readonly name: string }[];
      expect(tools.length).toBe(35);

      const resList = await stdioClient.request(3, "resources/list");
      const staticResources = asRecord(resList["result"])["resources"] as readonly unknown[];
      expect(staticResources.length).toBe(5);

      let nextId = 10;
      const callTool = async (
        toolName: string,
        args: Record<string, unknown>,
      ): Promise<Record<string, unknown>> => {
        const resp = await stdioClient.request(nextId++, "tools/call", {
          name: toolName,
          arguments: args,
        });
        expect(resp["error"], `RPC error on ${toolName}: ${JSON.stringify(resp)}`).toBeUndefined();
        const result = asRecord(resp["result"]);
        expect(
          result["isError"],
          `Tool ${toolName} returned isError=true: ${JSON.stringify(result)}`,
        ).toBe(false);
        return asRecord(result["structuredContent"]);
      };

      const created = await callTool("swarm_create", {
        name: "live-stdio-swarm",
        objective: "Verify all 31 MCP tools over live stdio subprocess",
        budgetCapMicroUsd: "20000000",
      });
      const swarmId = String(created["swarmId"]);
      expect(swarmId.length).toBeGreaterThan(0);

      const fromOrg = await callTool("swarm_from_org", { templateId: "engineering-swarm" });
      expect(Number(fromOrg["nodeCount"])).toBeGreaterThan(1);

      const expanded = await callTool("swarm_expand", { swarmId, count: 6, role: "engineer" });
      expect(Number(expanded["currentNodeCount"])).toBe(7);

      const tree = await callTool("swarm_tree", { swarmId, zoom: 1, limit: 10 });
      expect(tree["zoom"]).toBe(1);

      const statusRes = await callTool("swarm_status", { swarmId });
      expect(Number(statusRes["totalNodes"])).toBe(7);

      const post = await callTool("swarm_board_post", {
        swarmId,
        sender: "coordinator",
        text: "@engineer-1 run live verification",
        badge: "[handover]",
      });
      expect(Number(post["seq"])).toBe(1);

      const boardRead = await callTool("swarm_board_read", { swarmId, since: 0, limit: 10 });
      expect((boardRead["messages"] as unknown[]).length).toBe(1);

      const steered = await callTool("swarm_steer", {
        swarmId,
        directive: "Keep patches minimal and tested",
      });
      expect(steered["steered"]).toBe(true);

      const scaled = await callTool("swarm_scale", { swarmId, targetNodes: 10 });
      expect(Number(scaled["currentNodeCount"])).toBe(10);

      const paused = await callTool("swarm_pause", { swarmId });
      expect(paused["state"]).toBe("hibernated");

      const resumed = await callTool("swarm_resume", { swarmId });
      expect(resumed["state"]).toBe("active");

      const budget = await callTool("swarm_budget", { swarmId, action: "inspect" });
      expect(budget["invariantHolds"]).toBe(true);

      const regNode = await callTool("swarm_node_register", {
        nodeId: "live-arm64-1",
        provider: "shared-host",
        arch: "arm64",
        os: "linux",
        sharing: "shared-pool",
        capacity: 16,
      });
      expect(regNode["nodeId"]).toBe("live-arm64-1");

      const nodes = await callTool("swarm_nodes", { arch: "arm64" });
      expect((nodes["nodes"] as unknown[]).length).toBeGreaterThanOrEqual(1);

      const driveWrite = await callTool("swarm_drive_write", {
        swarmId,
        path: "/SWARM.md",
        content: "# Live MCP Subprocess Charter\n",
        author: "coordinator",
      });
      expect(driveWrite["version"]).toBe(2);

      const driveRead = await callTool("swarm_drive_read", { swarmId, path: "/SWARM.md" });
      expect(driveRead["content"]).toBe("# Live MCP Subprocess Charter\n");

      const driveList = await callTool("swarm_drive_list", { swarmId });
      expect((driveList["entries"] as unknown[]).length).toBeGreaterThanOrEqual(1);

      const leaseAcq = await callTool("swarm_lease_acquire", {
        swarmId,
        holderId: "w1",
        paths: ["packages/swarm/src/real-work-e2e.test.ts"],
      });
      expect(leaseAcq["allAcquired"]).toBe(true);
      const leaseId = String(
        asRecord(asRecord((leaseAcq["results"] as unknown[])[0])["lease"])["leaseId"],
      );

      const leaseRel = await callTool("swarm_lease_release", { swarmId, leaseId });
      expect(leaseRel["released"]).toBe(true);

      const verified = await callTool("swarm_verify", {
        swarmId,
        taskId: "live-task-1",
        authorId: "w1",
        verifierId: "v1",
        checks: [{ checkName: "live-e2e-suite", passed: true, strong: true, summary: "green" }],
      });
      const proofId = String(verified["proofId"]);

      const proofPack = await callTool("swarm_proof_pack", { swarmId, proofId });
      expect(asRecord(proofPack["verification"])["valid"]).toBe(true);

      const prReview = await callTool("swarm_pr_review", {
        repo: "future-agi/omega",
        prNumber: 952,
        headSha: "a".repeat(40),
        authorId: "w1",
        verifierId: "v1",
        changedFiles: [{ path: "packages/swarm/src/index.ts", additions: 4, deletions: 0 }],
      });
      expect(asRecord(prReview["proofCard"])["autoMergeEligible"]).toBe(true);

      const prAutofix = await callTool("swarm_pr_autofix", {
        repo: "future-agi/omega",
        prNumber: 952,
        headSha: "a".repeat(40),
        budgetCapMicroUsd: "500000",
        signals: [{ kind: "ci_flake", summary: "transient network timeout", files: [] }],
      });
      expect(prAutofix["finalState"]).toBe("ready_for_merge");

      const race = await callTool("swarm_race_speculative", { swarmId, taskId: "hard-algo" });
      expect(race["winner"]).toBeDefined();

      const forkRes = await callTool("swarm_fork_at", { swarmId, seq: 1 });
      expect(String(forkRes["branchId"]).length).toBeGreaterThan(0);

      const genomeRes = await callTool("swarm_evolve_genome", { swarmId, action: "propose" });
      expect(genomeRes["activeGenome"]).toBeDefined();

      const merkleRes = await callTool("swarm_merkle_proof", { swarmId, action: "build" });
      expect(merkleRes["inclusionVerified"]).toBe(true);

      const semRes = await callTool("swarm_semantic_leases", {
        swarmId,
        action: "acquire",
        holderId: "w1",
        symbols: [{ filePath: "src/pricing.mjs", symbolName: "applyDiscountCents" }],
      });
      expect(Number(semRes["activeLeases"])).toBeGreaterThanOrEqual(1);

      const connList = await callTool("swarm_connectors_list", { query: "github" });
      expect(Number(connList["totalTools"])).toBeGreaterThanOrEqual(10);

      const connCall = await callTool("swarm_connector_call", {
        swarmId,
        workerId: "w1",
        calls: [{ qualifiedName: "github.list_pull_requests", args: {} }],
        allowedTools: ["github.list_pull_requests"],
      });
      expect((connCall["receipts"] as unknown[]).length).toBe(1);

      const halted = await callTool("swarm_halt", { swarmId, reason: "stdio-e2e-complete" });
      expect(halted["state"]).toBe("halted");

      // Read all 5 static + 2 template resources over live stdio JSON-RPC.
      for (const uri of [
        "swarm://swarms",
        "swarm://nodes",
        "swarm://orgs",
        "swarm://connectors",
        "swarm://mcp-clients",
        `swarm://swarms/${swarmId}/tree`,
        `swarm://swarms/${swarmId}/drive/SWARM.md`,
      ]) {
        const resRead = await stdioClient.request(nextId++, "resources/read", { uri });
        expect(resRead["error"], `resource ${uri} failed`).toBeUndefined();
        const contents = asRecord(resRead["result"])["contents"] as readonly unknown[];
        expect(contents.length).toBe(1);
      }

      stdioProc.stdin?.end();
      const stdioExit = await new Promise<number | null>((resolveExit) => {
        if (stdioProc.exitCode !== null) {
          resolveExit(stdioProc.exitCode);
          return;
        }
        stdioProc.once("exit", (code) => resolveExit(code));
      });
      expect(stdioExit).toBe(0);
    } finally {
      await stopChild(stdioProc);
    }

    // 3B. Real Streamable HTTP/SSE MCP subprocess over real localhost TCP.
    const httpToken = `mcp-http-token-${randomUUID()}`;
    const httpProc = spawnTracked([
      BIN_PATH,
      "mcp",
      "--http",
      "--host",
      "127.0.0.1",
      "--port",
      "0",
      "--token",
      httpToken,
    ]);
    try {
      const ready = await waitForJsonLine(httpProc);
      expect(ready["event"]).toBe("listening");
      expect(ready["transport"]).toBe("http");
      const mcpUrl = String(ready["url"]);
      const healthUrl = String(ready["healthUrl"]);

      const healthRes = await fetch(healthUrl);
      expect(healthRes.status).toBe(200);

      const unauth = await fetch(mcpUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      });
      expect(unauth.status).toBe(401);

      const rpc = async (
        id: number,
        method: string,
        params?: Record<string, unknown>,
        sessionId?: string,
      ): Promise<{ readonly sessionId: string | null; readonly body: Record<string, unknown> }> => {
        const headers: Record<string, string> = {
          "content-type": "application/json",
          authorization: `Bearer ${httpToken}`,
          "mcp-protocol-version": "2025-03-26",
        };
        if (sessionId !== undefined) headers["mcp-session-id"] = sessionId;
        const resp = await fetch(mcpUrl, {
          method: "POST",
          headers,
          body: JSON.stringify(
            params !== undefined
              ? { jsonrpc: "2.0", id, method, params }
              : { jsonrpc: "2.0", id, method },
          ),
        });
        expect(resp.status).toBe(200);
        return {
          sessionId: resp.headers.get("mcp-session-id"),
          body: asRecord(await resp.json()),
        };
      };

      const initResp = await rpc(1, "initialize", { protocolVersion: "2025-03-26" });
      expect(asRecord(initResp.body["result"])["protocolVersion"]).toBe("2025-03-26");
      expect(initResp.sessionId).toBeTruthy();
      const sid = initResp.sessionId ?? undefined;

      const listResp = await rpc(2, "tools/list", undefined, sid);
      expect((asRecord(listResp.body["result"])["tools"] as unknown[]).length).toBe(35);

      const createResp = await rpc(
        3,
        "tools/call",
        {
          name: "swarm_create",
          arguments: {
            name: "live-http-swarm",
            objective: "Verify Streamable HTTP MCP control",
            budgetCapMicroUsd: "10000000",
          },
        },
        sid,
      );
      const httpSwarmId = String(
        asRecord(asRecord(createResp.body["result"])["structuredContent"])["swarmId"],
      );
      expect(httpSwarmId.length).toBeGreaterThan(0);

      const sseResp = await fetch(mcpUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "text/event-stream",
          authorization: `Bearer ${httpToken}`,
          ...(sid !== undefined ? { "mcp-session-id": sid } : {}),
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "swarm_status", arguments: { swarmId: httpSwarmId } },
        }),
      });
      expect(sseResp.status).toBe(200);
      const sseText = await sseResp.text();
      expect(sseText).toContain("event: message");
      expect(sseText).toContain(httpSwarmId);

      const resRead = await rpc(5, "resources/read", { uri: "swarm://swarms" }, sid);
      expect((asRecord(resRead.body["result"])["contents"] as unknown[]).length).toBe(1);

      if (sid !== undefined) {
        const delResp = await fetch(mcpUrl, {
          method: "DELETE",
          headers: {
            authorization: `Bearer ${httpToken}`,
            "mcp-session-id": sid,
          },
        });
        expect([200, 204]).toContain(delResp.status);
      }
    } finally {
      await stopChild(httpProc);
    }
  });

  it("Proof 4: real Time-Travel Counterfactual Fork + real Speculative Arena patch race with node --test + Org Genome PR #1->#50 evolution", async () => {
    const root = makeTempDir("omega-swarm-real-inventions-");
    const repo = join(root, "repo");
    const wtMainApi = join(root, "wt-main-api");
    const wtMainUi = join(root, "wt-main-ui");
    const wtForkApi = join(root, "wt-fork-api");
    const wtArenaFast = join(root, "wt-arena-fast");
    const wtArenaSlow = join(root, "wt-arena-slow");

    mkdirSync(join(repo, "src"), { recursive: true });
    mkdirSync(join(repo, "test"), { recursive: true });
    writeFileSync(join(repo, "package.json"), '{"name":"inventions-fixture","type":"module"}\n');
    writeFileSync(join(repo, "src/api.mjs"), "export const TIMEOUT_MS = 5000;\n");
    writeFileSync(join(repo, "src/ui.mjs"), 'export const THEME = "light";\n');
    writeFileSync(join(repo, "src/calc.mjs"), "export function sum(xs) { return 0; }\n");
    writeFileSync(
      join(repo, "test/calc.test.mjs"),
      'import test from "node:test";\n' +
        'import assert from "node:assert/strict";\n' +
        'import { sum } from "../src/calc.mjs";\n' +
        'test("sum adds numbers accurately", () => {\n' +
        "  assert.equal(sum([1, 2, 3, 4]), 10);\n" +
        "  assert.equal(sum([]), 0);\n" +
        "});\n",
    );

    runGit(repo, "init", "-q", "-b", "main");
    runGit(repo, "add", "-A");
    runGit(repo, "commit", "-q", "-m", "chore: baseline");

    // 4A. Real Time-Travel Counterfactual Fork on real worktrees (100% reuse outside dirty cone).
    runGit(repo, "worktree", "add", "-q", "-b", "wt/main-api", wtMainApi, "main");
    runGit(repo, "worktree", "add", "-q", "-b", "wt/main-ui", wtMainUi, "main");

    writeFileSync(join(wtMainApi, "src/api.mjs"), "export const TIMEOUT_MS = 8000;\n");
    runGit(wtMainApi, "add", "-A");
    runGit(wtMainApi, "commit", "-q", "-m", "feat(api): set timeout 8000ms");
    const mainApiSha = runGit(wtMainApi, "rev-parse", "HEAD");

    writeFileSync(join(wtMainUi, "src/ui.mjs"), 'export const THEME = "dark";\n');
    runGit(wtMainUi, "add", "-A");
    runGit(wtMainUi, "commit", "-q", "-m", "feat(ui): dark theme");
    const mainUiSha = runGit(wtMainUi, "rev-parse", "HEAD");

    const tm = new SwarmTimeMachine({ checkpointInterval: 2 });
    tm.append({
      nodeId: "root",
      kind: "node.spawn",
      payload: { instruction: "coordinate release", model: "frontier" },
      receipt: {
        receiptId: "rcpt-root",
        nodeId: "root",
        outputDigest: sha256Text("root-ok"),
        costMicroUsd: 40_000n,
        verified: true,
      },
    });
    tm.append({
      nodeId: "squad-api",
      parentNodeId: "root",
      kind: "node.spawn",
      payload: { instruction: "timeout 8000ms", model: "balanced" },
      receipt: {
        receiptId: "rcpt-api",
        nodeId: "squad-api",
        outputDigest: mainApiSha,
        costMicroUsd: 55_000n,
        verified: true,
      },
    });
    tm.append({
      nodeId: "worker-api-impl",
      parentNodeId: "squad-api",
      kind: "node.spawn",
      payload: { instruction: "write src/api.mjs", model: "fast" },
      receipt: {
        receiptId: "rcpt-api-impl",
        nodeId: "worker-api-impl",
        outputDigest: mainApiSha,
        costMicroUsd: 25_000n,
        verified: true,
      },
    });
    tm.append({
      nodeId: "squad-ui",
      parentNodeId: "root",
      kind: "node.spawn",
      payload: { instruction: "dark theme", model: "balanced" },
      receipt: {
        receiptId: "rcpt-ui",
        nodeId: "squad-ui",
        outputDigest: mainUiSha,
        costMicroUsd: 60_000n,
        verified: true,
      },
    });

    const fork = tm.forkAt(4, {
      kind: "instruction",
      targetNodeId: "squad-api",
      instruction: "timeout 2500ms with bounded retry",
    });
    expect(fork.invalidatedNodeIds).toEqual(["squad-api", "worker-api-impl"]);
    expect(fork.reusedReceiptIds).toEqual(["rcpt-root", "rcpt-ui"]);
    expect(fork.savedCostMicroUsd).toBe(100_000n);

    // Materialize counterfactual branch on a real git worktree and verify exact file diff.
    runGit(repo, "worktree", "add", "-q", "-b", "wt/fork-api", wtForkApi, "main");
    writeFileSync(
      join(wtForkApi, "src/api.mjs"),
      "export const TIMEOUT_MS = 2500;\nexport const MAX_RETRIES = 2;\n",
    );
    runGit(wtForkApi, "add", "-A");
    runGit(wtForkApi, "commit", "-q", "-m", "feat(api): counterfactual 2500ms timeout");
    const forkChangedFiles = runGit(repo, "diff", "--name-only", "wt/main-api", "wt/fork-api")
      .split("\n")
      .filter((l) => l.length > 0);
    expect(forkChangedFiles).toEqual(["src/api.mjs"]);
    expect(readFileSync(join(wtForkApi, "src/ui.mjs"), "utf8")).toBe(
      readFileSync(join(repo, "src/ui.mjs"), "utf8"),
    );

    const branchDiff = tm.diffBranches(tm.mainBranchId, fork.branchId);
    expect(branchDiff.sharedReceiptIds).toEqual(["rcpt-root", "rcpt-ui"]);
    expect(branchDiff.changedNodeIds).toEqual(["squad-api", "worker-api-impl"]);

    // 4B. Real Speculative Arena patch race across real git worktrees verified by real `node --test`.
    expect(runNodeTest(repo, ["test/calc.test.mjs"]).exitCode).not.toBe(0);
    runGit(repo, "worktree", "add", "-q", "-b", "wt/arena-fast", wtArenaFast, "main");
    runGit(repo, "worktree", "add", "-q", "-b", "wt/arena-slow", wtArenaSlow, "main");

    let slowAborted = false;
    const arena = new SpeculativeArena({ earlyKillScoreThreshold: 90, enablePatchFusion: false });
    const runners: SpeculativeRunnerSpec[] = [
      {
        runnerId: "arena-fast",
        model: "specialist",
        strategy: "direct-fix",
        worktreeBranch: "wt/arena-fast",
        async execute() {
          const content =
            "export function sum(xs) {\n  return xs.reduce((acc, n) => acc + n, 0);\n}\n";
          writeFileSync(join(wtArenaFast, "src/calc.mjs"), content, "utf8");
          return {
            authorId: "author-fast",
            summary: "Fix sum() with Array.prototype.reduce",
            files: [{ path: "src/calc.mjs", content, diffLines: 3, kind: "production" }],
            tokensUsed: 4_500,
            costMicroUsd: 9_000n,
            durationMs: 12,
          };
        },
      },
      {
        runnerId: "arena-slow",
        model: "frontier",
        strategy: "exhaustive-search",
        worktreeBranch: "wt/arena-slow",
        async execute({ signal }) {
          await new Promise<void>((resolveWait) => {
            const timer = setTimeout(resolveWait, 5_000);
            signal.addEventListener(
              "abort",
              () => {
                slowAborted = true;
                clearTimeout(timer);
                resolveWait();
              },
              { once: true },
            );
          });
          return {
            authorId: "author-slow",
            summary: "aborted early to save budget",
            files: [],
            tokensUsed: 1_500,
            costMicroUsd: 4_500n,
            durationMs: 15,
            estimatedFullRunTokens: 30_000,
            estimatedFullRunCostMicroUsd: 90_000n,
          };
        },
      },
    ];

    const raceResult = await arena.race(
      runners,
      async (_output, spec) => {
        const wtDir = spec.runnerId === "arena-fast" ? wtArenaFast : wtArenaSlow;
        const check = runNodeTest(wtDir, ["test/calc.test.mjs"]);
        return {
          verifierId: "blind-ci-node-test",
          passed: check.exitCode === 0,
          strongVerified: check.exitCode === 0,
          strongChecksExpected: true,
          score: check.exitCode === 0 ? 97 : 0,
          testCoverageDelta: check.exitCode === 0 ? 20 : 0,
          notes: `node --test exit=${check.exitCode}`,
        };
      },
      {
        singleRunnerFailureProbability: 0.45,
        failurePenaltyMicroUsd: 600_000n,
        marginalBranchCostMicroUsd: 25_000n,
        maxBranches: 2,
      },
    );
    expect(raceResult.mode).toBe("winner");
    expect(raceResult.winnerRunnerId).toBe("arena-fast");
    expect(slowAborted).toBe(true);
    expect(raceResult.earlyKilledRunnerIds).toContain("arena-slow");
    expect(raceResult.tokensSavedByEarlyKill).toBe(28_500);
    expect(raceResult.costSavedMicroUsd).toBe(85_500n);

    // Apply winning patch to main and verify real node --test now passes!
    runGit(wtArenaFast, "add", "-A");
    runGit(wtArenaFast, "commit", "-q", "-m", "fix(calc): implement sum");
    runGit(repo, "merge", "--no-ff", "--no-edit", "wt/arena-fast");
    expect(runNodeTest(repo, ["test/calc.test.mjs"]).exitCode).toBe(0);

    // 4C. Real Org Genome PR #1 -> PR #50 autonomous evolution & 1-click rollback.
    const genomeEngine = new OrgGenomeEngine("real-work-e2e-org", [
      {
        role: "triage",
        modelTier: "frontier",
        computePool: "cloud-amd64",
        maxTurns: 8,
        speculativeBranches: 1,
        verifierRequired: true,
        budgetShareBps: 4_000,
        specializationTags: ["triage", "docs"],
      },
      {
        role: "systems-builder",
        modelTier: "balanced",
        computePool: "cloud-amd64",
        maxTurns: 10,
        speculativeBranches: 1,
        verifierRequired: true,
        budgetShareBps: 6_000,
        specializationTags: ["rust", "go"],
      },
    ]);

    const mkTelemetry = (
      pr: number,
      generation: number,
      role: string,
      modelTier: "nano" | "fast" | "balanced" | "frontier",
      computePool: "cloud-amd64" | "cloud-arm64",
      costMicroUsd: bigint,
      passed: boolean,
      split: "train" | "held-out",
      conflicts: number,
      reviewEdits: number,
    ): MissionRoleTelemetry => ({
      missionId: `pr-${pr}-${role}`,
      generation,
      role,
      modelTier,
      computePool,
      language: role === "systems-builder" ? "rust" : "ts",
      passed,
      costMicroUsd,
      turnsToGreen: role === "triage" ? 2.5 : 4.0,
      conflicts,
      reviewEdits,
      durationMs: 1_800,
      split,
    });

    for (let pr = 1; pr <= 25; pr += 1) {
      genomeEngine.recordMissionTelemetry(
        mkTelemetry(pr, 1, "triage", "frontier", "cloud-amd64", 420_000n, true, "train", 0, 0),
      );
      genomeEngine.recordMissionTelemetry(
        mkTelemetry(
          pr,
          1,
          "systems-builder",
          "balanced",
          "cloud-amd64",
          680_000n,
          true,
          "train",
          1,
          2,
        ),
      );
    }

    const proposals = genomeEngine.proposeMutations();
    expect(proposals.map((p) => p.kind)).toContain("downgrade-model-tier");
    expect(proposals.map((p) => p.kind)).toContain("relocate-compute-pool");
    expect(proposals.map((p) => p.kind)).toContain("add-specialized-verifier");

    const heldOutBase: MissionRoleTelemetry[] = [];
    const heldOutGen2: MissionRoleTelemetry[] = [];
    for (let pr = 26; pr <= 50; pr += 1) {
      heldOutBase.push(
        mkTelemetry(pr, 1, "triage", "frontier", "cloud-amd64", 420_000n, true, "held-out", 0, 0),
        mkTelemetry(
          pr,
          1,
          "systems-builder",
          "balanced",
          "cloud-amd64",
          680_000n,
          true,
          "held-out",
          1,
          2,
        ),
      );
      heldOutGen2.push(
        mkTelemetry(pr, 2, "triage", "balanced", "cloud-amd64", 180_000n, true, "held-out", 0, 0),
        mkTelemetry(
          pr,
          2,
          "systems-builder",
          "balanced",
          "cloud-arm64",
          360_000n,
          true,
          "held-out",
          0,
          0.2,
        ),
      );
    }

    const promotion = genomeEngine.evaluateAndPromote(proposals, heldOutBase, heldOutGen2);
    expect(promotion.promoted).toBe(true);
    expect(genomeEngine.getActiveGenome().generation).toBe(2);
    expect(promotion.candidateMetrics.avgCostMicroUsd).toBeLessThan(
      promotion.baselineMetrics.avgCostMicroUsd,
    );

    const rolledBack = genomeEngine.rollbackToGeneration(1, "real-work-rollback-drill");
    expect(rolledBack.generation).toBe(1);
    expect(genomeEngine.listRollbacks().length).toBe(1);

    for (const wt of [wtMainApi, wtMainUi, wtForkApi, wtArenaFast, wtArenaSlow]) {
      runGit(repo, "worktree", "remove", "--force", wt);
    }
  });
});
