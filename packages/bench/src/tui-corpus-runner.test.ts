import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  OMEGA_TUI_CORPUS_TASK_PROTOCOL,
  createSpawnedTuiCorpusTaskRunner,
  runTuiCorpus,
  tuiCorpusStatus,
  type TuiCorpusTaskClaim
} from "./tui-corpus-runner.js";
import { runTuiCorpusCommand } from "./tui-corpus-command.js";

// The exact 10k cases exercise real SQLite persistence. Permit host contention
// during the full workspace matrix while keeping the task count unchanged.
const TEN_THOUSAND_TASK_TEST_TIMEOUT_MS = 60_000;

describe("TUI corpus SQLite ledger", () => {
  it("resumes completed tasks without another execution", async () => {
    const fixture = await createFixture([{ id: "one", prompt: "first" }, { id: "two", prompt: "second" }]);
    try {
      const seen: TuiCorpusTaskClaim[] = [];
      const first = await runTuiCorpus({
        corpusPath: fixture.corpusPath, statePath: fixture.databasePath, owner: "resume-worker",
        runner: async ({ claim }) => { seen.push(claim); return executed(await fixture.evidence(claim.taskId)); }
      });
      expect(first.summary).toMatchObject({ claimed: 2, executed: 2, remaining: 0 });
      expect(seen.map((claim) => claim.taskId).sort()).toEqual(["one", "two"]);
      const resumed = await runTuiCorpus({ corpusPath: fixture.corpusPath, statePath: fixture.databasePath, runner: async () => { throw new Error("must not execute again"); } });
      expect(resumed.summary).toMatchObject({ claimed: 0, remaining: 0 });
      expect(resumed.state.states).toMatchObject({ executed: 2 });
    } finally { await fixture.cleanup(); }
  });

  it("processes 10k successful tasks without accumulating an exclusion list", async () => {
    const fixture = await createFixture(Array.from({ length: 10_000 }, (_, index) => ({ id: `task-${index}`, prompt: "complete" })));
    try {
      const evidence = await fixture.evidence("shared-success");
      const result = await runTuiCorpus({
        corpusPath: fixture.corpusPath, statePath: fixture.databasePath,
        runner: async () => executed(evidence)
      });
      expect(result.summary).toMatchObject({ claimed: 10_000, executed: 10_000, remaining: 0 });
    } finally { await fixture.cleanup(); }
  }, TEN_THOUSAND_TASK_TEST_TIMEOUT_MS);

  it("processes 10k immediate deferrals without a SQL parameter ceiling", async () => {
    const fixture = await createFixture(Array.from({ length: 10_000 }, (_, index) => ({ id: `task-${index}`, prompt: "retry later" })));
    try {
      const result = await runTuiCorpus({
        corpusPath: fixture.corpusPath, statePath: fixture.databasePath, retryDelayMs: 0,
        runner: async () => ({ status: "deferred" })
      });
      expect(result.summary).toMatchObject({ claimed: 10_000, deferred: 10_000, remaining: 10_000 });
      expect(result.state.states).toMatchObject({ deferred: 10_000, executed: 0 });
    } finally { await fixture.cleanup(); }
  }, TEN_THOUSAND_TASK_TEST_TIMEOUT_MS);

  it("recovers an expired claim and fences its stale worker completion", async () => {
    const fixture = await createFixture([{ id: "recovery", prompt: "lease" }]);
    let now = new Date("2026-07-20T00:00:00.000Z");
    let releaseFirst!: () => void;
    const firstStarted = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let firstEntered!: () => void;
    const entered = new Promise<void>((resolve) => { firstEntered = resolve; });
    try {
      const stale = runTuiCorpus({
        corpusPath: fixture.corpusPath, statePath: fixture.databasePath, owner: "stale", leaseMs: 10, heartbeatMs: false, maxTasks: 1, now: () => now,
        runner: async ({ claim }) => { firstEntered(); await firstStarted; return executed(await fixture.evidence(`stale-${claim.taskId}`)); }
      });
      await entered;
      now = new Date(now.getTime() + 11);
      const recovered = await runTuiCorpus({
        corpusPath: fixture.corpusPath, statePath: fixture.databasePath, owner: "recovered", leaseMs: 10, maxTasks: 1, now: () => now,
        runner: async ({ claim }) => executed(await fixture.evidence(`recovered-${claim.taskId}`))
      });
      releaseFirst();
      const staleResult = await stale;
      expect(recovered.summary).toMatchObject({ executed: 1, remaining: 0 });
      expect(staleResult.summary).toMatchObject({ fenced: 1 });
      const status = await tuiCorpusStatus(fixture.corpusPath, fixture.databasePath, () => now);
      expect(status.attempts).toMatchObject({ claims: 2, executions: 2, leaseRecoveries: 1 });
    } finally { await fixture.cleanup(); }
  });

  it("allows concurrent workers to claim different tasks transactionally", async () => {
    const fixture = await createFixture([{ id: "one", prompt: "1" }, { id: "two", prompt: "2" }]);
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let firstClaimed!: () => void;
    const claimed = new Promise<void>((resolve) => { firstClaimed = resolve; });
    try {
      const workerOne = runTuiCorpus({
        corpusPath: fixture.corpusPath, statePath: fixture.databasePath, owner: "worker-one", maxTasks: 1,
        runner: async ({ claim }) => { firstClaimed(); await firstGate; return executed(await fixture.evidence(claim.taskId)); }
      });
      await claimed;
      const workerTwo = await runTuiCorpus({
        corpusPath: fixture.corpusPath, statePath: fixture.databasePath, owner: "worker-two", maxTasks: 1,
        runner: async ({ claim }) => executed(await fixture.evidence(claim.taskId))
      });
      releaseFirst(); const workerOneResult = await workerOne;
      expect(workerOneResult.summary.executed + workerTwo.summary.executed).toBe(2);
      const status = await tuiCorpusStatus(fixture.corpusPath, fixture.databasePath);
      expect(status.states).toMatchObject({ executed: 2, leased: 0, executing: 0 });
    } finally { await fixture.cleanup(); }
  });

  it("keeps blocked setup incomplete and returns a nonzero command exit", async () => {
    const fixture = await createFixture([{ id: "blocked", prompt: "needs setup" }]);
    try {
      let stdout = "";
      const code = await runTuiCorpusCommand([
        "run", "--corpus", fixture.corpusPath, "--db", fixture.databasePath, "--", process.execPath, "-e",
        "console.log(JSON.stringify({status:'blocked_setup',reason:'missing fixture'}))"
      ], { stdout: (text) => { stdout += text; } });
      expect(code).toBe(1);
      expect(JSON.parse(stdout)).toMatchObject({ summary: { blockedSetup: 1, remaining: 1 }, campaign: { states: { blocked_setup: 1 }, incomplete: true } });

      const evidence = await fixture.evidence("unblocked");
      stdout = "";
      const retried = await runTuiCorpusCommand([
        "run", "--corpus", fixture.corpusPath, "--db", fixture.databasePath, "--retry-blocked", "--", process.execPath, "-e",
        `console.log(JSON.stringify({status:'executed',evidence:{path:${JSON.stringify(evidence.path)},sha256:${JSON.stringify(evidence.sha256)}}}))`
      ], { stdout: (text) => { stdout += text; } });
      expect(retried).toBe(0);
      expect(JSON.parse(stdout)).toMatchObject({ summary: { retriedBlocked: 1, executed: 1, scopeRemaining: 0 }, campaign: { incomplete: false } });
    } finally { await fixture.cleanup(); }
  });

  it("returns success when a selected shard is complete while the global campaign remains incomplete", async () => {
    const first = { id: "selected", prompt: "one shard" };
    let suffix = 0;
    let second = { id: `other-${suffix}`, prompt: "another shard" };
    while (logicalShard(second) === logicalShard(first)) {
      suffix += 1;
      second = { id: `other-${suffix}`, prompt: "another shard" };
    }
    const fixture = await createFixture([first, second]);
    try {
      const evidence = await fixture.evidence("selected-shard");
      let stdout = "";
      const code = await runTuiCorpusCommand([
        "run", "--corpus", fixture.corpusPath, "--db", fixture.databasePath, "--shards", String(logicalShard(first)), "--", process.execPath, "-e",
        `console.log(JSON.stringify({status:'executed',evidence:{path:${JSON.stringify(evidence.path)},sha256:${JSON.stringify(evidence.sha256)}}}))`
      ], { stdout: (text) => { stdout += text; } });
      expect(code).toBe(0);
      expect(JSON.parse(stdout)).toMatchObject({ summary: { executed: 1, scopeRemaining: 0, remaining: 1 }, campaign: { incomplete: true } });
    } finally { await fixture.cleanup(); }
  });

  it("requires the final non-empty worker stdout line to be result JSON", async () => {
    const fixture = await createFixture([{ id: "output", prompt: "parse" }]);
    try {
      const runner = createSpawnedTuiCorpusTaskRunner({ command: process.execPath, args: ["-e", "console.log(JSON.stringify({status:'blocked_setup'})); console.log('not json')"] });
      const result = await runTuiCorpus({ corpusPath: fixture.corpusPath, statePath: fixture.databasePath, runner, retryDelayMs: 0 });
      expect(result.summary).toMatchObject({ deferred: 1, remaining: 1 });
      expect(result.state.states).toMatchObject({ deferred: 1 });
    } finally { await fixture.cleanup(); }
  });

  it("keeps characters whole when the bytes of a worker's output arrive one at a time", async () => {
    const reason = "Zürich 咖啡 🏢";
    const run = async (stream: "stdout" | "stderr", text: string, exitCode: number) => await createSpawnedTuiCorpusTaskRunner({
      command: process.execPath,
      args: ["-e", `const bytes=Buffer.from("${Buffer.from(text).toString("hex")}","hex");let i=0;const timer=setInterval(()=>{if(i<bytes.length)process.${stream}.write(bytes.subarray(i,++i));else{clearInterval(timer);process.exitCode=${exitCode}}},5);`]
    })({
      task: { id: "pieces" },
      claim: {
        corpusIndex: 0, taskId: "pieces", taskSha256: "a".repeat(64), materialTaskSha256: "a".repeat(64),
        attempt: 1, execution: 1, logicalShard: 0, leaseMs: 30_000,
        lease: { id: "lease", owner: "owner", fence: 1, expiresAt: new Date().toISOString() }
      },
      campaign: { sourceCorpusSha256: "b".repeat(64), materialFingerprintAlgorithm: "canonical-json-sha256/v1" }
    });
    await expect(run("stdout", JSON.stringify({ status: "blocked_setup", reason }), 0)).resolves.toEqual({ status: "blocked_setup", reason });
    await expect(run("stderr", reason, 1)).rejects.toThrow(`TUI corpus worker exited with code 1: ${reason}`);
  });

  it("rejects executed evidence when the file hash does not match", async () => {
    const fixture = await createFixture([{ id: "evidence", prompt: "verify" }]);
    try {
      const evidencePath = path.join(fixture.root, "evidence.txt"); await writeFile(evidencePath, "actual bytes");
      const result = await runTuiCorpus({
        corpusPath: fixture.corpusPath, statePath: fixture.databasePath, retryDelayMs: 0,
        runner: async () => ({ status: "executed", evidence: { path: evidencePath, sha256: "a".repeat(64) } })
      });
      expect(result.summary).toMatchObject({ deferred: 1, remaining: 1 });
    } finally { await fixture.cleanup(); }
  });

  it("retains verified evidence under a content-addressed ledger path", async () => {
    const fixture = await createFixture([{ id: "retained", prompt: "preserve" }]);
    try {
      const evidence = await fixture.evidence("retained-source");
      const result = await runTuiCorpus({
        corpusPath: fixture.corpusPath, statePath: fixture.databasePath,
        runner: async () => executed(evidence)
      });
      expect(result.summary).toMatchObject({ executed: 1, remaining: 0 });
      const retainedPath = path.join(`${fixture.databasePath}.evidence`, evidence.sha256);
      expect(await readFile(retainedPath, "utf8")).toBe("evidence:retained-source");
      await writeFile(evidence.path, "mutated source");
      expect(await readFile(retainedPath, "utf8")).toBe("evidence:retained-source");
    } finally { await fixture.cleanup(); }
  });

  it("uses the task lease as the default worker timeout and waits for forced termination", async () => {
    const fixture = await createFixture([{ id: "timeout", prompt: "stop" }]);
    try {
      const runner = createSpawnedTuiCorpusTaskRunner({
        command: process.execPath,
        args: ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"],
        killGraceMs: 20
      });
      const started = Date.now();
      const result = await runTuiCorpus({ corpusPath: fixture.corpusPath, statePath: fixture.databasePath, leaseMs: 100, retryDelayMs: 0, runner });
      expect(Date.now() - started).toBeGreaterThanOrEqual(115);
      expect(result.summary).toMatchObject({ deferred: 1, fenced: 0, remaining: 1 });
    } finally { await fixture.cleanup(); }
  });

  it("terminates a timed-out worker process group", async () => {
    if (process.platform === "win32") return;
    const fixture = await createFixture([{ id: "process-tree", prompt: "stop descendants" }]);
    try {
      const descendant = "process.on('SIGTERM',()=>{});setTimeout(()=>process.exit(0),5000);setInterval(()=>{},1000)";
      const parent = [
        `require('node:child_process').spawn(${JSON.stringify(process.execPath)},['-e',${JSON.stringify(descendant)}],{stdio:'inherit'});`,
        "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"
      ].join("");
      const runner = createSpawnedTuiCorpusTaskRunner({ command: process.execPath, args: ["-e", parent], timeoutMs: 30, killGraceMs: 20 });
      const started = Date.now();
      const result = await runTuiCorpus({ corpusPath: fixture.corpusPath, statePath: fixture.databasePath, leaseMs: 100, runner });
      expect(result.summary).toMatchObject({ deferred: 1, remaining: 1 });
      expect(Date.now() - started).toBeLessThan(1_500);
    } finally { await fixture.cleanup(); }
  });

  it("rejects an explicit worker timeout that exceeds the task lease before spawning", async () => {
    const runner = createSpawnedTuiCorpusTaskRunner({ command: "definitely-not-a-worker", timeoutMs: 20 });
    await expect(runner({
      task: { id: "timeout-check" },
      claim: {
        corpusIndex: 0, taskId: "timeout-check", taskSha256: "a".repeat(64), materialTaskSha256: "a".repeat(64),
        attempt: 1, execution: 1, logicalShard: 0, leaseMs: 10,
        lease: { id: "lease", owner: "owner", fence: 1, expiresAt: new Date().toISOString() }
      },
      campaign: { sourceCorpusSha256: "b".repeat(64), materialFingerprintAlgorithm: "canonical-json-sha256/v1" }
    })).rejects.toThrow(/must not exceed task lease/i);
  });

  it("defers direct runner results containing non-JSON details or evidence metadata", async () => {
    const fixture = await createFixture([{ id: "details", prompt: "invalid" }, { id: "metadata", prompt: "invalid" }]);
    try {
      const evidence = await fixture.evidence("valid-path");
      const result = await runTuiCorpus({
        corpusPath: fixture.corpusPath, statePath: fixture.databasePath, retryDelayMs: 0,
        runner: async ({ task }) => task.id === "details"
          ? ({ status: "deferred", details: { invalid: () => undefined } } as unknown as { readonly status: "deferred" })
          : ({ status: "executed", evidence: { ...evidence, metadata: { invalid: () => undefined } } } as unknown as { readonly status: "executed" })
      });
      expect(result.summary).toMatchObject({ deferred: 2, remaining: 2 });
    } finally { await fixture.cleanup(); }
  });

  it("fails closed when the immutable corpus bytes drift for an existing database", async () => {
    const fixture = await createFixture([{ id: "original", prompt: "one" }]);
    try {
      await runTuiCorpus({ corpusPath: fixture.corpusPath, statePath: fixture.databasePath, runner: async ({ claim }) => executed(await fixture.evidence(claim.taskId)) });
      await writeFile(fixture.corpusPath, JSON.stringify([{ id: "changed", prompt: "two" }]));
      await expect(runTuiCorpus({ corpusPath: fixture.corpusPath, statePath: fixture.databasePath, runner: async () => ({ status: "blocked_setup" }) })).rejects.toThrow(/immutable corpus/i);
    } finally { await fixture.cleanup(); }
  });

  it("passes the external-worker envelope and deterministic task fingerprint", async () => {
    const fixture = await createFixture([{ id: "stdin", prompt: "inspect" }]);
    try {
      const evidence = await fixture.evidence("stdin");
      const runner = createSpawnedTuiCorpusTaskRunner({ command: process.execPath, args: ["-e", [
        "let input='';process.stdin.on('data',c=>input+=c);process.stdin.on('end',()=>{const x=JSON.parse(input);",
        `if(x.protocol!=='${OMEGA_TUI_CORPUS_TASK_PROTOCOL}'||x.execution.path!=='external-worker'||x.execution.delivery!=='at-least-once'||x.execution.idempotencyKey!==x.claim.materialTaskSha256||Object.hasOwn(x.execution,'agentKwargs')||x.claim.materialTaskSha256.length!==64||x.claim.logicalShard<0||x.claim.attempts.executions!==1)process.exit(9);`,
        `console.log(JSON.stringify({status:'executed',evidence:{path:${JSON.stringify(evidence.path)},sha256:${JSON.stringify(evidence.sha256)}}}));});`
      ].join("")] });
      const result = await runTuiCorpus({ corpusPath: fixture.corpusPath, statePath: fixture.databasePath, runner });
      expect(result.summary).toMatchObject({ executed: 1, remaining: 0 });
    } finally { await fixture.cleanup(); }
  });
});

function digest(bytes: string): string { return createHash("sha256").update(bytes).digest("hex"); }
function logicalShard(record: { readonly id: string; readonly prompt: string }): number {
  return Number.parseInt(digest(JSON.stringify(record)).slice(0, 2), 16);
}
function executed(evidence: { readonly path: string; readonly sha256: string }) { return { status: "executed" as const, evidence }; }

async function createFixture(records: readonly { readonly id: string; readonly prompt: string }[]) {
  const root = await mkdtemp(path.join(os.tmpdir(), "omega-tui-corpus-ledger-"));
  const corpusPath = path.join(root, "corpus.json"); const databasePath = path.join(root, "campaign.sqlite");
  await writeFile(corpusPath, JSON.stringify(records));
  return {
    root, corpusPath, databasePath,
    evidence: async (name: string) => { const evidencePath = path.join(root, `${name}.evidence`); const bytes = `evidence:${name}`; await writeFile(evidencePath, bytes); return { path: evidencePath, sha256: digest(bytes) }; },
    cleanup: async () => await rm(root, { recursive: true, force: true })
  };
}
