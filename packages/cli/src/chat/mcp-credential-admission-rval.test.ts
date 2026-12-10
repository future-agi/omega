import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentSpec } from "@omega/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ChatMcpServerConfig } from "./config.js";

// Only generated credentials and temporary stores. Transport IO is stubbed, not
// config, resolution, the registry, or any persistence boundary.
const originalEnv = process.env;
let root: string;
let core: typeof import("@omega/core");
let config: typeof import("./config.js");
let bridge: typeof import("./mcp-bridge.js");
let sessions: typeof import("./session-store-v2.js");
let controls: typeof import("./session-controls.js");
let secrets: typeof import("./mcp-secrets.js");
const agent: AgentSpec = { id: "delta-agent", name: "Fixture", instructions: "fixture", model: "fixture" };
const synthetic = (): string => `fixture_${randomBytes(18).toString("hex")}`;
const sinks = ["session-record", "turn-memory", "brain-insight", "brain-round-trip"] as const;
type Sink = (typeof sinks)[number];

beforeEach(async () => {
  vi.resetModules(); // each overflow control gets its own process-lifetime registry
  root = await mkdtemp(path.join(tmpdir(), "omega-nt03-delta-"));
  process.env = { HOME: root, OMEGA_HOME: path.join(root, "home"), OMEGA_PROFILE: "default", OMEGA_FI_TRACING: "off" };
  core = await import("@omega/core");
  config = await import("./config.js");
  bridge = await import("./mcp-bridge.js");
  sessions = await import("./session-store-v2.js");
  controls = await import("./session-controls.js");
  secrets = await import("./mcp-secrets.js");
  vi.spyOn(core.McpStdioClient.prototype, "listTools").mockResolvedValue([]);
  vi.spyOn(core.McpHttpClient.prototype, "listTools").mockResolvedValue([]);
}, 60_000); // Cold cloud transforms are setup, not the credential-admission assertion.
afterEach(async () => {
  vi.restoreAllMocks();
  process.env = originalEnv;
  await rm(root, { recursive: true, force: true });
});

async function configFile(servers: readonly ChatMcpServerConfig[], project = false): Promise<void> {
  const file = project ? path.join(root, ".omega", "chat.config.json") : config.userChatConfigPath(process.env);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({ chat: { mcpServers: servers } }), { mode: 0o600 });
}
async function openSession() {
  const file = path.join(root, "sessions.json");
  const store = new sessions.ChatSessionStoreV2(file, { notify: () => undefined });
  const record = await store.create({ agent, input: { input: "ordinary prompt", sessionId: "delta-session", workspaceId: "delta-project" }, metadata: { chatSessionId: "delta-session", projectId: "delta-project" } });
  const recordFile = path.join(sessions.chatSessionStoreV2Root(file), "records", sessions.chatSessionRecordFileName(record.id));
  return { file, store, record, recordFile };
}
type Session = Awaited<ReturnType<typeof openSession>>;
async function persist(sink: Sink, session: Session, text: string, expected: string, absent: readonly string[]): Promise<void> {
  let files: string[];
  if (sink === "session-record") {
    await controls.persistTranscript(session.store, session.record.id, [{ role: "user", content: text }]);
    files = [session.recordFile];
  } else if (sink === "turn-memory") {
    const { checkpointCompletedTurn } = await import("./turn-checkpoint.js");
    const memoryFile = path.join(root, "memory.json");
    const result = await checkpointCompletedTurn({ history: [], sessionStore: session.store, sessionRecordId: session.record.id,
      memory: new core.FileMemoryStore(memoryFile, { graph: true, embedder: null, selector: null, encryption: false }), agentId: agent.id,
      projectId: "delta-project", sessionId: "delta-session", runId: "delta-run", transcriptUserContent: "ordinary prompt",
      userInputForMemory: text, assistantContent: "Acknowledged." });
    expect(result.memoryRecorded).toBe(true);
    files = [memoryFile];
  } else {
    const { createFileBrain } = await import("../society/brain-store.js");
    const dir = path.join(root, "brain");
    const brain = createFileBrain(dir, true);
    const verified = sink === "brain-round-trip";
    expect(await brain.contribute({ goal: "orchard planning", insight: text, artifact: text, decomposition: [text], executionVerified: verified,
      provenance: { source: verified ? "elastic-society-chat" : "society-chat", sessionId: "delta-session" } })).toEqual({ written: true });
    files = verified ? [path.join(dir, "verified-tree.json"), path.join(dir, "decompositions-tree.json")] : [path.join(dir, "insights-brain.json")];
  }
  for (const file of files) {
    const bytes = await readFile(file, "utf8");
    for (const value of absent) expect(bytes.includes(value), "held credential absent from final bytes").toBe(false);
    expect(() => JSON.parse(bytes)).not.toThrow();
    expect(bytes.includes(JSON.stringify(expected)), "ordinary content survives").toBe(true);
  }
}

for (const sink of sinks) {
  it.each([true, false])(`${sink}: config registers before any client construction, enabled=%s`, async (enabled) => {
    const session = await openSession(); // cache deliberately predates registration
    const value = synthetic();
    await configFile([{ name: "fixture", command: "never-spawned", enabled, env: { FI_API_KEY: value } }]);
    const loaded = config.loadChatConfig(root, process.env);
    expect(loaded.mcpServers?.[0]?.enabled).toBe(enabled);
    expect(core.McpStdioClient.prototype.listTools).not.toHaveBeenCalled();
    await persist(sink, session, `orchard ${value} survives`, "orchard [redacted] survives", [value]);
  });
  it(`${sink}: padded MCP value masks raw and consumer-trimmed spellings`, async () => {
    const session = await openSession();
    const value = synthetic();
    const raw = `  ${value}  `;
    await bridge.loadChatMcpTools([{ name: "fixture", command: "never-spawned", env: { FI_SECRET_KEY: raw } }], { env: process.env });
    await persist(sink, session, `orchard <${raw}> and <${value}> survive`, "orchard <[redacted]> and <[redacted]> survive", [raw, value]);
  });
  it(`${sink}: failed connection does not discard held credentials`, async () => {
    const session = await openSession();
    const value = synthetic();
    vi.mocked(core.McpStdioClient.prototype.listTools).mockRejectedValueOnce(new Error("fixture unavailable"));
    await configFile([{ name: "fixture", command: "never-spawned", env: { FI_API_KEY: value } }]);
    const loaded = config.loadChatConfig(root, process.env);
    const result = await bridge.loadChatMcpTools(loaded.mcpServers ?? [], { env: process.env });
    expect(result.diagnostics[0]?.status).toBe("unavailable");
    await persist(sink, session, `orchard ${value} survives`, "orchard [redacted] survives", [value]);
  });
}

it("disabled direct bridge values register without constructing or resolving a client", async () => {
  const session = await openSession();
  const value = synthetic();
  const factory = vi.fn();
  const result = await bridge.loadChatMcpTools([{ name: "fixture", command: "never-spawned", enabled: false, env: { FI_API_KEY: value } }], { env: process.env, mcpClientFactory: factory });
  expect(factory).not.toHaveBeenCalled();
  expect(result.diagnostics).toEqual([]);
  await persist("session-record", session, `orchard ${value}`, "orchard [redacted]", [value]);
});

it("project-config rejection does not admit credentials or invalid values", async () => {
  const session = await openSession();
  const userValue = synthetic();
  const projectValue = synthetic();
  await configFile([{ name: "user", command: "never-spawned", env: { FI_API_KEY: userValue } }]);
  await configFile([{ name: "project", command: "never-spawned", env: { FI_SECRET_KEY: projectValue, OTHER_TOKEN: 42 as unknown as string } }], true);
  const loaded = config.loadChatConfigWithDiagnostics(root, process.env, { migrate: false });
  expect(loaded.config.mcpServers?.map((server) => server.name)).toEqual(["user"]);
  expect(loaded.diagnostics.some((entry) => entry.code === "safety-floor")).toBe(true);
  await persist("session-record", session, `orchard ${userValue} ${projectValue}`, `orchard [redacted] ${projectValue}`, [userValue]);
});

it.each(["stdio", "http"] as const)("%s: already-resolved injected shell value registers without process.env", async (transport) => {
  const session = await openSession();
  const value = synthetic();
  const server = transport === "stdio" ? { name: "fixture", command: "never-spawned", env: { FI_API_KEY: "" } } : { name: "fixture", url: "http://127.0.0.1:1/mcp", authTokenEnv: "FI_API_KEY" };
  await bridge.loadChatMcpTools([server], { env: { ...process.env, FI_API_KEY: value } });
  await persist("session-record", session, `orchard ${value}`, "orchard [redacted]", [value]);
});

it("resolution failure after one returned secret still masks that held value", async () => {
  const session = await openSession();
  const value = synthetic();
  expect(() => bridge.resolvePlaceholderEnv({ SERVICE_REFERENCE: "", OTHER_REFERENCE: "" }, {}, (name) => {
    if (name === "SERVICE_REFERENCE") return value;
    throw new Error("fixture resolution failure");
  })).toThrow("fixture resolution failure");
  await persist("session-record", session, `orchard ${value}`, "orchard [redacted]", [value]);
});

it("reconnect refreshes an already-open session and retains a removed shell credential", async () => {
  const old = synthetic();
  process.env.FI_API_KEY = old;
  const session = await openSession();
  delete process.env.FI_API_KEY;
  const next = synthetic();
  const last = synthetic();
  for (const value of [next, last]) {
    await bridge.loadChatMcpTools([{ name: "fixture", command: "never-spawned", env: { FI_SECRET_KEY: value } }], { env: process.env });
  }
  await persist("session-record", session, `orchard ${old} ${next} ${last}`, "orchard [redacted] [redacted] [redacted]", [old, next, last]);
});

// Rejection must escape loadChatMcpTools' best-effort transport catch. A caller's
// successful-start continuation must never persist an unregistered credential.
for (const source of ["config", "inline", "stored-stdio", "stored-http", "shell-http"] as const) {
  it(`${source}: a non-string held value aborts startup before persistence`, async () => {
    const session = await openSession();
    const before = await readFile(session.recordFile, "utf8");
    const marker = synthetic();
    const invalid = { content: marker } as unknown as string;
    let servers: readonly ChatMcpServerConfig[] = [{ name: "fixture", command: "never-spawned", env: { FI_API_KEY: invalid } }];
    if (source === "config") await configFile(servers);
    if (source.startsWith("stored-")) {
      // Stub only the already-existing lookup's return to exercise a corrupted
      // or ill-typed holder. No additional store reader is introduced.
      vi.spyOn(secrets, "getMcpSecret").mockReturnValue(invalid);
      servers = source === "stored-http" ? [{ name: "fixture", url: "http://127.0.0.1:1/mcp", authTokenEnv: "SERVICE_REFERENCE" }]
        : [{ name: "fixture", command: "never-spawned", env: { SERVICE_REFERENCE: "" } }];
    }
    if (source === "shell-http") servers = [{ name: "fixture", url: "http://127.0.0.1:1/mcp", authTokenEnv: "FI_API_KEY" }];
    const startThenPersist = async (): Promise<void> => {
      const loaded = source === "config" ? config.loadChatConfig(root, process.env).mcpServers ?? [] : servers;
      await bridge.loadChatMcpTools(loaded, { env: source === "shell-http" ? { ...process.env, FI_API_KEY: invalid } : process.env });
      await controls.persistTranscript(session.store, session.record.id, [{ role: "user", content: marker }]);
    };
    let failure: unknown;
    try { await startThenPersist(); } catch (error) { failure = error; }
    expect(failure instanceof TypeError, "invalid held credential must fail MCP startup").toBe(true);
    expect(await readFile(session.recordFile, "utf8")).toBe(before);
    expect(core.McpStdioClient.prototype.listTools).not.toHaveBeenCalled();
    expect(core.McpHttpClient.prototype.listTools).not.toHaveBeenCalled();
  });
}

it.each(["config", "inline", "stored-stdio", "stored-http"] as const)("%s: more than 4096 values abort startup without unmasked persistence", async (source) => {
  const session = await openSession();
  const before = await readFile(session.recordFile, "utf8");
  const prefix = synthetic();
  const values = Array.from({ length: 4097 }, (_, i) => `${prefix}_${i}`);
  const heldEnv = Object.fromEntries(values.map((value, i) => [`CREDENTIAL_TOKEN_${i}`, value]));
  const fill: ChatMcpServerConfig = { name: "fill", command: "never-spawned", env: heldEnv };
  if (source === "config") await configFile([fill]);
  if (source.startsWith("stored-")) {
    // Fill exactly the bound via the REAL resolver, then overflow via a stored
    // value under a non-sensitive reference name (no named new registry export).
    const first = Object.fromEntries(values.slice(0, 4096).map((value, i) => [`CREDENTIAL_TOKEN_${i}`, value]));
    bridge.createChatMcpClient({ ...fill, env: first }, process.env);
    secrets.setMcpSecret("SERVICE_REFERENCE", values[4096]!, process.env);
  }
  const servers = source === "stored-http" ? [{ name: "fixture", url: "http://127.0.0.1:1/mcp", authTokenEnv: "SERVICE_REFERENCE" }]
    : source === "stored-stdio" ? [{ name: "fixture", command: "never-spawned", env: { SERVICE_REFERENCE: "" } }] : [fill];
  const startThenPersist = async (): Promise<void> => {
    const loaded = source === "config" ? config.loadChatConfig(root, process.env).mcpServers ?? [] : servers;
    await bridge.loadChatMcpTools(loaded, { env: process.env });
    await controls.persistTranscript(session.store, session.record.id, [{ role: "user", content: values[4096]! }]);
  };
  let failure: unknown;
  try { await startThenPersist(); } catch (error) { failure = error; }
  expect(failure instanceof Error, "registry overflow must fail MCP startup").toBe(true);
  expect(failure instanceof Error ? failure.message : "").toContain("refused rather than persist");
  expect(await readFile(session.recordFile, "utf8")).toBe(before);
  expect(core.McpStdioClient.prototype.listTools).not.toHaveBeenCalled();
  expect(core.McpHttpClient.prototype.listTools).not.toHaveBeenCalled();
});
