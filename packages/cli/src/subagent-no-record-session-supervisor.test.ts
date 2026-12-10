// `omega subagent run --no-record-session` hands --max-concurrent and --max-depth to a SubagentSupervisor, as the recorded path does.
// A single run cannot pass a cap of 1, so this reads the options each SubagentSupervisor is built with.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { subagentCommand } from "./subagent-command.js";

const supervisorOptions = vi.hoisted(() => [] as Array<Record<string, unknown>>);
vi.mock("@omega/core", async (importOriginal) => {
  const core = await importOriginal<typeof import("@omega/core")>();
  class RecordedSupervisor extends core.SubagentSupervisor {
    constructor(...args: ConstructorParameters<typeof core.SubagentSupervisor>) {
      super(...args);
      supervisorOptions.push({ ...(args[0] ?? {}) } as Record<string, unknown>);
    }
  }
  return { ...core, SubagentSupervisor: RecordedSupervisor };
});

const dirs: string[] = [];
const savedDepth = process.env.OMEGA_SUBAGENT_DEPTH;
const savedRoot = process.env.OMEGA_SUBAGENT_ROOT;
afterEach(async () => {
  vi.restoreAllMocks();
  supervisorOptions.length = 0;
  if (savedDepth === undefined) delete process.env.OMEGA_SUBAGENT_DEPTH; else process.env.OMEGA_SUBAGENT_DEPTH = savedDepth;
  if (savedRoot === undefined) delete process.env.OMEGA_SUBAGENT_ROOT; else process.env.OMEGA_SUBAGENT_ROOT = savedRoot;
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
const tmp = async () => { const dir = await mkdtemp(path.join(tmpdir(), "omega-subagent-nrs-sup-")); dirs.push(dir); return dir; };

async function run(args: string[]): Promise<{ code: number; out: string }> {
  let out = "";
  vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => { out += String(chunk); return true; }) as typeof process.stdout.write);
  let code: number;
  try { code = await subagentCommand(args); } catch (error) { code = 1; out += `${error instanceof Error ? error.message : String(error)}\n`; }
  vi.restoreAllMocks();
  return { code, out };
}

const hello = (dir: string, ...extra: string[]) => ["run", "--command", process.execPath, "--arg", "-e", "--arg", "console.log('hello')", "--task", "t", "--cwd", dir,
  "--no-record-session", ...extra];

describe("--no-record-session: the caps reach the supervisor", () => {
  it.each([
    { label: "--max-concurrent 1", flags: ["--max-concurrent", "1"], expected: { maxConcurrent: 1 } },
    { label: "--max-depth 2 --max-concurrent 1", flags: ["--max-depth", "2", "--max-concurrent", "1"], expected: { maxDepth: 2, maxConcurrent: 1 } }
  ])("$label builds one SubagentSupervisor with those caps, and the run succeeds", async ({ flags, expected }) => {
    delete process.env.OMEGA_SUBAGENT_DEPTH;
    delete process.env.OMEGA_SUBAGENT_ROOT;
    const { code, out } = await run(hello(await tmp(), ...flags));
    expect(supervisorOptions).toHaveLength(1);
    expect(supervisorOptions[0]).toMatchObject(expected);
    expect(code).toBe(0);
    expect(out).toContain("hello");
  });
});
