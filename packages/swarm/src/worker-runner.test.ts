import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { OmegaNodeDaemon } from "./compute/node-daemon.js";
import { LocalWorktreeProvider, RemoteNodeProvider } from "./compute/providers.js";
import { FractalSwarmEngine } from "./fractal-engine.js";
import { SemanticLeaseGraph, sha256Hex } from "./inventions/index.js";
import { SwarmWorkerRunner } from "./worker-runner.js";

function runGit(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    [
      "-c",
      "user.name=Swarm Test",
      "-c",
      "user.email=swarm-test@example.invalid",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    { cwd, encoding: "utf8" },
  ).trim();
}

function seedGitRepo(root: string): string {
  const repo = join(root, "repo");
  mkdirSync(join(repo, "src"), { recursive: true });
  mkdirSync(join(repo, "test"), { recursive: true });
  writeFileSync(join(repo, "package.json"), '{"name":"worker-runner-e2e","type":"module"}\n');
  writeFileSync(
    join(repo, "src/calc.mjs"),
    "export function total(a, b) {\n  return a - b;\n}\n",
  );
  writeFileSync(
    join(repo, "test/calc.test.mjs"),
    [
      'import test from "node:test";',
      'import assert from "node:assert/strict";',
      'import { total } from "../src/calc.mjs";',
      'test("total adds two numbers", () => {',
      "  assert.equal(total(7, 5), 12);",
      "});",
      "",
    ].join("\n"),
  );
  runGit(repo, "init", "-q", "-b", "main");
  runGit(repo, "add", "-A");
  runGit(repo, "commit", "-q", "-m", "chore: seed broken calc");
  return repo;
}

describe("SwarmWorkerRunner, real LocalWorktreeProvider & OmegaNodeDaemon auto-join", () => {
  it(
    "executes a real git worktree edit, blind node --test check, and Merkle sealing",
    async () => {
    const tempRoot = realpathSync(mkdtempSync(join(tmpdir(), "omega-worker-runner-")));
    try {
      const repo = seedGitRepo(tempRoot);
      const engine = new FractalSwarmEngine();
      const swarm = engine.createSwarm({
        label: "real-exec-swarm",
        objective: "Fix total() in isolated worktree and blind-verify",
        budgetCapMicroUsd: 2_000_000n,
      });
      const worker = engine.spawnNode(swarm.id, {
        parentId: swarm.rootNodeId,
        kind: "worker",
        role: "engineer",
        label: "worker-fix",
        budgetSubLeaseMicroUsd: 500_000n,
      });
      const verifier = engine.spawnNode(swarm.id, {
        parentId: swarm.rootNodeId,
        kind: "verifier",
        role: "blind-verifier",
        label: "verifier-ci",
      });

      const semanticGraph = new SemanticLeaseGraph();
      const localProvider = new LocalWorktreeProvider({ repoPath: repo });
      const runner = new SwarmWorkerRunner({
        engine,
        semanticLeaseGraph: semanticGraph,
        localProvider,
        defaultRepoPath: repo,
      });

      const patchScript = [
        'const fs = require("node:fs");',
        'const cp = require("node:child_process");',
        'const src = "export function total(a, b) {\\n  return a + b;\\n}\\n";',
        'fs.writeFileSync("src/calc.mjs", src);',
        'const gitCfg = ["-c", "user.name=Worker", "-c", "user.email=w@example.invalid",',
        '  "-c", "commit.gpgsign=false"];',
        'cp.execFileSync("git", [...gitCfg, "add", "src/calc.mjs"]);',
        'cp.execFileSync("git", [...gitCfg, "commit", "-q", "-m", "fix: add"]);',
        'process.stdout.write("patched src/calc.mjs\\n");',
      ].join(" ");

      const streamed: string[] = [];
      const result = await runner.runTask({
        swarmId: swarm.id,
        nodeId: worker.id,
        verifierNodeId: verifier.id,
        scopeNodeId: swarm.rootNodeId,
        objective: "Repair src/calc.mjs total() and commit in worktree",
        repoPath: repo,
        leasePaths: ["src/calc.mjs"],
        semanticLeases: [
          {
            filePath: "src/calc.mjs",
            symbolName: "total",
            kind: "function",
            mode: "write",
            signatureHash: sha256Hex("total(a, b)"),
          },
        ],
        reserveBudgetMicroUsd: 200_000n,
        settledCostMicroUsd: 85_000n,
        command: {
          command: process.execPath,
          args: ["-e", patchScript],
        },
        verifyCommand: {
          command: process.execPath,
          args: ["--test", "test/calc.test.mjs"],
        },
        onOutput(ev) {
          streamed.push(ev.chunk);
        },
      });

      expect(result.succeeded).toBe(true);
      expect(result.aborted).toBe(false);
      expect(result.execExitCode).toBe(0);
      expect(result.verifyExitCode).toBe(0);
      expect(result.commitSha).toMatch(/^[0-9a-f]{40}$/);
      expect(result.merkleRoot).toMatch(/^[0-9a-f]{64}$/);
      expect(result.proofCard?.acceptedForMerge).toBe(true);
      expect(result.proofPack?.acceptance.kind).toBe("verified");
      expect(result.settledCostMicroUsd).toBe(85_000n);
      expect(result.refundedMicroUsd).toBe(415_000n);
      expect(streamed.join("")).toContain("patched src/calc.mjs");
      expect(result.artifactEntry).toBeDefined();

      // Verify SwarmDrive stored the artifact and board received progress + verification.
      const drive = engine.getDrive(swarm.id);
      expect(drive.readBySha256(result.artifactEntry?.sha256 ?? "")).toContain("patched src/calc");
      const messages = engine.board.read(swarm.id, swarm.rootNodeId, { since: 0, limit: 20 });
      expect(messages.some((m) => m.badges.includes("[VERIFIED PASS]"))).toBe(true);

      // Verify zero budget overshoot and 100% lease release after task completes.
      const budgetSummary = engine.budget.getTreeSummary(swarm.rootNodeId);
      expect(budgetSummary.overshootMicroUsd).toBe(0n);
      expect(budgetSummary.totalSpentMicroUsd).toBe(85_000n);
      expect(engine.budget.verifyInvariant(swarm.rootNodeId)).toBe(true);
      expect(engine.leases.listActive(swarm.id)).toHaveLength(0);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 30_000);

  it(
    "races 2 real git worktrees and aborts the slower loser on winner blind pass",
    async () => {
    const tempRoot = realpathSync(mkdtempSync(join(tmpdir(), "omega-worktree-race-")));
    try {
      const repo = seedGitRepo(tempRoot);
      const engine = new FractalSwarmEngine();
      const swarm = engine.createSwarm({
        label: "speculative-race-swarm",
        objective: "Race two worktrees and early-kill slow candidate",
        budgetCapMicroUsd: 1_000_000n,
      });
      const fastWorker = engine.spawnNode(swarm.id, {
        parentId: swarm.rootNodeId,
        kind: "worker",
        role: "fast-coder",
      });
      const slowWorker = engine.spawnNode(swarm.id, {
        parentId: swarm.rootNodeId,
        kind: "worker",
        role: "slow-coder",
      });
      const verifier = engine.spawnNode(swarm.id, {
        parentId: swarm.rootNodeId,
        kind: "verifier",
        role: "blind-verifier",
      });

      const fastFixScript =
        'require("node:fs").writeFileSync(' +
        '"src/calc.mjs", "export function total(a, b) { return a + b; }\\n");';
      const runner = new SwarmWorkerRunner({ engine, defaultRepoPath: repo });
      const race = await runner.runSpeculativeWorktreeRace({
        swarmId: swarm.id,
        verifierNodeId: verifier.id,
        scopeNodeId: swarm.rootNodeId,
        objective: "Fix calc.mjs total()",
        repoPath: repo,
        verifyCommand: {
          command: process.execPath,
          args: ["--test", "test/calc.test.mjs"],
        },
        candidates: [
          {
            candidateId: "cand-fast",
            nodeId: fastWorker.id,
            model: "fast-model",
            strategy: "direct-fix",
            command: {
              command: process.execPath,
              args: ["-e", fastFixScript],
            },
          },
          {
            candidateId: "cand-slow",
            nodeId: slowWorker.id,
            model: "slow-model",
            strategy: "deep-search",
            command: {
              command: process.execPath,
              args: ["-e", "setTimeout(() => process.exit(0), 15000);"],
            },
          },
        ],
      });

      expect(race.winnerCandidateId).toBe("cand-fast");
      expect(race.abortedCandidateIds).toContain("cand-slow");
      expect(race.merkleRoot).toMatch(/^[0-9a-f]{64}$/);
      expect(race.proofCard?.acceptedForMerge).toBe(true);
      expect(race.durationMs).toBeLessThan(10_000);

      const slowOutcome = race.candidates.find((c) => c.candidateId === "cand-slow");
      expect(slowOutcome?.abortedEarly).toBe(true);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 30_000);

  it(
    "auto-registers & heartbeats OmegaNodeDaemon and serves RemoteNodeProvider",
    async () => {
    const registrations: { readonly auth: string; readonly body: Record<string, unknown> }[] = [];
    const heartbeats: { readonly path: string; readonly body: Record<string, unknown> }[] = [];

    const readJson = (req: IncomingMessage): Promise<Record<string, unknown>> =>
      new Promise((resolveBody, rejectBody) => {
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
          try {
            const raw = Buffer.concat(chunks).toString("utf8");
            resolveBody(raw.length > 0 ? (JSON.parse(raw) as Record<string, unknown>) : {});
          } catch (err) {
            rejectBody(err);
          }
        });
        req.on("error", rejectBody);
      });

    const receiver = createServer((req: IncomingMessage, res: ServerResponse) => {
      void (async () => {
        const body = await readJson(req);
        const url = req.url ?? "/";
        if (req.method === "POST" && url === "/workspace/swarms/fabric/nodes/register") {
          registrations.push({
            auth: String(req.headers.authorization ?? ""),
            body,
          });
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        if (req.method === "POST" && url.endsWith("/heartbeat")) {
          heartbeats.push({ path: url, body });
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
      })();
    });

    await new Promise<void>((resolveListen, rejectListen) => {
      receiver.once("error", rejectListen);
      receiver.listen(0, "127.0.0.1", () => {
        receiver.off("error", rejectListen);
        resolveListen();
      });
    });

    const addr = receiver.address() as AddressInfo;
    const fabricUrl = `http://127.0.0.1:${addr.port}`;
    const daemon = new OmegaNodeDaemon({
      nodeId: "edge-mac-1",
      label: "Edge ARM64",
      maxSlots: 4,
      authSecret: "node-exec-secret",
      joinFabricUrl: fabricUrl,
      joinToken: "fabric-join-token-123",
      heartbeatIntervalMs: 50,
      onExec(payload) {
        return {
          exitCode: 0,
          stdout: `exec:${payload.command}:${payload.args.join(",")}`,
          stderr: "",
        };
      },
    });

    try {
      const nodeUrl = await daemon.start("127.0.0.1", 0);
      expect(daemon.isRegisteredWithFabric).toBe(true);
      expect(registrations).toHaveLength(1);
      expect(registrations[0]?.auth).toBe("Bearer fabric-join-token-123");
      expect(registrations[0]?.body["nodeId"]).toBe("edge-mac-1");
      expect(registrations[0]?.body["endpointUrl"]).toBe(nodeUrl);
      expect(Number(registrations[0]?.body["cpuCores"])).toBeGreaterThanOrEqual(1);

      // Wait briefly for at least two periodic heartbeats.
      await new Promise((r) => setTimeout(r, 180));
      expect(heartbeats.length).toBeGreaterThanOrEqual(2);
      expect(daemon.heartbeatsSent).toBeGreaterThanOrEqual(2);
      expect(heartbeats[0]?.path).toBe("/workspace/swarms/fabric/nodes/edge-mac-1/heartbeat");

      // Verify RemoteNodeProvider health probe and /v1/exec against the live daemon.
      const remoteProvider = new RemoteNodeProvider({
        baseEndpointUrl: nodeUrl,
        authHeaderName: "authorization",
        authHeaderValue: "Bearer node-exec-secret",
      });
      const health = await remoteProvider.checkHealth();
      expect(health.ok).toBe(true);
      expect(health.statusCode).toBe(200);

      const assignment = await remoteProvider.provision("worker-remote", daemon.describe(), {});
      const execResult = await remoteProvider.execute(assignment, {
        assignmentId: assignment.assignmentId,
        command: "node",
        args: ["--version"],
      });
      expect(execResult.exitCode).toBe(0);
      expect(execResult.stdout).toBe("exec:node:--version");
      expect(execResult.outputSha256).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      await daemon.stop();
      await new Promise<void>((resolveClose) => receiver.close(() => resolveClose()));
    }
  }, 20_000);
});
