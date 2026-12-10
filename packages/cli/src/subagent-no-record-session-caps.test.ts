// `omega subagent run --no-record-session` applies the caps of the recorded path: an ambient depth past --max-depth is refused,
// --json carries the refusal fields and no session, and the child gets OMEGA_SUBAGENT_DEPTH and OMEGA_SUBAGENT_ROOT from the supervisor.
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { subagentCommand } from "./subagent-command.js";

const dirs: string[] = [];
const savedDepth = process.env.OMEGA_SUBAGENT_DEPTH;
const savedRoot = process.env.OMEGA_SUBAGENT_ROOT;
afterEach(async () => {
  vi.restoreAllMocks();
  if (savedDepth === undefined) delete process.env.OMEGA_SUBAGENT_DEPTH; else process.env.OMEGA_SUBAGENT_DEPTH = savedDepth;
  if (savedRoot === undefined) delete process.env.OMEGA_SUBAGENT_ROOT; else process.env.OMEGA_SUBAGENT_ROOT = savedRoot;
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
const tmp = async () => { const dir = await mkdtemp(path.join(tmpdir(), "omega-subagent-nrs-")); dirs.push(dir); return dir; };

async function run(args: string[]): Promise<{ code: number; out: string }> {
  let out = "";
  vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => { out += String(chunk); return true; }) as typeof process.stdout.write);
  let code: number;
  try { code = await subagentCommand(args); } catch (error) { code = 1; out += `${error instanceof Error ? error.message : String(error)}\n`; }
  vi.restoreAllMocks();
  return { code, out };
}

/** An unrecorded run of `node -e <script>` in `dir`. */
const child = (dir: string, script: string, ...extra: string[]) => ["run", "--command", process.execPath, "--arg", "-e", "--arg", script, "--task", "t", "--cwd", dir,
  "--no-record-session", ...extra];

/** A child that writes a marker file and prints hello. */
const hello = (dir: string, marker: string, ...extra: string[]) =>
  child(dir, `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x"); console.log("hello")`, ...extra);

/** A child that prints its OMEGA_SUBAGENT_DEPTH and OMEGA_SUBAGENT_ROOT, with no newline. */
const PLACEMENT_SCRIPT = "process.stdout.write(process.env.OMEGA_SUBAGENT_DEPTH + \":\" + process.env.OMEGA_SUBAGENT_ROOT)";
/** A child that prints its OMEGA_SUBAGENT_DEPTH, with no newline. */
const DEPTH_SCRIPT = "process.stdout.write(String(process.env.OMEGA_SUBAGENT_DEPTH))";

describe("--no-record-session: an ambient depth past the cap is refused", () => {
  it("OMEGA_SUBAGENT_DEPTH=3 gives the From the CLI line, the status, the core sentence, exit 1, and starts no command", async () => {
    process.env.OMEGA_SUBAGENT_DEPTH = "3";
    const dir = await tmp();
    const marker = path.join(dir, "marker");
    const { code, out } = await run(hello(dir, marker));
    expect(code).toBe(1);
    const lines = out.split("\n");
    expect(lines[0]).toBe("From the CLI: pass --max-depth 4 (or Infinity). The depth comes from OMEGA_SUBAGENT_DEPTH, which a parent Omega process sets.");
    expect(lines[1]).toBe("Status: failed (subagent_depth_limit)");
    expect(lines[2]).toMatch(/^Subagent not started: this spawn would be depth 4, past the limit of 3\./);
    expect(out).not.toContain("hello");
    expect(existsSync(marker)).toBe(false);
    expect(out).not.toContain("Subagent session:");
  });
});

describe("--no-record-session: a --max-depth refusal in --json", () => {
  it("carries status, code and fix, no result or session keys, writes no store, and matches the parent's refusal reader", async () => {
    process.env.OMEGA_SUBAGENT_DEPTH = "1";
    const dir = await tmp();
    const store = path.join(dir, "s.json");
    const { code, out } = await run(hello(dir, path.join(dir, "marker"), "--max-depth", "1", "--json", "--store", store));
    const body = JSON.parse(out) as Record<string, unknown>;
    expect(body.status).toBe("failed");
    expect(body.code).toBe("subagent_depth_limit");
    expect(body.fix).toEqual({ flag: "--max-depth", limit: 1, depth: 2 });
    expect(Object.hasOwn(body, "result")).toBe(false);
    expect(Object.hasOwn(body, "subagentSession")).toBe(false);
    expect(Object.hasOwn(body, "sessionStore")).toBe(false);
    expect(code).toBe(1);
    expect(existsSync(store)).toBe(false);
    expect(out.split("\n")).toContain("  \"code\": \"subagent_depth_limit\",");
  });
});

describe("--no-record-session: the child gets its depth and root", () => {
  it.each([
    { label: "unset", ambient: undefined, stdout: "1:run_cli_subagent", depth: 1 },
    { label: "1", ambient: "1", stdout: "2:run_cli_subagent", depth: 2 }
  ])("with OMEGA_SUBAGENT_DEPTH $label the child sees $stdout", async ({ ambient, stdout, depth }) => {
    if (ambient === undefined) delete process.env.OMEGA_SUBAGENT_DEPTH; else process.env.OMEGA_SUBAGENT_DEPTH = ambient;
    delete process.env.OMEGA_SUBAGENT_ROOT;
    const dir = await tmp();
    const { code, out } = await run(child(dir, PLACEMENT_SCRIPT, "--json"));
    const body = JSON.parse(out) as { result: { stdout: string; metadata: Record<string, unknown> } };
    expect(body.result.stdout).toBe(stdout);
    expect(body.result.metadata.subagentDepth).toBe(depth);
    expect(code).toBe(0);
  });
});

describe("--no-record-session: an inherited depth is replaced by the supervisor's", () => {
  it.each([
    { label: "--inherit-env", flags: ["--inherit-env"] },
    { label: "--pass-env OMEGA_SUBAGENT_DEPTH", flags: ["--pass-env", "OMEGA_SUBAGENT_DEPTH"] },
    { label: "--env OMEGA_SUBAGENT_DEPTH=0", flags: ["--env", "OMEGA_SUBAGENT_DEPTH=0"] }
  ])("OMEGA_SUBAGENT_DEPTH=1 with $label: the child sees 2", async ({ flags }) => {
    process.env.OMEGA_SUBAGENT_DEPTH = "1";
    delete process.env.OMEGA_SUBAGENT_ROOT;
    const dir = await tmp();
    const { code, out } = await run(child(dir, DEPTH_SCRIPT, ...flags, "--json"));
    const body = JSON.parse(out) as { result: { stdout: string } };
    expect(body.result.stdout).toBe("2");
    expect(code).toBe(0);
  });
});
