import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createLocalMergeBackEnvironment } from "./code-merge-back.js";
import { mergeBackWithRepair } from "./code-merge-back-repair.js";

const roots: string[] = [];
const git = (cwd: string, ...a: string[]) =>
  execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...a], { cwd, encoding: "utf8" });

function repoWithWorktree() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "omega-repair-")));
  roots.push(root);
  const repo = join(root, "repo");
  const files: Record<string, string> = {
    "src/format.js": "export function money(c) { return (c / 100).toFixed(2); }\n",
    "check.js": 'import { money } from "./src/format.js";\nif (money(1234) !== "$12.34") { console.error("money(1234) was " + money(1234) + ", expected $12.34"); process.exit(1); }\nconsole.log("ok");\n',
    "package.json": '{"type":"module"}\n'
  };
  for (const [p, c] of Object.entries(files)) { mkdirSync(dirname(join(repo, p)), { recursive: true }); writeFileSync(join(repo, p), c); }
  git(repo, "init", "-q", "-b", "main");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  const lane = join(root, "lane");
  git(repo, "worktree", "add", "-q", "-b", "currency", lane, "main");
  return { root, repo, lane };
}
const readLane = (lane: string) => [{ path: "src/format.js", content: readFileSync(join(lane, "src/format.js"), "utf8") }];

afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

describe("mergeBackWithRepair in real git worktrees", () => {
  it("returns the failing check output to the worker, which fixes its lane, then merges", async () => {
    const { root, repo, lane } = repoWithWorktree();
    // The scripted worker's first attempt forgets the $; it only fixes it after reading the check's own output.
    writeFileSync(join(lane, "src/format.js"), "export function money(c) { return (c / 100).toFixed(2); }\n");
    const seen: string[] = [];
    const env = createLocalMergeBackEnvironment({ canonicalRoot: repo, seedFromCanonical: true, tmpRoot: join(root, "mb") });
    const res = await mergeBackWithRepair(
      { id: "currency", sourceTeamId: "w1", goalId: "g", files: readLane(lane), verifyCommand: "node check.js" },
      env,
      (req) => {
        seen.push(req.verifyOutput);
        if (!req.verifyOutput.includes("expected $12.34")) return undefined;
        writeFileSync(join(lane, "src/format.js"), 'export function money(c) { return "$" + (c / 100).toFixed(2); }\n');
        return readLane(lane);
      }
    );
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain("money(1234) was 12.34");
    expect(res.merged).toBe(true);
    expect(res.repairTurns).toBe(1);
    expect(res.attempts.map((a) => a.verifyPassed)).toEqual([false, true]);
    expect(readFileSync(join(repo, "src/format.js"), "utf8")).toContain('"$"');
    expect(execFileSync(process.execPath, ["check.js"], { cwd: repo, encoding: "utf8" })).toContain("ok");
  });

  it("stops at the repair bound, leaves canonical untouched and reports the last failure", async () => {
    const { root, repo, lane } = repoWithWorktree();
    const before = readFileSync(join(repo, "src/format.js"), "utf8");
    let calls = 0;
    const env = createLocalMergeBackEnvironment({ canonicalRoot: repo, seedFromCanonical: true, tmpRoot: join(root, "mb") });
    const res = await mergeBackWithRepair(
      { id: "currency", sourceTeamId: "w1", goalId: "g", files: readLane(lane), verifyCommand: "node check.js" },
      env,
      () => { calls += 1; return readLane(lane); }, // a worker that never fixes anything
      { maxRepairTurns: 2 }
    );
    expect(calls).toBe(2);
    expect(res.merged).toBe(false);
    expect(res.repairTurns).toBe(2);
    expect(res.attempts).toHaveLength(3);
    expect(res.verifyOutput).toContain("expected $12.34");
    expect(readFileSync(join(repo, "src/format.js"), "utf8")).toBe(before);
  });

  it("does not repair structural refusals, and a throwing or empty repair stays refused", async () => {
    const { root, repo, lane } = repoWithWorktree();
    const env = createLocalMergeBackEnvironment({ canonicalRoot: repo, seedFromCanonical: true, tmpRoot: join(root, "mb") });
    let calls = 0;
    const unsafe = await mergeBackWithRepair(
      { id: "x", sourceTeamId: "w", goalId: "g", files: [{ path: "../evil.js", content: "x" }], verifyCommand: "node check.js" },
      env, () => { calls += 1; return undefined; }
    );
    expect(unsafe.merged).toBe(false);
    expect(calls).toBe(0);
    const art = { id: "currency", sourceTeamId: "w1", goalId: "g", files: readLane(lane), verifyCommand: "node check.js" };
    const thrown = await mergeBackWithRepair(art, env, () => { throw new Error("model down"); });
    expect(thrown.merged).toBe(false);
    expect(thrown.reason).toContain("model down");
    const empty = await mergeBackWithRepair(art, env, () => []);
    expect(empty.reason).toContain("no repair");
    const zero = await mergeBackWithRepair(art, env, () => readLane(lane), { maxRepairTurns: 0 });
    expect(zero.repairTurns).toBe(0);
    expect(zero.merged).toBe(false);
  });
});
