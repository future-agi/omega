// A refused `omega subagent run` names the CLI flag that lifts the cap; `list` finds past sessions; the JSON output has top-level fields to branch on.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { subagentCommand } from "./subagent-command.js";

const dirs: string[] = [];
const saved = process.env.OMEGA_SUBAGENT_DEPTH;
afterEach(async () => {
  vi.restoreAllMocks();
  if (saved === undefined) delete process.env.OMEGA_SUBAGENT_DEPTH; else process.env.OMEGA_SUBAGENT_DEPTH = saved;
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
const tmp = async () => { const dir = await mkdtemp(path.join(tmpdir(), "omega-subagent-cli-")); dirs.push(dir); return dir; };

async function run(args: string[]): Promise<{ code: number; out: string }> {
  let out = "";
  vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => { out += String(chunk); return true; }) as typeof process.stdout.write);
  let code: number;
  try { code = await subagentCommand(args); } catch (error) { code = 1; out += `${error instanceof Error ? error.message : String(error)}\n`; }
  vi.restoreAllMocks();
  return { code, out };
}
const hello = (dir: string, ...extra: string[]) => ["run", "--command", process.execPath, "--arg", "-e", "--arg", "console.log('hello')", "--task", "t", "--cwd", dir,
  "--store", path.join(dir, "s.json"), ...extra];

describe("omega subagent run --max-depth", () => {
  it("admits a spawn that the default depth limit refuses", async () => {
    process.env.OMEGA_SUBAGENT_DEPTH = "3";
    const dir = await tmp();
    const refused = await run(hello(dir));
    expect(refused.code).toBe(1);
    const admitted = await run(hello(dir, "--max-depth", "5"));
    expect(admitted.code).toBe(0);
    expect(admitted.out).toContain("Status: succeeded");
    const infinite = await run(hello(dir, "--max-depth", "Infinity"));
    expect(infinite.code).toBe(0);
  });

  it("a depth refusal adds one CLI line naming --max-depth and OMEGA_SUBAGENT_DEPTH, before the core message", async () => {
    process.env.OMEGA_SUBAGENT_DEPTH = "3";
    const { code, out } = await run(hello(await tmp()));
    expect(code).toBe(1);
    const core = out.indexOf("Set --max-depth higher, or Infinity, to allow deeper chains.");
    const cli = out.indexOf("From the CLI: pass --max-depth 4 (or Infinity). The depth comes from OMEGA_SUBAGENT_DEPTH, which a parent Omega process sets.");
    expect(cli).toBe(0);
    expect(core).toBeGreaterThan(cli);
    expect(core).toBeLessThan(out.indexOf("Subagent session: "));
  });

  it("refuses a --max-depth that is not a positive whole number or Infinity", async () => {
    await expect(subagentCommand(hello(await tmp(), "--max-depth", "0"))).rejects.toThrow(/--max-depth/);
    await expect(subagentCommand(hello(await tmp(), "--max-concurrent", "x"))).rejects.toThrow(/--max-concurrent/);
  });
});

describe("omega subagent run --json carries top-level fields to branch on", () => {
  it("a refusal has status failed, the code and the message next to subagentSession", async () => {
    process.env.OMEGA_SUBAGENT_DEPTH = "3";
    const { code, out } = await run(hello(await tmp(), "--json"));
    expect(code).toBe(1);
    const body = JSON.parse(out);
    expect(body.status).toBe("failed");
    expect(body.code).toBe("subagent_depth_limit");
    expect(body.message).toBe(body.subagentSession.message.replace("maxDepth", "--max-depth"));
    expect(body.subagentSession.error).toBe("subagent_depth_limit");
  });

  it("a success has status succeeded and a null code", async () => {
    delete process.env.OMEGA_SUBAGENT_DEPTH;
    const body = JSON.parse((await run(hello(await tmp(), "--json"))).out);
    expect(body.status).toBe("succeeded");
    expect(body.code).toBeNull();
  });
});

describe("omega subagent list", () => {
  async function twoSessions() {
    const dir = await tmp();
    delete process.env.OMEGA_SUBAGENT_DEPTH;
    await run(hello(dir));
    process.env.OMEGA_SUBAGENT_DEPTH = "3";
    await run(hello(dir));
    delete process.env.OMEGA_SUBAGENT_DEPTH;
    return path.join(dir, "s.json");
  }

  it("prints one line per session: id, status, code, time, and the message of a refusal", async () => {
    const store = await twoSessions();
    const { code, out } = await run(["list", "--store", store]);
    expect(code).toBe(0);
    const lines = out.trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(lines.filter((line) => line.includes("succeeded"))).toHaveLength(1);
    const refusal = lines.find((line) => line.includes("subagent_depth_limit"))!;
    expect(refusal).toContain("failed");
    expect(refusal).toContain("past the limit of 3");
    expect(refusal).toMatch(/subagent_session_\S+/);
  });

  it("--status keeps one status, and --json returns an array", async () => {
    const store = await twoSessions();
    const failed = await run(["list", "--store", store, "--status", "failed"]);
    expect(failed.out.trim().split("\n")).toHaveLength(1);
    const all = JSON.parse((await run(["list", "--store", store, "--json"])).out);
    expect(Array.isArray(all)).toBe(true);
    expect(all).toHaveLength(2);
    expect(all.find((item: { code: unknown }) => item.code === "subagent_depth_limit")).toMatchObject({ status: "failed" });
  });

  it("says so when the store holds no sessions", async () => {
    const { code, out } = await run(["list", "--store", path.join(await tmp(), "none.json")]);
    expect(code).toBe(0);
    expect(out).toContain("No subagent sessions");
  });
});

describe("omega subagent replay of a refused session", () => {
  it("has no missing_terminal_result finding and one plain Refused before start finding", async () => {
    const dir = await tmp();
    process.env.OMEGA_SUBAGENT_DEPTH = "3";
    const refused = JSON.parse((await run(hello(dir, "--json"))).out);
    const id = refused.subagentSession.id as string;
    const replay = JSON.parse((await run(["replay", id, "--store", path.join(dir, "s.json"), "--json"])).out).replay;
    const codes = replay.findings.map((finding: { code: string }) => finding.code);
    expect(codes).not.toContain("missing_terminal_result");
    const info = replay.findings.filter((finding: { summary: string }) => finding.summary.startsWith("Refused before start: "));
    expect(info).toHaveLength(1);
    expect(info[0]).toMatchObject({ severity: "info", summary: expect.stringMatching(/^Refused before start: subagent_depth_limit: Subagent not started: this spawn would be depth 4/) });
  });
});

describe("the help names the subagent command and its caps", () => {
  beforeAll(async () => { await import("./index.js"); }, 60_000);
  async function cli(argv: string[]): Promise<string> {
    let out = "";
    vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => { out += String(chunk); return true; }) as typeof process.stdout.write);
    const { main } = await import("./index.js");
    const before = process.exitCode;
    try { await main(argv); } finally { process.exitCode = before; vi.restoreAllMocks(); }
    return out;
  }

  it("omega --help lists subagent run", async () => {
    expect(await cli(["--help"])).toMatch(/omega subagent run /);
  });

  it("omega subagent run --help lists both caps, their flags and defaults", async () => {
    const out = await cli(["subagent", "run", "--help"]);
    expect(out).toContain("--max-depth");
    expect(out).toContain("--max-concurrent");
    expect(out).toMatch(/depth 3/);
    expect(out).toMatch(/20/);
    expect(out).toContain("OMEGA_SUBAGENT_DEPTH");
  });
});
