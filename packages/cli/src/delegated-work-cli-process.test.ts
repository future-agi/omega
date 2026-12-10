import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Real `omega` processes against the built binary, in a scratch cwd (the CLI writes ./.omega by default).
const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));
let cwd = "";
beforeAll(async () => { cwd = await mkdtemp(path.join(tmpdir(), "omega-dw-cli-")); });
afterAll(async () => { await rm(cwd, { recursive: true, force: true }); });

function omega(args: string[], input?: string): { code: number | null; out: string; err: string } {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", input, timeout: 60_000 });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

describe.skipIf(!existsSync(CLI))("omega delegated-work (real process)", { timeout: 180_000 }, () => {
  it("usage errors name the command and exit 1; unknown subcommands say so", () => {
    expect(omega(["delegated-work", "bogus"])).toMatchObject({ code: 1, err: expect.stringContaining("Unknown delegated-work command: bogus") });
    for (const [sub, needle] of [
      ["get", "Usage: omega delegated-work get <recordId>"],
      ["adapter-get", "Usage: omega delegated-work adapter-get <adapterRecordId>"],
      ["save", "Usage: omega delegated-work save <artifact.json>"],
      ["worker-pool", "Usage: omega delegated-work worker-pool <sessionId> --worker"],
      ["runtime-mesh-plan", "Usage: omega delegated-work runtime-mesh-plan --objective"],
      ["runtime-mesh-open", "Usage: omega delegated-work runtime-mesh-open <meshRecordId>"],
      ["lease-release", "Usage: omega delegated-work lease-release"],
      ["run", "Usage: omega delegated-work run --command"],
      ["adapter-run", "Usage: omega delegated-work adapter-run"]
    ] as const) {
      const r = omega(["delegated-work", sub]);
      expect(r.code, sub).toBe(1);
      expect(r.err, sub).toContain(needle);
    }
  });

  it("a record or adapter that is not in the store is a not-found error, not a crash", () => {
    const store = path.join(cwd, "nf.json");
    expect(omega(["delegated-work", "get", "nope", "--store", store, "--json"])).toMatchObject({ code: 1, err: expect.stringContaining("Delegated-work artifact record not found: nope") });
    expect(omega(["delegated-work", "adapter-get", "x", "--adapter-store", path.join(cwd, "a.json"), "--json"])).toMatchObject({ code: 1, err: expect.stringContaining("Delegated worker adapter record not found: x") });
    expect(omega(["delegated-work", "lease-release", "zz", "--store", store, "--json"])).toMatchObject({ code: 1, err: expect.stringContaining("Worktree lease record not found: zz") });
    const missing = omega(["delegated-work", "save", path.join(cwd, "missing.json"), "--store", store]);
    expect(missing.code).toBe(1);
    expect(missing.err).toContain("ENOENT");
  });

  it("list --json on an empty store prints an empty record list as valid JSON", () => {
    const r = omega(["delegated-work", "list", "--store", path.join(cwd, "empty.json"), "--json"]);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toMatchObject({ records: [] });
  });

  it("adapter-list rejects an unknown --runtime-kind and normalises dashes in a valid one", () => {
    const store = path.join(cwd, "ad.json");
    expect(omega(["delegated-work", "adapter-list", "--runtime-kind", "weird", "--adapter-store", store])).toMatchObject({ code: 1, err: expect.stringContaining("Unsupported delegated worker runtime kind: weird") });
    const ok = omega(["delegated-work", "adapter-list", "--runtime-kind", "code-worker", "--adapter-store", store, "--json"]);
    expect(ok.code).toBe(0);
    expect(JSON.parse(ok.out).records).toEqual([]);
  });

  it("runtime-mesh-plan builds a plan with one lane per --lane and stores it; the record reads back by id", () => {
    const store = path.join(cwd, "mesh.json");
    const plan = omega(["delegated-work", "runtime-mesh-plan", "--objective", "ship feature", "--lane", "agent:impl=implementer", "--lane", "agent:rev=reviewer", "--store", store, "--json"]);
    expect(plan.code).toBe(0);
    const body = JSON.parse(plan.out);
    expect(body.record.summary).toMatchObject({ objective: "ship feature", lanes: 2, admittedLanes: 0, status: "draft" });
    expect(body.record.artifact.lanes.map((l: { workerId: string; roles: string[] }) => [l.workerId, l.roles])).toEqual([["agent:impl", ["implementer"]], ["agent:rev", ["reviewer"]]]);
    const got = omega(["delegated-work", "get", body.record.id, "--store", store, "--json"]);
    expect(got.code).toBe(0);
    expect(JSON.parse(got.out).record?.id ?? JSON.parse(got.out).id).toBe(body.record.id);
  });

  it("run: --env needs KEY=value, and a value may itself contain '='; the worker really receives it", async () => {
    const bad = omega(["delegated-work", "run", "--command", process.execPath, "--task", "hi", "--env", "BAD", "--store", path.join(cwd, "r.json")]);
    expect(bad).toMatchObject({ code: 1, err: expect.stringContaining("Invalid --env value: BAD. Expected KEY=value.") });
    const dir = await mkdtemp(path.join(cwd, "run-"));
    const probe = path.join(dir, "probe.js");
    await writeFile(probe, "require('node:fs').writeFileSync('seen.txt', process.env.FOO ?? 'MISSING');");
    const ok = spawnSync(process.execPath, [CLI, "delegated-work", "run", "--command", process.execPath, "--arg", probe, "--task", "go", "--env", "FOO=a=b", "--store", path.join(dir, "r.json"), "--subagent-session-store", path.join(dir, "s.json"), "--json"], { cwd: dir, encoding: "utf8", timeout: 60_000 });
    expect(ok.status, ok.stderr).toBe(0);
    expect(await readFile(path.join(dir, "seen.txt"), "utf8")).toBe("a=b");
  });

  it("an empty task is refused up front and does not poison the session store", async () => {
    const dir = await mkdtemp(path.join(cwd, "empty-task-"));
    const run = (task: string) => spawnSync(process.execPath, [CLI, "delegated-work", "run", "--command", process.execPath, "--arg", "-e", "--arg", "1", "--task", task, "--store", path.join(dir, "r.json"), "--subagent-session-store", path.join(dir, "s.json"), "--json"], { cwd: dir, encoding: "utf8", timeout: 60_000 });
    for (const empty of ["", "  "]) {
      const refused = run(empty);
      expect(refused.status, JSON.stringify(empty)).toBe(1);
      expect(refused.stderr).toContain("The task is empty");
      expect(existsSync(path.join(dir, "s.json"))).toBe(false);
    }
    const after = run("real task");
    expect(after.status, after.stderr).toBe(0);
  });

  it("patch-capture outside a git work tree says so", () => {
    const r = omega(["delegated-work", "patch-capture", "--workspace", cwd]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("Not a git work tree");
  });
});
