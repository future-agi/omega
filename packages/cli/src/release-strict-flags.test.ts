import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { releaseCommand, type ReleaseCommandIo } from "./release-command.js";

// `omega release create --polcy release` recorded a `ready` release under the `development` policy, and
// `--policy=release` was not read at all (framework audit L13-F01, release half).
describe("omega release refuses a flag it does not read", () => {
  let tmp: string;
  beforeEach(async () => {
    tmp = await mkdtemp(path.join(tmpdir(), "omega-release-strict-"));
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(tmp, { recursive: true, force: true });
  });

  async function release(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    let stdout = "";
    let stderr = "";
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => ((stderr += chunk.toString()), true));
    const io: ReleaseCommandIo = {
      stdout: { write: (chunk: string) => void (stdout += chunk) },
      stdin: { async *[Symbol.asyncIterator]() {} } as unknown as ReleaseCommandIo["stdin"]
    };
    const code = await releaseCommand(args, io);
    vi.restoreAllMocks();
    return { code, stdout, stderr };
  }

  async function spec(): Promise<string> {
    const file = path.join(tmp, "omega.agent.json");
    await writeFile(file, JSON.stringify({ id: "support", name: "Support", instructions: "Answer briefly.", model: "echo", tools: [] }), "utf8");
    return file;
  }

  it("create --polcy release exits 2 with a did-you-mean and records nothing", async () => {
    const store = path.join(tmp, "releases.json");
    const r = await release(["create", "--spec", await spec(), "--polcy", "release", "--store", store, "--json"]);
    expect(r.code).toBe(2);
    expect(JSON.parse(r.stdout)).toMatchObject({ ok: false, error: { code: "unknown-flag", command: "omega release create" } });
    expect(JSON.parse(r.stdout).error.message).toContain("did you mean --policy?");
    expect(() => readFileSync(store)).toThrow();
  });

  it("create --policy=release records the release under the release policy, as --policy release does", async () => {
    const results = [];
    for (const policyArgs of [["--policy", "release"], ["--policy=release"]]) {
      const r = await release(["create", "--spec", await spec(), ...policyArgs, "--store", path.join(tmp, `r-${results.length}.json`), "--json"]);
      results.push(JSON.parse(r.stdout).release as { policy: { id?: string; name?: string } | string; status: string });
    }
    expect(JSON.stringify(results[1]!.policy)).toContain("release");
    expect(results[1]!.status).toBe(results[0]!.status);
    expect(JSON.stringify(results[1]!.policy)).toBe(JSON.stringify(results[0]!.policy));
  });

  // `create --spec S --policy` passed the check with no value, so `--policy` read as absent and the release was
  // recorded under `development` (PORT-4CD-FOLD3 verify MEDIUM-1). D4's "a value flag given none" case, in this file's style.
  it("create --spec S --policy (no value) exits 2 with `--policy needs a value.` and records nothing", async () => {
    const specPath = await spec();
    const cwd = process.cwd();
    process.chdir(tmp); // the default store, .omega/releases.json, is under the working directory
    try {
      const r = await release(["create", "--spec", specPath, "--policy"]);
      expect(r.code).toBe(2);
      expect(r.stdout).toBe("");
      expect(r.stderr).toBe("omega release create: --policy needs a value.\nNothing was run. `omega release create --help` lists its options.\n");
      expect(() => readFileSync(path.join(tmp, ".omega", "releases.json"))).toThrow();
    } finally {
      process.chdir(cwd);
    }
  });

  it.each([
    [["--policy"]],
    [["--policy", "--strict"]],
    [["--policy", "--json"]],
    [["--policy", "--"]],
    [["--policy="]]
  ])("create ... %j exits 2 with `--policy needs a value.`, never reading the next flag as the policy, and records nothing", async (policyArgs) => {
    const store = path.join(tmp, "releases.json");
    const r = await release(["create", "--spec", await spec(), "--store", store, ...policyArgs]);
    expect(r.code).toBe(2);
    const message = policyArgs.includes("--json") ? (JSON.parse(r.stdout) as { error: { message: string } }).error.message : r.stderr;
    expect(message.split("\n").filter((line) => line === "omega release create: --policy needs a value.")).toHaveLength(1);
    expect(() => readFileSync(store)).toThrow();
  });

  // `--policy ""` passed the check as the value "", which the policy reader then failed to parse (lead ruling 428 Q2).
  it('create --spec S --policy "" exits 2 with `--policy needs a value.`, as --policy= does, and records nothing', async () => {
    const specPath = await spec();
    const cwd = process.cwd();
    process.chdir(tmp); // the default store, .omega/releases.json, is under the working directory
    try {
      const r = await release(["create", "--spec", specPath, "--policy", ""]);
      expect(r.code).toBe(2);
      expect(r.stdout).toBe("");
      expect(r.stderr).toBe("omega release create: --policy needs a value.\nNothing was run. `omega release create --help` lists its options.\n");
      expect(() => readFileSync(path.join(tmp, ".omega", "releases.json"))).toThrow();
    } finally {
      process.chdir(cwd);
    }
  });

  // The controls: a value, given either way, still reaches the policy reader. `--policy` takes a policy name or a JSON
  // object, so a value that is neither fails in JSON.parse, as before, and not with the flag check's exit 2.
  it.each([[["--policy", "dev"]], [["--policy=dev"]], [["--policy=--odd"]]])("create ... %j passes the flag check and reads the value, as before", async (policyArgs) => {
    const store = path.join(tmp, "releases.json");
    await expect(release(["create", "--spec", await spec(), "--store", store, ...policyArgs])).rejects.toThrow(SyntaxError);
  });

  it("without --json the refusal goes to standard error", async () => {
    const r = await release(["list", "--stor", path.join(tmp, "x.json")]);
    expect(r.code).toBe(2);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe("omega release list: unknown flag --stor (did you mean --store?).\nNothing was run. `omega release list --help` lists its options.\n");
  });
});
