// `omega subagent` refusals in the CLI's own words: the concrete flag value that admits the spawn, --max-depth and --max-concurrent
// instead of the SDK option names, a run --help that says what the caps count, a replay of a refused session with one finding and
// no empty output blocks, and a parent of a refused child that lists with a code-style label.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cliRefusalMessage, subagentCommand } from "./subagent-command.js";

const dirs: string[] = [];
const saved = process.env.OMEGA_SUBAGENT_DEPTH;
afterEach(async () => {
  vi.restoreAllMocks();
  if (saved === undefined) delete process.env.OMEGA_SUBAGENT_DEPTH; else process.env.OMEGA_SUBAGENT_DEPTH = saved;
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
const tmp = async () => { const dir = await mkdtemp(path.join(tmpdir(), "omega-subagent-polish-")); dirs.push(dir); return dir; };

async function run(args: string[]): Promise<{ code: number; out: string }> {
  let out = "";
  vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => { out += String(chunk); return true; }) as typeof process.stdout.write);
  let code: number;
  try { code = await subagentCommand(args); } catch (error) { code = 1; out += `${error instanceof Error ? error.message : String(error)}\n`; }
  vi.restoreAllMocks();
  return { code, out };
}
const echo = (dir: string, ...extra: string[]) => ["run", "--command", "echo", "--arg", "hi", "--task", "t", "--cwd", dir, "--store", path.join(dir, "s.json"), ...extra];
const sessionId = (out: string): string => /subagent_session_[0-9a-f-]+/.exec(out)![0];

describe("a depth refusal in the CLI's words", () => {
  it("names the concrete --max-depth value that admits the spawn", async () => {
    process.env.OMEGA_SUBAGENT_DEPTH = "3";
    const { code, out } = await run(echo(await tmp()));
    expect(code).toBe(1);
    expect(out).toContain("pass --max-depth 4 (or Infinity)");
  });

  it("says --max-depth in text and in the JSON message, not the SDK option name", async () => {
    process.env.OMEGA_SUBAGENT_DEPTH = "3";
    const text = await run(echo(await tmp()));
    expect(text.out).not.toMatch(/maxDepth|maxConcurrent/);
    expect(text.out).toContain("Set --max-depth higher");
    const json = await run(echo(await tmp(), "--json"));
    const body = JSON.parse(json.out) as { message: string; code: string; fix: { flag: string } };
    expect(body.message).not.toMatch(/maxDepth|maxConcurrent/);
    expect(body.message).toContain("--max-depth");
    expect(body.code).toBe("subagent_depth_limit");
    expect(body.fix.flag).toBe("--max-depth");
  });

  it("maps the concurrency message to --max-concurrent and leaves other text alone", () => {
    expect(cliRefusalMessage("Subagent not started: 20 subagents are already running for this run, the limit is 20. Wait for one to finish, or set maxConcurrent higher."))
      .toBe("Subagent not started: 20 subagents are already running for this run, the limit is 20. Wait for one to finish, or set --max-concurrent higher.");
    expect(cliRefusalMessage("The maxDepthLike word stays.")).toBe("The maxDepthLike word stays.");
  });
});

describe("run --help", () => {
  it("says there is no cap across separate omega processes and what --max-concurrent counts", async () => {
    const { out } = await run(["run", "--help"]);
    expect(out).toContain("There is no cap across separate omega processes");
    expect(out).toContain("--max-concurrent counts the sessions of this one process");
  });
});

describe("a refused session found again", () => {
  it("replays with one refusal finding and no empty output blocks", async () => {
    process.env.OMEGA_SUBAGENT_DEPTH = "3";
    const dir = await tmp();
    const first = await run(echo(dir));
    delete process.env.OMEGA_SUBAGENT_DEPTH;
    const { out } = await run(["replay", sessionId(first.out), "--store", path.join(dir, "s.json")]);
    const findings = out.split("Findings:\n")[1]!.split("\n").filter((line) => line.startsWith("- "));
    expect(findings).toHaveLength(1);
    expect(findings[0]).toContain("Refused before start: subagent_depth_limit: Subagent not started");
    expect(out).not.toContain("Stdout preview:");
    expect(out).not.toContain("Stderr preview:");
    expect(out).not.toMatch(/maxDepth|maxConcurrent/);
  });

  it("lists the parent of a refused child as failed child_refused", async () => {
    delete process.env.OMEGA_SUBAGENT_DEPTH;
    const dir = await tmp();
    const script = "console.log('Status: failed (subagent_depth_limit)'); process.exit(1)";
    const parent = await run(["run", "--command", process.execPath, "--arg", "-e", "--arg", script, "--task", "t", "--cwd", dir, "--store", path.join(dir, "s.json")]);
    expect(parent.code).toBe(1);
    const listed = await run(["list", "--store", path.join(dir, "s.json")]);
    expect(listed.out).toMatch(/subagent_session_\S+\s+failed\s+child_refused\s/);
    const json = JSON.parse((await run(["list", "--store", path.join(dir, "s.json"), "--json"])).out) as Array<{ code: string | null }>;
    expect(json[0]!.code).toBe("child_refused");
  });
});
