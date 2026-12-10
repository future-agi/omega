// The two 4-line bin entrypoints (omega-tui-corpus, omega-terminal-bench-official-campaign) run as
// REAL child processes: argv in, stdout/stderr/exit code out, a real worker process and real SQLite
// ledger for the corpus. In-process command tests cannot see a bin that forgets to set exitCode.
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const TSX_IMPORT = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
const SRC = path.dirname(fileURLToPath(import.meta.url));

function runBin(file: string, args: readonly string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--no-warnings", "--import", TSX_IMPORT, path.join(SRC, file), ...args], { env: { PATH: process.env.PATH ?? "", HOME: os.tmpdir() } });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (c: string) => (stdout += c));
    child.stderr.setEncoding("utf8").on("data", (c: string) => (stderr += c));
    const timer = setTimeout(() => child.kill("SIGKILL"), 90_000);
    child.on("error", reject);
    child.on("close", (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

describe("omega-terminal-bench-official-campaign bin", () => {
  it("prints usage and exits 0 for no args and --help", async () => {
    for (const args of [[], ["--help"]]) {
      const r = await runBin("official-campaign-cli.ts", args);
      expect(r.code).toBe(0);
      expect(r.stdout).toContain("omega-terminal-bench-official-campaign plan --stage 1|10|100|1000|10000");
      expect(r.stdout).toContain("run is a no-spend dry-run unless --execute is supplied");
    }
  }, 120_000);

  it("an unknown command exits 1 with the failure on stderr and nothing on stdout", async () => {
    const r = await runBin("official-campaign-cli.ts", ["bogus"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("Official campaign command failed: Unknown official campaign command: bogus");
    expect(r.stdout).toBe("");
  }, 120_000);

  it("plan with missing required flags fails closed (exit 1) instead of writing a plan", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "ocb-"));
    try {
      const r = await runBin("official-campaign-cli.ts", ["plan", "--stage", "1", "--out", path.join(dir, "plan.json")]);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain("Official campaign command failed:");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 120_000);
});

describe("omega-tui-corpus bin", () => {
  let root: string;
  let corpus: string;
  let db: string;
  let worker: string;

  beforeAll(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "tcb-"));
    corpus = path.join(root, "corpus.json");
    db = path.join(root, "ledger.sqlite");
    worker = path.join(root, "worker.mjs");
    await writeFile(corpus, JSON.stringify([{ id: "a", prompt: "one" }, { id: "b", prompt: "two" }, { id: "c", prompt: "three" }]));
    // A real worker process: reads the task JSON from stdin, writes evidence naming the task, and
    // reports it as its final stdout line (earlier lines are logs).
    await writeFile(worker, [
      "import { createHash } from 'node:crypto';",
      "import { writeFileSync } from 'node:fs';",
      "let raw=''; process.stdin.setEncoding('utf8'); for await (const c of process.stdin) raw+=c;",
      "const claim=JSON.parse(raw); const id=claim.task?.id ?? claim.taskId ?? 'x';",
      `const file=${JSON.stringify(root + "/ev-")}+id+'.txt'; const bytes='evidence for '+id; writeFileSync(file, bytes);`,
      "console.log('worker log line');",
      "console.log(JSON.stringify({status:'executed',evidence:{path:file,sha256:createHash('sha256').update(bytes).digest('hex')}}));"
    ].join("\n"));
  });
  afterAll(async () => { await rm(root, { recursive: true, force: true }); });

  it("help prints usage and exits 0", async () => {
    for (const args of [[], ["help"], ["--help"], ["-h"]]) {
      const r = await runBin("tui-corpus-cli.ts", args);
      expect(r.code).toBe(0);
      expect(r.stdout).toContain("omega bench tui-corpus run --corpus");
    }
  }, 180_000);

  it("run -> status -> run: --max-tasks leaves work remaining (exit 1), the resume finishes it (exit 0), and a done corpus re-runs as a no-op", async () => {
    const first = await runBin("tui-corpus-cli.ts", ["run", "--corpus", corpus, "--db", db, "--owner", "bin-test", "--max-tasks", "2", "--", process.execPath, worker]);
    expect(first.stderr).toBe("");
    const firstOut = JSON.parse(first.stdout);
    expect(firstOut.command).toBe("run");
    expect(firstOut.summary).toMatchObject({ claimed: 2, executed: 2 });
    expect(first.code).toBe(1); // one task still outstanding

    const status = await runBin("tui-corpus-cli.ts", ["status", "--corpus", corpus, "--db", db]);
    expect(status.code).toBe(1);
    expect(JSON.parse(status.stdout)).toMatchObject({ command: "status", summary: { incomplete: true, states: { executed: 2, pending: 1 } } });

    const second = await runBin("tui-corpus-cli.ts", ["run", "--corpus", corpus, "--db", db, "--", process.execPath, worker]);
    expect(second.code).toBe(0);
    expect(JSON.parse(second.stdout).summary).toMatchObject({ claimed: 1, executed: 1, scopeRemaining: 0 });

    const done = await runBin("tui-corpus-cli.ts", ["status", "--corpus", corpus, "--db", db]);
    expect(done.code).toBe(0);
    expect(JSON.parse(done.stdout).summary.states).toMatchObject({ executed: 3 });

    const noop = await runBin("tui-corpus-cli.ts", ["run", "--corpus", corpus, "--db", db, "--", process.execPath, worker]);
    expect(noop.code).toBe(0);
    expect(JSON.parse(noop.stdout).summary).toMatchObject({ claimed: 0 });
  }, 300_000);

  it("a worker that emits garbage defers the task and the run exits 1", async () => {
    const db2 = path.join(root, "ledger2.sqlite");
    const r = await runBin("tui-corpus-cli.ts", ["run", "--corpus", corpus, "--db", db2, "--max-tasks", "1", "--retry-ms", "1", "--", process.execPath, "-e", "console.log('not json')"]);
    expect(r.code).toBe(1);
    expect(JSON.parse(r.stdout).summary).toMatchObject({ claimed: 1, executed: 0, deferred: 1 });
  }, 120_000);

  const usageErrors: ReadonlyArray<readonly [string, string[], RegExp]> = [
    ["unknown subcommand", ["frobnicate"], /Unknown TUI corpus command: frobnicate/],
    ["run without worker", ["run", "--corpus", "c.json", "--db", "d"], /requires a worker command after --/],
    ["status without --corpus", ["status", "--db", "d"], /--corpus is required/],
    ["status without --db", ["status", "--corpus", "c.json"], /--db is required/],
    ["flag missing its value", ["run", "--corpus", "--db", "d", "--", "x"], /--corpus requires a value/],
    ["worker-index without count", ["run", "--corpus", "c", "--db", "d", "--worker-index", "1", "--", "x"], /must be supplied together/],
    ["shards with worker-index", ["run", "--corpus", "c", "--db", "d", "--shards", "0-3", "--worker-index", "0", "--worker-count", "2", "--", "x"], /cannot be combined/],
    ["max-tasks zero", ["run", "--corpus", "c", "--db", "d", "--max-tasks", "0", "--", "x"], /--max-tasks must be a positive integer/],
    ["bad shards token", ["run", "--corpus", "c", "--db", "d", "--shards", "a-b", "--", "x"], /invalid --shards token: a-b/],
    ["descending shards", ["run", "--corpus", "c", "--db", "d", "--shards", "5-2", "--", "x"], /descending --shards range/],
    ["worker-index out of range", ["run", "--corpus", "c", "--db", "d", "--worker-index", "4", "--worker-count", "4", "--", "x"], /--worker-index must be from 0 through/],
    ["worker-count above 256", ["run", "--corpus", "c", "--db", "d", "--worker-index", "0", "--worker-count", "300", "--", "x"], /at most 256/]
  ];
  for (const [label, args, pattern] of usageErrors) {
    it(`fails with exit 1 and a clear message: ${label}`, async () => {
      const r = await runBin("tui-corpus-cli.ts", args);
      expect(r.code).toBe(1);
      expect(r.stderr).toMatch(pattern);
      expect(r.stderr).toContain("TUI corpus command failed:");
      expect(r.stdout).toBe("");
    }, 120_000);
  }

  it("worker-index/worker-count partitions the corpus: the two halves are disjoint and together complete it", async () => {
    const db3 = path.join(root, "ledger3.sqlite");
    const half0 = JSON.parse((await runBin("tui-corpus-cli.ts", ["run", "--corpus", corpus, "--db", db3, "--worker-index", "0", "--worker-count", "2", "--", process.execPath, worker])).stdout);
    const half1Run = await runBin("tui-corpus-cli.ts", ["run", "--corpus", corpus, "--db", db3, "--worker-index", "1", "--worker-count", "2", "--", process.execPath, worker]);
    const half1 = JSON.parse(half1Run.stdout);
    expect(half0.summary.claimed + half1.summary.claimed).toBe(3);
    expect(half0.summary.executed + half1.summary.executed).toBe(3);
    expect(half1.summary.scopeRemaining).toBe(0);
    expect(half1Run.code).toBe(0);
    const status = JSON.parse((await runBin("tui-corpus-cli.ts", ["status", "--corpus", corpus, "--db", db3])).stdout);
    expect(status.summary.states).toMatchObject({ executed: 3 });
  }, 180_000);

  it("--shards restricts a run to those logical shards: shard 0 alone cannot claim every task", async () => {
    const db4 = path.join(root, "ledger4.sqlite");
    const r = await runBin("tui-corpus-cli.ts", ["run", "--corpus", corpus, "--db", db4, "--shards", "0", "--", process.execPath, worker]);
    const out = JSON.parse(r.stdout);
    expect(out.summary.claimed).toBeLessThan(3);
    expect(out.summary.claimed).toBe(out.summary.executed);
    expect(r.code).toBe(out.summary.scopeRemaining === 0 ? 0 : 1);
  }, 120_000);
});
