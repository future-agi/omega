// `omega code-worker chat --provider claude-code`: the permission mode Claude Code runs in, and what the
// caller is told when Claude Code refuses a tool (lead rulings 72 and 104, Q-d). Claude Code runs in its
// `default` mode unless the command line names a wider mode AND its opt-in (--allow-accept-edits,
// --allow-bypass-permissions); nothing else (environment, config, a profile, a parent process) widens
// it. A stand-in `claude` written to a temporary directory records its arguments and prints a scripted
// Claude Code JSON result, including `permission_denials`. Nothing contacts Anthropic.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { codeWorkerCommand } from "./code-worker-command.js";

/** A secret-shaped fixture inside a refused Write's input; it must never reach the output. */
const WRITE_CONTENT_FIXTURE = ["sk", "ant", "api03", "ROUTEWRITECONTENT"].join("-");

function writeFakeClaude(dir: string, result: Record<string, unknown>): void {
  const file = path.join(dir, "claude");
  writeFileSync(file, [
    `#!${process.execPath}`,
    "const fs = require('node:fs');",
    "let input = '';",
    "process.stdin.setEncoding('utf8');",
    "process.stdin.on('data', (chunk) => { input += chunk; });",
    "process.stdin.on('end', () => {",
    "  fs.writeFileSync(process.env.FAKE_CLAUDE_RECORD, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }));",
    `  process.stdout.write(JSON.stringify(${JSON.stringify(result)}));`,
    "});",
    ""
  ].join("\n"));
  chmodSync(file, 0o755);
}

const SUCCESS = { type: "result", subtype: "success", is_error: false, result: "done", num_turns: 1, session_id: "s" };

function refusedResult(denials: readonly Record<string, unknown>[]): Record<string, unknown> {
  return { ...SUCCESS, result: "I could not finish: permission to use a tool was not granted.", permission_denials: denials };
}

describe("omega code-worker --provider claude-code: the permission mode", () => {
  let root: string;
  let bin: string;
  let sandbox: string;
  let record: string;
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "omega-claude-perm-route-"));
    bin = path.join(root, "bin");
    sandbox = path.join(root, "work");
    record = path.join(root, "record.json");
    mkdirSync(bin);
    mkdirSync(sandbox);
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function run(args: readonly string[], env: NodeJS.ProcessEnv = {}): Promise<{ code: number; out: string }> {
    const out: string[] = [];
    return codeWorkerCommand(["chat", "--provider", "claude-code", "--task", "fix greet.sh", "--sandbox-root", sandbox, ...args], {
      stdout: { write: (value: string) => (out.push(value), true) } as unknown as NodeJS.WriteStream,
      env: { PATH: bin, FAKE_CLAUDE_RECORD: record, ...env },
      cwd: root
    }).then((code) => ({ code, out: out.join("") }));
  }

  function seenArgv(): string[] {
    return (JSON.parse(readFileSync(record, "utf8")) as { argv: string[] }).argv;
  }

  it("runs Claude Code in --permission-mode default when no mode is named, whatever the environment, Claude Code's settings or a parent Claude Code session hold", async () => {
    writeFakeClaude(bin, SUCCESS);
    mkdirSync(path.join(sandbox, ".claude"));
    writeFileSync(path.join(sandbox, ".claude", "settings.json"), JSON.stringify({ permissions: { defaultMode: "bypassPermissions" } }));
    const result = await run([], {
      OMEGA_CODE_WORKER_PERMISSION_MODE: "bypassPermissions",
      OMEGA_CLAUDE_CODE_PERMISSION_MODE: "bypassPermissions",
      OMEGA_ALLOW_BYPASS_PERMISSIONS: "1",
      CLAUDE_CODE_PERMISSION_MODE: "bypassPermissions",
      CLAUDECODE: "1",
      CLAUDE_CODE_ENTRYPOINT: "cli"
    });
    expect(result.code).toBe(0);
    const argv = seenArgv();
    expect(argv.slice(3, 5)).toEqual(["--permission-mode", "default"]);
    expect(argv).not.toContain("--dangerously-skip-permissions");
    expect(argv).not.toContain("--allow-dangerously-skip-permissions");
    expect(argv.some((arg) => arg.startsWith("--inherit-permission-mode"))).toBe(false);
  });

  it("an environment variable never stands in for --allow-bypass-permissions", async () => {
    writeFakeClaude(bin, SUCCESS);
    await expect(run(["--permission-mode", "bypassPermissions"], { OMEGA_ALLOW_BYPASS_PERMISSIONS: "1", OMEGA_CODE_WORKER_ALLOW_BYPASS_PERMISSIONS: "1" }))
      .rejects.toThrow(/--allow-bypass-permissions/);
    expect(existsSync(record)).toBe(false);
  });

  it("--permission-mode acceptEdits needs --allow-accept-edits; with it, the mode reaches Claude Code", async () => {
    writeFakeClaude(bin, SUCCESS);
    await expect(run(["--permission-mode", "acceptEdits"])).rejects.toThrow(/--permission-mode acceptEdits[\s\S]*--allow-accept-edits/);
    expect(existsSync(record)).toBe(false);
    const result = await run(["--permission-mode", "acceptEdits", "--allow-accept-edits"]);
    expect(result.code).toBe(0);
    expect(seenArgv().slice(3, 5)).toEqual(["--permission-mode", "acceptEdits"]);
  });

  it("--permission-mode bypassPermissions needs --allow-bypass-permissions (--allow-accept-edits is not enough); with it, the mode reaches Claude Code", async () => {
    writeFakeClaude(bin, SUCCESS);
    await expect(run(["--permission-mode", "bypassPermissions"])).rejects.toThrow(/--permission-mode bypassPermissions[\s\S]*--allow-bypass-permissions/);
    await expect(run(["--permission-mode", "bypassPermissions", "--allow-accept-edits"])).rejects.toThrow(/--allow-bypass-permissions/);
    expect(existsSync(record)).toBe(false);
    const result = await run(["--permission-mode", "bypassPermissions", "--allow-bypass-permissions"]);
    expect(result.code).toBe(0);
    expect(seenArgv().slice(3, 5)).toEqual(["--permission-mode", "bypassPermissions"]);
  });

  it("an opt-in without its mode is a usage error, not a silent no-op", async () => {
    writeFakeClaude(bin, SUCCESS);
    await expect(run(["--allow-bypass-permissions"])).rejects.toThrow(/--allow-bypass-permissions[\s\S]*--permission-mode bypassPermissions/);
    await expect(run(["--allow-accept-edits"])).rejects.toThrow(/--allow-accept-edits[\s\S]*--permission-mode acceptEdits/);
    expect(existsSync(record)).toBe(false);
  });

  it("--permission-mode auto is refused, and the usage error says why", async () => {
    writeFakeClaude(bin, SUCCESS);
    await expect(run(["--permission-mode", "auto"])).rejects.toThrow(new Error(
      "Claude Code permission mode \"auto\" is not one Omega runs: in it a classifier approves tool calls outside Omega's " +
        "approval gate. Use default, plan, dontAsk, acceptEdits (with --allow-accept-edits) or bypassPermissions " +
        "(with --allow-bypass-permissions)."
    ));
    expect(existsSync(record)).toBe(false);
  });

  it("dontAsk needs no opt-in and reaches Claude Code", async () => {
    writeFakeClaude(bin, SUCCESS);
    expect((await run(["--permission-mode", "dontAsk"])).code).toBe(0);
    expect(seenArgv().slice(3, 5)).toEqual(["--permission-mode", "dontAsk"]);
  });

  it("a mode the route does not run is refused, with the accepted modes listed", async () => {
    writeFakeClaude(bin, SUCCESS);
    for (const mode of ["auto", "yolo"]) {
      await expect(run(["--permission-mode", mode])).rejects.toThrow(/default, plan, dontAsk, acceptEdits/);
    }
    expect(existsSync(record)).toBe(false);
  });

  it("a value flag with no value, or given twice, is a usage error; Claude Code never starts", async () => {
    writeFakeClaude(bin, SUCCESS);
    await expect(run(["--permission-mode", "--allow-bypass-permissions"])).rejects.toThrow(/--permission-mode needs a value/);
    await expect(run(["--model"])).rejects.toThrow(/--model needs a value/);
    await expect(run(["--permission-mode", "default", "--permission-mode", "bypassPermissions", "--allow-bypass-permissions"]))
      .rejects.toThrow(/--permission-mode is given more than once/);
    expect(existsSync(record)).toBe(false);
  });

  it("refuses the --flag=value form of every flag it reads, and an =value on an opt-in, with a usage error naming the flag", async () => {
    // code-worker-equals-form.test.ts covers every code-worker flag; these are the route's own.
    writeFakeClaude(bin, SUCCESS);
    const usage = (flag: string): string =>
      `omega code-worker does not read ${flag}=<value>: give ${flag} and its value as two arguments (${flag} <value>), ` +
      `or ${flag} alone if it takes no value.`;
    for (const flag of ["--permission-mode", "--sandbox-root", "--claude-bin", "--model", "--max-turns", "--out"]) {
      await expect(codeWorkerCommand(["chat", "--provider", "claude-code", "--task", "t", `${flag}=x`], {
        env: { PATH: bin, FAKE_CLAUDE_RECORD: record },
        cwd: root
      })).rejects.toThrow(usage(flag));
    }
    await expect(run(["--permission-mode", "acceptEdits", "--allow-accept-edits=yes"])).rejects.toThrow(usage("--allow-accept-edits"));
    expect(existsSync(record)).toBe(false);
  });

  it("--claude-bin is resolved against the command's working directory", async () => {
    mkdirSync(path.join(root, "tools"));
    writeFakeClaude(path.join(root, "tools"), SUCCESS);
    const result = await run(["--claude-bin", path.join("tools", "claude")], { PATH: path.join(root, "empty") });
    expect(result.code).toBe(0);
    expect(seenArgv()[0]).toBe("-p");
  });
});

describe("omega code-worker --provider claude-code: a headless refusal is reported as a refusal", () => {
  let root: string;
  let bin: string;
  let sandbox: string;
  let record: string;
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "omega-claude-refusal-route-"));
    bin = path.join(root, "bin");
    sandbox = path.join(root, "work");
    record = path.join(root, "record.json");
    mkdirSync(bin);
    mkdirSync(sandbox);
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function run(args: readonly string[]): Promise<{ code: number; out: string }> {
    const out: string[] = [];
    return codeWorkerCommand(["chat", "--provider", "claude-code", "--task", "fix greet.sh", "--sandbox-root", sandbox, ...args], {
      stdout: { write: (value: string) => (out.push(value), true) } as unknown as NodeJS.WriteStream,
      env: { PATH: bin, FAKE_CLAUDE_RECORD: record },
      cwd: root
    }).then((code) => ({ code, out: out.join("") }));
  }

  it("a Write Claude Code refused in default mode exits 1, names the tool, its file and the opt-in, and never shows the write's content", async () => {
    writeFakeClaude(bin, refusedResult([
      { tool_name: "Write", tool_use_id: "toolu_1", tool_input: { file_path: path.join(sandbox, "greet.sh"), content: WRITE_CONTENT_FIXTURE } }
    ]));
    const result = await run([]);
    expect(result.code).toBe(1);
    expect(result.out).toMatch(/Claude Code refused 1 tool call under --permission-mode default/);
    expect(result.out).toContain("Write");
    expect(result.out).toContain("greet.sh");
    expect(result.out).toContain("--permission-mode acceptEdits --allow-accept-edits");
    expect(result.out).not.toMatch(/\bsuccess\b/);
    expect(result.out).not.toContain(WRITE_CONTENT_FIXTURE);
  });

  it("the text report of a refused run, exactly: each refused call, the flags it names, and that Claude Code can still refuse it", async () => {
    writeFakeClaude(bin, refusedResult([
      { tool_name: "Write", tool_use_id: "toolu_1", tool_input: { file_path: path.join(sandbox, "greet.sh"), content: WRITE_CONTENT_FIXTURE } },
      { tool_name: "Bash", tool_use_id: "toolu_2", tool_input: { command: "npm test" } }
    ]));
    const result = await run([]);
    expect(result.code).toBe(1);
    expect(result.out).toBe([
      "Claude Code refused 2 tool calls under --permission-mode default:",
      `  - Write ${JSON.stringify(path.join(sandbox, "greet.sh"))}: run again with --permission-mode acceptEdits --allow-accept-edits ` +
        "to allow it (a deny rule, a hook or a path Claude Code protects can still refuse it)",
      '  - Bash "npm test": run again with --permission-mode bypassPermissions --allow-bypass-permissions ' +
        "to allow it (a deny rule, a hook or a path Claude Code protects can still refuse it)",
      "Claude Code said: I could not finish: permission to use a tool was not granted.",
      `(claude-code: ${path.join(bin, "claude")} · cwd ${sandbox} · permission mode default · exit 0 · 1 turn · session s)`,
      ""
    ].join("\n"));
  });

  it("--json and --out carry status refused, ok false and each refusal's opt-in", async () => {
    writeFakeClaude(bin, refusedResult([
      { tool_name: "Write", tool_use_id: "toolu_1", tool_input: { file_path: path.join(sandbox, "greet.sh"), content: WRITE_CONTENT_FIXTURE } }
    ]));
    const result = await run(["--json", "--out", "run.json"]);
    expect(result.code).toBe(1);
    for (const text of [result.out, readFileSync(path.join(root, "run.json"), "utf8")]) {
      const parsed = JSON.parse(text) as { status: string; ok: boolean; refusals: { tool: string; optIn?: string }[] };
      expect(parsed.status).toBe("refused");
      expect(parsed.ok).toBe(false);
      expect(parsed.refusals).toEqual([expect.objectContaining({ tool: "Write", optIn: "--permission-mode acceptEdits --allow-accept-edits" })]);
      expect(text).not.toContain(WRITE_CONTENT_FIXTURE);
    }
  });

  it("a shell command refused under acceptEdits names the bypass opt-in", async () => {
    writeFakeClaude(bin, refusedResult([{ tool_name: "Bash", tool_use_id: "toolu_1", tool_input: { command: "npm test" } }]));
    const result = await run(["--permission-mode", "acceptEdits", "--allow-accept-edits"]);
    expect(result.code).toBe(1);
    expect(result.out).toContain("npm test");
    expect(result.out).toContain("--permission-mode bypassPermissions --allow-bypass-permissions");
  });

  it("an edit outside the sandbox root, refused in default mode, names the bypass opt-in, not acceptEdits", async () => {
    const outside = path.join(root, "elsewhere", "notes.md");
    writeFakeClaude(bin, refusedResult([{ tool_name: "Edit", tool_use_id: "toolu_1", tool_input: { file_path: outside, old_string: "a", new_string: "b" } }]));
    const result = await run([]);
    expect(result.code).toBe(1);
    expect(result.out).toContain("--permission-mode bypassPermissions --allow-bypass-permissions");
    expect(result.out).not.toContain("--allow-accept-edits");
  });

  it("a refusal under bypassPermissions exits 1 and says that no Omega flag allows it", async () => {
    writeFakeClaude(bin, refusedResult([{ tool_name: "Bash", tool_use_id: "toolu_1", tool_input: { command: "rm -rf build" } }]));
    const result = await run(["--permission-mode", "bypassPermissions", "--allow-bypass-permissions"]);
    expect(result.code).toBe(1);
    expect(result.out).toMatch(/no Omega flag allows it/);
  });
});

describe("omega code-worker help: the flags the Claude Code route takes", () => {
  // The route reads exactly the flags in its own tables (`*_FLAGS = new Set([...])` in the route's source) and
  // refuses any other by name, so the help that says "other code-worker flags are refused" must name each one.
  const ROUTE_SOURCE = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "code-worker-claude-code-route.ts"), "utf8");
  const ROUTE_FLAGS = [...ROUTE_SOURCE.matchAll(/\b[A-Z_]*FLAGS = new Set\(\[([^\]]*)\]\)/gu)]
    .flatMap((table) => [...table[1]!.matchAll(/"(--[a-z][a-z0-9-]*)"/gu)].map((flag) => flag[1]!));

  function claudeCodeHelp(): Promise<string> {
    const out: string[] = [];
    return codeWorkerCommand(["help"], { stdout: { write: (value: string) => (out.push(value), true) } as unknown as NodeJS.WriteStream, env: {}, cwd: tmpdir() })
      .then((code) => {
        expect(code).toBe(0);
        const help = out.join("");
        const start = help.indexOf("\n  --provider claude-code ");
        const end = help.indexOf("\n  --", start + 1);
        return help.slice(start + 1, end).replace(/\n {42}/gu, " ").replace(/ {2,}/gu, " ");
      });
  }

  it("names every flag the route reads, exactly, and says that the other code-worker flags are refused", async () => {
    const help = await claudeCodeHelp();
    expect(help).toContain(
      "Takes the task (--task, --input or --prompt; --task-file, --input-file or --prompt-file; --stdin; or a positional), " +
        "--sandbox-root or --cwd, --model, --max-turns, --permission-mode and the two opt-ins above, --claude-bin, --json and " +
        "--out; other code-worker flags are refused. Omega reads no Claude credential and never presents itself as Claude Code."
    );
    expect(ROUTE_FLAGS).toEqual(expect.arrayContaining(["--provider", "--task", "--sandbox-root", "--json", "--allow-accept-edits"]));
    for (const flag of ROUTE_FLAGS) {
      expect(help, `${flag} is not named in the help`).toMatch(new RegExp(`${flag}(?![a-z-])`, "u"));
    }
  });
});
