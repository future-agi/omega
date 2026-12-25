import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  withBuiltInToolIdentity,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
  type ToolDefinition
} from "@omega/core";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { codeWorkerTerminalToolOptions } from "../code-worker-chat-runtime.js";
import { loadTuiSimFixtureTools } from "../chat/tui-sim-fixture-tools.js";
import { resolveWorkspaceTuiControllerSelection } from "../chat/tui/workspace-controller.js";
import { separateFlagValues } from "./launch-args.js";
import { chatLaunchError, maybeRunChatTui } from "./tui-routing.js";
import { cdRelaunchArgs } from "../chat/cd-surface.js";
import { restartArgs } from "../chat/restart-surface.js";
import { recordDirectoryTrustDecision } from "../chat/directory-trust.js";
import { chatHelpText } from "../chat/help-text.js";

/**
 * `omega chat` accepted launch flags it never read. Each row below runs the real launch path
 * (`chatCommand`, or `maybeRunChatTui` for the full-screen route) in a fresh HOME, OMEGA_HOME and
 * OMEGA_BRAIN_DIR, and checks only what the operator sees: the exit code, the printed refusal, whether a
 * turn ran, and whether a browser action ran. The controls show the paths that do read each flag still
 * work. The flag lists are written out here, not imported, so the file states the contract on its own.
 */

/** The flags only `omega code-worker chat` reads (`code-worker-chat-runtime.ts`). */
const CODE_WORKER_VALUE_FLAGS = [
  "--model-retries", "--max-stdout-chars", "--max-stderr-chars",
  "--context-compact-fraction", "--context-compaction-input-chars", "--context-compaction-keep-recent",
  "--context-engage-min-tokens", "--context-max-fresh-starts", "--context-stall-turns",
  "--context-stuck-repeats", "--context-window-max",
  // Chat accepted these and read none of them; only the code-worker runtime does (code-worker-chat-runtime.ts,
  // code-worker-mailbox-bridge.ts). Nothing passes them to `omega chat`: the bridges in examples/ call `code-worker chat`.
  "--executed-verify-retries", "--adversarial-verify-retries", "--resume-interactive-session", "--session-id",
] as const;
const CODE_WORKER_BOOL_FLAGS = [
  "--alpha-parity", "--minimal", "--deep-ports", "--context-compaction", "--no-model-retry", "--no-command-approval",
  "--executed-verify", "--inherit-env", "--save-interactive-session",
] as const;

// A browser stub with no Chromium: one read-only `browser_snapshot` tool, annotated as the real provider
// annotates its reads, including the built-in identity stamped by browserToolAnnotations.
// The no-identity control below must still be refused: a familiar name and read-only hints are not provenance.
const browserStub = vi.hoisted(() => ({ snapshotRuns: 0, builtIn: true, takesMs: 0 }));
vi.mock("@omega/browser-tools-provider", () => ({
  chromiumExecutableAvailable: () => true,
  createOmegaPlaywrightBrowserToolsProvider: () => ({
    close: async () => undefined,
    lockAgentInput: () => undefined,
    unlockAgentInput: () => undefined,
    isAgentInputLocked: () => false
  }),
  createBrowserToolsForProvider: () => [
    {
      name: "browser_snapshot",
      description: "Capture the current page's accessibility snapshot.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: {
        ...(browserStub.builtIn ? withBuiltInToolIdentity("browser_snapshot", {}) : {}),
        title: "browser_snapshot",
        readOnly: true,
        destructive: false,
        idempotent: false,
        openWorld: true,
        risk: "high",
        approval: { mode: "on-risk", reason: "Browser control can use logged-in sessions and external services." }
      },
      async execute() {
        browserStub.snapshotRuns += 1;
        await new Promise((done) => setTimeout(done, browserStub.takesMs));
        return { ok: true, text: "fixture page" };
      }
    } as unknown as ToolDefinition
  ],
  createOmegaBrowserTools: () => []
}));

const scratch = mkdtempSync(path.join(tmpdir(), "omega-launch-flag-truth-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => {
  vi.unstubAllEnvs();
  browserStub.builtIn = true;
  browserStub.takesMs = 0;
});

/** A fresh HOME, OMEGA_HOME and OMEGA_BRAIN_DIR for one launch, in the io env and the process env. */
function freshEnv(extra: Readonly<Record<string, string>> = {}): NodeJS.ProcessEnv {
  const home = mkdtempSync(path.join(scratch, "home-"));
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    OMEGA_HOME: path.join(home, ".omega"),
    OMEGA_BRAIN_DIR: path.join(home, "brain"),
    OMEGA_NO_UPDATE_CHECK: "1",
    ...extra
  };
  for (const name of ["HOME", "OMEGA_HOME", "OMEGA_BRAIN_DIR"] as const) vi.stubEnv(name, env[name]!);
  return env;
}

async function launch(
  args: readonly string[],
  options: { readonly env?: Readonly<Record<string, string>>; readonly provider?: ModelProvider; readonly trusted?: boolean; readonly sessionStore?: InMemoryDurableRunStore; readonly workspace?: string; readonly userConfig?: object } = {}
): Promise<{ readonly code: number; readonly text: string }> {
  const chunks: string[] = [];
  const env = freshEnv(options.env);
  const workspace = options.workspace ?? mkdtempSync(path.join(scratch, "ws-"));
  if (options.userConfig !== undefined) {
    mkdirSync(env.OMEGA_HOME!, { recursive: true });
    writeFileSync(path.join(env.OMEGA_HOME!, "config.json"), JSON.stringify(options.userConfig));
  }
  // `trusted`: the operator trusted the workspace. A directory with no decision is reduced, which withholds the
  // `/browser auto` waiver and stops a run nobody can answer at its first network tool.
  if (options.trusted === true) recordDirectoryTrustDecision({ workspaceRoot: workspace, decision: "trusted", sessionId: "fixture-trusted", env });
  const code = await chatCommand(args, {
    stdout: { write: (value: string) => (chunks.push(value), true) },
    isTty: false,
    color: false,
    env,
    workspace,
    memory: new InMemoryMemoryStore(),
    sessionStore: options.sessionStore ?? new InMemoryDurableRunStore(),
    ...(options.provider !== undefined ? { provider: options.provider } : {})
  });
  return { code, text: chunks.join("") };
}

/** The flags the refusal lists as supported. */
function supportedFlags(text: string): string[] {
  const line = text.split("\n").find((entry) => entry.startsWith("Supported flags: ")) ?? "";
  return line.slice("Supported flags: ".length).split(", ");
}

describe("flags only omega code-worker reads are refused by omega chat, naming that command", () => {
  for (const flag of [...CODE_WORKER_VALUE_FLAGS, ...CODE_WORKER_BOOL_FLAGS]) {
    const takesValue = (CODE_WORKER_VALUE_FLAGS as readonly string[]).includes(flag);
    it(`${flag}: exit 1 before any turn, with the code-worker command to run instead`, async () => {
      const result = await launch([flag, ...(takesValue ? ["5"] : []), "hello"]);
      expect(result.code, result.text).toBe(1);
      expect(result.text).toContain(`omega chat did not start: unknown flag ${flag}.`);
      expect(result.text).toContain(
        `${flag} is an omega code-worker flag that omega chat never read: run omega code-worker chat --task "<task>" ${flag}${takesValue ? " <value>" : ""}.`
      );
      expect(supportedFlags(result.text)).not.toContain(flag);
      expect(result.text).not.toContain("Echo: hello");
    }, 30_000);
  }

  it("the --flag=value form is refused the same way", async () => {
    const result = await launch(["--max-stdout-chars=5000", "hello"]);
    expect(result.code, result.text).toBe(1);
    expect(result.text).toContain("run omega code-worker chat --task \"<task>\" --max-stdout-chars <value>.");
  }, 30_000);

  it("names chat's own flag where chat has one for the same intent", async () => {
    expect((await launch(["--model-retries", "3", "hello"])).text).toContain("In omega chat, the retry count is --max-retries <n>.");
    expect((await launch(["--no-model-retry", "hello"])).text).toContain("In omega chat, --max-retries 0 turns retries off.");
    expect((await launch(["--minimal", "hello"])).text).toContain("In omega chat, --lean (or --organs lean) builds the agent without its organs.");
    expect((await launch(["--session-id", "s1", "hello"])).text).toContain("In omega chat, the session id is --session <id>.");
  }, 60_000);

  it("the full-screen route refuses before it mounts", async () => {
    const chunks: string[] = [];
    const code = await maybeRunChatTui(["--tui", "--context-window-max", "128000"], {
      stdout: { write: (value: string) => (chunks.push(value), true) },
      env: freshEnv()
    });
    expect(code).toBe(1);
    expect(chunks.join("")).toContain("run omega code-worker chat --task \"<task>\" --context-window-max <value>.");
  });

  it("a flag 1.9 passed over in one word is still passed over: the chat ends with 0 and stderr names the two-word form", async () => {
    const sessionStore = new InMemoryDurableRunStore();
    const sessions = async (): Promise<unknown[]> => [...new Set((await sessionStore.list()).map((record) => record.metadata?.chatSessionId))];
    const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const workspace = mkdtempSync(path.join(scratch, "ws-"));
    const database = path.join(scratch, "store.db");
    writeFileSync(database, "SQLite format 3\0 and a damaged rest");
    try {
      expect((await launch(["--backend=echo", "--session", "s-one", "--json", "hello"], { sessionStore, workspace })).code).toBe(0);
      for (const flag of [
        "--project=p2", "--workspace-id=p2", "--session=s-two", "--workspace=/no/such/folder", `--memory-store=${path.join(workspace, "m.json")}`,
        `--session-store=${path.join(workspace, "s.json")}`, `--context-store=${database}`, `--context-repair-policy-record-store=${database}`,
        "--context-repair-policy-record-store=/no/such/store.json", "--effort=low", "--max-turns=5", "--max-turns=abc", "--max-output-tokens=999999999", "--preaction-deny=true", "--project=-1",
      ]) {
        // Beside --continue the flag keeps its place: "hello" is the prompt, not a title.
        for (const args of [["--continue", flag, "hello"], [flag, "--continue", "-p", "hello"]]) {
          err.mockClear();
          const result = await launch(["--backend=echo", ...args, "--json"], { sessionStore, workspace });
          expect(result.code, `${args.join(" ")}: ${result.text}`).toBe(0);
          expect(result.text, args.join(" ")).toContain("Echo: hello");
          expect(await sessions(), args.join(" ")).toEqual(["s-one"]);
          const lines = err.mock.calls.map(([chunk]) => String(chunk)).filter((line) => line.startsWith("omega chat: --"));
          const name = flag.slice(0, flag.indexOf("="));
          expect(lines, args.join(" ")).toEqual([expect.stringContaining(`omega chat: ${name}=<value> `)]);
          expect(lines[0], args.join(" ")).toContain(` Write ${name}`);
        }
      }
    } finally {
      err.mockRestore();
    }
  }, 120_000);

  it("a value that starts with - ends as in 1.9.0: a protecting flag refuses it, the others run without it", async () => {
    const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      for (const [flag, exitCode] of [
        ["--sandbox-network", 2], ["--permission-profile", 2], ["--sandbox-egress-allowlist", 1], ["--max-budget-usd", 2], ["--verify-gate", 2],
      ] as const) {
        for (const value of ["-1", "--json"]) {
          // A bad egress list is refused with an error, which the CLI prints before it ends with 1.
          const result = await launch(["--backend=echo", `${flag}=${value}`, "hello"]).catch((error: Error) => ({ code: 1, text: error.message }));
          expect(result.code, `${flag}=${value}: ${result.text}`).toBe(exitCode);
          expect(result.text).not.toContain("Echo: hello");
        }
      }
      // The usage error comes before the search for the title, as in 1.9.0.
      expect((await launch(["--verify-gate=bad", "--continue", "no such title"])).code).toBe(2);
      for (const [flag, line] of [
        ["--token-budget", "is NOT in force"], ["--cost-budget-usd", "is NOT in force"], ["--max-turns", "is NOT in force"],
        ["--trust-directory", 'must be trusted or reduced, got "-1"'],
      ] as const) {
        err.mockClear();
        const result = await launch(["--backend=echo", `${flag}=-1`, "hello"]);
        expect(result.code, `${flag}: ${result.text}`).toBe(0);
        expect(result.text).toContain("Echo: hello");
        expect(err.mock.calls.map(([chunk]) => String(chunk)).join(""), flag).toContain(line);
      }
    } finally {
      err.mockRestore();
    }
  }, 60_000);

  it("a message that starts with a dash and a space is sent, as it is behind --", async () => {
    for (const args of [["- milk and eggs"], ["--", "- milk and eggs"]]) {
      const result = await launch(["--backend", "echo", ...args]);
      expect(result.code, result.text).toBe(0);
      expect(result.text).toContain("Echo: - milk and eggs");
    }
  }, 30_000);

  it("-m and its like still leave the word after them in the message, and one line on stderr names the long form", async () => {
    const err = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      for (const [letter, long] of [["-m", "--model <id>"], ["-b", "--backend <name>"], ["-s", "--session <id>"], ["-w", "--workspace <dir>"]] as const) {
        err.mockClear();
        const result = await launch(["--backend", "echo", letter, "word", "hello"]);
        expect(result.code, result.text).toBe(0);
        expect(result.text).toContain("Echo: word hello");
        const lines = err.mock.calls.map(([chunk]) => String(chunk)).filter((line) => line.includes("was left out"));
        expect(lines, letter).toHaveLength(1);
        expect(lines[0]).toContain(`${letter} was left out`);
        expect(lines[0]).toContain(`Write ${long}.`);
      }
    } finally {
      err.mockRestore();
    }
  }, 60_000);

  it("control: chat's own --max-retries and --lean still start a session", async () => {
    const result = await launch(["--backend", "echo", "--max-retries", "0", "--lean", "hello"]);
    expect(result.code, result.text).toBe(0);
    expect(result.text).toContain("Echo: hello");
  }, 30_000);

  it("control: omega code-worker still reads them", () => {
    expect(codeWorkerTerminalToolOptions(["--tool-timeout-ms", "5000", "--max-stdout-chars", "4000", "--max-stderr-chars", "3000"], {}))
      .toMatchObject({ defaultTimeoutMs: 5000, maxStdoutChars: 4000, maxStderrChars: 3000 });
  });
});

function isSideRequest(request: ModelRequest): string | undefined {
  if (request.agent.id === "chat-model-skeptic-verifier") return "VERDICT: CORRECT";
  const extractor = request.messages.some(
    (message) => typeof message.content === "string" && message.content.toLowerCase().includes("verification-contract extractor")
  );
  return extractor
    ? JSON.stringify({ deliverables: [], statedCheck: null, properties: [], sizeLimits: [], requiredMechanisms: [], mechanismGroundings: [], examples: [] })
    : undefined;
}

/** Asks for one call of a tool, `browser_snapshot` unless told otherwise, then answers once it has the tool result back. */
class BrowserSnapshotProvider implements ModelProvider {
  readonly id = "fixture-browser";
  readonly supports = ["text"] as const;
  constructor(private readonly tool = "browser_snapshot") {}
  private respond(request: ModelRequest): ModelResponse {
    const side = isSideRequest(request);
    if (side !== undefined) return { content: side };
    return request.messages.some((message) => message.role === "tool")
      ? { content: "snapshot step finished" }
      : { content: "", toolCalls: [{ id: "call-browser-snapshot", name: this.tool, arguments: {} }] };
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.respond(request);
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.respond(request);
    for (const call of response.toolCalls ?? []) yield { kind: "model.stream.tool_call", toolCall: call };
    if (response.content.length > 0) yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

function snapshotResult(text: string): { readonly ok?: boolean } | undefined {
  const record = text.split("\n").find((line) => line.startsWith("{\"turn\":"));
  const parsed = record === undefined ? undefined : (JSON.parse(record) as { toolResults?: { name: string; ok?: boolean }[] });
  return parsed?.toolResults?.find((result) => result.name === "browser_snapshot");
}

describe("--browser-approve works in line mode as in the full-screen terminal", () => {
  it("with --browser-approve a read-only browser action asks first; with nobody to ask it does not run", async () => {
    browserStub.snapshotRuns = 0;
    const result = await launch(["--json", "--lean", "--browser-approve", "snapshot the page"], { provider: new BrowserSnapshotProvider(), trusted: true });
    expect(result.code, result.text).toBe(0);
    expect(browserStub.snapshotRuns).toBe(0);
    expect(snapshotResult(result.text)).toMatchObject({ ok: false });
  }, 60_000);

  it("control: without it the read-only browser action runs unattended (the shipped `auto`)", async () => {
    browserStub.snapshotRuns = 0;
    const result = await launch(["--json", "--lean", "snapshot the page"], { provider: new BrowserSnapshotProvider(), trusted: true });
    expect(result.code, result.text).toBe(0);
    expect(browserStub.snapshotRuns).toBe(1);
    expect(snapshotResult(result.text)).toMatchObject({ ok: true });
  }, 60_000);

  it("without a built-in identity, the same browser name and read-only hints do not authorize an unattended call", async () => {
    browserStub.snapshotRuns = 0;
    browserStub.builtIn = false;
    const result = await launch(["--json", "--lean", "snapshot the page"], { provider: new BrowserSnapshotProvider(), trusted: true });
    expect(result.code, result.text).toBe(0);
    expect(browserStub.snapshotRuns).toBe(0);
    expect(snapshotResult(result.text)).toMatchObject({ ok: false });
  }, 60_000);

  it("control: full-access mode still approves browser actions without asking, with --browser-approve too (as the help says)", async () => {
    browserStub.snapshotRuns = 0;
    const result = await launch(["--json", "--lean", "--dangerously-allow-all-tools", "--browser-approve", "snapshot the page"], { provider: new BrowserSnapshotProvider(), trusted: true });
    expect(result.code, result.text).toBe(0);
    expect(browserStub.snapshotRuns).toBe(1);
    expect(snapshotResult(result.text)).toMatchObject({ ok: true });
  }, 60_000);
});

/** A server whose one tool never answers. */
const SILENT_MCP_SERVER = `require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  const result = {
    initialize: { protocolVersion: params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "held", version: "1" } },
    "tools/list": { tools: [{ name: "wait", description: "Waits.", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } }] }
  }[method];
  if (id !== undefined && result !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
});`;

describe("every flag omega chat --help prints starts a chat", () => {
  const REMOTE = "http://127.0.0.1:9";
  const folder = path.join(scratch, "flags");
  const sessions = new InMemoryDurableRunStore();
  beforeAll(async () => {
    mkdirSync(folder);
    writeFileSync(file("dot.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"));
    writeFileSync(file("notes.txt"), "notes\n");
    writeFileSync(file("any.json"), "{}");
    writeFileSync(file("repair.json"), "[]");
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", ...args], { cwd: folder });
    git("init", "-q");
    git("commit", "-q", "--allow-empty", "-m", "first");
    await launch(["--backend", "echo", "--session", "s-flags", "hello"], { workspace: folder, sessionStore: sessions, trusted: true });
  }, 60_000);
  const file = (name: string): string => path.join(folder, name);
  /** Each flag with a value it takes and what it needs beside it. `--backend echo` and a message are added. */
  const STARTS: Readonly<Record<string, readonly string[]>> = {
    "--backend": ["--backend", "echo"], "--model": ["--model", "echo"], "--image": ["--image", file("dot.png")], "--attach": ["--attach", file("notes.txt")],
    "--session": ["--session", "s-flags"], "--continue": ["--continue", "--plain"], "--workspace": ["--workspace", folder],
    "--worktree": ["--worktree", "one"], "--from": ["--worktree", "two", "--from", "HEAD"], "--branch": ["--worktree", "three", "--branch", "third"],
    "--shared": ["--shared"], "--session-messaging": ["--session-messaging"], "--project": ["--project", "p1"], "--workspace-id": ["--workspace-id", "p1"],
    "--user": ["--user", "u1"], "--user-id": ["--user-id", "u1"], "--initiator": ["--initiator", "ci"], "--memory-store": ["--memory-store", file("memory.json")],
    "--no-memory-blocks": ["--no-memory-blocks"], "--incognito": ["--incognito"], "--session-store": ["--session-store", file("sessions.json")],
    "--plugin-dir": ["--plugin-dir", folder], "--mcp": ["--mcp", "none"], "--no-learning": ["--no-learning"], "--learning": ["--learning", "off"],
    "--no-learned-skills": ["--no-learned-skills"], "--rsi": ["--rsi"], "--forge-tools": ["--forge-tools"], "--forge-tools-in-process": ["--forge-tools", "--forge-tools-in-process"],
    "--no-forge-tools": ["--no-forge-tools"], "--forge-governed": ["--forge-tools", "--forge-governed"], "--no-forge-governed": ["--no-forge-governed"],
    "--orchestration-scripts": ["--orchestration-scripts"], "--no-orchestration-scripts": ["--no-orchestration-scripts"], "--forged-tool-store": ["--forged-tool-store", file("forged.json")],
    "--token-budget": ["--token-budget", "100000"], "--cost-budget-usd": ["--cost-budget-usd", "5"], "--max-budget-usd": ["--backend", "openai", "--model", "gpt-4o", "--max-budget-usd", "5"],
    "--max-turns": ["--max-turns", "5"], "--timeout": ["--timeout", "5m"], "--tool-timeout-ms": ["--tool-timeout-ms", "60000"], "--tool-max-timeout-ms": ["--tool-max-timeout-ms", "60000"],
    "--mcp-timeout-ms": ["--mcp-timeout-ms", "60000"], "--mcp-max-timeout-ms": ["--mcp-max-timeout-ms", "60000"], "--verify-gate": ["--verify-gate", "off"],
    "--max-retries": ["--max-retries", "0"], "--allow-metered-failover": ["--allow-metered-failover"], "--retry-window": ["--retry-window", "1"], "--preaction-deny": ["--preaction-deny"],
    "--no-record-tool-arguments": ["--no-record-tool-arguments"], "--brain-dir": ["--brain-dir", file("brain")], "--solo": ["--solo"],
    "--context-repair-policy-record-store": ["--context-repair-policy-record-store", file("repair.json")], "--context-store": ["--context-store", file("contexts.json")],
    "--no-context-repair-policy": ["--no-context-repair-policy"], "--dangerously-allow-all-tools": ["--dangerously-allow-all-tools"], "--yolo": ["--yolo"], "--full-access": ["--full-access"],
    "--permission-profile": ["--permission-profile", "readonly"], "--org": ["--org", "acme"], "--sandbox-network": ["--sandbox-network", "full"],
    "--sandbox-egress-allowlist": ["--sandbox-network", "allowlist", "--sandbox-egress-allowlist", "registry.npmjs.org"], "--browser-approve": ["--browser-approve"],
    "--json": ["--json"], "--events": ["--json", "--events"], "--input-format": ["--input-format", "text"], "--output-schema": ["--output-schema", file("any.json")],
    "--atif-path": ["--atif-path", file("trajectory.json")], "--effort": ["--effort", "low"], "--reasoning-effort": ["--reasoning-effort", "low"],
    "--context-window": ["--context-window", "64000"], "--max-output-tokens": ["--max-output-tokens", "4096"], "--text-tool-calling": ["--text-tool-calling"], "--plain": ["--plain"],
    "--lean": ["--lean"], "--apex": ["--apex"], "--tool-surface": ["--tool-surface", "apex"], "--organs": ["--organs", "flagship"], "--tui": ["--tui"], "--no-auto-compact": ["--no-auto-compact"], "--no-tui": ["--no-tui"], "--classic": ["--classic"],
    "--fullscreen": ["--fullscreen"], "--no-sleep-inhibitor": ["--no-sleep-inhibitor"], "--society-auto": ["--society-auto"], "--no-society-auto": ["--no-society-auto"],
    "--no-society-roster-seed": ["--no-society-roster-seed"], "--demo": ["--demo"], "--onboarding": ["--onboarding"], "--getstarted": ["--getstarted"], "--no-onboarding": ["--no-onboarding"],
    "--trust-directory": ["--trust-directory", "trusted"], "--local": ["--local"], "--in-process": ["--in-process"],
    "--workspace-server": ["--workspace-server", REMOTE], "--workspace-server-url": ["--workspace-server-url", REMOTE], "--workspace-transport": ["--workspace-transport", "local"],
    "--tui-workspace-transport": ["--tui-workspace-transport", "local"], "--workspace-remote": ["--workspace-remote"], "--managed-agent-tui": ["--managed-agent-tui"],
    "--workspace-agent": ["--workspace-server", REMOTE, "--workspace-agent", "a1"], "--agent-id": ["--workspace-server", REMOTE, "--agent-id", "a1"],
    "--workspace-title": ["--workspace-server", REMOTE, "--workspace-title", "t"], "--title": ["--workspace-server", REMOTE, "--title", "t"],
    "--workspace-conversation": ["--workspace-server", REMOTE, "--workspace-conversation", "c1"], "--conversation-id": ["--workspace-server", REMOTE, "--conversation-id", "c1"],
    "--workspace-mode": ["--workspace-server", REMOTE, "--workspace-mode", "agent"], "--workspace-api-key": ["--workspace-server", REMOTE, "--workspace-api-key", "k1"],
    "--workspace-api-key-env": ["--workspace-server", REMOTE, "--workspace-api-key-env", "KEY"], "--workspace-server-api-key-env": ["--workspace-server", REMOTE, "--workspace-server-api-key-env", "KEY"],
    "--server-api-key-env": ["--workspace-server", REMOTE, "--server-api-key-env", "KEY"], "--url": ["--workspace-transport", "remote", "--url", REMOTE],
    "--server": ["--workspace-transport", "remote", "--server", REMOTE], "--server-url": ["--workspace-transport", "remote", "--server-url", REMOTE],
    "--api-key": ["--workspace-transport", "remote", "--url", REMOTE, "--api-key", "k1"],
    "--tribunal": ["--tribunal", "echo,echo"], "--fallback-model": ["--fallback-model", "echo"],
  };

  /** Flags the offline echo cannot serve: it takes no image, writes no JSON and has no price. */
  const NEEDS_A_MODEL = ["--image", "--output-schema", "--max-budget-usd"];
  const model: ModelProvider = {
    id: "fixture-answer",
    supports: ["text", "image"],
    generate: async (request) => ({
      content: isSideRequest(request) ?? '{"said":"Echo: hello"}',
      usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
    }),
  };

  it("has a start for each of them", () => {
    const shown = new Set(chatHelpText().match(/(?<![\w-])--[a-z0-9][a-z0-9-]*/gu));
    expect([...shown].filter((flag) => STARTS[flag] === undefined), "add a start for the new flag").toEqual([]);
    expect(Object.keys(STARTS).filter((flag) => !shown.has(flag))).toEqual([]);
  });

  it("--tui passes the start check, and stops at the missing terminal alone", async () => {
    expect(chatLaunchError([...STARTS["--tui"]!, "hello"])).toBeUndefined();
    expect((await launch(["--tui", "hello"])).code).toBe(1);
  });

  it.each(Object.entries(STARTS).filter(([flag]) => flag !== "--tui"))("%s", async (flag, given) => {
    const result = await launch([...(given.includes("--backend") ? [] : ["--backend", "echo"]), ...given, "hello"], {
      workspace: folder,
      sessionStore: sessions,
      trusted: true,
      ...(NEEDS_A_MODEL.includes(flag) ? { provider: model } : {}),
    });
    expect({ flag, code: result.code, text: result.text.slice(0, 600) }).toEqual({ flag, code: 0, text: expect.stringContaining("Echo: hello") });
  }, 30_000);
});

describe("the time limits of tools and MCP servers", () => {
  const snapshot = ["--json", "--lean", "snapshot the page"];

  it.each([
    ["--tool-timeout-ms", "Tool browser_snapshot timed out after 250 ms."],
    ["--tool-max-timeout-ms", "Tool browser_snapshot timed out after 250 ms. Limit: chat.toolMaxTimeoutMs."],
  ])("%s stops a tool call that takes longer, and the model is told", async (flag, said) => {
    browserStub.takesMs = 3_000;
    const result = await launch([flag, "250", ...snapshot], { provider: new BrowserSnapshotProvider(), trusted: true });
    expect(result.code, result.text).toBe(0);
    expect(snapshotResult(result.text)).toMatchObject({ ok: false });
    expect(result.text).toContain(said);
  }, 60_000);

  it("control: without a limit the same call runs to its end", async () => {
    browserStub.takesMs = 700;
    const result = await launch(snapshot, { provider: new BrowserSnapshotProvider(), trusted: true });
    expect(snapshotResult(result.text), result.text).toMatchObject({ ok: true });
  }, 60_000);

  it.each(["--mcp-timeout-ms", "--mcp-max-timeout-ms"])("%s ends a request that an MCP server does not answer", async (flag) => {
    const result = await launch(["--mcp", "config", "--full-access", flag, "4000", "--json", "--lean", "wait for the server"], {
      provider: new BrowserSnapshotProvider("held_wait"),
      trusted: true,
      userConfig: { mcpServers: [{ name: "held", command: process.execPath, args: ["-e", SILENT_MCP_SERVER] }] },
    });
    expect(result.code, result.text).toBe(0);
    expect(result.text).toContain("MCP request timed out: tools/call");
  }, 60_000);

  it("a value that is no limit ends the start with one line, in both surfaces", async () => {
    for (const flag of ["--tool-timeout-ms", "--tool-max-timeout-ms", "--mcp-timeout-ms", "--mcp-max-timeout-ms"]) {
      for (const args of [[flag, "0"], [flag, "abc"], [flag, "-5"], [`${flag}=-5`]]) {
        const value = args.at(-1)!.replace(`${flag}=`, "");
        const line = `omega chat did not start: ${flag} needs a positive number of milliseconds (got ${JSON.stringify(value)}).\n`;
        expect(chatLaunchError(separateFlagValues(args)), args.join(" ")).toEqual({ message: line, exitCode: 2 });
      }
      expect(chatLaunchError(separateFlagValues([`${flag}=250`])), flag).toBeUndefined();
    }
    const refused = await launch(["--json", "--tool-timeout-ms", "abc", "hello"]);
    expect(refused).toEqual({ code: 2, text: `${JSON.stringify({ ok: false, error: 'omega chat did not start: --tool-timeout-ms needs a positive number of milliseconds (got "abc").' })}\n` });
    const err = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      expect(await maybeRunChatTui(["--tui", "--mcp-timeout-ms", "0"], { env: freshEnv() })).toBe(2);
      expect(err.mock.calls.map(([chunk]) => String(chunk)).join("")).toBe('omega chat did not start: --mcp-timeout-ms needs a positive number of milliseconds (got "0").\n');
    } finally {
      err.mockRestore();
    }
  }, 60_000);

  it("/cd and /restart keep each flag once", () => {
    const typed = ["--tool-timeout-ms", "250", "--mcp-max-timeout-ms", "4000"];
    expect(cdRelaunchArgs(typed, "/there", "s1")).toEqual([...typed, "--workspace", "/there", "--session", "s1"]);
    expect(restartArgs(typed, { sessionId: "s1", workspace: "/here", fullAccess: false })).toEqual([...typed, "--workspace", "/here", "--session", "s1"]);
  });
});

describe("--tui-sim-tool-fixture is a harness input, accepted only with OMEGA_TUI_SIM=1", () => {
  const fixturePath = path.join(scratch, "fixture.json");
  writeFileSync(fixturePath, `${JSON.stringify({ kind: "omega-tui-sim-tool-fixture/v1", domain: "webarena", instructions: "fixture instructions" })}\n`);

  it("without the switch it is refused and is not listed as supported", async () => {
    const result = await launch(["--tui-sim-tool-fixture", fixturePath, "hello"]);
    expect(result.code, result.text).toBe(1);
    expect(result.text).toContain("omega chat did not start: unknown flag --tui-sim-tool-fixture.");
    expect(result.text).toContain("--tui-sim-tool-fixture is a TUI simulation harness input: omega chat accepts it only with OMEGA_TUI_SIM=1 set, as the harness does.");
    expect(supportedFlags(result.text)).not.toContain("--tui-sim-tool-fixture");
  }, 30_000);

  it("the full-screen route refuses it too without the switch", async () => {
    const chunks: string[] = [];
    const code = await maybeRunChatTui(["--tui", "--tui-sim-tool-fixture", fixturePath], {
      stdout: { write: (value: string) => (chunks.push(value), true) },
      env: freshEnv()
    });
    expect(code).toBe(1);
    expect(chunks.join("")).toContain("OMEGA_TUI_SIM=1");
  });

  it("control: with OMEGA_TUI_SIM=1 the launch starts and the path is not read as the prompt", async () => {
    const result = await launch(["--backend", "echo", "--tui-sim-tool-fixture", fixturePath, "hello"], { env: { OMEGA_TUI_SIM: "1" } });
    expect(result.code, result.text).toBe(0);
    expect(result.text).toContain("Echo: hello");
    expect(result.text).not.toContain(`Echo: ${fixturePath}`);
  }, 30_000);

  it("control: the full-screen terminal's reader still loads the fixture", () => {
    expect(loadTuiSimFixtureTools({ args: ["--tui-sim-tool-fixture", fixturePath], env: {}, workspaceRoot: scratch }).instructions)
      .toBe("fixture instructions");
  });
});

describe("remote-workspace flags: daemon-only flags need a daemon transport, values are checked", () => {
  const server = "http://127.0.0.1:9";
  const key = ["workspace", "fixture", "key"].join("-");

  for (const [flag, value] of [["--url", server], ["--server", server], ["--server-url", server], ["--api-key", key]] as const) {
    it(`${flag} without a daemon transport is refused, naming the transports that read it`, async () => {
      const result = await launch([flag, value, "hello"]);
      expect(result.code, result.text).toBe(1);
      expect(result.text).toContain(`${flag} is read only with --workspace-transport daemon, remote or workspace, so without one it would be ignored.`);
      expect(result.text).toContain("To attach to a workspace server, pass --workspace-server <url>");
      expect(result.text).not.toContain("Echo: hello");
    }, 30_000);
  }

  it("--api-key also says where a model key goes", async () => {
    expect((await launch(["--api-key", key, "hello"])).text).toContain("run `omega login <vendor> --api-key`");
  }, 30_000);

  it("--server with --workspace-transport local is refused", async () => {
    const result = await launch(["--workspace-transport", "local", "--server", server, "hello"]);
    expect(result.code, result.text).toBe(1);
    expect(result.text).toContain("--server is read only with --workspace-transport daemon, remote or workspace, so with --workspace-transport local it would be ignored.");
  }, 30_000);

  for (const flag of ["--workspace-transport", "--tui-workspace-transport"]) {
    it(`an unknown ${flag} value is refused, naming the accepted values`, async () => {
      const result = await launch([flag, "daemn", "hello"]);
      expect(result.code, result.text).toBe(1);
      expect(result.text).toContain(`${flag} is local, daemon, remote or workspace, not "daemn".`);
    }, 30_000);
  }

  it("the --flag=value form of the transport is checked too", async () => {
    const result = await launch(["--workspace-transport=daemn", "hello"]);
    expect(result.code, result.text).toBe(1);
    expect(result.text).toContain("--workspace-transport is local, daemon, remote or workspace, not \"daemn\".");
  }, 30_000);

  it("a transport flag with no value is refused", async () => {
    const result = await launch(["--workspace-transport", "--lean", "hello"]);
    expect(result.code, result.text).toBe(1);
    expect(result.text).toContain("--workspace-transport needs a value: local, daemon, remote or workspace.");
  }, 30_000);

  it("a --workspace-mode other than agent or society is refused", async () => {
    const result = await launch(["--workspace-mode", "rw", "hello"]);
    expect(result.code, result.text).toBe(1);
    expect(result.text).toContain("--workspace-mode is agent or society, not \"rw\".");
  }, 30_000);

  it("the full-screen route refuses an unknown mode before it mounts", async () => {
    const chunks: string[] = [];
    const code = await maybeRunChatTui(["--tui", "--workspace-mode", "rw"], {
      stdout: { write: (value: string) => (chunks.push(value), true) },
      env: freshEnv()
    });
    expect(code).toBe(1);
    expect(chunks.join("")).toContain("--workspace-mode is agent or society, not \"rw\".");
  });

  it("control: --workspace-transport local starts the local session", async () => {
    const result = await launch(["--backend", "echo", "--workspace-transport", "local", "hello"]);
    expect(result.code, result.text).toBe(0);
    expect(result.text).toContain("Echo: hello");
  }, 30_000);

  it("control: with a daemon transport the full-screen controller reads the server, its key and the mode", () => {
    expect(resolveWorkspaceTuiControllerSelection(
      ["--workspace-transport", "daemon", "--server", server, "--api-key", key, "--workspace-mode", "society"],
      {}
    )?.options).toMatchObject({ baseUrl: server, apiKey: key, mode: "society" });
  });

  it("control: the server address is --workspace-server, else --url/--server/--server-url, else a server variable, else the default (as the help says)", () => {
    const other = "http://127.0.0.1:7";
    const variable = { OMEGA_SERVER_URL: "http://127.0.0.1:6", OMEGA_WORKSPACE_TUI_SERVER_URL: "http://127.0.0.1:5" };
    const baseUrl = (args: readonly string[], env: NodeJS.ProcessEnv) => resolveWorkspaceTuiControllerSelection(args, env)?.options.baseUrl;
    expect(baseUrl(["--workspace-transport", "daemon", "--workspace-server", other, "--url", server], variable)).toBe(other);
    for (const flag of ["--url", "--server", "--server-url"]) {
      expect(baseUrl(["--workspace-transport", "daemon", flag, server], variable)).toBe(server);
    }
    expect(baseUrl(["--workspace-transport", "daemon"], variable)).toBe("http://127.0.0.1:5");
    expect(baseUrl(["--workspace-transport", "daemon"], { OMEGA_SERVER_URL: "http://127.0.0.1:6" })).toBe("http://127.0.0.1:6");
    expect(baseUrl(["--workspace-transport", "daemon"], {})).toBe("http://127.0.0.1:8787");
  });

  it("the full-screen controller reads the --flag=value form the launch check accepts", () => {
    expect(resolveWorkspaceTuiControllerSelection(["--workspace-transport=remote", `--url=${server}`, "--workspace-mode=agent"], {})?.options)
      .toMatchObject({ baseUrl: server, mode: "agent" });
  });

  it("the controller fails closed on the same values when a caller skips the launch check", () => {
    expect(() => resolveWorkspaceTuiControllerSelection(["--workspace-transport", "daemn"], {})).toThrow("not \"daemn\"");
    expect(() => resolveWorkspaceTuiControllerSelection(["--workspace-server", server, "--workspace-mode", "rw"], {})).toThrow("not \"rw\"");
    expect(() => resolveWorkspaceTuiControllerSelection(["--workspace-remote", "--api-key", key], {})).toThrow("--api-key is read only");
  });
});
