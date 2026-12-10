import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentSpec, McpClient, ModelProvider, ModelStreamEvent } from "@omega/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ChatMcpServerConfig } from "./config.js";
import type { ChatTuiController, TuiEventHandlers } from "./tui/types.js";

// Runtime-generated fixtures only. Stub transport IO, never admission, callers or persistence.
const originalEnv = process.env;
const originalExitCode = process.exitCode;
let root: string;
let core: typeof import("@omega/core");
let config: typeof import("./config.js");
let bridge: typeof import("./mcp-bridge.js");
let sessions: typeof import("./session-store-v2.js");
let controls: typeof import("./session-controls.js");
let secrets: typeof import("./mcp-secrets.js");
let controller: ChatTuiController | undefined;
const agent: AgentSpec = { id: "delta-agent", name: "Fixture", instructions: "fixture", model: "fixture" };
const synthetic = (): string => ["fixture", randomBytes(18).toString("hex")].join("_");
const sinks = ["session-record", "turn-memory", "brain-insight", "brain-round-trip"] as const;
type Sink = (typeof sinks)[number];

beforeEach(async () => {
  vi.resetModules();
  root = await mkdtemp(path.join(tmpdir(), "omega-nt03-public-"));
  process.env = { HOME: root, OMEGA_HOME: path.join(root, "home"), OMEGA_PROFILE: "default", OMEGA_FI_TRACING: "off" };
  core = await import("@omega/core");
  config = await import("./config.js");
  bridge = await import("./mcp-bridge.js");
  sessions = await import("./session-store-v2.js");
  controls = await import("./session-controls.js");
  secrets = await import("./mcp-secrets.js");
  vi.spyOn(core.McpStdioClient.prototype, "listTools").mockResolvedValue([]);
  vi.spyOn(core.McpHttpClient.prototype, "listTools").mockResolvedValue([]);
}, 60_000);
afterEach(async () => {
  try {
    if (controller?.shutdown !== undefined) await controller.shutdown();
    else controller?.stop();
  } finally {
    controller = undefined;
    vi.restoreAllMocks();
    process.env = originalEnv;
    process.exitCode = originalExitCode;
    await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  }
});

async function configFile(servers: readonly ChatMcpServerConfig[]): Promise<string> {
  const file = config.userChatConfigPath(process.env);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({ mcpServers: servers }), { mode: 0o600 });
  return file;
}

// Namespace access deliberately compiles on RED, before these public exports exist.
function admissionApi() {
  return core as typeof core & {
    markMcpCredentialAdmissionError?: (error: unknown) => void;
    isMcpCredentialAdmissionError?: (error: unknown) => boolean;
  };
}
function fillRegistry(): void {
  const prefix = synthetic();
  const held = Object.fromEntries(Array.from({ length: 4096 }, (_, i) => [`FIXTURE_TOKEN_${i}`, `${prefix}_${i}`]));
  bridge.createChatMcpClient({ name: "fill", command: "never-spawned", env: held }, process.env);
}
function realRefusal(): unknown {
  try { bridge.createChatMcpClient({ name: "invalid", command: "never-spawned", env: { FI_API_KEY: 42 as unknown as string } }, process.env); }
  catch (error) { return error; }
  return undefined;
}
async function runMain(): Promise<void> {
  const file = path.join(root, "agent.json");
  await writeFile(file, JSON.stringify({ id: "fixture", name: "Fixture", instructions: "Answer.", model: "echo" }));
  const { main } = await import("../cli-main.js");
  await main(["run", "--spec", file, "--input", "ordinary prompt", "--mcp", "config", "--no-route-policy", "--no-learned-skills"]);
}

class ReplyProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  async generate() { return { content: "ordinary answer" }; }
  async *stream(): AsyncIterable<ModelStreamEvent> {
    yield { kind: "model.stream.completed", response: { content: "ordinary answer" } };
  }
}
async function startController(): Promise<ChatTuiController> {
  const workspaceRoot = path.join(root, "workspace");
  await mkdir(workspaceRoot, { recursive: true });
  execFileSync("git", ["-C", workspaceRoot, "init", "--quiet"], { stdio: "ignore" });
  const { createLiveTuiController } = await import("./tui/live-controller.js");
  controller = createLiveTuiController({
    io: { provider: new ReplyProvider(), memory: new core.InMemoryMemoryStore(), workspace: workspaceRoot, env: process.env },
    args: ["--model", "fixture", "--no-society-auto"], workspaceRoot
  });
  let ready = false;
  const handlers: TuiEventHandlers = {
    onMessage: () => {}, onStreamDelta: () => {}, onStreamEnd: () => {}, onTool: () => {},
    onThinking: () => {}, onStatus: (status) => { if (status.sessionReady === true) ready = true; },
    onApproval: () => {}, onModelOptions: () => {}, onExit: () => {}
  };
  await controller.start(handlers);
  expect(ready, "real controller reached session readiness").toBe(true);
  return controller;
}

async function openSession() {
  const file = path.join(root, "sessions.json");
  const store = new sessions.ChatSessionStoreV2(file, { notify: () => undefined });
  const record = await store.create({ agent, input: { input: "ordinary prompt", sessionId: "delta-session", workspaceId: "delta-project" }, metadata: { chatSessionId: "delta-session", projectId: "delta-project" } });
  const recordFile = path.join(sessions.chatSessionStoreV2Root(file), "records", sessions.chatSessionRecordFileName(record.id));
  const memoryFile = path.join(root, "memory.json");
  const memory = new core.FileMemoryStore(memoryFile, { graph: true, embedder: null, selector: null, encryption: false });
  const brainDir = path.join(root, "brain");
  const { createFileBrain } = await import("../society/brain-store.js");
  const brain = createFileBrain(brainDir, true);
  return { file, store, record, recordFile, memoryFile, memory, brainDir, brain, writes: 0 };
}
type Session = Awaited<ReturnType<typeof openSession>>;
async function persist(sink: Sink, session: Session, text: string, expected: string, absent: readonly string[]): Promise<void> {
  let files: string[];
  if (sink === "session-record") {
    await controls.persistTranscript(session.store, session.record.id, [{ role: "user", content: text }]);
    files = [session.recordFile];
  } else if (sink === "turn-memory") {
    const { checkpointCompletedTurn } = await import("./turn-checkpoint.js");
    const memoryFile = session.memoryFile;
    const result = await checkpointCompletedTurn({ history: [], sessionStore: session.store, sessionRecordId: session.record.id,
      memory: session.memory, agentId: agent.id,
      projectId: "delta-project", sessionId: "delta-session", runId: `delta-run-${session.writes++}`, transcriptUserContent: "ordinary prompt",
      userInputForMemory: text, assistantContent: "Acknowledged." });
    expect(result.memoryRecorded === true, "memory write completes").toBe(true);
    files = [memoryFile];
  } else {
    const dir = session.brainDir;
    const brain = session.brain;
    const verified = sink === "brain-round-trip";
    const contribution = await brain.contribute({ goal: "orchard planning", insight: text, artifact: text, decomposition: [text], executionVerified: verified,
      provenance: { source: verified ? "elastic-society-chat" : "society-chat", sessionId: "delta-session" } });
    expect(contribution.written === true, "brain write completes").toBe(true);
    files = verified ? [path.join(dir, "verified-tree.json"), path.join(dir, "decompositions-tree.json")] : [path.join(dir, "insights-brain.json")];
  }
  for (const file of files) {
    const bytes = await readFile(file, "utf8");
    for (const value of absent) expect(bytes.includes(value), "held credential absent from final bytes").toBe(false);
    expect(typeof JSON.parse(bytes) === "object", "valid persisted JSON").toBe(true);
    expect(bytes.includes(JSON.stringify(expected)), "ordinary content survives").toBe(true);
  }
}


it("NT03-R8-01", async () => {
  await configFile([
    { name: "first", command: "never-spawned" }, { name: "second", command: "never-spawned" },
    { name: "last", command: "never-spawned", env: { SERVICE_REFERENCE: "" } }
  ]);
  const needle = synthetic();
  secrets.setMcpSecret("SERVICE_REFERENCE", needle, process.env);
  fillRegistry();
  const opened: McpClient[] = [];
  vi.mocked(core.McpStdioClient.prototype.listTools).mockImplementation(async function (this: McpClient) { opened.push(this); return []; });
  const closed: McpClient[] = [];
  vi.spyOn(core.McpStdioClient.prototype, "close").mockImplementation(async function (this: McpClient) { closed.push(this); if (closed.length === 1) throw new Error("fixture cleanup failure"); });
  const dispatch = vi.spyOn(core.EchoModelProvider.prototype, "generate");
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  let failure: unknown;
  try { await runMain(); } catch (error) { failure = error; }
  expect(failure !== undefined, "run refuses admission").toBe(true);
  expect(admissionApi().isMcpCredentialAdmissionError?.(failure) === true, "CLI refusal shares core identity").toBe(true);
  expect(dispatch.mock.calls.length === 0, "no provider dispatch after refusal").toBe(true);
  expect(opened.length === 2 && opened.every((client) => closed.includes(client)), "all opened clients close despite cleanup failure").toBe(true);
}, 90_000);

it("NT03-R8-02", async () => {
  const marked = realRefusal() as Error & { code?: unknown };
  expect(marked instanceof Error, "real admission produces an error").toBe(true);
  const lookalike = Object.assign(new Error(marked.message), { name: marked.name, code: marked.code });
  expect(admissionApi().isMcpCredentialAdmissionError?.(lookalike) !== true, "lookalike has no nominal membership").toBe(true);
  await configFile([{ name: "ordinary", command: "never-spawned" }]);
  vi.mocked(core.McpStdioClient.prototype.listTools).mockRejectedValue(lookalike);
  const { connectRunMcpServers } = await import("../run-mcp.js");
  const lines: string[] = [];
  const connection = await connectRunMcpServers(["--mcp", "config"], { env: process.env, stderr: (line) => lines.push(line) });
  expect(connection?.servers[0]?.status === "failed", "ordinary lookalike remains failed status").toBe(true);
  expect(lines.join("") === `mcp: ordinary failed: ${marked.message}\n`, "ordinary status bytes unchanged").toBe(true);
  await connection?.close();
  const dispatch = vi.spyOn(core.EchoModelProvider.prototype, "generate");
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  await runMain();
  expect(dispatch.mock.calls.length > 0, "ordinary failure still dispatches the run").toBe(true);
}, 90_000);

it("NT03-R8-03", async () => {
  await configFile([{ name: "ordinary", command: "never-spawned" }]);
  vi.mocked(core.McpStdioClient.prototype.listTools).mockRejectedValue(new Error("fixture transport unavailable"));
  const { connectRunMcpServers } = await import("../run-mcp.js");
  const lines: string[] = [];
  const connection = await connectRunMcpServers(["--mcp", "config"], { env: process.env, stderr: (line) => lines.push(line) });
  expect(lines.join("") === "mcp: ordinary failed: fixture transport unavailable\n", "ordinary transport output is byte-identical").toBe(true);
  expect(JSON.stringify(connection?.servers) === JSON.stringify([{ name: "ordinary", status: "failed", toolNames: [], error: "fixture transport unavailable" }]), "ordinary transport status is byte-identical").toBe(true);
  await connection?.close();
});

it("NT03-R8-04", () => {
  const api = admissionApi();
  expect(typeof api.markMcpCredentialAdmissionError === "function" && typeof api.isMcpCredentialAdmissionError === "function", "both APIs are public").toBe(true);
  for (const value of [undefined, null, false, 42, "ordinary", Symbol("fixture")]) {
    api.markMcpCredentialAdmissionError?.(value);
    expect(api.isMcpCredentialAdmissionError?.(value) === false, "primitive marking is a no-op").toBe(true);
  }
  const opaque = new Proxy({}, { get() { throw new Error("must not read fields"); } });
  api.markMcpCredentialAdmissionError?.(opaque);
  expect(api.isMcpCredentialAdmissionError?.(opaque) === true, "membership never reads fields").toBe(true);
});

it("NT03-R8-05", async () => {
  const session = await openSession();
  const file = await configFile([]);
  const live = await startController();
  const beforeConfig = await readFile(file, "utf8");
  const beforeSession = await readFile(session.recordFile, "utf8");
  const needle = synthetic();
  fillRegistry();
  let failure: unknown;
  try {
    await live.probeAddMcpServer!({ name: "refused", command: "never-spawned", env: { FI_API_KEY: needle } });
    await controls.persistTranscript(session.store, session.record.id, [{ role: "user", content: needle }]);
  } catch (error) { failure = error; }
  expect(failure !== undefined, "probe-first add propagates admission refusal").toBe(true);
  expect(await readFile(file, "utf8") === beforeConfig, "refused probe writes no config entry").toBe(true);
  expect(await readFile(session.recordFile, "utf8") === beforeSession, "refused continuation writes no transcript").toBe(true);
}, 90_000);

it("NT03-R8-06", async () => {
  const needle = synthetic();
  secrets.setMcpSecret("SERVICE_REFERENCE", needle, process.env);
  fillRegistry();
  const opened: McpClient[] = [];
  const closed: McpClient[] = [];
  vi.mocked(core.McpStdioClient.prototype.listTools).mockImplementation(async function (this: McpClient) { opened.push(this); return []; });
  vi.spyOn(core.McpStdioClient.prototype, "close").mockImplementation(async function (this: McpClient) { closed.push(this); if (closed.length === 1) throw new Error("fixture cleanup failure"); });
  let failure: unknown;
  try { await bridge.loadChatMcpTools([
    { name: "first", command: "never-spawned" }, { name: "second", command: "never-spawned" },
    { name: "last", command: "never-spawned", env: { SERVICE_REFERENCE: "" } }
  ], { env: process.env }); } catch (error) { failure = error; }
  expect(failure !== undefined, "chat startup refuses admission").toBe(true);
  expect(opened.length === 2 && opened.every((client) => closed.includes(client)), "chat closes every prior client").toBe(true);
});

for (const [sinkIndex, sink] of sinks.entries()) {
  for (const [modeIndex, mode] of ["disabled-target", "disabled-sweep", "loaded-sweep", "filtered-sibling"].entries()) {
    it(`NT03-R8-07-${sinkIndex}-${modeIndex}`, async () => {
      const old = synthetic();
      const loaded = mode === "loaded-sweep";
      const initial = mode === "disabled-target" ? [] : [{ name: "fixture", command: "never-spawned", enabled: loaded, env: { FI_API_KEY: old } }];
      await configFile(initial);
      const live = await startController();
      const session = await openSession();
      await persist(sink, session, "ordinary warmed content", "ordinary warmed content", []); // warm each real store before disk changes
      const first = synthetic();
      const second = synthetic();
      const beforeCalls = vi.mocked(core.McpStdioClient.prototype.listTools).mock.calls.length;
      for (const value of [first, second]) {
        await configFile([{ name: "fixture", command: "never-spawned", enabled: loaded, env: { FI_API_KEY: `  ${value}  `, SERVICE_REFERENCE: "" } }]);
        const result = await live.reconnectMcp!(mode === "disabled-target" ? "fixture" : mode === "filtered-sibling" ? "missing" : undefined);
        expect(result.note.includes("still starting") === false, "real reconnect callback executes").toBe(true);
        expect(result.ok === (mode === "disabled-sweep" || loaded), "disabled and filtered semantics preserved").toBe(true);
      }
      expect(vi.mocked(core.McpStdioClient.prototype.listTools).mock.calls.length === beforeCalls, "filtered servers never reconnect or resolve placeholders").toBe(true);
      await persist(sink, session, `orchard ${first} ${second} survives`, "orchard [redacted] [redacted] survives", [first, second]);
    }, 90_000);
  }
}
