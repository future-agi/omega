import { spawnSync } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore } from "@omega/core";
import { MemoryContentCache } from "@omega/core/harness-os-memory-eval";
import { locomoRuntime, runDevDatasets, type DevArm } from "./memory-dev-loop.js";

const modes = ["throwing accessor", "returning accessor", "own data true", "inherited true"] as const;
async function forwarded(retrieval: NonNullable<DevArm["retrieval"]>) {
  const search = vi.spyOn(InMemoryMemoryStore.prototype, "search").mockResolvedValue([]);
  try {
    const result = await runDevDatasets([locomoRuntime({ benchmarkId: "local", split: "fixture", source: "local", granularity: "turn",
      corpus: [{ id: "a", text: "alpha beta", sessionId: "s", speaker: "user" }],
      questions: [{ id: "q", text: "alpha beta", goldAnswer: "alpha", questionType: "single-hop", evidenceIds: ["a"] }] })],
    { id: "local", ingest: "raw", rendering: "historical-selected", renderedTokenBudget: 1000,
      instruction: "local fixture", typedResolutionBeforeRefusal: false, citedRecheck: false, retrieval },
    { local: true, namespace: "getter-safety", embedder: { id: "local", embed: async () => [1, 0] } },
    new MemoryContentCache<readonly number[]>());
    expect(result.rows[0]?.status).toBe("ok");
    expect(search).toHaveBeenCalledTimes(2);
    return search.mock.calls[0]![0].retrieval!;
  } finally { search.mockRestore(); }
}

// Build this package first: emitted JS avoids tsx's ordinary-descriptor __name helper.
// Run the real DEV copy in a child, not with a polluted Vitest runtime.
for (const key of ["get", "set"] as const) for (const inherited of ["undefined", "function"] as const) {
  it(`DEV: copies own data under inherited descriptor ${key}=${inherited}`, () => {
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import assert from "node:assert/strict";
      import { InMemoryMemoryStore } from "@omega/core";
      import { MemoryContentCache } from "@omega/core/harness-os-memory-eval";
      import { locomoRuntime, runDevDatasets } from ${JSON.stringify(new URL("../dist/memory-dev-loop.js", import.meta.url).href)};
      const symbol = Symbol("extra");
      const retrieval = { mode: "keyword", replyQueryGate: true, gistBlend: false, explicit: undefined, [symbol]: "symbol" };
      const queries = [];
      const originalSearch = InMemoryMemoryStore.prototype.search;
      InMemoryMemoryStore.prototype.search = async function(query) { restore(); queries.push(query); return []; };
      const dataset = locomoRuntime({ benchmarkId: "local", split: "fixture", source: "local", granularity: "turn",
        corpus: [{ id: "a", text: "alpha beta", sessionId: "s", speaker: "user" }],
        questions: [{ id: "q", text: "alpha beta", goldAnswer: "alpha", questionType: "single-hop", evidenceIds: ["a"] }] });
      const previous = Object.getOwnPropertyDescriptor(Object.prototype, ${JSON.stringify(key)});
      const restore = () => {
        delete Object.prototype[${JSON.stringify(key)}];
        if (previous) Object.defineProperty(Object.prototype, ${JSON.stringify(key)}, previous);
      };
      // Begin at the post-ingest seam: unrelated store construction predates this regression.
      const pollute = () => Object.defineProperty(Object.prototype, ${JSON.stringify(key)}, Object.assign(Object.create(null), {
        value: ${inherited === "undefined" ? "undefined" : '() => { throw Error("inherited descriptor accessor ran"); }'}, configurable: true
      }));
      let result;
      try {
        result = await runDevDatasets([dataset],
          { id: "local", ingest: "raw", rendering: "historical-selected", renderedTokenBudget: 1000,
            instruction: "local fixture", typedResolutionBeforeRefusal: false, citedRecheck: false, retrieval },
          { local: true, namespace: "getter-safety", embedder: { id: "local", embed: async () => [1, 0] } },
          new MemoryContentCache(), { observeIngest: pollute });
      } finally {
        restore();
        InMemoryMemoryStore.prototype.search = originalSearch;
      }
      assert.equal(result.rows[0]?.status, "ok", result.rows[0]?.reason);
      assert.equal(queries.length, 2);
      const expected = { mode: "hybrid", ...retrieval, answerTimeSelection: false, selectionPool: 50, selectionRerankPool: 50 };
      for (const query of queries) {
        assert.deepEqual(Reflect.ownKeys(query.retrieval), Reflect.ownKeys(expected));
        assert.deepEqual(Object.getOwnPropertyDescriptors(query.retrieval), Object.getOwnPropertyDescriptors(expected));
        assert.equal(JSON.stringify(query.retrieval), JSON.stringify(expected));
      }
    `], { encoding: "utf8", timeout: 30_000 });
    expect(child.error).toBeUndefined();
    expect(child.status, child.stderr || child.stdout).toBe(0);
  }, 40_000);
}

describe("DEV question retrieval forwarding (local fixture, not benchmark evidence)", () => {
  for (const key of ["replyQueryGate", "gistBlend"] as const) for (const mode of modes) it(`${key}: ${mode}`, async () => {
    const get = vi.fn(() => { if (mode === "throwing accessor") throw Error("unexpected getter"); return true; });
    const value = mode === "inherited true" ? Object.create({ [key]: true }) as object : {};
    if (mode !== "inherited true") Object.defineProperty(value, key, mode === "own data true"
      ? { value: true, enumerable: true } : { get, enumerable: true });
    const result = await forwarded(value);
    expect(Object.getOwnPropertyDescriptor(result, key)?.value).toBe(mode === "own data true" ? true : undefined);
    expect(Object.hasOwn(result, key)).toBe(mode === "own data true");
    expect(get).not.toHaveBeenCalled();
  });
  it("preserves unrelated spread keys, symbols, undefined, order and bytes", async () => {
    const symbol = Symbol("extra");
    const value = Object.assign(Object.create({ inherited: true }), { mode: "keyword", replyQueryGate: true,
      gistBlend: false, explicit: undefined, [symbol]: "symbol" });
    Object.defineProperty(value, "hidden", { value: "omit" });
    const get = vi.fn(function (this: object) { expect(this).toBe(value); return "value"; });
    Object.defineProperty(value, "extra", { get, enumerable: true });
    const expected = { mode: "hybrid", ...value, answerTimeSelection: false, selectionPool: 50, selectionRerankPool: 50 };
    get.mockClear();
    const actual = await forwarded(value);
    expect(Reflect.ownKeys(actual)).toEqual(Reflect.ownKeys(expected));
    expect(Object.getOwnPropertyDescriptors(actual)).toEqual(Object.getOwnPropertyDescriptors(expected));
    expect(JSON.stringify(actual)).toBe(JSON.stringify(expected));
    expect(get).toHaveBeenCalledTimes(1);
  });
});
