// Human-readable output, error paths and exit codes of `omega subagent`, with real child processes.
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { envFromArgs, subagentCommand } from "./subagent-command.js";

const dirs: string[] = [];
beforeEach(() => {
  vi.stubEnv("OMEGA_SUBAGENT_DEPTH", undefined);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});
const tmp = async () => { const d = await mkdtemp(path.join(tmpdir(), "omega-subcmd-")); dirs.push(d); return d; };

async function run(args: string[]): Promise<{ code: number; out: string }> {
  let out = "";
  vi.spyOn(process.stdout, "write").mockImplementation(((c: unknown) => { out += String(c); return true; }) as typeof process.stdout.write);
  const code = await subagentCommand(args);
  vi.restoreAllMocks();
  return { code, out };
}
const node = (script: string) => ["--command", process.execPath, "--arg", "-e", "--arg", script];

describe("omega subagent: text output and exit codes", () => {
  it("prints a failing run's status, exit code and stderr, and exits 1", async () => {
    const dir = await tmp();
    const { code, out } = await run(["run", ...node("console.error('kaput'); process.exit(7)"), "--task", "x", "--no-record-session", "--cwd", dir, "--trace-out", path.join(dir, "trace", "t.json")]);
    expect(code).toBe(1);
    expect(out).toMatch(/Status: failed/);
    expect(out).toMatch(/Exit code: 7/);
    expect(out).toMatch(/Stderr:\nkaput/);
    expect(out).toMatch(/Trace output: .*t\.json/);
    expect(JSON.parse(await readFile(path.join(dir, "trace", "t.json"), "utf8")).length).toBeGreaterThan(0);
  });

  it("a recorded run prints its session id and store, replays as text, and compares two sessions as text", async () => {
    const dir = await tmp();
    const store = path.join(dir, "s.json");
    const first = await run(["run", ...node("process.stdin.on('data',d=>process.stdout.write('A:'+d))"), "--task", "one", "--store", store, "--cwd", dir]);
    expect(first.code).toBe(0);
    const id1 = /Subagent session: (\S+)/.exec(first.out)![1]!;
    expect(first.out).toContain(`Session store: ${store}`);
    const second = await run(["run", ...node("process.stdin.on('data',d=>process.stdout.write('B:'+d)); setTimeout(()=>{},10)"), "--task", "two", "--store", store, "--cwd", dir, "--profile-id", "other"]);
    const id2 = /Subagent session: (\S+)/.exec(second.out)![1]!;

    const replay = await run(["replay", id1, "--store", store, "--preview-chars", "100"]);
    expect(replay.code).toBe(0);
    expect(replay.out).toMatch(new RegExp(`Subagent replay: ${id1}`));
    expect(replay.out).toMatch(/Timeline:\n- .* created: /);
    expect(replay.out).toMatch(/Stdout preview:\nA:one/);

    const cmpFile = path.join(dir, "out", "cmp.json");
    const cmp = await run(["replay-compare", id1, id2, "--store", store, "--require-same-profile", "--check", "--out", cmpFile]);
    expect(cmp.out).toMatch(/Subagent replay comparison:/);
    expect(cmp.out).toMatch(/Changes:\n- critical profile\.profile_changed/);
    expect(cmp.code).toBe(1); // --check, passed is false on the critical profile change
    expect(JSON.parse(await readFile(cmpFile, "utf8")).comparison.passed).toBe(false);
    const same = await run(["replay-compare", "--from", id1, "--to", id1, "--store", store, "--check"]);
    expect(same.code).toBe(0);
    expect(same.out).toMatch(/Changes:\n- none/);
  }, 60_000);

  it("replay --check exits 1 on a critical finding", async () => {
    const dir = await tmp();
    const store = path.join(dir, "s.json");
    const failed = await run(["run", ...node("process.exit(3)"), "--task", "x", "--store", store, "--cwd", dir]);
    const id = /Subagent session: (\S+)/.exec(failed.out)![1]!;
    expect(failed.code).toBe(1);
    expect((await run(["replay", id, "--store", store, "--check", "--json"])).code).toBe(1);
    expect((await run(["replay", id, "--store", store])).code).toBe(0);
  }, 60_000);
});

describe("omega subagent: argument errors", () => {
  it("names what is missing or unknown", async () => {
    await expect(subagentCommand(["bogus"])).rejects.toThrow("Unknown subagent command: bogus");
    await expect(subagentCommand(["run", "--task", "x"])).rejects.toThrow(/Usage: omega subagent run/);
    await expect(subagentCommand(["replay"])).rejects.toThrow(/Usage: omega subagent replay <sessionId>/);
    await expect(subagentCommand(["replay-compare", "only-one"])).rejects.toThrow(/Usage: omega subagent replay-compare/);
    await expect(subagentCommand(["run", "--command", "x", "--task", "t", "--runtime", "nonsense", "--no-record-session"])).rejects.toThrow("Unsupported subagent runtime: nonsense");
    const dir = await tmp();
    await expect(subagentCommand(["replay", "no-such-id", "--store", path.join(dir, "empty.json")])).rejects.toThrow("Unknown subagent session: no-such-id");
    expect((await run(["help"])).out).toContain("omega subagent");
    expect((await run([])).code).toBe(0);
  });

  it("reads the task from a file and --env pairs into the child's environment", async () => {
    const dir = await tmp();
    await writeFile(path.join(dir, "task.md"), "from a file", "utf8");
    const { out, code } = await run(["run", ...node("process.stdin.on('data',d=>process.stdout.write(process.env.GREETING+':'+d))"), "--task-file", path.join(dir, "task.md"), "--env", "GREETING=hola", "--no-record-session", "--cwd", dir, "--json"]);
    expect(code).toBe(0);
    expect(JSON.parse(out).result.stdout).toBe("hola:from a file");
    expect(envFromArgs(["--env", "A=1", "--env", "B=x=y"])).toEqual({ A: "1", B: "x=y" });
    expect(envFromArgs([])).toBeUndefined();
    expect(() => envFromArgs(["--env", "NOEQUALS"])).toThrow(/Expected KEY=value/);
  });
});
