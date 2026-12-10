/**
 * Out-of-band probe of the benchmark-family path: ONE task per named family, straight through the
 * worker's delegate, writing to a probe log and NEVER to the campaign ledger. The point is to learn
 * each family's real block reason (or that it runs) before spending an hour discovering it by crashing.
 *
 *   node xs-bench-probe.mjs <family> [family ...]
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { loadavg } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { materialTaskFingerprint, MATERIAL_TASK_FINGERPRINT_ALGORITHM } from "../corpus-task-fingerprint.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

/**
 * REPO ROOT, derived — never a personal absolute path.
 *
 * These paths used to be typed out as `/Users/<someone>/Documents/...`, which fails
 * `check:repository-hygiene` (`personal-absolute-path`) and, worse, made the script silently
 * unrunnable for anyone else: the default run dir pointed into a home directory that does not
 * exist on their machine. This file already knows where it is; derive from that.
 */
const REPO_ROOT = resolve(HERE, "..", "..", "..", "..", "..");
const DEFAULT_RUN_DIR = resolve(REPO_ROOT, ".omega/bench/cross-surface/tui-run");
const RUN_DIR = process.env.OMEGA_XSURFACE_RUN_DIR ?? DEFAULT_RUN_DIR;
const WORKER = resolve(HERE, "xs-tui-worker.mjs");
const PROBE_LOG = resolve(RUN_DIR, "bench-probe.jsonl");
const FROZEN = resolve(RUN_DIR, "task-set.frozen.json");
// ENV-ONLY: see xs-supervisor.mjs. A baked credential path is a hygiene failure and runs as the
// wrong (or no) identity on every machine but one.
const SA = process.env.OMEGA_XSURFACE_SA ?? process.env.GOOGLE_APPLICATION_CREDENTIALS ?? "";
const BUDGET_MS = Number(process.env.XS_PROBE_BUDGET_MS ?? 6 * 60_000);

const taskSet = JSON.parse(readFileSync(FROZEN, "utf8"));
const frozenSha = createHash("sha256").update(readFileSync(FROZEN)).digest("hex");
const families = process.argv.slice(2);

for (const family of families) {
  const task = taskSet.tasks.find((t) => t.family === family);
  if (task === undefined) { console.log(family, "NO TASK IN SET"); continue; }
  const envelope = {
    protocol: "omega-tui-campaign-task/v1",
    campaign: { sourceCorpusSha256: frozenSha, materialFingerprintAlgorithm: MATERIAL_TASK_FINGERPRINT_ALGORITHM },
    claim: {
      taskId: String(task.record.id),
      materialTaskSha256: materialTaskFingerprint(task.record),
      corpusIndex: taskSet.tasks.indexOf(task),
      logicalShard: Number(task.shard ?? 0),
      attempts: { executions: 1 },
      lease: { holder: "xsurface-probe", expiresAt: new Date(Date.now() + 30 * 60_000).toISOString() },
    },
    task: task.record,
  };
  const t0 = Date.now();
  const loadAtStart = loadavg()[0];
  const result = await new Promise((done) => {
    const child = spawn(process.execPath, [WORKER], {
      cwd: HERE,
      env: { ...process.env, GOOGLE_APPLICATION_CREDENTIALS: SA, XS_RUN_ROOT: resolve(RUN_DIR, "probe-attempts"), TUI_SIM_CAMPAIGN_OUTPUT_ROOT: resolve(RUN_DIR, "probe-attempts", `p${Date.now()}`), TUI_SIM_REQUIRED_MODEL: "gemini-3.5-flash",
        // batch-drive reads the BACKEND only from TUI_SIM_BACKEND. Without it the delegate launched
        // `--model gemini-3.5-flash` against the default provider and the TUI answered
        // `Unknown model "gemini-3.5-flash" for provider "anthropic"` [TUI-STARTUP-001].
        TUI_SIM_BACKEND: "vertex" },
      stdio: ["pipe", "pipe", "pipe"], detached: true,
    });
    let out = ""; let err = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    const timer = setTimeout(() => { try { process.kill(-child.pid, "SIGKILL"); } catch { /* gone */ } }, BUDGET_MS);
    child.on("close", (code) => {
      clearTimeout(timer);
      const lines = out.split("\n").map((l) => l.trim()).filter(Boolean);
      let parsed = null;
      for (let i = lines.length - 1; i >= 0; i--) { try { parsed = JSON.parse(lines[i]); break; } catch { /* log */ } }
      done({ code, parsed, stderrTail: err.slice(-1200), stdoutTail: out.slice(-1200) });
    });
    child.stdin.end(JSON.stringify(envelope));
  });
  const row = {
    probe: "omega-xsurface-bench-probe/v1", family, task_id: task.task_id,
    elapsedMs: Date.now() - t0, exitCode: result.code, loadAtStart, loadAtEnd: loadavg()[0],
    status: result.parsed?.status ?? null, reason: result.parsed?.reason ?? null,
    details: result.parsed?.details ?? null,
    stderrTail: result.parsed === null ? result.stderrTail : undefined,
    stdoutTail: result.parsed === null ? result.stdoutTail : undefined,
  };
  appendFileSync(PROBE_LOG, `${JSON.stringify(row)}\n`);
  console.log(family, "->", row.status, "|", String(row.reason ?? "").slice(0, 220), `| ${(row.elapsedMs / 1000).toFixed(0)}s`);
}
