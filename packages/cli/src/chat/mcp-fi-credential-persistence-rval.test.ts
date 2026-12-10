import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileMemoryStore, McpHttpClient, McpStdioClient, resolveFutureAgiTracingConfig, type AgentSpec } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadChatConfig } from "./config.js";
import { addMcpServer, type McpServerEntry } from "../mcp-command.js";
import { loadChatMcpTools, resetMcpLiveGateForTests } from "./mcp-bridge.js";
import { setMcpSecret } from "./mcp-secrets.js";
import { ChatSessionStoreV2, chatSessionRecordFileName, chatSessionStoreV2Root } from "./session-store-v2.js";
import { loadSessionTranscript, persistTranscript } from "./session-controls.js";
import { checkpointCompletedTurn } from "./turn-checkpoint.js";
import { createFileBrain } from "../society/brain-store.js";

const sinks = ["session-record", "turn-memory", "brain-insight", "brain-round-trip"] as const;
type Sink = (typeof sinks)[number];
const fiNames = ["FI_API_KEY", "FI_SECRET_KEY"] as const;
const sources = ["inline-env", "stored-stdio", "stored-http", "trimmed-process-env"] as const;
type Source = (typeof sources)[number];
const agent: AgentSpec = { id: "nt03-mcp-agent", name: "Fixture", instructions: "fixture", model: "fixture" };
const memoryOptions = { graph: true, embedder: null, selector: null, encryption: false } as const;
const sessionId = "nt03-mcp-session";
const projectId = "nt03-mcp-project";
const goal = "orchard planning";
const originalEnv = process.env;
let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "omega-nt03-mcp-rval-"));
  // No inherited credential values, external stores or model clients. Preserve
  // only the env reference; never enumerate or print the runner's environment.
  process.env = { HOME: root, OMEGA_HOME: path.join(root, "home"), OMEGA_PROFILE: "default", OMEGA_FI_TRACING: "off" };
  resetMcpLiveGateForTests();
  // Only transport IO is stubbed. The bridge, config parser, constructors,
  // placeholder resolution, secret-store reads and every persistence sink are real.
  vi.spyOn(McpStdioClient.prototype, "listTools").mockResolvedValue([]);
  vi.spyOn(McpHttpClient.prototype, "listTools").mockResolvedValue([]);
});

afterEach(async () => {
  vi.restoreAllMocks();
  resetMcpLiveGateForTests();
  process.env = originalEnv;
  await rm(root, { recursive: true, force: true });
});

// Bijectively map all 16 hex nibbles to g-v: keep the random bits, but no
// decimal run can match the FileMemoryStore write gate's Luhn/card detector.
// No provider prefix, URL, PEM armor or digit-bearing assigned secret is formed.
const syntheticLetters = (bytes: number): string => randomBytes(bytes).toString("hex")
  .replace(/[0-9a-f]/g, (nibble) => String.fromCharCode(103 + Number.parseInt(nibble, 16)));
const syntheticValues = new Set<string>();
function synthetic(): string {
  let value: string;
  do {
    value = `fixture_${syntheticLetters(18)}`;
  } while (syntheticValues.has(value));
  syntheticValues.add(value); // Held values outlive a test; each call returns a distinct value.
  return value;
}
const message = (value: string): string => `orchard planning note ${value} remains useful`;

async function openSession() {
  const file = path.join(root, ".omega", "chat-sessions.json");
  const store = new ChatSessionStoreV2(file, { notify: () => undefined });
  const record = await store.create({
    agent, input: { input: "ordinary prompt", sessionId, workspaceId: projectId },
    metadata: { chatSessionId: sessionId, projectId }
  });
  return { file, store, record };
}
type Session = Awaited<ReturnType<typeof openSession>>;

async function bridge(server: McpServerEntry): Promise<void> {
  // Real on-disk mcpServers entry, not an invented environment collector input.
  addMcpServer(server, "user", { cwd: root, env: process.env });
  const config = loadChatConfig(root, process.env);
  expect(config.mcpServers?.length).toBe(1);
  const result = await loadChatMcpTools(config.mcpServers ?? [], { env: process.env });
  expect(result.diagnostics.map((entry) => entry.status)).toEqual(["imported"]);
}

async function hold(source: Source, name: string, value: string): Promise<void> {
  if (source === "trimmed-process-env") {
    // The FI reader trims these names (futureagi-tracing.ts:68-69). No
    // unpadded process value, MCP value or store entry can mask the omission.
    process.env[name] = `  ${value}\n`;
    process.env[name === "FI_API_KEY" ? "FI_SECRET_KEY" : "FI_API_KEY"] = synthetic();
    const fi = resolveFutureAgiTracingConfig({ ...process.env, OMEGA_FI_TRACING: "on" });
    expect((name === "FI_API_KEY" ? fi?.apiKey : fi?.secretKey) === value).toBe(true);
    return;
  }
  if (source === "inline-env") {
    await bridge({ name: "fi-fixture", command: "never-spawned", env: { [name]: value } });
    return;
  }
  setMcpSecret(name, value, process.env); // actual temp mcp-secrets.json, not a mock
  if (source === "stored-http") {
    await bridge({ name: "fi-fixture", url: "http://127.0.0.1:1/mcp", authTokenEnv: name });
  } else {
    await bridge({ name: "fi-fixture", command: "never-spawned", env: { [name]: "" } });
  }
}

// Read FINAL disk bytes first. Absence is checked before resume/recall, so the
// known-bad base fails on the actual persistence assertion, not an import seam.
function checkBytes(bytes: readonly string[], expected: string, absent?: string): void {
  expect(bytes.length).toBeGreaterThan(0);
  for (const text of bytes) {
    if (absent !== undefined) expect(text.includes(absent), "held credential must not reach final bytes").toBe(false);
    expect(() => JSON.parse(text)).not.toThrow();
    expect(text.includes(JSON.stringify(expected)), "ordinary text and record structure survive").toBe(true);
  }
}

async function persist(sink: Sink, session: Session, text: string, expected: string, absent?: string): Promise<void> {
  const { file, store, record } = session;
  if (sink === "session-record") {
    await persistTranscript(store, record.id, [{ role: "user", content: text }, { role: "assistant", content: "Acknowledged." }]);
    const bytes = await readFile(path.join(chatSessionStoreV2Root(file), "records", chatSessionRecordFileName(record.id)), "utf8");
    checkBytes([bytes], expected, absent);
    const resumed = await loadSessionTranscript(new ChatSessionStoreV2(file, { notify: () => undefined }), sessionId, projectId);
    expect(resumed).toMatchObject({ ok: true, recordId: record.id, history: [{ role: "user", content: expected }, { role: "assistant", content: "Acknowledged." }] });
    return;
  }
  if (sink === "turn-memory") {
    const memoryFile = path.join(root, "chat-memory.json");
    const result = await checkpointCompletedTurn({
      history: [], sessionStore: store, sessionRecordId: record.id,
      memory: new FileMemoryStore(memoryFile, memoryOptions), agentId: agent.id,
      projectId, sessionId, runId: "nt03-mcp-run", transcriptUserContent: "ordinary prompt",
      userInputForMemory: text, assistantContent: "Acknowledged."
    });
    expect(result.memoryRecorded).toBe(true);
    checkBytes([await readFile(memoryFile, "utf8")], expected, absent);
    const reopened = new FileMemoryStore(memoryFile, memoryOptions);
    expect((await reopened.list("workspace")).map((note) => note.content)).toEqual([expected]);
    expect((await reopened.search({ text: goal, scopes: ["workspace"], workspaceId: projectId, agentId: agent.id, limit: 5 })).map((hit) => hit.record.content)).toContain(expected);
    return;
  }
  const dir = path.join(root, "brain");
  const brain = createFileBrain(dir, true);
  if (sink === "brain-insight") {
    expect(await brain.contribute({ goal, artifact: "unused", insight: text, executionVerified: false, provenance: { source: "society-chat", sessionId } })).toEqual({ written: true });
    checkBytes([await readFile(path.join(dir, "insights-brain.json"), "utf8")], expected, absent);
    expect((await createFileBrain(dir, true).recall({ text: goal })).insights).toContain(expected);
    return;
  }
  // Both scalar artifact and array decomposition traverse brain-store.ts:324.
  expect(await brain.contribute({ goal, artifact: text, decomposition: [text], executionVerified: true, provenance: { source: "elastic-society-chat", sessionId } })).toEqual({ written: true });
  const bytes = await Promise.all(["verified-tree.json", "decompositions-tree.json"].map((name) => readFile(path.join(dir, name), "utf8")));
  checkBytes(bytes, expected, absent);
  const sanitized = expected !== text;
  const verified = JSON.parse(bytes[0]!).verified;
  expect(Array.isArray(verified) && verified.length === 1 && verified[0]?.output === expected &&
    verified[0]?.sanitized === (sanitized ? true : undefined), "verified record persists expected content and sanitization status").toBe(true);
  const recalled = await createFileBrain(dir, true).recall({ text: goal });
  if (sanitized) {
    expect(recalled.verifiedSolutions.length === 0, "sanitized records are excluded from verified solutions").toBe(true);
  } else {
    expect(recalled.verifiedSolutions.length === 1 && recalled.verifiedSolutions[0]?.goal === goal &&
      recalled.verifiedSolutions[0]?.artifact === expected, "unchanged executed content remains a verified solution").toBe(true);
  }
  expect(recalled.decompositions).toEqual([{ goal, subtasks: [expected] }]);
}

for (const sink of sinks) {
  describe(`NT03 held MCP credentials: ${sink}`, () => {
    for (const source of sources) {
      it.each(fiNames)(`${source} masks %s after the session store's first write`, async (name) => {
        const session = await openSession(); // deliberately warm the old once-per-store cache
        const value = synthetic();
        await hold(source, name, value);
        await persist(sink, session, message(value), message("[redacted]"), value);
      });
    }

    it.each(["stored-stdio", "stored-http"] as const)("%s registers every resolved store value, even a non-sensitive reference name", async (source) => {
      const session = await openSession();
      const value = synthetic();
      // A name rule applies to inline env, NOT to a value returned by the
      // credential store. This is a configured placeholder/authTokenEnv, not
      // a newly claimed source-declared FI environment variable.
      await hold(source, "SERVICE_REFERENCE", value);
      await persist(sink, session, message(value), message("[redacted]"), value);
    });

    it("preserves benign MCP env names, ordinary prose and configuration identifiers", async () => {
      const session = await openSession();
      const value = synthetic();
      await bridge({ name: "fi-fixture", command: "never-spawned", env: { FI_PROJECT_NAME: value, MODE: "ordinary", GPG_PASSPHRASE: value, SECRET_REF: value } });
      const text = `orchard planning ${value} uses FI_PROJECT_NAME and OMEGA_FI_CAPTURE_CONTENT; ordinary prose and identifiers stay useful`;
      await persist(sink, session, text, text);
    });

    it("keeps the existing eight-character floor for a resolved store credential", async () => {
      const session = await openSession();
      const value = syntheticLetters(3);
      await hold("stored-stdio", "FI_API_KEY", value);
      await persist(sink, session, message(value), message(value));
    });

    it("does not census unrelated MCP store entries", async () => {
      const session = await openSession();
      const value = synthetic();
      setMcpSecret("FI_API_KEY", value, process.env);
      await bridge({ name: "fi-fixture", command: "never-spawned", env: { MODE: "ordinary" } });
      await persist(sink, session, message(value), message(value));
    });
  });
}

it("preserves inline over shell over store precedence without registering an unread store entry", async () => {
  const name = "FI_API_KEY";
  const inline = synthetic();
  const shell = synthetic();
  const stored = synthetic();
  process.env[name] = shell;
  setMcpSecret(name, stored, process.env);
  const session = await openSession();
  await hold("inline-env", name, inline);
  await persist("session-record", session, message(inline), message("[redacted]"), inline);
  await bridge({ name: "fi-fixture", command: "never-spawned", env: { [name]: "" } });
  await persist("session-record", session, message(shell), message("[redacted]"), shell);
  await persist("session-record", session, message(stored), message(stored));
});

it("a later MCP registration protects an already-open store without forgetting an earlier held value", async () => {
  const session = await openSession();
  const first = synthetic();
  const second = synthetic();
  await hold("inline-env", "FI_API_KEY", first);
  await persist("session-record", session, message(first), message("[redacted]"), first);
  await hold("stored-stdio", "FI_SECRET_KEY", second);
  await persist("session-record", session, message(second), message("[redacted]"), second);
  await persist("session-record", session, message(first), message("[redacted]"), first);
});

describe("NT03 synthetic fixture detector controls", () => {
  it("masks an embedded Luhn-valid card in the old hex shape without holding it", async () => {
    const session = await openSession();
    const card = "4111111111111111";
    const value = `fixture_${"a".repeat(10)}${card}${"f".repeat(10)}`;
    expect(value).toMatch(/^fixture_[0-9a-f]{36}$/);
    setMcpSecret("FI_API_KEY", value, process.env);
    await bridge({ name: "fi-fixture", command: "not-spawned", env: { MODE: "ordinary" } });
    const expected = message(value.replace(card, "[REDACTED:pii.credit-card]"));
    await persist("turn-memory", session, message(value), expected, card);
    const reopened = new FileMemoryStore(path.join(root, "chat-memory.json"), memoryOptions);
    const [note] = await reopened.list("workspace");
    expect(note?.metadata?.["memoryGuard"]).toMatchObject({
      redacted: true,
      findings: [{ detector: "pii.credit-card", class: "pii", field: "text" }]
    });
  });

  it("preserves the digit-free synthetic shape without holding it", async () => {
    const session = await openSession();
    const value = synthetic();
    expect(value).toMatch(/^fixture_[g-v]{36}$/);
    setMcpSecret("FI_API_KEY", value, process.env);
    await bridge({ name: "fi-fixture", command: "not-spawned", env: { MODE: "ordinary" } });
    await persist("turn-memory", session, message(value), message(value));
    const reopened = new FileMemoryStore(path.join(root, "chat-memory.json"), memoryOptions);
    const [note] = await reopened.list("workspace");
    expect(note?.metadata?.["memoryGuard"]).toBeUndefined();
  });
});
