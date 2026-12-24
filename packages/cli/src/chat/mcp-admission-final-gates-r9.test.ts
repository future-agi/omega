import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const originalEnv = process.env;
// The first set-up loads core for the first time: 20 to 25 s alone on a quiet machine, more than 60 s on a busy one.
const SET_UP_LIMIT_MS = 180_000;
interface Modules {
  readonly root: string;
  readonly core: typeof import("@omega/core");
  readonly registry: typeof import("../connect/known-secret-values.js");
}
let fresh: Modules;
let running: Promise<void> | undefined; // the set-up or the test that was started last
/** A test gets its folder and modules as arguments: one that runs over its limit must not reach those of the next test. */
function gate(name: string, body: (own: Modules) => Promise<void>): void {
  it(name, () => (running = body(fresh)));
}
const synthetic = (): string => [String.fromCharCode(102, 105, 120, 116, 117, 114, 101), randomBytes(18).toString("hex")].join("_");
const latched = (registry: Modules["registry"]): boolean => (registry as typeof registry & { isHeldSecretAdmissionRefused?: () => boolean }).isHeldSecretAdmissionRefused?.() === true;
function refuse(registry: Modules["registry"]): void {
  try { registry.registerHeldSecretValues([42 as unknown as string]); } catch { /* The caller handles refusal; later writes are independent. */ }
}
async function contains(file: string, needle: string): Promise<boolean> {
  return (await readFile(file, "utf8").catch(() => "")).includes(needle);
}
async function setUp(): Promise<void> {
  vi.resetModules();
  const root = await mkdtemp(path.join(tmpdir(), "omega-final-gates-"));
  process.env = { HOME: root, OMEGA_HOME: path.join(root, "home"), OMEGA_PROFILE: "default", OMEGA_FI_TRACING: "off" };
  fresh = { root, core: await import("@omega/core"), registry: await import("../connect/known-secret-values.js") };
  await import("./turn-checkpoint.js"); // its first load takes seconds and belongs to the set-up, not to the limit of G1
}
beforeEach(() => (running = setUp()), SET_UP_LIMIT_MS);
afterEach(async () => {
  // A set-up or test at its limit is reported, but it still runs. The next one shares its mocks, process.env and module cache, so wait for its end.
  await running?.catch(() => undefined);
  running = undefined;
  vi.restoreAllMocks();
  process.env = originalEnv;
  await rm(fresh.root, { recursive: true, force: true });
}, SET_UP_LIMIT_MS);

// A resolved collection is not authority for a later write. The real collector still runs.
for (const tripping of [true, false]) {
  gate(tripping ? "G1" : "G2", async ({ root, core, registry }) => {
    const { checkpointCompletedTurn } = await import("./turn-checkpoint.js");
    const store = new core.InMemoryDurableRunStore();
    const record = await store.create({ agent: { id: "fixture", name: "Fixture", model: "fixture", instructions: "fixture" }, input: { input: "ordinary prompt" } });
    const memoryFile = path.join(root, "memory.json");
    const memory = new core.FileMemoryStore(memoryFile, { graph: true, embedder: null, selector: null, encryption: false });
    const needle = synthetic();
    const collect = registry.knownSecretValues;
    let reached = false;
    vi.spyOn(registry, "knownSecretValues").mockImplementationOnce(async (...args) => {
      const values = await collect(...args);
      queueMicrotask(() => { reached = true; if (tripping) refuse(registry); });
      return values;
    });
    const result = await checkpointCompletedTurn({ history: [], sessionStore: store, sessionRecordId: record.id,
      memory, agentId: "fixture", projectId: "project", sessionId: "session", runId: "run",
      transcriptUserContent: "ordinary prompt", userInputForMemory: needle, assistantContent: "ordinary answer" });
    expect.soft(reached, "case G checkpoint crosses completed collection").toBe(true);
    expect.soft(result.memoryRecorded === !tripping, "case G checkpoint records only with complete authority").toBe(true);
    expect.soft(await contains(memoryFile, needle) === !tripping, "case G checkpoint disk effect respects final gate").toBe(true);
  });
}

// Trip after the real serializer's return, or after maskedForBrain's JSON.parse, not inside its gate.
for (const sink of [0, 1, 2]) {
  for (const tripping of [true, false]) {
    gate(`G${3 + sink * 2 + (tripping ? 0 : 1)}`, async ({ root, registry }) => {
      const { createFileBrain } = await import("../society/brain-store.js");
      const dir = path.join(root, "brain");
      const brain = createFileBrain(dir, true);
      const warm = await brain.contribute({ goal: "orchard planning", artifact: "ordinary answer", insight: "ordinary insight", decomposition: ["ordinary step"], executionVerified: true, provenance: { source: "elastic-society-chat" } });
      expect(warm.written, "case G brain ordinary warm write succeeds").toBe(true);
      const needle = synthetic();
      let reached = false;
      if (sink === 0) {
        const stringify = registry.stringifyRedacted;
        vi.spyOn(registry, "stringifyRedacted").mockImplementationOnce((...args) => {
          const text = stringify(...args);
          reached = true;
          if (tripping) refuse(registry);
          return text;
        });
      } else {
        const parse = JSON.parse;
        const target = JSON.stringify(sink === 1 ? needle : [needle]);
        vi.spyOn(JSON, "parse").mockImplementation((text: string, reviver?: (this: unknown, key: string, value: unknown) => unknown) => {
          const result: unknown = parse(text, reviver);
          if (text === target) { reached = true; if (tripping) refuse(registry); }
          return result;
        });
      }
      await brain.contribute({ goal: "orchard planning", artifact: sink === 1 ? needle : "ordinary answer",
        ...(sink === 0 ? { insight: needle } : sink === 2 ? { decomposition: [needle] } : {}),
        executionVerified: sink !== 0, provenance: { source: sink === 2 ? "elastic-society-chat" : "society-chat" } });
      vi.restoreAllMocks();
      const file = path.join(dir, ["insights-brain.json", "verified-tree.json", "decompositions-tree.json"][sink]!);
      expect.soft(reached, "case G brain reaches post-mask boundary").toBe(true);
      expect.soft(await contains(file, needle) === !tripping, "case G brain disk effect respects final gate").toBe(true);
    });
  }
}

for (const marked of [true, false]) {
  gate(marked ? "G9" : "G10", async ({ root, core, registry }) => {
    const { userChatConfigPath } = await import("./config.js");
    const { ChatSessionStoreV2, chatSessionStoreV2Root, chatSessionRecordFileName } = await import("./session-store-v2.js");
    const { connectRunMcpServers } = await import("../run-mcp.js");
    const file = path.join(root, "sessions.json");
    const store = new ChatSessionStoreV2(file, { notify: () => undefined });
    const record = await store.create({ agent: { id: "fixture", name: "Fixture", model: "fixture", instructions: "fixture" }, input: { input: "ordinary prompt" } });
    const configFile = userChatConfigPath(process.env);
    await mkdir(path.dirname(configFile), { recursive: true });
    await writeFile(configFile, JSON.stringify({ mcpServers: [{ name: "fixture", command: "never-spawned" }] }), { mode: 0o600 });
    const refusal = new Error("fixture admission refusal");
    if (marked) core.markMcpCredentialAdmissionError(refusal);
    vi.spyOn(core.McpStdioClient.prototype, "listTools").mockRejectedValue(refusal);
    let caught = false;
    const connection = await connectRunMcpServers(["--mcp", "config"], { env: process.env, stderr: () => undefined })
      .catch(() => { caught = true; return undefined; });
    await connection?.close();
    // Run has handled the error. Independently attempt the next ordinary session write.
    const needle = synthetic();
    const written = await store.update(record.id, { metadata: { transcript: [{ role: "user", content: needle }] } }).then(() => true, () => false);
    const recordFile = path.join(chatSessionStoreV2Root(file), "records", chatSessionRecordFileName(record.id));
    expect.soft(caught === marked, "case G run only treats nominal admission as fatal").toBe(true);
    expect.soft(latched(registry) === marked, "case G run only latches nominal admission refusal").toBe(true);
    expect.soft(written === !marked, "case G later run session write respects refusal").toBe(true);
    expect.soft(await contains(recordFile, needle) === !marked, "case G later run disk effect respects refusal").toBe(true);
  });
}
