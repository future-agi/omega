import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { LocalSandbox, type ModelProvider, type ModelRequest, type ModelResponse, type ToolCall } from "@omega/core";
import { recordDirectoryTrustDecision } from "./chat/directory-trust.js";
import { codeWorkerChatSandboxPolicy } from "./code-worker-chat-runtime.js";
import { resolveSurfaceShellConfinement } from "./shell-confinement-flag.js";
import { createWebChatServer, type WebChatServerHandle } from "./web-command.js";

// Audit L05-F18: `omega code-worker chat`/`repl` and `omega web` never turned on kernel shell
// confinement (the code worker set no `confineShell`; web set `"off"`), and a trusted or undecided `omega web`
// directory returned `../.aws/credentials` to the model (L02 verifier probe vweb-shell). Both now take
// `--confine-shell auto|required|off`, default `auto` as `omega chat` does, and web protects the home credential
// directories `omega chat` protects. `off` (flag or OMEGA_SHELL_CONFINEMENT) is the opt-out.

const SECRET = "aws_secret_access_key=FAKE-WEB-L05F18";
/**
 * A write target outside every root a confined command may write to (the workspace and the scratch dirs tmpdir(),
 * /tmp, /var/tmp), as core's sandbox-shell-confinement.test.ts places it: this package's git-ignored node_modules/.cache.
 */
const OUTSIDE_PARENT = path.join(fileURLToPath(new URL("..", import.meta.url)), "node_modules", ".cache");
const seatbelt = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");
const cleanup: (() => void | Promise<void>)[] = [];
let handle: WebChatServerHandle | undefined;

afterEach(async () => {
  await handle?.close();
  handle = undefined;
  for (const undo of cleanup.splice(0).reverse()) await undo();
});

function setEnv(name: string, value: string): void {
  const prior = process.env[name];
  process.env[name] = value;
  cleanup.push(() => {
    if (prior === undefined) delete process.env[name];
    else process.env[name] = prior;
  });
}

/** A fake home holding `.aws/credentials`, with the workspace inside it (the vweb-shell layout). */
function fakeHome(): { readonly home: string; readonly workspace: string } {
  const home = mkdtempSync(path.join(tmpdir(), "omega-l05f18-home-"));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(path.join(home, ".aws"));
  writeFileSync(path.join(home, ".aws", "credentials"), `${SECRET}\n`);
  const workspace = path.join(home, "workspace");
  mkdirSync(workspace);
  setEnv("HOME", home);
  setEnv("OMEGA_HOME", path.join(home, ".omega-home"));
  return { home, workspace };
}

/** Calls one tool on the first turn and records what the tool returned (the second request's tool message). */
class OneToolCall implements ModelProvider {
  readonly id = "l05f18-fixture";
  readonly supports = ["text"] as const;
  toolResult = "";
  constructor(private readonly call: ToolCall) {}
  async generate(request: ModelRequest): Promise<ModelResponse> {
    const last = [...request.messages].reverse().find((message) => message.role === "user");
    if (typeof last?.content === "string" && last.content.includes("VERDICT:")) return { content: "VERDICT: CORRECT" };
    const tool = request.messages.find((message) => message.role === "tool");
    if (tool === undefined) return { content: "", toolCalls: [this.call] };
    this.toolResult = typeof tool.content === "string" ? tool.content : JSON.stringify(tool.content);
    return { content: "done" };
  }
}

async function webShellTurn(workspace: string, command: string, confineShell?: "auto" | "required" | "off"): Promise<string> {
  const provider = new OneToolCall({ id: "shell-1", name: "shell", arguments: { command } });
  handle = await createWebChatServer({ provider, workspace, env: process.env, ...(confineShell !== undefined ? { confineShell } : {}) });
  const response = await fetch(`${handle.url}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: handle.cookie },
    body: JSON.stringify({ message: "read it", sessionId: "l05f18" })
  });
  expect(response.status).toBe(200);
  return provider.toolResult;
}

describe("--confine-shell resolution (L05-F18)", () => {
  it("defaults to auto, takes the flag over OMEGA_SHELL_CONFINEMENT, and refuses another value with exit 2", () => {
    expect(resolveSurfaceShellConfinement([], {})).toBe("auto");
    expect(resolveSurfaceShellConfinement([], { OMEGA_SHELL_CONFINEMENT: "off" })).toBe("off");
    expect(resolveSurfaceShellConfinement(["--confine-shell", "required"], { OMEGA_SHELL_CONFINEMENT: "off" })).toBe("required");
    expect(() => resolveSurfaceShellConfinement(["--confine-shell", "requird"], {}))
      .toThrow(expect.objectContaining({ exitCode: 2, message: '--confine-shell takes auto, required or off (got "requird").' }));
  });
});

describe("omega code-worker chat/repl confine the shell by default (L05-F18)", () => {
  it("builds its sandbox policy with confineShell auto, and off with --confine-shell off", () => {
    const sandboxRoot = mkdtempSync(path.join(tmpdir(), "omega-l05f18-cw-"));
    cleanup.push(() => rmSync(sandboxRoot, { recursive: true, force: true }));
    setEnv("OMEGA_SHELL_CONFINEMENT", "");
    expect(codeWorkerChatSandboxPolicy({ args: [], sandboxRoot }).confineShell).toBe("auto");
    expect(codeWorkerChatSandboxPolicy({ args: ["--confine-shell", "off"], sandboxRoot }).confineShell).toBe("off");
  });

  it.skipIf(!seatbelt)("keeps a script's write outside the sandbox root out under auto, and lets it through under off (macOS)", async () => {
    const { workspace } = fakeHome();
    writeFileSync(path.join(workspace, "w.sh"), 'echo escaped > "$1"\n');
    mkdirSync(OUTSIDE_PARENT, { recursive: true });
    const outsideDir = mkdtempSync(path.join(OUTSIDE_PARENT, "omega-l05f18-outside-"));
    cleanup.push(() => rmSync(outsideDir, { recursive: true, force: true }));
    const outside = path.join(outsideDir, "outside.txt");
    const confined = new LocalSandbox(codeWorkerChatSandboxPolicy({ args: ["--no-command-approval"], sandboxRoot: workspace }));
    await confined.run({ command: "sh", args: ["w.sh", outside] }).catch(() => undefined);
    expect(existsSync(outside)).toBe(false);
    const open = new LocalSandbox(codeWorkerChatSandboxPolicy({ args: ["--no-command-approval", "--confine-shell", "off"], sandboxRoot: workspace }));
    await open.run({ command: "sh", args: ["w.sh", outside] });
    expect(existsSync(outside)).toBe(true);
  }, 60_000);
});

describe("omega web confines the shell and protects the home credentials by default (L05-F18, vweb-shell)", () => {
  it("does not return ../.aws/credentials to the model", async () => {
    const { workspace } = fakeHome();
    setEnv("OMEGA_SHELL_CONFINEMENT", "");
    const result = await webShellTurn(workspace, "cat ../.aws/credentials");
    expect(result).not.toContain(SECRET);
  }, 60_000);

  it("in an undecided workspace under --confine-shell off, refuses the shell command as a reduced directory and returns no credentials", async () => {
    const { workspace } = fakeHome();
    setEnv("OMEGA_SHELL_CONFINEMENT", "");
    const byFlag = await webShellTurn(workspace, "cat ../.aws/credentials", "off");
    expect(byFlag).not.toContain(SECRET);
    expect(JSON.parse(byFlag)).toMatchObject({ approval: "rejected" });
    expect(byFlag).toContain("this directory is running REDUCED (directory trust), and shell is not a read-only action");
    expect(byFlag).toContain("run `omega permissions trust-directory trusted` in it");
  }, 60_000);

  it.skipIf(!seatbelt)("denies a script's read of the credentials under auto and allows it under off (macOS kernel rule)", async () => {
    const { workspace } = fakeHome();
    // The operator trusted this workspace: in an undecided one the approval gate refuses the command before it runs.
    recordDirectoryTrustDecision({ workspaceRoot: workspace, decision: "trusted", sessionId: "fixture-trusted", env: process.env });
    setEnv("OMEGA_SHELL_CONFINEMENT", "");
    writeFileSync(path.join(workspace, "read.sh"), "cat ../.aws/credentials\n");
    expect(await webShellTurn(workspace, "sh read.sh")).not.toContain(SECRET);
    await handle?.close();
    handle = undefined;
    expect(await webShellTurn(workspace, "sh read.sh", "off")).toContain(SECRET);
  }, 60_000);

  // The upgrading page and the CHANGELOG say that under `off` web still refuses a command that names a home credential
  // directory (the command-line guard, on every platform), while a program the command starts can read it (the case
  // above). At e32fc3759 the recorded vweb-shell command under `off` returned the file.
  it("keeps ../.aws/credentials on its protected paths under --confine-shell off and OMEGA_SHELL_CONFINEMENT=off", async () => {
    const { workspace } = fakeHome();
    // The operator trusted this workspace: in an undecided one the approval gate refuses the command before the guard.
    recordDirectoryTrustDecision({ workspaceRoot: workspace, decision: "trusted", sessionId: "fixture-trusted", env: process.env });
    setEnv("OMEGA_SHELL_CONFINEMENT", "");
    const byFlag = await webShellTurn(workspace, "cat ../.aws/credentials", "off");
    expect(byFlag).not.toContain(SECRET);
    expect(byFlag).toContain("protected path: ../.aws");
    await handle?.close();
    handle = undefined;
    process.env.OMEGA_SHELL_CONFINEMENT = "off";
    const byEnv = await webShellTurn(workspace, "cat ../.aws/credentials");
    expect(byEnv).not.toContain(SECRET);
    expect(byEnv).toContain("protected path: ../.aws");
  }, 60_000);

  // The upgrading page and the CHANGELOG say only a confined shell keeps the credentials out of reach: on macOS
  // `required` confines it as `auto` does (the read.sh case above); on Linux neither does (core's linux resolution case).
  it.skipIf(!seatbelt)("denies a script's read of the credentials under --confine-shell required too (macOS kernel rule)", async () => {
    const { workspace } = fakeHome();
    // The operator trusted this workspace: in an undecided one the approval gate refuses the command before it runs.
    recordDirectoryTrustDecision({ workspaceRoot: workspace, decision: "trusted", sessionId: "fixture-trusted", env: process.env });
    setEnv("OMEGA_SHELL_CONFINEMENT", "");
    writeFileSync(path.join(workspace, "read.sh"), "cat ../.aws/credentials\n");
    const result = await webShellTurn(workspace, "sh read.sh", "required");
    expect(result).not.toContain(SECRET);
    expect(result).toContain("Operation not permitted");
  }, 60_000);
});
