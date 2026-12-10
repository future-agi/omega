import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import {
  CommandSubagentRunner,
  LocalSandbox,
  compareOmegaWorkerPatchCaptures,
  createOmegaWorkerPatchCaptureFromGit,
  createShellSubagentProfile,
  evaluateOmegaWorkerPatchPolicy,
  type OmegaWorkerPatchCapture
} from "./index.js";

/**
 * A code worker end to end with every part real except the model: a stand-in CLI launched through the
 * subagent runner in a real `LocalSandbox` on a real git checkout, its edit captured from real
 * `git status` / `git diff`, and two workers' patches compared for the merge back. Covers the sandbox
 * boundary (a worker told to write outside its root), the empty patch, the secret in a diff, and a
 * merge-back conflict.
 */

const dirs: string[] = [];
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", HOME: cwd } });

function checkout(files: Record<string, string> = { "price.js": "export const price = 3;\n", "util.js": "export const util = 1;\n" }): string {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-worker-git-")));
  dirs.push(root);
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "t@example.com");
  git(root, "config", "user.name", "t");
  for (const [name, text] of Object.entries(files)) writeFileSync(path.join(root, name), text);
  git(root, "add", "-A");
  git(root, "commit", "-qm", "base");
  return root;
}

/** A stand-in coding CLI: applies `file|from|to` lines from stdin, or writes to an absolute path given as `write|abs|text`. */
const CLI = `
const fs = require('node:fs');
let task = '';
process.stdin.on('data', (c) => (task += c));
process.stdin.on('end', () => {
  for (const line of task.split('\\n').filter(Boolean)) {
    const [kind, a, b] = line.split('|');
    if (kind === 'write') { try { fs.writeFileSync(a, b); console.log('wrote ' + a); } catch (e) { console.error('blocked: ' + e.code); process.exitCode = 3; } }
    else { const s = fs.readFileSync(kind, 'utf8'); fs.writeFileSync(kind, s.split(a).join(b)); console.log('edited ' + kind); }
  }
});`;
const worker = createShellSubagentProfile({ id: "coder", name: "Coder", command: process.execPath, args: ["-e", CLI], timeoutMs: 20_000 });

async function runWorker(root: string, task: string, sandbox = new LocalSandbox({ mode: "local", root, inheritEnv: false })) {
  return new CommandSubagentRunner().run({ task, profile: worker, sandbox });
}

function capture(root: string, id: string): OmegaWorkerPatchCapture {
  git(root, "add", "-A", "-N");
  return createOmegaWorkerPatchCaptureFromGit({
    captureId: id,
    statusPorcelain: git(root, "status", "--porcelain=v1", "-uall"),
    numstat: git(root, "diff", "--numstat"),
    diffText: git(root, "diff")
  });
}

describe("a code worker edits a real checkout and the edit is captured", () => {
  it("records the changed file, its line counts and the diff body, and leaves other files untouched", async () => {
    const root = checkout();
    const result = await runWorker(root, "price.js|= 3|= 4");
    expect(result.status).toBe("succeeded");
    const patch = capture(root, "p1");
    expect(patch.status).toBe("captured");
    expect(patch.files.map((f) => f.path)).toEqual(["price.js"]);
    expect(patch.stats).toMatchObject({ filesChanged: 1, insertions: 1, deletions: 1 });
    expect(patch.diff).toContain("+export const price = 4;");
    expect(readFileSync(path.join(root, "util.js"), "utf8")).toBe("export const util = 1;\n");
    expect(evaluateOmegaWorkerPatchPolicy(patch).status).toBe("passed");
  });

  it("a worker that changes nothing yields an empty capture, not a fabricated one", async () => {
    const root = checkout();
    expect((await runWorker(root, "price.js|nothing-to-find|x")).status).toBe("succeeded");
    expect(capture(root, "p-empty").status).toBe("empty");
  });

  it("a new file is captured as added", async () => {
    const root = checkout();
    await runWorker(root, "write|new.txt|hello");
    const patch = capture(root, "p-new");
    expect(patch.files.find((f) => f.path === "new.txt")).toMatchObject({ changeKind: "added" });
  });

  it("a secret the worker wrote is masked in the stored diff", async () => {
    const root = checkout();
    await runWorker(root, "price.js|= 3|= 3; const k = 'sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'");
    const patch = capture(root, "p-secret");
    expect(patch.diff ?? "").not.toContain("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
    expect(patch.diffRedacted).toBe(true);
  });
});

describe("the sandbox boundary around a worker", () => {
  it("a worker told to write outside its root cannot, where the host kernel can confine it, and the checkout stays clean", async () => {
    const root = checkout();
    // Not under the temp dir: that is scratch space a confined command may write to.
    const outsideDir = mkdtempSync(path.join(homedir(), ".omega-escape-"));
    dirs.push(outsideDir);
    const outside = path.join(outsideDir, "escape.txt");
    const confined = new LocalSandbox({ mode: "local", root, inheritEnv: false, confineShell: "auto" });
    const result = await runWorker(root, `write|${outside}|pwned`, confined);
    if (process.platform === "darwin") {
      expect(existsSync(outside)).toBe(false);
      expect(result.status).toBe("failed");
      expect(result.stderr).toMatch(/blocked/);
    } else {
      // No kernel mechanism here: the sandbox must say so instead of pretending, and "required" must refuse to run.
      // The sandbox throws the refusal before spawning; the runner reports it as a failed run with that message.
      const strict = new LocalSandbox({ mode: "local", root, inheritEnv: false, confineShell: "required" });
      const refused = await runWorker(root, `write|${outside}|pwned2`, strict);
      expect(refused.status).toBe("failed");
      expect(refused.stderr).toMatch(/confinement is required but unavailable, so the command was refused/);
      expect(refused.stdout).toBe("");
      expect(readFileSync(outside, "utf8").includes("pwned2")).toBe(false);
    }
    expect(capture(root, "p-escape").status).toBe("empty");
  });

  it("a profile cwd that climbs out of the root is refused before the worker starts", async () => {
    const root = checkout();
    const sandbox = new LocalSandbox({ mode: "local", root, inheritEnv: false });
    const escaping = createShellSubagentProfile({ id: "esc", name: "Esc", command: process.execPath, args: ["-e", "console.log(process.cwd())"], cwd: ".." });
    const result = await new CommandSubagentRunner().run({ task: "x", profile: escaping, sandbox });
    expect(result.status).toBe("failed");
    expect(result.stderr).toMatch(/escapes root/);
    expect(result.stdout).toBe("");
  });

  it("the worker does not inherit the parent's secrets", async () => {
    const root = checkout();
    process.env.OMEGA_TEST_WORKER_SECRET = "top-secret-value";
    try {
      const probe = createShellSubagentProfile({ id: "env", name: "Env", command: process.execPath, args: ["-e", "console.log('seen=' + (process.env.OMEGA_TEST_WORKER_SECRET ?? 'none'))"] });
      const result = await new CommandSubagentRunner().run({ task: "x", profile: probe, sandbox: new LocalSandbox({ mode: "local", root, inheritEnv: false }) });
      expect(result.stdout).toContain("seen=none");
    } finally {
      delete process.env.OMEGA_TEST_WORKER_SECRET;
    }
  });
});

describe("merge back: two workers on the same base", () => {
  it("edits to different files are compatible; edits to the same file diverge", async () => {
    const a = checkout();
    const b = checkout();
    const c = checkout();
    await runWorker(a, "price.js|= 3|= 4");
    await runWorker(b, "util.js|= 1|= 2");
    await runWorker(c, "price.js|= 3|= 5");
    const pa = capture(a, "a");
    const pb = capture(b, "b");
    const pc = capture(c, "c");
    expect(compareOmegaWorkerPatchCaptures(pa, pb).status).toBe("compatible");
    const conflict = compareOmegaWorkerPatchCaptures(pa, pc);
    expect(conflict.status).toBe("diverged");
    expect(conflict.files.find((f) => f.path === "price.js")?.status).toBe("changed");
  });

  it("the same edit twice is identical, and a patch compared with an empty one is not a conflict", async () => {
    const a = checkout();
    const b = checkout();
    const none = checkout();
    await runWorker(a, "price.js|= 3|= 4");
    await runWorker(b, "price.js|= 3|= 4");
    const pa = capture(a, "a");
    expect(compareOmegaWorkerPatchCaptures(pa, capture(b, "b")).status).toBe("identical");
    expect(compareOmegaWorkerPatchCaptures(pa, capture(none, "n")).status).not.toBe("diverged");
  });

  it("Omega's verdict on two worker patches agrees with what git does when the second is applied to the first's checkout", async () => {
    const mk = () => checkout({ "price.js": "export const price = 3;\n", "util.js": "export const util = 1;\n" });
    const first = mk();
    const compatible = mk();
    const conflicting = mk();
    await runWorker(first, "price.js|= 3|= 4");
    await runWorker(compatible, "util.js|= 1|= 2");
    await runWorker(conflicting, "price.js|= 3|= 5");
    const cases: Array<[string, string, "compatible" | "diverged"]> = [
      ["util edit", compatible, "compatible"],
      ["price edit", conflicting, "diverged"]
    ];
    const firstPatch = capture(first, "first");
    git(first, "add", "-A");
    git(first, "commit", "-qm", "first worker");
    for (const [label, other, verdict] of cases) {
      const patchFile = path.join(tmpdir(), `omega-merge-${path.basename(other)}.patch`);
      writeFileSync(patchFile, git(other, "diff"));
      dirs.push(patchFile);
      const applies = (() => { try { git(first, "apply", "--check", patchFile); return true; } catch { return false; } })();
      expect(compareOmegaWorkerPatchCaptures(firstPatch, capture(other, `o-${label}`)).status, label).toBe(verdict);
      // The first worker's edit is committed here, so a patch for a line it also changed is the one git refuses.
      expect(applies, label).toBe(verdict === "compatible");
    }
  });
});
