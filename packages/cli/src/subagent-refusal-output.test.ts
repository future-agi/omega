// What `omega subagent run` prints when a spawn is refused for its depth, and what the help says about the caps.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { subagentCommand } from "./subagent-command.js";

const dirs: string[] = [];
const saved = process.env.OMEGA_SUBAGENT_DEPTH;
afterEach(async () => {
  vi.restoreAllMocks();
  if (saved === undefined) delete process.env.OMEGA_SUBAGENT_DEPTH; else process.env.OMEGA_SUBAGENT_DEPTH = saved;
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
const tmp = async () => { const dir = await mkdtemp(path.join(tmpdir(), "omega-subagent-refusal-")); dirs.push(dir); return dir; };

async function run(args: string[]): Promise<{ code: number; out: string }> {
  let out = "";
  vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => { out += String(chunk); return true; }) as typeof process.stdout.write);
  const code = await subagentCommand(args);
  vi.restoreAllMocks();
  return { code, out };
}
const echo = (dir: string, ...extra: string[]) => ["run", "--command", process.execPath, "--arg", "-e", "--arg", "console.log('hello')", "--task", "t", "--cwd", dir,
  "--store", path.join(dir, "s.json"), ...extra];

const MESSAGE = "Subagent not started: this spawn would be depth 4, past the limit of 3. Set maxDepth higher, or Infinity, to allow deeper chains.";
// The CLI prints the message with the flag that sets the option.
const CLI_MESSAGE = MESSAGE.replace("maxDepth", "--max-depth");

describe("omega subagent run past the depth limit", () => {
  it("text mode prints the status with the code, the message, then the session line, and exits 1", async () => {
    process.env.OMEGA_SUBAGENT_DEPTH = "3";
    const { code, out } = await run(echo(await tmp()));
    expect(code).toBe(1);
    expect(out).toContain("Status: failed (subagent_depth_limit)");
    expect(out).toContain(CLI_MESSAGE);
    expect(out.indexOf("Status: failed")).toBeLessThan(out.indexOf(CLI_MESSAGE));
    expect(out.indexOf(CLI_MESSAGE)).toBeLessThan(out.indexOf("Subagent session: "));
  });

  it("--json carries the message next to the code", async () => {
    process.env.OMEGA_SUBAGENT_DEPTH = "3";
    const { code, out } = await run(echo(await tmp(), "--json"));
    expect(code).toBe(1);
    const session = JSON.parse(out).subagentSession;
    expect(session.error).toBe("subagent_depth_limit");
    expect(session.message).toBe(MESSAGE);
  });

  it("a succeeded run prints as before: its result, then the session line, with no refusal line", async () => {
    delete process.env.OMEGA_SUBAGENT_DEPTH;
    const { code, out } = await run(echo(await tmp()));
    expect(code).toBe(0);
    expect(out).toContain("Status: succeeded");
    expect(out).not.toContain("subagent_depth_limit");
    expect(out).not.toContain("Subagent not started");
    expect(out).toMatch(/Subagent session: (\S+) \(omega subagent replay \1[^)]*\)\nSession store: /);
  });
});

describe("omega subagent help names the caps", () => {
  it("says spawns refuse past depth 3 and that OMEGA_SUBAGENT_DEPTH carries depth from a parent", async () => {
    const { out } = await run(["--help"]);
    expect(out).toContain("OMEGA_SUBAGENT_DEPTH");
    expect(out).toMatch(/depth 3/);
  });

  it("says the concurrency cap applies per supervisor process", async () => {
    const { out } = await run(["--help"]);
    expect(out).toMatch(/concurrency cap applies per supervisor process/);
  });
});
