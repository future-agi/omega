import { afterEach, describe, expect, it, vi } from "vitest";
import { SqliteBrainMemoryBackend, type MemoryEmbedder } from "@omega/core";

// The Vertex embedder is replaced by a stub: these tests check WHEN it is resolved, and never embed.
const stubEmbedder: MemoryEmbedder = { embed: async () => [1, 0] } as unknown as MemoryEmbedder;
const resolveDefaultEmbedder = vi.fn(() => stubEmbedder);
vi.mock("./model-resolver.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./model-resolver.js")>()),
  resolveDefaultEmbedder: (...args: unknown[]) => resolveDefaultEmbedder(...(args as []))
}));

const { openSqliteBrainMemory } = await import("./sqlite-brain-memory-open.js");

// A Vertex credential is present in every case: it alone must not turn the embedder on.
const credentialEnv = { GOOGLE_APPLICATION_CREDENTIALS: "/abs/sa.json", GOOGLE_CLOUD_PROJECT: "p" };

afterEach(() => {
  vi.restoreAllMocks();
  resolveDefaultEmbedder.mockClear();
});

function captureOpen() {
  return vi.spyOn(SqliteBrainMemoryBackend, "open").mockResolvedValue({} as SqliteBrainMemoryBackend);
}

describe("openSqliteBrainMemory: the Vertex embedder is opt-in", () => {
  it("does not resolve it from a credential alone; the store keeps its lexical default", async () => {
    const open = captureOpen();
    await openSqliteBrainMemory(":memory:", { env: credentialEnv });
    expect(resolveDefaultEmbedder).not.toHaveBeenCalled();
    expect(open.mock.calls[0]?.[1]).not.toHaveProperty("embed");
  });

  it("resolves it and wires the embed port when OMEGA_SEMANTIC_RECALL=1", async () => {
    const open = captureOpen();
    await openSqliteBrainMemory(":memory:", { env: { ...credentialEnv, OMEGA_SEMANTIC_RECALL: "1" } });
    expect(resolveDefaultEmbedder).toHaveBeenCalledTimes(1);
    expect(open.mock.calls[0]?.[1]).toHaveProperty("embed");
  });

  it("an explicit embedder is used without the opt-in", async () => {
    const open = captureOpen();
    await openSqliteBrainMemory(":memory:", { env: credentialEnv, embedder: stubEmbedder });
    expect(resolveDefaultEmbedder).not.toHaveBeenCalled();
    expect(open.mock.calls[0]?.[1]).toHaveProperty("embed");
  });
});
