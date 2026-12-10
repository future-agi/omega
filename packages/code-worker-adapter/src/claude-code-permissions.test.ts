// The Claude Code launcher's permission mode and its headless refusals (F-L04-03, decision D1; lead
// rulings 72 and 104, Q-d). Claude Code runs in its `default` mode unless the caller names a wider mode
// AND its opt-in, and a tool call Claude Code refuses in an unattended run is reported as a refusal that
// names the opt-in, never as success. A stand-in `claude` written to a temporary directory prints a
// scripted Claude Code JSON result; nothing contacts Anthropic.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  claudeCodePermissionModeProblem,
  claudeCodeRefusalLines,
  claudeCodeRefusalOf,
  claudeCodeWorkerArgs,
  findClaudeCodeBinary,
  parseClaudeCodeResult,
  runClaudeCodeWorker
} from "./index.js";

/** A secret-shaped fixture inside a refused Write's input: it must never reach the run or its reason. */
const WRITE_CONTENT_FIXTURE = ["sk", "ant", "api03", "STANDINWRITECONTENT"].join("-");

function writeStandIn(dir: string, record: string, result: Record<string, unknown>): string {
  const file = path.join(dir, "claude");
  writeFileSync(file, [
    `#!${process.execPath}`,
    "const fs = require('node:fs');",
    "let input = '';",
    "process.stdin.on('data', (chunk) => { input += chunk; });",
    "process.stdin.on('end', () => {",
    `  fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify({ argv: process.argv.slice(2) }));`,
    `  process.stdout.write(JSON.stringify(${JSON.stringify(result)}));`,
    "});",
    ""
  ].join("\n"));
  chmodSync(file, 0o755);
  return file;
}

function denial(toolName: string, toolInput: Record<string, unknown>, id = "toolu_1"): Record<string, unknown> {
  return { tool_name: toolName, tool_use_id: id, tool_input: toolInput };
}

function successWith(denials: readonly Record<string, unknown>[]): Record<string, unknown> {
  return {
    type: "result",
    subtype: "success",
    is_error: false,
    result: "I could not change the file: permission was not granted.",
    num_turns: 2,
    session_id: "stand-in",
    permission_denials: denials
  };
}

describe("Claude Code permission mode: default unless a wider mode is named with its opt-in", () => {
  it("runs Claude Code in its default mode when no mode is given", () => {
    expect(claudeCodeWorkerArgs()).toEqual(["-p", "--output-format", "json", "--permission-mode", "default"]);
  });

  it("acceptEdits needs allowAcceptEdits, bypassPermissions needs allowBypassPermissions; each problem names the opt-in", () => {
    expect(claudeCodePermissionModeProblem({})).toBeUndefined();
    expect(claudeCodePermissionModeProblem({ permissionMode: "plan" })).toBeUndefined();
    expect(claudeCodePermissionModeProblem({ permissionMode: "acceptEdits" })).toMatch(/--allow-accept-edits/);
    expect(claudeCodePermissionModeProblem({ permissionMode: "acceptEdits", allowAcceptEdits: true })).toBeUndefined();
    expect(claudeCodePermissionModeProblem({ permissionMode: "bypassPermissions" })).toMatch(/--allow-bypass-permissions/);
    // The edits opt-in does not open bypass.
    expect(claudeCodePermissionModeProblem({ permissionMode: "bypassPermissions", allowAcceptEdits: true })).toMatch(/--allow-bypass-permissions/);
    expect(claudeCodePermissionModeProblem({ permissionMode: "bypassPermissions", allowBypassPermissions: true })).toBeUndefined();
    expect(() => claudeCodeWorkerArgs({ permissionMode: "bypassPermissions" })).toThrow(/--allow-bypass-permissions/);
    expect(claudeCodeWorkerArgs({ permissionMode: "acceptEdits", allowAcceptEdits: true })).toContain("acceptEdits");
  });

  it("auto is refused with the reason: a classifier approves calls outside Omega's approval gate", () => {
    expect(claudeCodePermissionModeProblem({ permissionMode: "auto" as never })).toBe(
      "Claude Code permission mode \"auto\" is not one Omega runs: in it a classifier approves tool calls outside Omega's " +
        "approval gate. Use default, plan, dontAsk, acceptEdits (with --allow-accept-edits) or bypassPermissions " +
        "(with --allow-bypass-permissions)."
    );
  });

  it("dontAsk and plan need no opt-in", () => {
    expect(claudeCodePermissionModeProblem({ permissionMode: "dontAsk" })).toBeUndefined();
    expect(claudeCodeWorkerArgs({ permissionMode: "dontAsk" }).slice(3, 5)).toEqual(["--permission-mode", "dontAsk"]);
  });

  it("a mode the launcher does not run is refused and the accepted modes are listed", () => {
    for (const mode of ["auto", "yolo", ""]) {
      const problem = claudeCodePermissionModeProblem({ permissionMode: mode as never });
      expect(problem).toMatch(/default, plan, dontAsk, acceptEdits .*--allow-accept-edits.* bypassPermissions .*--allow-bypass-permissions/);
    }
  });

  it("a mode it does not run is not repeated, since it may be a key typed in its place", () => {
    // Built here, never a literal: a key-shaped value and a UUID-shaped one, and a plain word.
    const key = ["sk", "ant", "api03", "Q".repeat(12) + "z9".repeat(10)].join("-");
    const uuid = ["0f1e2d3c", "4b5a", "4968", "8776", "a5b4c3d2e1f0"].join("-");
    for (const mode of [key, uuid, "yolo"]) {
      expect(claudeCodePermissionModeProblem({ permissionMode: mode as never })).toBe(
        "The Claude Code permission mode given (not shown) is not one Omega runs; use default, plan, dontAsk, acceptEdits " +
          "(with --allow-accept-edits) or bypassPermissions (with --allow-bypass-permissions)."
      );
    }
  });
});

describe("which flags a refusal names in each mode", () => {
  const cwd = path.join(tmpdir(), "omega-refusal-lines-root");
  const write = { toolName: "Write", target: path.join(cwd, "greet.sh") };
  const bash = { toolName: "Bash", target: "npm test" };
  const ACCEPT_EDITS = "--permission-mode acceptEdits --allow-accept-edits";
  const BYPASS = "--permission-mode bypassPermissions --allow-bypass-permissions";
  const allowLine = (call: string, optIn: string): string =>
    `${call}: run again with ${optIn} to allow it (a deny rule, a hook or a path Claude Code protects can still refuse it)`;

  it("default, plan and dontAsk: a file edit inside the working directory names acceptEdits; any other call names bypassPermissions", () => {
    for (const mode of ["default", "plan", "dontAsk"]) {
      expect(claudeCodeRefusalLines([claudeCodeRefusalOf(write, mode, cwd), claudeCodeRefusalOf(bash, mode, cwd)])).toEqual([
        allowLine(`Write ${JSON.stringify(write.target)}`, ACCEPT_EDITS),
        allowLine('Bash "npm test"', BYPASS)
      ]);
    }
  });

  it("acceptEdits: every refused call, a file edit inside the working directory included, names bypassPermissions", () => {
    expect(claudeCodeRefusalLines([claudeCodeRefusalOf(write, "acceptEdits", cwd), claudeCodeRefusalOf(bash, "acceptEdits", cwd)])).toEqual([
      allowLine(`Write ${JSON.stringify(write.target)}`, BYPASS),
      allowLine('Bash "npm test"', BYPASS)
    ]);
  });

  it("bypassPermissions: no flag is named", () => {
    expect(claudeCodeRefusalLines([claudeCodeRefusalOf(bash, "bypassPermissions", cwd)])).toEqual([
      'Bash "npm test": no Omega flag allows it (Claude Code refused it under bypassPermissions, for example through a ' +
        "deny rule, a hook or a path it protects)"
    ]);
  });

  it("a file whose name starts with two dots, inside the working directory, is inside it", () => {
    expect(claudeCodeRefusalOf({ toolName: "Edit", target: path.join(cwd, "..notes.md") }, "default", cwd).allowedBy).toBe("acceptEdits");
    expect(claudeCodeRefusalOf({ toolName: "Edit", target: "..x" }, "default", cwd).allowedBy).toBe("acceptEdits");
    expect(claudeCodeRefusalOf({ toolName: "Edit", target: path.join(cwd, "..", "notes.md") }, "default", cwd).allowedBy).toBe("bypassPermissions");
  });
});

describe("findClaudeCodeBinary with a relative explicitPath", () => {
  it("resolves it against process.cwd(), as its TSDoc says", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-claude-relative-"));
    try {
      const file = path.join(dir, "claude");
      writeFileSync(file, "#!/bin/sh\nexit 0\n");
      chmodSync(file, 0o755);
      const relative = path.relative(process.cwd(), file);
      expect(path.isAbsolute(relative)).toBe(false);
      expect(findClaudeCodeBinary({ explicitPath: relative, env: { PATH: "" } })).toEqual({ ok: true, path: path.resolve(process.cwd(), relative) });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Claude Code's permission_denials", () => {
  it("are read from the JSON result as tool and target only; a tool's other input is not kept", () => {
    const parsed = parseClaudeCodeResult(JSON.stringify(successWith([
      denial("Write", { file_path: "/w/greet.sh", content: WRITE_CONTENT_FIXTURE }),
      denial("Bash", { command: "npm test", description: "run the tests" }, "toolu_2")
    ])));
    expect(parsed?.permissionDenials).toEqual([
      { toolName: "Write", toolUseId: "toolu_1", target: "/w/greet.sh" },
      { toolName: "Bash", toolUseId: "toolu_2", target: "npm test" }
    ]);
    expect(JSON.stringify(parsed)).not.toContain(WRITE_CONTENT_FIXTURE);
  });
});

describe("runClaudeCodeWorker reports a headless refusal as a refusal, never as success", () => {
  let root: string;
  let bin: string;
  let work: string;
  let record: string;
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "omega-claude-perm-"));
    bin = path.join(root, "bin");
    work = path.join(root, "work");
    record = path.join(root, "record.json");
    mkdirSync(bin);
    mkdirSync(work);
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("a Write refused in default mode: status refused, not ok, and the opt-in that allows it is named", async () => {
    const binary = writeStandIn(bin, record, successWith([
      denial("Write", { file_path: path.join(work, "greet.sh"), content: WRITE_CONTENT_FIXTURE })
    ]));
    const run = await runClaudeCodeWorker({ binary, task: "fix greet.sh", cwd: work, env: { PATH: bin } });
    expect(run.status).toBe("refused");
    expect(run.ok).toBe(false);
    expect(run.permissionMode).toBe("default");
    expect(run.refusals).toEqual([{
      tool: "Write",
      target: path.join(work, "greet.sh"),
      allowedBy: "acceptEdits",
      optIn: "--permission-mode acceptEdits --allow-accept-edits"
    }]);
    expect(run.reason).toMatch(/refused 1 tool call under --permission-mode default/);
    expect(run.reason).toContain("--permission-mode acceptEdits --allow-accept-edits");
    expect(JSON.stringify(run)).not.toContain(WRITE_CONTENT_FIXTURE);
  });

  it("a shell command refused under acceptEdits, and an edit outside the working directory, name the bypass opt-in", async () => {
    const outside = path.join(root, "elsewhere", "notes.md");
    const binary = writeStandIn(bin, record, successWith([
      denial("Bash", { command: "npm test" }),
      denial("Edit", { file_path: outside, old_string: "a", new_string: "b" }, "toolu_2")
    ]));
    const run = await runClaudeCodeWorker({
      binary, task: "t", cwd: work, env: { PATH: bin }, permissionMode: "acceptEdits", allowAcceptEdits: true
    });
    expect(run.status).toBe("refused");
    expect(run.refusals?.map((refusal) => [refusal.tool, refusal.allowedBy, refusal.optIn])).toEqual([
      ["Bash", "bypassPermissions", "--permission-mode bypassPermissions --allow-bypass-permissions"],
      ["Edit", "bypassPermissions", "--permission-mode bypassPermissions --allow-bypass-permissions"]
    ]);
  });

  it("an edit is matched to the working directory by real path, so a symlinked directory still names acceptEdits", async () => {
    const link = path.join(root, "work-link");
    symlinkSync(work, link);
    const binary = writeStandIn(bin, record, successWith([denial("Write", { file_path: path.join(work, "new", "file.ts"), content: "x" })]));
    const run = await runClaudeCodeWorker({ binary, task: "t", cwd: link, env: { PATH: bin } });
    expect(run.refusals?.[0]?.allowedBy).toBe("acceptEdits");
  });

  it("a refusal under bypassPermissions names no Omega opt-in: Claude Code's own settings refused it", async () => {
    const binary = writeStandIn(bin, record, successWith([denial("Bash", { command: "rm -rf build" })]));
    const run = await runClaudeCodeWorker({
      binary, task: "t", cwd: work, env: { PATH: bin }, permissionMode: "bypassPermissions", allowBypassPermissions: true
    });
    expect(run.status).toBe("refused");
    expect(run.refusals?.[0]?.optIn).toBeUndefined();
    expect(run.reason).toMatch(/no Omega flag allows it/);
  });

  it("a run with no denial is still success", async () => {
    const binary = writeStandIn(bin, record, successWith([]));
    const run = await runClaudeCodeWorker({ binary, task: "t", cwd: work, env: { PATH: bin } });
    expect(run.status).toBe("success");
    expect(run.ok).toBe(true);
    expect(run.refusals).toBeUndefined();
  });

  it("a wider mode without its opt-in never starts Claude Code", async () => {
    const binary = writeStandIn(bin, record, successWith([]));
    for (const permissionMode of ["acceptEdits", "bypassPermissions"] as const) {
      const run = await runClaudeCodeWorker({ binary, task: "t", cwd: work, env: { PATH: bin }, permissionMode });
      expect(run.status).toBe("failed");
      expect(run.ok).toBe(false);
      expect(run.reason).toMatch(permissionMode === "acceptEdits" ? /--allow-accept-edits/ : /--allow-bypass-permissions/);
    }
    expect(existsSync(record)).toBe(false);
  });

  it("the stand-in saw the mode it was given", async () => {
    const binary = writeStandIn(bin, record, successWith([]));
    await runClaudeCodeWorker({ binary, task: "t", cwd: work, env: { PATH: bin }, permissionMode: "plan" });
    const seen = JSON.parse(readFileSync(record, "utf8")) as { argv: string[] };
    expect(seen.argv.slice(3, 5)).toEqual(["--permission-mode", "plan"]);
  });
});
