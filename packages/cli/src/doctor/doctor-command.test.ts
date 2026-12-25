import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadChatConfig } from "../chat/config.js";
import { chosenShell, collectDoctorChecks, commandOnPath, runDoctorCommand } from "./doctor-command.js";
import type { DoctorCheckResult } from "./checks.js";
import { CONFINING_HOST } from "./host-sandbox.test-helper.js";

/**
 * Findings 7/26 — the doctor must measure the SAME config shape the chat loader prefers:
 * `pickChatConfig` reads backend/model from a nested `chat` section when one exists, so a nested
 * `{"chat":{"backend":"echo"}}` echo pin must never read as "backend=(default) · ok". Each test
 * asserts the doctor's verdict AGAINST the loader's own resolution of the same fixture.
 */
describe("collectDoctorChecks reads the config shape the chat loader prefers (findings 7/26)", () => {
  let workspace: string;
  let home: string;

  beforeEach(() => {
    workspace = mkdtempSync(path.join(realpathSync(tmpdir()), "omega-doctor-ws-"));
    home = mkdtempSync(path.join(realpathSync(tmpdir()), "omega-doctor-home-"));
    mkdirSync(path.join(workspace, ".omega"), { recursive: true });
  });
  afterEach(() => {
    rmSync(workspace, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  const env = (): NodeJS.ProcessEnv => ({ OMEGA_HOME: home, PATH: "" } as NodeJS.ProcessEnv);
  const writeConfig = (doc: unknown): void => {
    writeFileSync(path.join(workspace, ".omega", "chat.config.json"), JSON.stringify(doc, null, 2), "utf8");
  };
  const check = (id: string): DoctorCheckResult => {
    const found = collectDoctorChecks(env(), workspace).results.find((r) => r.id === id);
    expect(found).toBeDefined();
    return found!;
  };

  it("nested {\"chat\":{\"backend\":\"echo\"}} — the echo trap is CAUGHT, never 'backend=(default) · ok'", () => {
    writeConfig({ chat: { backend: "echo", model: "echo" } });
    // The loader would run echo…
    expect(loadChatConfig(workspace, env()).backend).toBe("echo");
    // …so the flagship check must warn about exactly that, on both surfaces (shared registry).
    const echoTrap = check("chat-backend");
    expect(echoTrap.status).toBe("warn");
    expect(echoTrap.measured).toContain("echo");
    expect(echoTrap.measured).not.toContain("(default)");
  });

  it("finds the program of a local MCP server below its own cwd, and still one in the current folder", () => {
    mkdirSync(path.join(home, "main.dist"));
    writeFileSync(path.join(home, "main.dist", "run"), "");
    const servers = (...mcpServers: unknown[]): void => writeFileSync(path.join(home, "config.json"), JSON.stringify({ mcpServers }), "utf8");
    // This file: its path from the current folder leads nowhere from the folder of the server.
    const here = path.relative(process.cwd(), new URL(import.meta.url).pathname);
    servers({ name: "app", command: "main.dist/run", cwd: home }, { name: "here", command: here, cwd: home });
    expect(check("mcp-command")).toMatchObject({ status: "ok", measured: "2 stdio command(s) on PATH" });
    servers({ name: "app", command: "main.dist/gone", cwd: home }, { name: "bare", command: "main.dist/run" });
    expect(check("mcp-command")).toMatchObject({ status: "fail", measured: '"app": command "main.dist/gone" not found on PATH · "bare": command "main.dist/run" not found on PATH' });
  });

  it("mixed shape — the nested `chat` section wins over top-level keys, in the doctor as in the loader", () => {
    writeConfig({ backend: "anthropic", model: "claude-opus-4-8", chat: { backend: "echo", model: "echo" } });
    expect(loadChatConfig(workspace, env()).backend).toBe("echo"); // loader prefers the nested pin
    const echoTrap = check("chat-backend");
    expect(echoTrap.status).toBe("warn"); // the doctor must agree — not read the healthy flat keys
    expect(echoTrap.measured).toContain("echo");
  });

  it("flat top-level shape is still measured (loader parity both ways)", () => {
    writeConfig({ backend: "echo", model: "echo" });
    expect(loadChatConfig(workspace, env()).backend).toBe("echo");
    expect(check("chat-backend").status).toBe("warn");
  });

  it("a healthy nested vendor config reads as the vendor, not defaults", () => {
    writeConfig({ chat: { backend: "anthropic", model: "claude-opus-4-8" } });
    const loaded = loadChatConfig(workspace, env());
    const healthy = check("chat-backend");
    expect(healthy.status).toBe("ok");
    expect(healthy.measured).toContain(`backend=${loaded.backend}`);
    expect(healthy.measured).toContain(`model=${loaded.model}`);
    expect(check("backend-vendor").status).toBe("ok");
  });
});

describe("collectDoctorChecks counts API-key env vars as a connection (same fallback as `omega auth status`)", () => {
  it("OPENAI_API_KEY with an empty OMEGA_HOME is connected, not 'none connected'", () => {
    const home = mkdtempSync(path.join(realpathSync(tmpdir()), "omega-doctor-envkey-"));
    const workspace = mkdtempSync(path.join(realpathSync(tmpdir()), "omega-doctor-envkey-ws-"));
    try {
      const bare = collectDoctorChecks({ OMEGA_HOME: home, PATH: "" } as NodeJS.ProcessEnv, workspace).results.find((r) => r.id === "credentials");
      expect(bare?.measured).toBe("none connected");
      const withKey = collectDoctorChecks({ OMEGA_HOME: home, PATH: "", OPENAI_API_KEY: "sk-test" } as NodeJS.ProcessEnv, workspace).results.find((r) => r.id === "credentials");
      expect(withKey?.status).toBe("ok");
      expect(withKey?.measured).toContain("openai");
      expect(withKey?.measured).toContain("env");
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(workspace, { recursive: true, force: true });
    }
  });
});

/**
 * RC walk 3 R8: plain `omega doctor` prints each row as the check and what it measured, without the
 * healthy-setup criterion in parentheses (`--json` keeps `expected`), and warnings alone end with
 * their count, their names and the first fix command.
 */
describe("omega doctor (no --server) prints short rows and a footer that names the warnings", () => {
  let workspace: string;
  let home: string;

  beforeEach(() => {
    workspace = mkdtempSync(path.join(realpathSync(tmpdir()), "omega-doctor-rows-ws-"));
    home = mkdtempSync(path.join(realpathSync(tmpdir()), "omega-doctor-rows-home-"));
  });
  afterEach(() => {
    rmSync(workspace, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  const run = async (args: string[], extra: Record<string, string> = {}): Promise<{ code: number; out: string }> => {
    let out = "";
    const code = await runDoctorCommand(args, {
      ...CONFINING_HOST,
      env: { OMEGA_HOME: home, PATH: "", ...extra } as NodeJS.ProcessEnv,
      workspace,
      stdout: { write(value: string) { out += value; return true; } }
    });
    return { code, out };
  };
  const writeProjectConfig = (doc: unknown): void => {
    mkdirSync(path.join(workspace, ".omega"), { recursive: true });
    writeFileSync(path.join(workspace, ".omega", "chat.config.json"), JSON.stringify(doc, null, 2), "utf8");
  };

  it("a passing row prints the check and what it measured, with no criterion in parentheses", async () => {
    const { code, out } = await run([]);
    expect(code).toBe(0);
    const lines = out.split("\n");
    expect(lines).toContain(`    ✓ Node.js · Node ${process.version}`);
    expect(lines).toContain("    ✓ update cache · none yet");
    expect(lines).toContain("    ✓ chat default model · no user or project chat config — connect defaults apply");
    expect(lines).toContain("    ✓ backend vendor · default backend selection");
    expect(lines).toContain("    ✓ MCP config · no MCP servers configured");
    expect(lines).toContain("    ✓ user config · none — defaults apply");
    expect(out).not.toContain("installer's floor");
    expect(out).not.toContain("one of: anthropic");
    expect(out).not.toContain("· (");
  });

  it("a key in the environment reads as found and not checked, and names provider check --live", async () => {
    const { code, out } = await run([], { ANTHROPIC_API_KEY: "sk-ant-doctor-fixture-only-0000" });
    expect(code).toBe(0);
    expect(out.split("\n")).toContain(
      "    ✓ AI connection · key found: anthropic (API-key env var, not stored), not checked with anthropic. Check it: omega provider check anthropic/claude-opus-5-6 --live"
    );
    expect(out).not.toContain("connected: anthropic");
    expect(out).not.toContain("sk-ant-doctor-fixture-only-0000");
  });

  it("a warning row with a fix command prints the fix and drops the criterion", async () => {
    const { out } = await run([]);
    expect(out.split("\n")).toContain("    ▲ AI connection · none connected · fix: omega login");
  });

  it("guard: --json still carries every check's criterion and full measurement", async () => {
    const { code, out } = await run(["--json"]);
    expect(code).toBe(0);
    const report = JSON.parse(out) as { checks: DoctorCheckResult[] };
    const byId = (id: string): DoctorCheckResult | undefined => report.checks.find((r) => r.id === id);
    expect(byId("node")?.expected).toBe("≥ v22.18.0, the installer's floor");
    expect(byId("update-cache")?.measured).toBe("none yet — written on the first update check");
    expect(byId("backend-vendor")?.expected).toContain("one of: anthropic");
    expect(byId("credentials")).toMatchObject({ status: "warn", expected: "at least one vendor connected", fixCommand: "omega login" });
  });

  it("warnings alone end with the count, the names and the first fix command, and exit 0", async () => {
    const { code, out } = await run([]);
    expect(code).toBe(0);
    expect(out.split("\n").slice(-3)).toEqual(["", "  ▲ 1 warning: AI connection. Next: omega login", ""]);
    expect(out).not.toContain("see above");
  });

  it("two warnings are counted and named in check order, and Next is the first one's fix", async () => {
    writeProjectConfig({ backend: "echo" });
    const { code, out } = await run([]);
    expect(code).toBe(0);
    expect(out.split("\n").slice(-3)).toEqual(["", "  ▲ 2 warnings: AI connection, chat default model. Next: omega login", ""]);
  });

  it("--fix that leaves a warning prints the same footer, not 'warnings remain'", async () => {
    const { code, out } = await run(["--fix"]);
    expect(code).toBe(0);
    expect(out.split("\n").slice(-3)).toEqual(["", "  ▲ 1 warning: AI connection. Next: omega login", ""]);
    expect(out).not.toContain("warnings remain");
  });

  it("a warning with no fix command keeps its criterion, and the footer names it with no Next", async () => {
    writeProjectConfig({ mcpServers: [{ name: "notes", command: "node" }] });
    const { code, out } = await run([], { OPENAI_API_KEY: "doctor-fixture-only" });
    expect(code).toBe(0);
    expect(out).toContain("    ▲ MCP config · 1 server(s) declared in the project chat.config.json are ignored for safety — MCP servers load only from ~/.omega/config.json · (each entry in ~/.omega/config.json named, with a command or url)\n");
    expect(out.split("\n").slice(-3)).toEqual(["", "  ▲ 1 warning: MCP config.", ""]);
  });

  it("guard: a failed check keeps its criterion, the footer still says problems found, and the exit is 1", async () => {
    writeFileSync(path.join(home, "config.json"), "{broken", "utf8");
    const { code, out } = await run([]);
    expect(code).toBe(1);
    expect(out).toContain(" · (valid JSON object at ~/.omega/config.json — fix or delete the file)\n");
    expect(out.split("\n").slice(-3)).toEqual(["", "  ✗ problems found", ""]);
  });

  it("DX-03: corrupt connect.json fails doctor --json (ok: false, exit 1) and preserves protocol under fail-closed OutputMaskStream", async () => {
    const { OutputMaskStream } = await import("../output-mask-stream.js");
    writeFileSync(path.join(home, "connect.json"), '{"vendors": ', "utf8");
    const { code, out } = await run(["--json"]);
    expect(code).toBe(1);
    const parsed = JSON.parse(out) as { protocol: string; ok: boolean; summary: { fail: number }; checks: DoctorCheckResult[] };
    expect(parsed.protocol).toBe("omega-doctor-report/v1");
    expect(parsed.ok).toBe(false);
    expect(parsed.summary.fail).toBeGreaterThanOrEqual(1);
    expect(parsed.checks.find((c) => c.id === "credentials")?.status).toBe("fail");

    // Verify fail-closed output masking does NOT redact static protocol identifier "omega-doctor-report/v1"
    const mask = new OutputMaskStream({
      always: [],
      triggers: [],
      candidateRuns: true,
      gated: () => [],
      gatedFailClosed: () => true,
      jsonMode: true,
      placeholder: "[redacted]"
    });
    const maskedOut = mask.push(out) + mask.flush();
    const maskedParsed = JSON.parse(maskedOut) as { protocol: string; ok: boolean };
    expect(maskedParsed.protocol).toBe("omega-doctor-report/v1");
    expect(maskedParsed.ok).toBe(false);

    // And confirm non-protocol long alphanumeric+digit runs are still fail-closed redacted
    const secretMask = new OutputMaskStream({
      always: [],
      triggers: [],
      candidateRuns: true,
      gated: () => [],
      gatedFailClosed: () => true,
      placeholder: "[redacted]"
    });
    const syntheticCandidate = ["Abcd", "1234", "EFGH", "567890"].join("");
    expect(secretMask.push(`candidate: ${syntheticCandidate}`) + secretMask.flush()).toBe("candidate: [redacted]");
  });
});

describe("omega doctor --online verifies API keys and plain doctor never says 'all good' for unverified keys", () => {
  let workspace: string;
  let home: string;
  beforeEach(() => {
    workspace = mkdtempSync(path.join(realpathSync(tmpdir()), "omega-doctor-online-ws-"));
    home = mkdtempSync(path.join(realpathSync(tmpdir()), "omega-doctor-online-home-"));
  });
  afterEach(() => {
    rmSync(workspace, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  const runWith = async (args: string[], extraEnv: Record<string, string>, mockFetch?: typeof fetch) => {
    let out = "";
    const code = await runDoctorCommand(args, {
      env: { OMEGA_HOME: home, PATH: "", ...extraEnv } as NodeJS.ProcessEnv,
      workspace,
      ...CONFINING_HOST,
      ...(mockFetch !== undefined ? { fetch: mockFetch } : {}),
      stdout: { write(value: string) { out += value; return true; } }
    });
    return { code, out };
  };

  it("plain omega doctor with an unverified key never prints '✓ all good'", async () => {
    const { code, out } = await runWith([], { OPENROUTER_API_KEY: "sk-or-unverified-0000" });
    expect(code).toBe(0);
    expect(out).not.toContain("✓ all good");
    expect(out).toContain("unverified");
    expect(out).toContain("omega doctor --online");
    expect(out).toContain("omega provider check openrouter/");
  });

  it("omega doctor --online fails (exit 1) when the vendor rejects the key with 401 and never echoes the key", async () => {
    const fakeKey = "bad-key-00000000";
    const mockFetch = (async (url: string | URL | Request) => {
      expect(String(url)).toBe("https://openrouter.ai/api/v1/key");
      return new Response(JSON.stringify({ error: { message: `User not found for ${fakeKey}` } }), { status: 401 });
    }) as typeof fetch;
    const { code, out } = await runWith(["--online"], { OPENROUTER_API_KEY: fakeKey }, mockFetch);
    expect(code).toBe(1);
    expect(out).toContain("key rejected: openrouter (HTTP 401");
    expect(out).not.toContain(fakeKey);
    expect(out).toContain("✗ problems found");
  });

  it("omega doctor --online prints verified and '✓ all good' when the vendor returns 200", async () => {
    const mockFetch = (async () => new Response(JSON.stringify({ data: { label: "ok" } }), { status: 200 })) as typeof fetch;
    const { code, out } = await runWith(["--online"], { OPENROUTER_API_KEY: "good-key-00000000" }, mockFetch);
    expect(code).toBe(0);
    expect(out).toContain("verified: openrouter");
    expect(out).toContain("✓ all good");
  });

  it("omega doctor --online never sends an env key to the vendor host when ANTHROPIC_BASE_URL points at a proxy", async () => {
    const urls: string[] = [];
    const mockFetch = (async (url: string | URL | Request) => {
      urls.push(String(url));
      return new Response("{}", { status: 401 });
    }) as typeof fetch;
    const { out } = await runWith(
      ["--online"],
      { ANTHROPIC_API_KEY: "proxy-key-doctor-12345678", ANTHROPIC_BASE_URL: "http://127.0.0.1:8317" },
      mockFetch
    );
    expect(urls).toEqual([]);
    expect(out).not.toContain("key rejected");
    expect(out).not.toContain("proxy-key-doctor-12345678");
  });

  it("omega doctor --online warns 'could not verify (offline)' when OMEGA_OFFLINE=1", async () => {
    const { code, out } = await runWith(["--online"], { OPENROUTER_API_KEY: "sk-or-v1-offline-1234", OMEGA_OFFLINE: "1" });
    expect(code).toBe(0);
    expect(out).toContain("could not verify (offline)");
    expect(out).not.toContain("✓ all good");
  });
});

describe("commandOnPath", () => {
  const windows = (env: NodeJS.ProcessEnv, ...files: string[]) => (command: string): boolean =>
    commandOnPath(command, env, "win32", (file) => files.some((known) => known.toLowerCase() === file.toLowerCase()));
  const Path = "C:\\Program Files\\Git\\cmd;C:\\nodejs\\";

  it("finds Windows programs by their name without the extension", () => {
    const found = windows({ Path, PATHEXT: ".COM;.EXE;.BAT;.CMD" }, "C:\\Program Files\\Git\\cmd\\git.exe", "C:\\nodejs\\node.exe", "C:\\nodejs\\npx.cmd");
    expect(["git", "node", "npx", "npx.cmd", "NODE.EXE"].map(found)).toEqual([true, true, true, true, true]);
    expect(["bash", "node.cmd", "", "  "].map(found)).toEqual([false, false, false, false]);
  });
  it("uses the PATHEXT of the environment, and the Windows default without one", () => {
    expect(windows({ PATH: Path }, "C:\\nodejs\\node.exe")("node")).toBe(true);
    expect(windows({ PATH: Path, PATHEXT: ".PS1" }, "C:\\nodejs\\node.exe")("node")).toBe(false);
    expect(windows({ PATH: Path, PATHEXT: ".PS1" }, "C:\\nodejs\\node.ps1")("node")).toBe(true);
  });
  it("does not take a file without an extension for a Windows program", () => {
    expect(windows({ Path }, "C:\\nodejs\\npx")("npx")).toBe(false);
  });
  it("finds a full path with and without its extension", () => {
    const found = windows({ Path: "" }, "D:\\my tools\\server.cmd");
    expect(["D:\\my tools\\server.cmd", "D:/my tools/server", "D:\\my tools\\server"].map((command) => found(command.replaceAll("/", "\\")))).toEqual([true, true, true]);
    expect(found("D:\\my tools\\other")).toBe(false);
  });
  it("does not take a program in the current folder for an installed one", () => {
    const anywhere = (command: string, PATH: string): boolean => commandOnPath(command, { PATH }, "win32", (file) => !/^[A-Z]:/.test(file));
    for (const list of ["", ";", ".", ".;tools;C:\\nodejs"]) expect(anywhere("git", list), list).toBe(false);
  });
  it("looks for the exact name on other systems", () => {
    const found = (command: string): boolean => commandOnPath(command, { PATH: "/usr/bin", PATHEXT: ".EXE" }, "linux", (file) => file === "/usr/bin/git" || file === "/usr/bin/node.EXE");
    expect([found("git"), found("node"), found("/usr/bin/git")]).toEqual([true, false, true]);
  });
});

describe("chosenShell", () => {
  it("accepts what chat accepts and names what it refuses", () => {
    const missing = path.join(tmpdir(), "no-such-folder", "bash");
    expect(chosenShell({ OMEGA_SHELL: " pwsh ", PATH: "" })).toMatchObject({ error: "OMEGA_SHELL is pwsh, which is not bash or zsh", fixHint: expect.stringContaining("OMEGA_SHELL") });
    expect(chosenShell({ OMEGA_SHELL: missing, PATH: "" })).toMatchObject({ error: `OMEGA_SHELL is ${missing}, which was not found` });
    const folder = mkdtempSync(path.join(tmpdir(), "omega-doctor-shell-"));
    try {
      const executable = path.join(folder, "bash");
      writeFileSync(executable, "", { mode: 0o755 });
      expect(chosenShell({ OMEGA_SHELL: executable, PATH: "" })).toEqual({ executable });
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
});
