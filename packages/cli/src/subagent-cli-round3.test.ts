// `omega subagent` round 3: --arg passes its value verbatim, a refusal leads with the CLI action, one replayable id,
// a `fix` object in --json, a parent names its child's refusal, replay shows the refusal message, and list --status checks its value.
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
const tmp = async () => { const dir = await mkdtemp(path.join(tmpdir(), "omega-subagent-r3-")); dirs.push(dir); return dir; };

async function run(args: string[]): Promise<{ code: number; out: string }> {
  let out = "";
  vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => { out += String(chunk); return true; }) as typeof process.stdout.write);
  let code: number;
  try { code = await subagentCommand(args); } catch (error) { code = 1; out += `${error instanceof Error ? error.message : String(error)}\n`; }
  vi.restoreAllMocks();
  return { code, out };
}

/** A child that prints its own argv as JSON; the `--` ends node's options so the rest reach the script. */
const ARGV_SCRIPT = "console.log(JSON.stringify(process.argv.slice(1)))";
const argvChild = (dir: string, ...childArgs: string[]) => ["run", "--command", process.execPath, "--arg", "-e", "--arg", ARGV_SCRIPT, "--arg", "--",
  ...childArgs, "--task", "t", "--cwd", dir, "--store", path.join(dir, "s.json"), "--json"];
const childArgv = (out: string): string[] => JSON.parse(String(JSON.parse(out).result.stdout).trim());

const hello = (dir: string, ...extra: string[]) => ["run", "--command", process.execPath, "--arg", "-e", "--arg", "console.log('hello')", "--task", "t", "--cwd", dir,
  "--store", path.join(dir, "s.json"), ...extra];

describe("--arg takes its value verbatim", () => {
  it("--arg --max-depth --arg 1 gives the child both tokens, and the outer run keeps its default depth", async () => {
    delete process.env.OMEGA_SUBAGENT_DEPTH;
    const dir = await tmp();
    const { code, out } = await run(argvChild(dir, "--arg", "--max-depth", "--arg", "1"));
    expect(code).toBe(0);
    expect(childArgv(out)).toEqual(["--max-depth", "1"]);
  });

  it("an --arg value that names another run flag (--task, --json, --store) reaches the child", async () => {
    delete process.env.OMEGA_SUBAGENT_DEPTH;
    const dir = await tmp();
    const { code, out } = await run(argvChild(dir, "--arg", "--task", "--arg", "--json", "--arg", "--store"));
    expect(code).toBe(0);
    expect(childArgv(out)).toEqual(["--task", "--json", "--store"]);
    expect(JSON.parse(out).subagentSession.task).toBe("t");
  });

  it("--arg=<value> is passed, including a value that starts with -- or holds =", async () => {
    delete process.env.OMEGA_SUBAGENT_DEPTH;
    const dir = await tmp();
    const { code, out } = await run(argvChild(dir, "--arg=--x", "--arg=a=b", "--arg="));
    expect(code).toBe(0);
    expect(childArgv(out)).toEqual(["--x", "a=b", ""]);
  });

  it("a trailing --arg with no value is refused with a message that names --arg", async () => {
    const dir = await tmp();
    await expect(subagentCommand([...hello(dir), "--arg"])).rejects.toThrow(/--arg needs a value/);
  });

  it("--flag=value for another run flag is refused, since it would be dropped, and names the two-word form", async () => {
    const dir = await tmp();
    await expect(subagentCommand(hello(dir, "--max-depth=4"))).rejects.toThrow(/--max-depth=4.*--max-depth <value>/);
    await expect(subagentCommand(hello(dir, "--json=true"))).rejects.toThrow(/--json=true/);
  });
});

describe("a depth refusal leads with the CLI action", () => {
  it("the first line is the From the CLI line, then the status, then the core sentence", async () => {
    process.env.OMEGA_SUBAGENT_DEPTH = "3";
    const { code, out } = await run(hello(await tmp()));
    expect(code).toBe(1);
    const lines = out.split("\n");
    expect(lines[0]).toBe("From the CLI: pass --max-depth 4 (or Infinity). The depth comes from OMEGA_SUBAGENT_DEPTH, which a parent Omega process sets.");
    expect(lines[1]).toBe("Status: failed (subagent_depth_limit)");
    expect(lines[2]).toMatch(/^Subagent not started: this spawn would be depth 4, past the limit of 3\./);
  });
});

describe("the run output prints one replayable id and no empty blocks", () => {
  it("a success names the session id once, with the replay command, and has no Stderr block", async () => {
    delete process.env.OMEGA_SUBAGENT_DEPTH;
    const dir = await tmp();
    const { code, out } = await run(hello(dir));
    expect(code).toBe(0);
    expect(out).not.toMatch(/subagent_(?!session_)[A-Za-z0-9]/);
    const ids = [...out.matchAll(/subagent_session_[A-Za-z0-9_-]+/g)].map((match) => match[0]);
    expect(new Set(ids).size).toBe(1);
    expect(out).toContain(`Subagent session: ${ids[0]}`);
    expect(out).toContain(`omega subagent replay ${ids[0]}`);
    expect(out).toContain("Stdout:\nhello");
    expect(out).not.toContain("Stderr:");
    const replay = await run(["replay", ids[0]!, "--store", path.join(dir, "s.json")]);
    expect(replay.code).toBe(0);
    const list = await run(["list", "--store", path.join(dir, "s.json")]);
    expect(list.out).toContain(ids[0]);
  });

  it("a run with no output prints neither block", async () => {
    delete process.env.OMEGA_SUBAGENT_DEPTH;
    const dir = await tmp();
    const { code, out } = await run(["run", "--command", process.execPath, "--arg", "-e", "--arg", "0", "--task", "t", "--cwd", dir, "--store", path.join(dir, "s.json")]);
    expect(code).toBe(0);
    expect(out).not.toContain("Stdout:");
    expect(out).not.toContain("Stderr:");
  });
});

describe("--json carries a fix object on a cap refusal", () => {
  it("a depth refusal has fix { flag: --max-depth, limit, depth }", async () => {
    process.env.OMEGA_SUBAGENT_DEPTH = "3";
    const body = JSON.parse((await run(hello(await tmp(), "--json"))).out);
    expect(body.code).toBe("subagent_depth_limit");
    expect(body.fix).toEqual({ flag: "--max-depth", limit: 3, depth: 4 });
  });

  it("a raised limit that still refuses reports that limit", async () => {
    process.env.OMEGA_SUBAGENT_DEPTH = "5";
    const body = JSON.parse((await run(hello(await tmp(), "--max-depth", "4", "--json"))).out);
    expect(body.fix).toEqual({ flag: "--max-depth", limit: 4, depth: 6 });
  });

  it("a success has no fix", async () => {
    delete process.env.OMEGA_SUBAGENT_DEPTH;
    const body = JSON.parse((await run(hello(await tmp(), "--json"))).out);
    expect(body.status).toBe("succeeded");
    expect(Object.hasOwn(body, "fix")).toBe(false);
  });
});

describe("a parent run says when its child was refused", () => {
  const refusingChild = (dir: string, text: string, ...extra: string[]) => ["run", "--command", process.execPath, "--arg", "-e",
    "--arg", `process.stdout.write(${JSON.stringify(text)}); process.exit(1)`, "--task", "t", "--cwd", dir, "--store", path.join(dir, "s.json"), ...extra];

  it("a child whose output carries the refusal status line gives Child subagent refused: <code>", async () => {
    delete process.env.OMEGA_SUBAGENT_DEPTH;
    const { code, out } = await run(refusingChild(await tmp(), "From the CLI: pass --max-depth <n>\nStatus: failed (subagent_depth_limit)\nSubagent not started\n"));
    expect(code).toBe(1);
    expect(out).toContain("Child subagent refused: subagent_depth_limit");
  });

  it("a child that printed refusal JSON is detected too, and --json carries childRefusal", async () => {
    delete process.env.OMEGA_SUBAGENT_DEPTH;
    const body = JSON.parse((await run(refusingChild(await tmp(), "{\n  \"status\": \"failed\",\n  \"code\": \"subagent_concurrency_limit\"\n}\n", "--json"))).out);
    expect(body.childRefusal).toBe("subagent_concurrency_limit");
  });

  it("--no-record-session reports the child's refusal too, in text and --json", async () => {
    delete process.env.OMEGA_SUBAGENT_DEPTH;
    const text = await run(refusingChild(await tmp(), "Status: failed (subagent_depth_limit)\n", "--no-record-session"));
    expect(text.out).toContain("Child subagent refused: subagent_depth_limit");
    const body = JSON.parse((await run(refusingChild(await tmp(), "Status: failed (subagent_depth_limit)\n", "--no-record-session", "--json"))).out);
    expect(body.childRefusal).toBe("subagent_depth_limit");
  });

  it("a child that failed for another reason gets no refusal line", async () => {
    delete process.env.OMEGA_SUBAGENT_DEPTH;
    const { out } = await run(refusingChild(await tmp(), "boom\n"));
    expect(out).not.toContain("Child subagent refused");
  });
});

describe("replay of a refused session", () => {
  it("shows the refusal message and no Queued line", async () => {
    const dir = await tmp();
    process.env.OMEGA_SUBAGENT_DEPTH = "3";
    const refused = JSON.parse((await run(hello(dir, "--json"))).out);
    const id = refused.subagentSession.id as string;
    const { code, out } = await run(["replay", id, "--store", path.join(dir, "s.json")]);
    expect(code).toBe(0);
    expect(out).toContain(refused.message as string);
    expect(out).not.toContain("Queued");
    const replay = JSON.parse((await run(["replay", id, "--store", path.join(dir, "s.json"), "--json"])).out).replay;
    expect(replay.timeline.map((event: { kind: string }) => event.kind)).not.toContain("created");
  });
});

describe("list --status", () => {
  it("an unknown status is refused, naming the valid values", async () => {
    const dir = await tmp();
    await expect(subagentCommand(["list", "--store", path.join(dir, "s.json"), "--status", "bogus"]))
      .rejects.toThrow(/"bogus".*queued, running, cancel_requested, succeeded, failed, timed_out, cancelled/s);
  });

  it("a valid status with no matches says so for that status", async () => {
    delete process.env.OMEGA_SUBAGENT_DEPTH;
    const dir = await tmp();
    await run(hello(dir));
    const store = path.join(dir, "s.json");
    const { code, out } = await run(["list", "--store", store, "--status", "cancelled"]);
    expect(code).toBe(0);
    expect(out.trim()).toBe(`No cancelled subagent sessions in ${store}.`);
  });

  it("--status refused is refused and says a refusal is failed with a code", async () => {
    const dir = await tmp();
    await expect(subagentCommand(["list", "--store", path.join(dir, "s.json"), "--status", "refused"]))
      .rejects.toThrow(/refused run is failed/);
  });
});

describe("the help says what --max-concurrent counts", () => {
  it("says it has no effect on a single run and names the worker-pool --concurrency option", async () => {
    let out = "";
    vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => { out += String(chunk); return true; }) as typeof process.stdout.write);
    try { await subagentCommand(["--help"]); } finally { vi.restoreAllMocks(); }
    expect(out).toContain("has no effect on a single run");
    expect(out).toContain("omega delegated-work worker-pool");
    expect(out).toContain("--concurrency");
  });
});
