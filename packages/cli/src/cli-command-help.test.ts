import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { registeredCommands } from "./cli-registered-commands.js";
import { main } from "./index.js";
import {
  COMMANDS_WITHOUT_OWN_HELP,
  commandReferenceSection,
  needsCentralHelp,
  renderCentralCommandHelp,
  requestsHelp
} from "./cli-command-help.js";
import {
  COMPLETION_SPEC,
  completionCommandTokens,
  generateBashCompletion,
  generateFishCompletion,
  generateZshCompletion
} from "./completions-templates.js";

describe("--help is handled uniformly, before positional parsing (OMEGA-QA-054)", () => {
  it("recognises the help flags", () => {
    expect(requestsHelp(["--help"])).toBe(true);
    expect(requestsHelp(["-h"])).toBe(true);
    expect(requestsHelp(["--plan", "p.json"])).toBe(false);
  });

  it("routes the commands that do not answer --help themselves", () => {
    for (const command of COMMANDS_WITHOUT_OWN_HELP) {
      expect(needsCentralHelp(command), command).toBe(true);
    }
    // `optimize` is the command from the defect report; the guard is no longer a five-name allowlist.
    expect(needsCentralHelp("optimize")).toBe(true);
    expect(needsCentralHelp("memory")).toBe(false);
  });

  it("slices one command's entry, with its indented detail lines, out of the reference", () => {
    const reference = [
      "Commands:",
      "  omega alpha --one <x> [--two]",
      "      Explains alpha.",
      "  omega beta --three",
      "  omega alphabet --nope"
    ].join("\n");
    const section = commandReferenceSection(reference, "alpha");
    expect(section).toContain("omega alpha --one <x>");
    expect(section).toContain("Explains alpha.");
    expect(section).not.toContain("omega beta");
    // A longer command name must not match a prefix of it.
    expect(section).not.toContain("alphabet");
  });

  it("falls back to the whole reference when it documents nothing about the command", () => {
    const reference = "Commands:\n  omega alpha\n";
    expect(commandReferenceSection(reference, "zeta")).toBeUndefined();
    expect(renderCentralCommandHelp(reference, "zeta")).toBe(reference);
  });

  it("renders a page that names the command and points at the full reference", () => {
    const page = renderCentralCommandHelp("Commands:\n  omega alpha --one\n", "alpha");
    expect(page.startsWith("omega alpha")).toBe(true);
    expect(page).toContain("omega help --all");
  });

  it("resolves upgrade to the update reference without advertising unrelated commands", () => {
    const reference = [
      "Commands:",
      "  omega update [--check] [--yes]  update this CLI (also: omega upgrade)",
      "      Checks the running installation.",
      "  omega chat [--model <name>]"
    ].join("\n");
    const page = renderCentralCommandHelp(reference, "upgrade");
    expect(page).toContain("omega update (alias: omega upgrade)");
    expect(page).toContain("omega update [--check] [--yes]");
    expect(page).toContain("Checks the running installation.");
    expect(page).not.toContain("omega chat");
    expect(page).not.toContain("Commands:");
  });
});

/**
 * THE SWEEP. Every registered command, `--help`, run IN-PROCESS against `main()`.
 *
 * In-process on purpose: an earlier version shelled out to `dist/index.js` and went red whenever a
 * build rewrote that directory underneath it — a flaky test is worse than no test, and the CLI's own
 * QA-0147 is the same `ERR_MODULE_NOT_FOUND`-while-dist-moves trap. Running `main()` from source has
 * no build dependency, takes milliseconds, and still exercises the real dispatch: the commands that
 * could hang or bind a port are exactly the ones the shared layer answers before dispatching.
 *
 * A command whose help throws, sets a non-zero exit code, or prints nothing fails here — the whole
 * class, not just the one command the defect named.
 */
/**
 * Start-up slice 2 loads a command family when it is dispatched, so the first in-process `--help` of a family pays its
 * module load here instead of at process start. Measured on the rig (t18-st2helptimeout, j-20261125t0403-763030):
 * `omega chat --help` took 3029 ms alone, and more than 5000 ms under --maxWorkers=6 (it hit vitest's 5 s default). This
 * was max(15000 ms, 3 x the 5013 ms worst observed), rounded up to 20000 ms. The chat has grown since: its help takes 12 to
 * 14 s here on a quiet 16-core machine and up to 19.5 s on a loaded one, nearly all of it to load the source, so the limit is 3 x that.
 * Declared before the suite that uses it.
 */
const HELP_IN_PROCESS_TIMEOUT_MS = 60_000;

describe("every registered command answers --help", () => {
  const commands = registeredCommands();
  let cwd: string;
  let previousCwd: string;
  let home: string;

  beforeAll(() => {
    previousCwd = process.cwd();
    home = mkdtempSync(path.join(tmpdir(), "omega-help-home-"));
    cwd = mkdtempSync(path.join(tmpdir(), "omega-help-cwd-"));
    process.chdir(cwd);
    process.env.HOME = home;
    process.env.OMEGA_HOME = home;
  });
  afterAll(() => {
    process.chdir(previousCwd);
    rmSync(home, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });

  it("finds the registered commands from main()'s own dispatch", () => {
    expect(commands.length).toBeGreaterThan(50);
    expect(commands).toContain("optimize");
    expect(commands).toContain("memory");
  });

  it.each(commands)("`omega %s --help` prints help and exits 0", async (command) => {
    let output = "";
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
      output += chunk.toString();
      return true;
    });
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
      output += chunk.toString();
      return true;
    });
    const previousExitCode = process.exitCode;
    let thrown: unknown;
    try {
      process.exitCode = undefined;
      await main([command, "--help"]);
    } catch (error) {
      thrown = error;
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
    }
    const exitCode = process.exitCode ?? 0;
    process.exitCode = previousExitCode;

    const message = thrown instanceof Error ? thrown.message : thrown === undefined ? "" : String(thrown);
    expect(message, `\`omega ${command} --help\` threw`).toBe("");
    expect(
      `${output}${message}`,
      `\`omega ${command} --help\` read --help as a filename`
    ).not.toMatch(/ENOENT|no such file or directory/i);
    expect(exitCode, `\`omega ${command} --help\` must exit 0 — got ${String(exitCode)}: ${output.slice(0, 200)}`).toBe(0);
    expect(output.trim().length, `\`omega ${command} --help\` printed nothing`).toBeGreaterThan(0);
  }, HELP_IN_PROCESS_TIMEOUT_MS);
});

/**
 * `omega serve` was refused in the public CLI and its `--help` printed that refusal. It now serves a
 * Studio project (serve-command.ts), and `omega deploy` deploys one: each answers `--help` with its own
 * page, which must name its flags, and must never fall back to the complete reference or start anything.
 */
describe("`omega serve` and `omega deploy` answer --help themselves", () => {
  it("are no longer routed to the shared help layer or withheld", () => {
    expect(needsCentralHelp("serve")).toBe(false);
    expect(needsCentralHelp("deploy")).toBe(false);
    const reference = "Commands:\n  omega alpha --one\n  omega serve --two\n";
    expect(renderCentralCommandHelp(reference, "serve")).toContain("omega serve --two");
  });

  it.each([
    ["serve", "", ["--token-file", "--create-token-file", "--studio", "--grace-ms", "GET /health"]],
    // `omega deploy --help` is a short page (deploy-walk3-output.test.ts); its full reference is `--help --all`.
    ["deploy", "--all", ["--local-docker", "--control-plane", "--token-file", "--secret", "omega deploy teardown"]]
  ])("`omega %s --help %s` prints its own page and exits 0", async (command, extra, mentions) => {
    let output = "";
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
      output += chunk.toString();
      return true;
    });
    const previousExitCode = process.exitCode;
    try {
      process.exitCode = undefined;
      await main([command, "--help", ...(extra === "" ? [] : [extra])]);
      expect(process.exitCode ?? 0).toBe(0);
    } finally {
      stdout.mockRestore();
      process.exitCode = previousExitCode;
    }
    // `deploy --help --all` opens with its section index (RC walk R10); the reference itself follows it.
    if (command === "deploy") {
      expect(output.startsWith("omega deploy: the full reference. ")).toBe(true);
      expect(output).toContain("\nomega deploy [");
    } else {
      expect(output.startsWith(`omega ${command} [`)).toBe(true);
    }
    for (const mention of mentions) expect(output).toContain(mention);
    expect(output).not.toContain("omega code-worker proof");
  });
});

describe("shell completions offer what the CLI dispatches and accepts (CLI-AL-18, CLI-AL-25)", () => {
  const scripts = { bash: generateBashCompletion(), zsh: generateZshCompletion(), fish: generateFishCompletion() };

  it("completion scripts offer `omega mcp serve` and the top-level `omega serve` and `omega deploy`", () => {
    const mcpServe: Record<string, RegExp> = {
      bash: /compgen -W "list get add add-json [^"]*\bserve"/,
      zsh: /^\s*'serve:serve an agent to MCP clients'$/,
      fish: /__fish_seen_subcommand_from mcp' -a serve /
    };
    for (const [shell, script] of Object.entries(scripts)) {
      const offers = script.split("\n").filter((line) => /\bserve\b/.test(line));
      expect(offers.some((line) => mcpServe[shell]!.test(line)), shell).toBe(true);
      expect(offers.some((line) => /serve a Studio project in production/.test(line)) || /\bserve\b[^"]*\bdeploy\b|\bdeploy\b[^"]*\bserve\b/.test(script), shell).toBe(true);
    }
    expect(completionCommandTokens().has("serve")).toBe(true);
    expect(completionCommandTokens().has("deploy")).toBe(true);
  });

  it("`learn` and `learning` are separate families and both complete", () => {
    expect(scripts.fish).toContain("-a learning ");
    expect(scripts.fish).toContain("-a learn ");
    expect(scripts.zsh).toContain("'learning:");
    expect(scripts.bash).toMatch(/local commands="[^"]*\blearning\b/);
  });

  it("init completes the flags init actually reads, and no unrunnable sandbox mode", () => {
    const init = COMPLETION_SPEC.commands.find((command) => command.name === "init");
    const flags = (init?.flags ?? []).map((flag) => flag.name);
    expect(flags).toEqual(expect.arrayContaining(["--id", "--category", "--sandbox", "--force", "--dir"]));
    const sandbox = init?.flags?.find((flag) => flag.name === "--sandbox");
    expect(sandbox?.values).toEqual(["local", "docker", "auto", "none"]);
  });

  it("chat --backend offers every backend the chat provider catalog resolves", () => {
    const backend = COMPLETION_SPEC.commands.find((c) => c.name === "chat")?.flags?.find((f) => f.name === "--backend");
    expect(backend?.values).toEqual(expect.arrayContaining(["echo", "gateway", "vertex", "anthropic", "openai", "google", "groq", "ollama"]));
    expect(scripts.bash).toContain("vertex");
    expect(scripts.zsh).toMatch(/compadd echo [^\n]*vertex/);
  });

  it("run --json and login --api-key describe what they really do", () => {
    const runJson = COMPLETION_SPEC.commands.find((c) => c.name === "run")?.flags?.find((f) => f.name === "--json");
    expect(runJson?.summary).toContain("--durable");
    const apiKey = COMPLETION_SPEC.commands.find((c) => c.name === "login")?.flags?.find((f) => f.name === "--api-key");
    expect(apiKey?.summary).not.toMatch(/stdin\/flag/);
    expect(apiKey?.summary).toContain("--key-stdin to pipe it in");
  });
});
