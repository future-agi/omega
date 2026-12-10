import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { BrainRecall, SocietyBrain } from "./brain.js";

// Real brain, core Vertex adapter, locks, registry, collector and MCP admission.
// Only authentication scheduling and the physical fetch are test-controlled.
// No provider traffic: even an accidentally un-injected fetch is blocked below.
const originalEnv = process.env;
const synthetic = (): string => `fixture${randomBytes(18).toString("hex")}`;
let root: string;
let core: typeof import("@omega/core");
let registry: typeof import("../connect/known-secret-values.js");
let bridge: typeof import("../chat/mcp-bridge.js");
let createFileBrain: typeof import("./brain-store.js")["createFileBrain"];
let unexpectedFetches: number;

beforeEach(async () => {
  vi.resetModules(); // The production terminal latch deliberately has no reset.
  root = await mkdtemp(path.join(tmpdir(), "omega-nt03-embed-send-"));
  process.env = { HOME: root, OMEGA_HOME: path.join(root, "home"), OMEGA_PROFILE: "default", OMEGA_FI_TRACING: "off" };
  unexpectedFetches = 0;
  vi.stubGlobal("fetch", async () => {
    unexpectedFetches += 1;
    throw new Error("Unexpected non-injected transport in NT03 fixture");
  });
  core = await import("@omega/core");
  registry = await import("../connect/known-secret-values.js");
  bridge = await import("../chat/mcp-bridge.js");
  ({ createFileBrain } = await import("./brain-store.js"));
}, 60_000);

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  process.env = originalEnv;
  await rm(root, { recursive: true, force: true });
  expect(unexpectedFetches === 0, "all transports used the injected byte capture").toBe(true);
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

type Send = { bytes: Buffer; texts: readonly string[]; afterTrip: boolean };
function transport(pauseTokenCall = 1, maxBatch = 64) {
  const entered = deferred<void>();
  const release = deferred<string>();
  const token = synthetic();
  const sends: Send[] = [];
  let tokenCalls = 0;
  let fallbacks = 0;
  let bodyShapeValid = true;
  // Capture the actual serialized request body at fetch entry, not embedBatch's arguments.
  const capture: typeof fetch = async (_input, init) => {
    const bytes = Buffer.from(typeof init?.body === "string" ? init.body : "", "utf8");
    const body = JSON.parse(bytes.toString("utf8")) as { instances: Array<{ content: string }> };
    bodyShapeValid = bodyShapeValid && init?.method === "POST" && Array.isArray(body.instances)
      && body.instances.length > 0 && body.instances.every((item) => typeof item.content === "string");
    const texts = body.instances.map((item) => item.content);
    sends.push({ bytes, texts, afterTrip: registry.isHeldSecretAdmissionRefused() });
    return new Response(JSON.stringify({ predictions: texts.map((text) => ({
      embeddings: { values: text.includes("airplane") ? [0, 1, 0] : [1, 0, 0] },
    })) }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const embedder = core.createVertexEmbedder({
    project: "synthetic-nt03-fixture", dimensions: 3, maxBatch, timeoutMs: 0,
    fetch: capture,
    getToken: () => {
      tokenCalls += 1;
      if (tokenCalls === pauseTokenCall) {
        entered.resolve(undefined);
        return release.promise;
      }
      return token;
    },
    onFallback: () => { fallbacks += 1; },
  });
  return {
    embedder, sends, entered: entered.promise,
    release: () => release.resolve(token),
    tokenCalls: () => tokenCalls,
    healthy: () => bodyShapeValid && fallbacks === 0,
  };
}

async function fillRegistry(needle: string) {
  const prefix = synthetic();
  registry.registerHeldSecretValues(Array.from({ length: 4096 }, (_, index) => `${prefix}_${index}`));
  const held = await registry.knownSecretValues();
  expect(held.length === 4096 && !held.includes(needle) && !registry.isHeldSecretAdmissionRefused(),
    "full real registry excludes the runtime needle before the trip").toBe(true);
}

function trip(needle: string) {
  let mcpRefused = false;
  try {
    // This overflows during admission, before constructing or starting an MCP transport.
    bridge.createChatMcpClient({ name: "fixture", command: "never-spawned", env: { FI_API_KEY: needle } }, process.env);
  } catch (error) {
    mcpRefused = core.isMcpCredentialAdmissionError(error);
  }
  let nominalRefusal = false;
  try { registry.assertHeldSecretAdmission(); } catch (error) { nominalRefusal = core.isMcpCredentialAdmissionError(error); }
  expect(mcpRefused && nominalRefusal && registry.isHeldSecretAdmissionRefused(),
    "real MCP overflow latched the existing nominal NT03 refusal").toBe(true);
}

async function atToken(t: ReturnType<typeof transport>, pending: Promise<BrainRecall>) {
  const reached = await Promise.race([t.entered.then(() => true), pending.then(() => false)]);
  expect(reached, "real brain recall reached the adapter's suspended getToken").toBe(true);
}

function empty(recalled: BrainRecall) {
  expect(recalled.insights.length === 0 && recalled.verifiedSolutions.length === 0
    && recalled.decompositions.length === 0 && recalled.toolNames.length === 0,
  "terminal refusal takes the existing empty fail-soft recall path").toBe(true);
}

// Write through the real brain BEFORE the trip. No direct indexing/embed calls are
// invented: contribute stores/indexes tags locally; recall prewarms that corpus.
async function seed(brain: SocietyBrain, query: string, insights: ReadonlyArray<{ goal: string; content: string }> = []) {
  for (const item of insights) {
    expect((await brain.contribute({ goal: item.goal, artifact: "ordinary artifact", insight: item.content,
      executionVerified: false, provenance: { source: "society-chat" } })).written).toBe(true);
  }
  expect((await brain.contribute({ goal: query, artifact: "ordinary verified answer", executionVerified: true,
    decomposition: ["inspect orchard", "water trees"], provenance: { source: "society-chat" } })).written).toBe(true);
  return readFile(path.join(brain.dir, "verified-tree.json"), "utf8");
}

it("E1 pending query token: terminal refusal prevents the first physical text send", async () => {
  const needle = synthetic();
  const query = `young canine ${needle}`;
  await fillRegistry(needle);
  const t = transport();
  const brain = createFileBrain(path.join(root, "brain"), true, t.embedder);
  const originalVerified = await seed(brain, query);
  expect(t.sends.length === 0 && t.tokenCalls() === 0, "seeding is not a hidden embedding path").toBe(true);
  const pending = brain.recall({ text: query });
  let recalled: BrainRecall;
  try {
    await atToken(t, pending);
    expect(t.sends.length === 0 && t.tokenCalls() === 1, "query is held before its first physical send").toBe(true);
    trip(needle);
  } finally {
    t.release();
    recalled = await pending;
  }
  empty(recalled);
  expect(await readFile(path.join(brain.dir, "verified-tree.json"), "utf8") === originalVerified,
    "SEC-01: the post-trip verified hit/write is still fenced").toBe(true);
  expect(t.healthy(), "a valid transport fixture never takes provider fallback").toBe(true);
  expect.soft(!t.sends.some((send) => send.afterTrip && send.bytes.includes(Buffer.from(needle))),
    "E1 no runtime query needle reaches fetch after the token-await trip").toBe(true);
  expect.soft(t.sends.length === 0, "E1 zero text-bearing sends after refusal").toBe(true);
}, 30_000);

async function chunkTrip() {
  const needle = synthetic();
  const query = `young canine ${needle}`;
  await fillRegistry(needle);
  const t = transport(2, 1); // Real core chunking, not an embedder stub.
  const brain = createFileBrain(path.join(root, "brain"), true, t.embedder);
  const originalVerified = await seed(brain, query, [
    { goal: "animal notes", content: `small puppy ${needle}` },
    { goal: "aviation notes", content: `airplane route ${needle}` },
  ]);
  const insightsFile = path.join(brain.dir, "insights-brain.json");
  const originalInsights = await readFile(insightsFile, "utf8");
  const pending = brain.recall({ text: query });
  let firstBytes: Buffer = Buffer.alloc(0);
  let firstSend: Send | undefined;
  let recalled: BrainRecall;
  try {
    await atToken(t, pending);
    expect(t.tokenCalls() === 2 && t.sends.length === 1 && t.sends[0]?.texts.length === 1
      && t.sends[0].texts[0] === query && !t.sends[0].afterTrip,
    "first core chunk was physically sent before the second token await").toBe(true);
    firstSend = t.sends[0];
    firstBytes = Buffer.from(firstSend!.bytes);
    trip(needle);
  } finally {
    t.release();
    recalled = await pending;
  }
  empty(recalled);
  expect(t.healthy(), "chunk responses are valid real-adapter responses").toBe(true);
  return { t, needle, brain, firstBytes, firstSend, originalInsights, originalVerified, insightsFile };
}

it("E2 later chunks: refusal after chunk one prevents every remaining send", async () => {
  const run = await chunkTrip();
  expect.soft(!run.t.sends.some((send) => send.afterTrip && send.bytes.includes(Buffer.from(run.needle))),
    "E2 no runtime corpus needle reaches a later physical chunk").toBe(true);
  expect.soft(run.t.sends.length === 1, "E2 only the already-sent chunk survives").toBe(true);
}, 30_000);

// E3 census at this pin: brain-store's only embed dispatch is recall prewarming
// [query, ...stored content + lower-cased index tags]. contribute's insight write
// and BrainMemoryBackend.store's sparse index are local; SocietyBrain exposes no
// consolidation operation, and brain-store never calls backend.consolidate().
// Exercise BOTH persisted corpus channels, not a fictitious write/consolidate API.
for (const field of ["insight-content", "index-tag"] as const) {
  it(`E3 ${field}: a written insight cannot be embedded after the delayed-token trip`, async () => {
    const needle = synthetic();
    const query = "young canine"; // Needle exists ONLY in the stored corpus, never in the query.
    await fillRegistry(needle);
    const t = transport();
    const brain = createFileBrain(path.join(root, "brain"), true, t.embedder);
    const item = field === "insight-content"
      ? { goal: "animal notes", content: `small puppy ${needle}` }
      : { goal: `${needle} animal`, content: "small puppy" };
    const originalVerified = await seed(brain, query, [item]);
    const file = path.join(brain.dir, "insights-brain.json");
    const originalInsights = await readFile(file, "utf8");
    const stored = JSON.parse(originalInsights) as { entries: Array<{ record: { content: string; tags: string[] } }> };
    const entry = stored.entries[0]?.record;
    expect(field === "insight-content" ? entry?.content.includes(needle) === true : entry?.tags.includes(needle) === true,
      "E3 protected fixture survived the real insight write or sparse-tag indexing").toBe(true);
    expect(!query.includes(needle) && t.tokenCalls() === 0 && t.sends.length === 0,
      "E3 contribution and indexing themselves have no embedding transport").toBe(true);
    const pending = brain.recall({ text: query });
    let recalled: BrainRecall;
    try {
      await atToken(t, pending);
      expect(t.sends.length === 0 && t.tokenCalls() === 1, "E3 persisted corpus is held at the real token await").toBe(true);
      trip(needle);
    } finally {
      t.release();
      recalled = await pending;
    }
    empty(recalled);
    expect(await readFile(file, "utf8") === originalInsights, "E3 prospective refusal does not repair stored history").toBe(true);
    expect(await readFile(path.join(brain.dir, "verified-tree.json"), "utf8") === originalVerified,
      "E3 verified write remains closed after the trip").toBe(true);
    expect(t.healthy(), "E3 has no provider-error fallback").toBe(true);
    expect.soft(!t.sends.some((send) => send.afterTrip && send.bytes.includes(Buffer.from(needle))),
      "E3 no runtime stored-content or index-tag needle reaches fetch after refusal").toBe(true);
    expect.soft(t.sends.length === 0, "E3 zero corpus text sends after refusal").toBe(true);
  }, 30_000);
}

it("E4 no trip: unchanged semantic recall and every requested chunk remain available", async () => {
  const needle = synthetic();
  const query = `young canine ${needle}`;
  const puppy = "small puppy";
  const airplane = "airplane route";
  await fillRegistry(needle);
  const t = transport(1, 1);
  const brain = createFileBrain(path.join(root, "brain"), true, t.embedder);
  await seed(brain, query, [{ goal: "animal notes", content: puppy }, { goal: "aviation notes", content: airplane }]);
  const pending = brain.recall({ text: query, limit: 1 });
  let recalled: BrainRecall;
  try {
    await atToken(t, pending);
    expect(!registry.isHeldSecretAdmissionRefused() && t.sends.length === 0,
      "E4 identical delayed-token boundary, with no trip").toBe(true);
  } finally {
    t.release();
    recalled = await pending;
  }
  expect(JSON.stringify(recalled) === JSON.stringify({ insights: [puppy],
    verifiedSolutions: [{ goal: query, artifact: "ordinary verified answer" }],
    decompositions: [{ goal: query, subtasks: ["inspect orchard", "water trees"] }], toolNames: [] }),
  "E4 exact semantic result, verified answer and split remain unchanged").toBe(true);
  const expectedTexts = [query, `${puppy} animal notes`, `${airplane} aviation notes`];
  expect(t.sends.length === 3 && t.tokenCalls() === 3 && t.sends.every((send, index) =>
    !send.afterTrip && send.texts.length === 1 && send.texts[0] === expectedTexts[index]),
  "E4 all actual query/corpus chunks reach the byte capture unchanged").toBe(true);
  expect(t.healthy() && !registry.isHeldSecretAdmissionRefused(), "E4 semantic success without fallback or refusal").toBe(true);
}, 30_000);

it("E5 history control: a pre-trip send and pre-trip persisted bytes are not repaired", async () => {
  const run = await chunkTrip();
  // Deliberately inspect only BEFORE-trip history. E2 owns the forbidden later
  // sends; this control must pass both before and after the transport-fence fix.
  const before = run.t.sends.filter((send) => !send.afterTrip);
  expect(before.length === 1 && before[0] !== undefined && before[0] === run.firstSend && before[0].bytes.equals(run.firstBytes)
    && before[0].bytes.includes(Buffer.from(run.needle)),
  "E5 the already-sent request stays byte-for-byte in captured history").toBe(true);
  expect(await readFile(run.insightsFile, "utf8") === run.originalInsights
    && run.originalInsights.includes(run.needle), "E5 pre-trip insight history is untouched, not repaired").toBe(true);
  expect(await readFile(path.join(run.brain.dir, "verified-tree.json"), "utf8") === run.originalVerified,
    "E5 pre-trip verified history is untouched").toBe(true);
}, 30_000);
