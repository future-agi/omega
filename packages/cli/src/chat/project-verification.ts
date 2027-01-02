import { createHash } from "node:crypto";
import { constants, existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readlink, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { LocalSandbox, redactSecretsInText } from "@omega/core";
import { VerifiedTreeCheckpoint, type VerifiedTreeManifest } from "@omega/core/goal-loop-policy";
import {
  compareAffectedTests, discoverProjectRunners, isProjectTest, readRunnerReport, settleRun,
  type CheckReceipt, type ProjectRunner, type RunEvidence, type RunnerReport,
} from "@omega/core/run-settlement";
import { execFile, execFileSync } from "../own-programs.js";
import { backgroundVerificationPolicy } from "./background-best-of-n.js";
import { NO_GIT_FETCH, NO_GIT_PROGRAMS } from "./git-programs.js";

const excluded = /(?:^|\/)(?:node_modules|\.venv|venv|\.omega|__pycache__|\.pytest_cache|target)(?:\/|$)|\.pyc$/u;
const limit = 128 * 1024 * 1024;
const gitEnv = { ...process.env, ...NO_GIT_FETCH, GIT_OPTIONAL_LOCKS: "0" };
function git(root: string, ...args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("git", [...NO_GIT_PROGRAMS, "-C", root, ...args],
      { env: gitEnv, timeout: 10_000, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout) => error ? reject(error) : resolve(stdout));
  });
}

type Entry = { data: Buffer; mode: number };
type Snapshot = Map<string, Entry>;
function valid(file: string) {
  return !file.includes("\\") && !file.includes("\uFFFD") &&
    file.split("/").every(part => part && part !== "." && part !== ".." && part !== ".git");
}

/** Read actual bytes, including staged and untracked work. Never update the user's index. */
async function working(root: string, keep: boolean) {
  const [tracked, untracked] = await Promise.all([
    git(root, "ls-files", "-z", "--cached"),
    git(root, "ls-files", "-z", "--others", "--exclude-standard"),
  ]);
  const names = new Set([...tracked.split("\0"), ...untracked.split("\0").filter(file => !excluded.test(file))]);
  const rootPath = await realpath(root);
  const checked = new Set<string>();
  const files: Snapshot = new Map();
  const hash = createHash("sha256");
  let bytes = 0;
  for (const file of [...names].filter(Boolean).sort()) {
    if (!valid(file)) throw new Error("Unsupported path");
    const full = path.join(rootPath, file);
    const parent = path.dirname(full);
    if (!checked.has(parent)) {
      const resolved = await realpath(parent).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return undefined;
      });
      if (!resolved) continue;
      if (resolved !== parent) throw new Error("Unsupported directory link");
      checked.add(parent);
    }
    const stat = await lstat(full).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (!stat) continue;
    if (stat.isSymbolicLink()) {
      const data = Buffer.from(await readlink(full));
      hash.update(JSON.stringify([file, 0o120000, data.length])).update(data);
      if (keep) files.set(file, { data, mode: 0o120000 });
      continue;
    }
    if (!stat.isFile() || (keep && (bytes += stat.size) > limit)) throw new Error("Unsupported snapshot");
    const fd = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const mode = stat.mode & 0o111 ? 0o755 : 0o644;
      hash.update(JSON.stringify([file, mode, stat.size]));
      if (keep) {
        const data = await fd.readFile();
        if (data.length !== stat.size) throw new Error("File changed while reading");
        hash.update(data);
        files.set(file, { data, mode });
      } else {
        for await (const chunk of fd.createReadStream({ autoClose: false })) hash.update(chunk);
      }
    } finally {
      await fd.close();
    }
  }
  return { hash: hash.digest("hex"), files };
}

// Read pinned blobs directly. Checkout, filters and project hooks do not run.
async function clean(root: string, commit: string): Promise<Snapshot> {
  const rows = (await git(root, "ls-tree", "-rz", commit, "--", ".")).split("\0").filter(Boolean).map(row => {
    const fields = /^(100644|100755|120000) blob ([0-9a-f]+)\t(.+)$/su.exec(row);
    if (!fields || !valid(fields[3]!)) throw new Error("Unsupported base entry");
    return { mode: fields[1] === "120000" ? 0o120000 : parseInt(fields[1]!, 8) & 0o777, id: fields[2]!, file: fields[3]! };
  });
  const data = execFileSync("git", [...NO_GIT_PROGRAMS, "-C", root, "cat-file", "--batch"], {
    input: rows.map(row => row.id + "\n").join(""), env: gitEnv, timeout: 10_000, maxBuffer: limit, stdio: "pipe",
  });
  let offset = 0;
  const files: Snapshot = new Map();
  for (const row of rows) {
    const end = data.indexOf(10, offset);
    const [id, type, size] = data.toString("ascii", offset, end).split(" ");
    if (id !== row.id || type !== "blob" || end < 0 || !size || end + Number(size) + 1 >= data.length) throw new Error("Incomplete base");
    offset = end + 1;
    files.set(row.file, { data: data.subarray(offset, offset + Number(size)), mode: row.mode });
    offset += Number(size) + 1;
  }
  return files;
}

function runnersFor(root: string, files: Snapshot) {
  return discoverProjectRunners([...files.keys()], command => command.includes("/")
    ? existsSync(path.join(root, command))
    : process.env.PATH?.split(path.delimiter).some(dir => existsSync(path.join(dir, command))) === true);
}

async function execute(root: string, files: Snapshot, runner: ProjectRunner, signal: AbortSignal) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-verify-"));
  try {
    for (const [file, entry] of files) {
      signal.throwIfAborted();
      const full = path.join(dir, file);
      await mkdir(path.dirname(full), { recursive: true });
      if (entry.mode === 0o120000) {
        const target = entry.data.toString();
        if (path.isAbsolute(target) || !path.resolve(path.dirname(full), target).startsWith(dir + path.sep)) {
          throw new Error("External link in test snapshot");
        }
        await symlink(target, full);
      } else {
        await writeFile(full, entry.data, { mode: entry.mode, flag: "wx" });
      }
    }
    // Reuse installed dependencies read-only under the sandbox, never install them.
    if (existsSync(path.join(root, "node_modules")) && !existsSync(path.join(dir, "node_modules"))) {
      await symlink(path.join(root, "node_modules"), path.join(dir, "node_modules"), "dir");
    }
    const sandbox = new LocalSandbox({ ...backgroundVerificationPolicy(dir), secretEnv: [] });
    try {
      const command = runner.command.includes("/") ? path.join(root, runner.command) : runner.command;
      const result = await sandbox.run({ command, args: runner.args, signal, timeoutMs: 30_000, maxOutputBytes: 4_000_000 });
      const report = readRunnerReport(runner.kind, result.stdout, result.exitCode, dir);
      if (result.truncated || result.cancelled) report.inconclusive = true;
      return { ...report, exitCode: result.exitCode };
    } finally {
      await sandbox.dispose();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function checkpoint(files: Snapshot, hash: string, receipts: CheckReceipt[]) {
  const manifest: VerifiedTreeManifest["files"] = Object.create(null);
  for (const [file, { data }] of files) {
    const content = data.toString("utf8");
    if (!data.includes(0) && Buffer.from(content).equals(data)) {
      manifest[file] = { content, sha256: createHash("sha256").update(data).digest("hex") };
    }
  }
  const tree = new VerifiedTreeCheckpoint();
  tree.observe({ files: manifest, treeHash: hash, verified: true, score: 1, receipts });
  const best = tree.best;
  tree.settle();
  return best && { kind: "check_passed" as const, treeHash: best.treeHash };
}

export interface RunDelivery extends Observations {
  settlement: ReturnType<typeof settleRun>;
  serviceLeases: readonly import("@omega/core/effort-policy").ServiceLease[];
}

interface Observations {
  deliveredTreeHash?: string;
  receipts: CheckReceipt[];
  comparison?: { complete: boolean; newlyFailing: string[]; status?: "complete" | "inconclusive" };
  checkpoint?: { kind: "check_passed"; treeHash: string };
}


async function compare(compareRegressions: typeof compareAffectedTests, root: string, commit: string, final: Snapshot, hash: string, signal: AbortSignal, result: Observations) {
  const base = await clean(root, commit);
  const original = new Map(final);
  let edited = false;
  for (const [name, entry] of base) {
    if (isProjectTest(name) && !final.get(name)?.data.equals(entry.data)) {
      original.set(name, entry);
      edited = true;
    }
  }
  const runners = runnersFor(root, original);
  const comparison = { complete: runners.length > 0, newlyFailing: [] as string[] };
  result.comparison = comparison;
  for (const runner of runners) {
    signal.throwIfAborted();
    const run = async (files: Snapshot, cancel: AbortSignal) => {
      const selected = runnersFor(root, files).find(item => item.kind === runner.kind);
      if (!selected) throw new Error("Missing runner");
      return execute(root, files, selected, AbortSignal.any([cancel, signal]));
    };
    const current = runnersFor(root, final).find(item => item.kind === runner.kind);
    const report = current ? await execute(root, final, current, signal) : undefined;
    const script = runner.args.findIndex(arg => arg.includes("\n"));
    const receipt: CheckReceipt | undefined = report && {
      command: [runner.command, ...runner.args.slice(0, script < 0 ? 1 : script), "(" + runner.kind + ")"].join(" "), treeHash: hash, kind: "regression",
      exitCode: report.exitCode, timestampMs: Date.now(), testsExecuted: report.testsExecuted, newlyFailing: [],
    };
    if (receipt) result.receipts.push(receipt);
    if (!report || report.inconclusive) comparison.complete = false;
    const outcome = await compareRegressions({
      async run(tree, _ids, cancel): Promise<RunnerReport> {
        const check = await run(tree === "base" ? base : tree === "original" ? original : final, cancel);
        if (check.inconclusive) throw new Error("Incomplete test run");
        return check;
      },
    }, {
      editedExistingTest: edited, remainingMs: 300_000,
      finalFailures: report && !report.inconclusive ? report.failed : [],
    });
    if (receipt) receipt.newlyFailing = outcome.newlyFailing.map(id => redactSecretsInText(id));
    if (!outcome.complete) comparison.complete = false;
    comparison.newlyFailing.push(...outcome.newlyFailing.map(id => redactSecretsInText(id)));
  }
}

/** Bind one chat turn to its original commit, even if a tool moves HEAD. */
export async function verificationFor(root: string, enabled: boolean, signal: AbortSignal) {
  const commit = await git(root, "rev-parse", "--verify", "HEAD^{commit}").then(s => s.trim(), () => undefined);
  const initial = enabled && commit ? await working(root, false).catch(() => undefined) : undefined;
  let previous: Observations | undefined;
  let repaired = false;
  let compareRegressions = compareAffectedTests;
  async function inspect(declined: boolean) {
    const result: Observations = { receipts: [] };
    if (!commit) return result;
    try {
      const { hash, files } = await working(root, enabled && !declined);
      result.deliveredTreeHash = hash;
      if (!enabled || declined || signal.aborted) return result;
      if (previous?.deliveredTreeHash === hash) return previous;
      await compare(compareRegressions, root, commit, files, hash, AbortSignal.any([signal, AbortSignal.timeout(90_000)]), result);
      if (signal.aborted || (await working(root, false)).hash !== hash) throw new Error("Delivery changed");
      if (settleRun(result).status === "verified") {
        const saved = checkpoint(files, hash, result.receipts);
        if (saved) result.checkpoint = saved;
      }
    } catch {
      result.comparison = { complete: false, newlyFailing: [] };
      const delivered = await working(root, false).catch(() => undefined);
      if (delivered) result.deliveredTreeHash = delivered.hash;
      else delete result.deliveredTreeHash;
    }
    if (result.comparison) result.comparison.status = result.comparison.complete ? "complete" : "inconclusive";
    previous = result;
    return result;
  }
  return {
    useGate(compare: typeof compareAffectedTests) { compareRegressions = compare; },
    async repair(declined: boolean) {
      if (declined || repaired || !enabled || signal.aborted) return false;
      const evidence = await inspect(false);
      if (!evidence.comparison?.complete || !evidence.comparison.newlyFailing.length || signal.aborted) return false;
      repaired = true;
      return true;
    },
    async finish(input: RunEvidence) {
      const evidence = await inspect(Boolean(input.declined || input.failed || input.deadline));
      const changed = input.changed || Boolean(initial && initial.hash !== evidence.deliveredTreeHash);
      return { ...evidence, settlement: settleRun({ ...input, ...evidence, changed }) };
    },
  };
}
