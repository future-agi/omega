import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_MEMORY_EMBEDDING_LEG,
  defaultMemoryEmbedderSourceInstalled,
  resolveDefaultMemoryEmbedder,
  resolveStoreEmbedder,
  setDefaultMemoryEmbedderSource
} from "./memory-embedding-default.js";
import type { MemoryEmbedder } from "./embedding.js";
import { InMemoryMemoryStore } from "./stores/memory.js";

const marker: MemoryEmbedder = { id: "installed-default", embed: (text: string) => [text.length] };
const explicit: MemoryEmbedder = { id: "caller-supplied", embed: (text: string) => [text.length * 2] };

afterEach(() => {
  setDefaultMemoryEmbedderSource(undefined);
});

/** The embedder id a store actually used, read off a real search result rather than off a field. */
async function embedderIdSeenBy(store: InMemoryMemoryStore): Promise<string | undefined> {
  await store.put({ scope: "workspace", workspaceId: "w1", kind: "fact", content: "alpha beta", tags: [], importance: 0.5 });
  const [hit] = await store.search({ text: "alpha", scopes: ["workspace"], workspaceId: "w1" });
  const id = hit?.signals?.embedderId;
  return typeof id === "string" ? id : undefined;
}

describe("the default embedding leg", () => {
  it("is ON — a store that asks for nothing gets the installed embedder", async () => {
    expect(DEFAULT_MEMORY_EMBEDDING_LEG).toBe(true);
    setDefaultMemoryEmbedderSource(() => marker);
    expect(await embedderIdSeenBy(new InMemoryMemoryStore())).toBe("installed-default");
  });

  it("degrades HONESTLY: no source installed ⇒ no embedder, no throw, lexical behaviour", async () => {
    // The deployment without credentials. It must look exactly like the world before this default.
    expect(defaultMemoryEmbedderSourceInstalled()).toBe(false);
    expect(resolveDefaultMemoryEmbedder()).toBeUndefined();
    expect(await embedderIdSeenBy(new InMemoryMemoryStore())).toBeUndefined();
  });

  it("degrades honestly when the source resolves nothing (credentials absent)", async () => {
    setDefaultMemoryEmbedderSource(() => undefined);
    expect(await embedderIdSeenBy(new InMemoryMemoryStore())).toBeUndefined();
  });

  it("an explicit embedder always beats the default", async () => {
    setDefaultMemoryEmbedderSource(() => marker);
    expect(await embedderIdSeenBy(new InMemoryMemoryStore({ embedder: explicit }))).toBe("caller-supplied");
  });

  it("`null` is the escape hatch: OFF even on a process that has a default", async () => {
    // The pre-default arm has to stay measurable at HEAD, not only in git history — the same reason
    // `strategy: "off"` exists.
    setDefaultMemoryEmbedderSource(() => marker);
    expect(await embedderIdSeenBy(new InMemoryMemoryStore({ embedder: null }))).toBeUndefined();
  });

  it("memoises the source, including a negative answer", () => {
    let calls = 0;
    setDefaultMemoryEmbedderSource(() => {
      calls += 1;
      return undefined;
    });
    resolveDefaultMemoryEmbedder();
    resolveDefaultMemoryEmbedder();
    resolveDefaultMemoryEmbedder();
    expect(calls).toBe(1);
  });

  it("re-installing replaces the memo rather than leaving a stale embedder", () => {
    setDefaultMemoryEmbedderSource(() => marker);
    expect(resolveDefaultMemoryEmbedder()?.id).toBe("installed-default");
    setDefaultMemoryEmbedderSource(() => explicit);
    expect(resolveDefaultMemoryEmbedder()?.id).toBe("caller-supplied");
  });

  it("resolveStoreEmbedder is total over the three inputs", () => {
    setDefaultMemoryEmbedderSource(() => marker);
    expect(resolveStoreEmbedder(explicit)).toBe(explicit);
    expect(resolveStoreEmbedder(null)).toBeUndefined();
    expect(resolveStoreEmbedder(undefined)).toBe(marker);
  });

  it("the default cannot widen what a query may see", async () => {
    // The leg is RANK-ONLY, like the strategy law: admission runs before any vector is consulted. A
    // store with the default installed must return the same record ID SET as one with it off.
    const seed = async (store: InMemoryMemoryStore): Promise<Set<string>> => {
      await store.put({
        scope: "workspace",
        workspaceId: "tenant-a",
        kind: "fact",
        content: "acme renewal is in march",
        tags: [],
        importance: 0.5
      });
      await store.put({
        scope: "workspace",
        workspaceId: "tenant-b",
        kind: "fact",
        content: "acme renewal is in march",
        tags: [],
        importance: 0.5
      });
      const hits = await store.search({ text: "acme renewal", scopes: ["workspace"], workspaceId: "tenant-a" });
      return new Set(hits.map((hit) => hit.record.workspaceId ?? ""));
    };
    setDefaultMemoryEmbedderSource(() => marker);
    expect(await seed(new InMemoryMemoryStore())).toEqual(new Set(["tenant-a"]));
    expect(await seed(new InMemoryMemoryStore({ embedder: null }))).toEqual(new Set(["tenant-a"]));
  });
});
