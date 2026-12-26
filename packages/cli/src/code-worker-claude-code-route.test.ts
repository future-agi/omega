// F-L04-03, decision D1: the Claude subscription option is a code-worker route that runs the user's
// own Claude Code (`claude`), which signs in through Anthropic's own flow. A fake `claude` written to
// a temporary directory stands in for it: it records what it was given and prints a Claude Code JSON
// result. Nothing contacts Anthropic.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setManagedSettingsSystemPathForTests } from "./chat/managed-settings.js";
import { chatProviderDefaultModel } from "./chat/provider-catalog-data.js";
import { permittedClaudeCodeModel } from "./code-worker-claude-code-route.js";
import { codeWorkerCommand } from "./code-worker-command.js";
import { canonicalizeModelAlias } from "./connect/model-aliases.js";
import { codeWorkerProviderFromArgs } from "./code-worker-provider-setup.js";

interface FakeRecord {
  readonly argv: readonly string[];
  readonly stdin: string;
  readonly cwd: string;
  readonly apiKey: string | null;
  readonly authToken: string | null;
}

function writeFakeClaude(dir: string, result: Record<string, unknown>): void {
  const file = path.join(dir, process.platform === "win32" ? "claude.exe" : "claude");
  writeFileSync(file, [
    `#!${process.execPath}`,
    "const fs = require('node:fs');",
    "let input = '';",
    "process.stdin.setEncoding('utf8');",
    "process.stdin.on('data', (chunk) => { input += chunk; });",
    "process.stdin.on('end', () => {",
    "  fs.writeFileSync(process.env.FAKE_CLAUDE_RECORD, JSON.stringify({",
    "    argv: process.argv.slice(2), stdin: input, cwd: process.cwd(),",
    "    apiKey: process.env.ANTHROPIC_API_KEY ?? null, authToken: process.env.ANTHROPIC_AUTH_TOKEN ?? null",
    "  }));",
    `  process.stdout.write(JSON.stringify(${JSON.stringify(result)}));`,
    `  process.exitCode = ${result.is_error === true ? 1 : 0};`,
    "});",
    ""
  ].join("\n"));
  chmodSync(file, 0o755);
}

describe("omega code-worker --provider claude-code", () => {
  let root: string;
  let bin: string;
  let sandbox: string;
  let record: string;
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "omega-claude-route-"));
    bin = path.join(root, "bin");
    sandbox = path.join(root, "work");
    record = path.join(root, "record.json");
    mkdirSync(bin);
    mkdirSync(sandbox);
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function run(args: readonly string[], env: NodeJS.ProcessEnv): Promise<{ code: number; out: string }> {
    const out: string[] = [];
    return codeWorkerCommand(["chat", ...args], {
      stdout: { write: (value: string) => (out.push(value), true) } as unknown as NodeJS.WriteStream,
      env,
      cwd: root
    }).then((code) => ({ code, out: out.join("") }));
  }

  it("runs the claude found on PATH with -p and JSON output, the task on stdin, in the sandbox root, without Omega's Anthropic credentials", async () => {
    writeFakeClaude(bin, { type: "result", subtype: "success", is_error: false, result: "patched greet.sh", num_turns: 3, session_id: "s-1" });
    const result = await run(
      ["--provider", "claude-code", "--task", "fix greet.sh", "--sandbox-root", sandbox],
      { PATH: bin, FAKE_CLAUDE_RECORD: record, ANTHROPIC_API_KEY: "sk-ant-api03-METERED", ANTHROPIC_AUTH_TOKEN: "bearer-x" }
    );
    expect(result.code).toBe(0);
    expect(result.out).toContain("patched greet.sh");
    const seen = JSON.parse(readFileSync(record, "utf8")) as FakeRecord;
    expect(seen.argv.slice(0, 3)).toEqual(["-p", "--output-format", "json"]);
    expect(seen.stdin).toBe("fix greet.sh");
    expect(realpathSync(seen.cwd)).toBe(realpathSync(sandbox));
    expect(seen.apiKey).toBeNull();
    expect(seen.authToken).toBeNull();
  });

  it("refuses local-only code-worker tasks before starting Claude Code", async () => {
    writeFakeClaude(bin, { type: "result", subtype: "success", is_error: false, result: "must not run" });
    await expect(run(
      ["--provider", "claude-code", "--task", "keep this local", "--sandbox-root", sandbox],
      { PATH: bin, FAKE_CLAUDE_RECORD: record, OMEGA_LOCAL_ONLY: "1" }
    )).rejects.toThrow(/OMEGA_LOCAL_ONLY/);
    expect(existsSync(record)).toBe(false);
  });

  it("fails with a clear error when Claude Code is not installed", async () => {
    await expect(run(["--provider", "claude-code", "--task", "fix it", "--sandbox-root", sandbox], { PATH: bin }))
      .rejects.toThrow(/Claude Code \(`claude`\) was not found[\s\S]*omega login claude/);
  });

  it("refuses, by name, a code-worker flag the Claude Code route cannot honour", async () => {
    writeFakeClaude(bin, { type: "result", subtype: "success", is_error: false, result: "x" });
    await expect(run(
      ["--provider", "claude-code", "--task", "fix it", "--sandbox-root", sandbox, "--mailbox-store", "m.json"],
      { PATH: bin, FAKE_CLAUDE_RECORD: record }
    )).rejects.toThrow(/--mailbox-store/);
  });

  it("refuses the --flag=value form by name instead of ignoring the value", async () => {
    writeFakeClaude(bin, { type: "result", subtype: "success", is_error: false, result: "x" });
    await expect(run(
      ["--provider", "claude-code", "--task", "fix it", `--sandbox-root=${sandbox}`],
      { PATH: bin, FAKE_CLAUDE_RECORD: record }
    )).rejects.toThrow(/--sandbox-root=<value>[\s\S]*--sandbox-root <value>/);
    expect(existsSync(record)).toBe(false);
  });

  it("a Claude Code error result exits 1 and shows what Claude Code said", async () => {
    writeFakeClaude(bin, { type: "result", subtype: "error_max_turns", is_error: true, result: "Reached max turns", num_turns: 1 });
    const result = await run(
      ["--provider", "claude-code", "--task", "fix it", "--sandbox-root", sandbox, "--max-turns", "1"],
      { PATH: bin, FAKE_CLAUDE_RECORD: record }
    );
    expect(result.code).toBe(1);
    expect(result.out).toContain("Reached max turns");
  });

  it("starts claude on the full name it checked when managed settings hold model rules, and says so when claude lacks it", async () => {
    const full = canonicalizeModelAlias("anthropic", "sonnet");
    const managed = path.join(root, "managed-settings.json");
    const args = ["--provider", "claude-code", "--task", "fix it", "--sandbox-root", sandbox, "--model", "sonnet"];
    const env = { PATH: bin, FAKE_CLAUDE_RECORD: record };
    const started = (): string | undefined => {
      const { argv } = JSON.parse(readFileSync(record, "utf8")) as FakeRecord;
      return argv[argv.indexOf("--model") + 1];
    };
    writeFileSync(managed, JSON.stringify({ models: { denylist: ["claude-opus-4-1"] } }));
    writeFakeClaude(bin, { type: "result", subtype: "success", is_error: true, result: `There's an issue with the selected model (${full}).` });
    expect((await run(args, env)).out).not.toContain("Omega start");
    expect(started()).toBe("sonnet");
    setManagedSettingsSystemPathForTests(managed);
    try {
      const { code, out } = await run(args, env);
      expect(code).toBe(1);
      expect(started()).toBe(full);
      expect(out).toContain(`start Claude Code on "${full}" for "sonnet"`);
    } finally {
      setManagedSettingsSystemPathForTests(undefined);
    }
  });

  it("starts a worker for which nobody typed a model on one the managed model rules permit, and names it", () => {
    const managed = path.join(root, "managed-settings.json");
    const start = (models: object | undefined, asked?: string) => {
      writeFileSync(managed, JSON.stringify(models === undefined ? {} : { models }));
      const lines: string[] = [];
      return { model: permittedClaudeCodeModel(asked, {}, (line) => lines.push(line)), lines };
    };
    const usual = chatProviderDefaultModel("claude-code");
    const sonnet = canonicalizeModelAlias("anthropic", "sonnet");
    setManagedSettingsSystemPathForTests(managed);
    try {
      expect(start(undefined)).toEqual({ model: undefined, lines: [] });
      expect(start({ denylist: ["claude-opus-4-1"] })).toEqual({ model: usual, lines: [expect.stringContaining(`Claude Code starts on ${usual}, which`)] });
      expect(start({ denylist: ["*opus*"] })).toEqual({ model: sonnet, lines: [expect.stringContaining(`"${usual}" is not permitted by your organization's model rules, so Claude Code starts on ${sonnet}`)] });
      expect(start({ allowlist: ["sonnet"] })).toEqual({ model: "sonnet", lines: [expect.stringContaining("so Claude Code starts on sonnet.")] });
      expect(start({ allowlist: ["claude-*"] }, "sonnet")).toEqual({ model: sonnet, lines: [] });
      for (const models of [{ defaultModel: "sonnet" }, { denylist: ["openai/*"] }]) expect(start(models)).toEqual({ model: undefined, lines: [] });
      expect(() => start({ denylist: ["claude-*"] })).toThrow("models.denylist");
      expect(() => start({ denylist: ["claude-opus-4-1"] }, "best")).toThrow(`such as "${usual}"`);
    } finally {
      setManagedSettingsSystemPathForTests(undefined);
    }
  });

  it("--provider anthropic --auth-mode oauth is refused and points at the Claude Code route", async () => {
    await expect(codeWorkerProviderFromArgs(
      ["--provider", "anthropic", "--auth-mode", "oauth"],
      { env: { OMEGA_CODE_WORKER_OAUTH_TOKEN: "sk-ant-oat01-X" } as NodeJS.ProcessEnv }
    )).rejects.toThrow(/--provider claude-code/);
  });
});
