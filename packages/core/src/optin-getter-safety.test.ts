import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore } from "@omega/memory/stores";
import { assembleContextPack } from "./contexts.js";
import { createAgentMemoryRecall } from "./agent-memory-recall.js";
import { createLocalUnifiedMind } from "./unified-mind.js";
import type { AgentSpec, MemoryQuery, ModelProvider } from "./types.js";

const agent: AgentSpec = { id: "getter-safety", name: "Getter safety", instructions: "Local fixture", model: "local" };
const modes = ["throwing accessor", "returning accessor", "own data true", "inherited true"] as const;
function input(key: string, mode: typeof modes[number]) {
  const get = vi.fn(() => { if (mode === "throwing accessor") throw Error("unexpected getter"); return true; });
  const value = mode === "inherited true" ? Object.create({ [key]: true }) as object : {};
  if (mode !== "inherited true") Object.defineProperty(value, key, mode === "own data true"
    ? { value: true, enumerable: true } : { get, enumerable: true });
  return { value, get };
}
async function forwarded(site: "assembly" | "recall", retrieval: NonNullable<MemoryQuery["retrieval"]>, defer = false) {
  const store = new InMemoryMemoryStore({ embedder: null, selector: null });
  const search = vi.spyOn(store, "search").mockResolvedValue([]);
  if (site === "assembly") {
    const configured = { ...agent, memory: { enabled: true, scopes: ["session" as const], retrieval } };
    await assembleContextPack({ memory: store, agent: configured,
      input: { input: "alpha beta", sessionId: "s" },
      context: { runId: "r", traceId: "t", agent: configured, sessionId: "s" },
      ...(defer ? {} : { options: { answerFromRecalledEvidence: false } }) });
  } else {
    const provider: ModelProvider = { id: "local", supports: () => true,
      generate: async () => { throw Error("provider must not run"); } };
    await createAgentMemoryRecall({ agent, provider })!(store, { text: "alpha beta", scopes: ["global"], retrieval });
  }
  expect(search).toHaveBeenCalledTimes(1);
  return search.mock.calls[0]![0].retrieval!;
}

for (const site of ["assembly", "recall"] as const) describe(site, () => {
  for (const key of ["replyQueryGate", "gistBlend"] as const) for (const mode of modes) {
    it(`${key}: ${mode}`, async () => {
      const probe = input(key, mode);
      const result = await forwarded(site, probe.value);
      expect(Object.getOwnPropertyDescriptor(result, key)?.value).toBe(mode === "own data true" ? true : undefined);
      expect(Object.hasOwn(result, key)).toBe(mode === "own data true");
      expect(probe.get).not.toHaveBeenCalled();
    });
  }
  it("preserves spread keys, symbols, undefined, receiver and bytes for ordinary values", async () => {
    const symbol = Symbol("extra");
    const retrieval = Object.assign(Object.create({ inherited: "omit" }), {
      before: 1, replyQueryGate: true, gistBlend: false, explicit: undefined, [symbol]: "symbol"
    });
    Object.defineProperty(retrieval, "hidden", { value: "omit" });
    const get = vi.fn(function (this: typeof retrieval) { expect(this).toBe(retrieval); return "value"; });
    Object.defineProperty(retrieval, "extra", { enumerable: true, get });
    const expected = { ...retrieval, ...(site === "assembly" ? { answerFromRecalledEvidence: false } : { answerTimeSelection: true,
      // W-ON-1: selectionNoPad is on by default when the agent has no own retrieval policy.
      selectionNoPad: true }) };
    get.mockClear();
    const actual = await forwarded(site, retrieval);
    expect(Reflect.ownKeys(actual)).toEqual(Reflect.ownKeys(expected));
    expect(Object.getOwnPropertyDescriptors(actual)).toEqual(Object.getOwnPropertyDescriptors(expected));
    expect(JSON.stringify(actual)).toBe(JSON.stringify(expected));
    expect(get).toHaveBeenCalledTimes(1);
  });
});

describe("assembly deferred accessor path", () => {
  for (const key of ["replyQueryGate", "gistBlend"] as const) it(`${key}: never defers a strict accessor`, async () => {
    const probe = input(key, "returning accessor");
    Object.defineProperty(probe.value, "answerFromRecalledEvidence", { get: () => true, enumerable: true });
    const result = await forwarded("assembly", probe.value, true);
    expect(Object.hasOwn(result, key)).toBe(false);
    expect(probe.get).not.toHaveBeenCalled();
  });
});

// Build this package first: emitted JS avoids tsx's ordinary-descriptor __name helper.
// Keep Object.prototype pollution out of Vitest and restore it before assertions / file I/O.
for (const site of ["recall", "unified mind"] as const) for (const key of ["get", "set"] as const) {
  for (const inherited of ["undefined", "function"] as const) {
    it(`${site}: copies own data under inherited descriptor ${key}=${inherited}`, () => {
      const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
        import assert from "node:assert/strict";
        import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
        import { InMemoryMemoryStore } from "@omega/memory/stores";
        import { createAgentMemoryRecall } from ${JSON.stringify(new URL("../dist/agent-memory-recall.js", import.meta.url).href)};
        import { createLocalUnifiedMind } from ${JSON.stringify(new URL("../dist/unified-mind.js", import.meta.url).href)};
        const base = ${JSON.stringify(fileURLToPath(new URL("../../../.omega/optin-getter-safety/", import.meta.url)))};
        mkdirSync(base, { recursive: true });
        const root = mkdtempSync(base + "/descriptor-");
        const symbol = Symbol("extra");
        const retrieval = { mode: "keyword", replyQueryGate: true, gistBlend: false, explicit: undefined, [symbol]: "symbol" };
        const store = new InMemoryMemoryStore({ embedder: null, selector: null });
        const queries = [];
        store.search = async (query) => { queries.push(query); return []; };
        const recall = createAgentMemoryRecall({ agent: { id: "local", name: "Local", instructions: "fixture", model: "local" },
          provider: { id: "local", supports: () => true, generate: async () => { throw Error("provider must not run"); } } });
        const previous = Object.getOwnPropertyDescriptor(Object.prototype, ${JSON.stringify(key)});
        const define = Object.defineProperty;
        const restore = () => {
          delete Object.prototype[${JSON.stringify(key)}];
          if (previous) define(Object.prototype, ${JSON.stringify(key)}, previous);
        };
        // Stop pollution after the last copied option, before unrelated FileMemoryStore descriptors.
        Object.defineProperty = (target, name, descriptor) => {
          const result = define(target, name, descriptor);
          if (name === "sourceTimeEnvelope") restore();
          return result;
        };
        let mind;
        try {
          Object.defineProperty(Object.prototype, ${JSON.stringify(key)}, Object.assign(Object.create(null), {
            value: ${inherited === "undefined" ? "undefined" : '() => { throw Error("inherited descriptor accessor ran"); }'}, configurable: true
          }));
          try {
            if (${JSON.stringify(site)} === "recall") {
              await recall(store, { text: "alpha beta", scopes: ["global"], retrieval });
            } else {
              mind = createLocalUnifiedMind(root, { stampProvenance: false,
                memoryEmbedding: { embedder: null, sourceTimeEnvelope: true } });
            }
          } finally {
            restore();
            Object.defineProperty = define;
          }
          if (${JSON.stringify(site)} === "recall") {
            assert.equal(queries.length, 1);
            const actual = queries[0].retrieval;
            // W-ON-1: selectionNoPad is on by default when the agent has no own retrieval policy.
            const expected = { ...retrieval, answerTimeSelection: true, selectionNoPad: true };
            assert.deepEqual(Reflect.ownKeys(actual), Reflect.ownKeys(expected));
            assert.deepEqual(Object.getOwnPropertyDescriptors(actual), Object.getOwnPropertyDescriptors(expected));
            assert.equal(JSON.stringify(actual), JSON.stringify(expected));
          } else {
            const saved = await mind.memory.put({ scope: "global", content: "alpha beta", tags: [], importance: 0.5,
              metadata: { source: { timestamp: "2026-01-01T00:00:00Z" } } });
            assert.equal(Object.hasOwn(saved.metadata, "omegaTemporal"), true);
          }
        } finally { rmSync(root, { recursive: true, force: true }); }
      `], { encoding: "utf8", timeout: 30_000 });
      expect(child.error).toBeUndefined();
      expect(child.status, child.stderr || child.stdout).toBe(0);
    }, 40_000);
  }
}

describe("unified mind sourceTimeEnvelope", () => {
  for (const mode of modes) it(mode, async () => {
    const probe = input("sourceTimeEnvelope", mode);
    const base = fileURLToPath(new URL("../../../.omega/optin-getter-safety/", import.meta.url));
    await mkdir(base, { recursive: true });
    const root = await mkdtemp(`${base}mind-`);
    try {
      Object.defineProperty(probe.value, "embedder", { value: null, enumerable: true });
      const mind = createLocalUnifiedMind(root, { stampProvenance: false, memoryEmbedding: probe.value });
      const saved = await mind.memory.put({ scope: "global", content: "alpha beta", tags: [], importance: 0.5,
        metadata: { source: { timestamp: "2026-01-01T00:00:00Z" } } });
      expect(Object.hasOwn(saved.metadata!, "omegaTemporal")).toBe(mode === "own data true");
      expect(probe.get).not.toHaveBeenCalled();
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});
