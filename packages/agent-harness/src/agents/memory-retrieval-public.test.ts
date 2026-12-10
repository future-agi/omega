// NOT_RUN. Cloud-only red-first control; imports only public APIs, including on the RC1 base.
// The ONE runtime must install its reviewed per-process/thread socket preload before Vitest.
import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { MemoryEmbeddingKind, ModelRequest } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { createOmegaAgent, createOmegaAgentMemoryGate } from "./index.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

it("RED-FIRST public memory.retrieval reaches the supplied embedder and recalls the paraphrase", async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "mem1-public-"))); roots.push(root);
  const gate = createOmegaAgentMemoryGate([{ scope: "notes", sessionId: "fixture", rights: ["read", "write"] }]);
  const embed = vi.fn((text: string, _kind?: MemoryEmbeddingKind) => /Canines|puppy/i.test(text) ? [1, 0] : [0, 1]);
  const commands = [
    { name: "memory_remember", arguments: { content: "Citrus grows in orchards." } },
    { name: "memory_remember", arguments: { content: "Canines enjoy fetching sticks." } },
    { name: "memory_recall", arguments: { query: "puppy", limit: 1 } }
  ];
  let recalled = "";
  const respond = vi.fn((request: ModelRequest, { call }: { call: number }) => {
    if (call <= commands.length) return { toolCalls: [{ ...commands[call - 1]!, id: `public-${call}` }] };
    recalled = String(request.messages.find((m) => m.role === "tool" && m.toolCallId === "public-3")?.content ?? "");
    return "done";
  });
  const provider = functionModel({ respond }), generate = vi.spyOn(provider, "generate");
  // The intermediate object deliberately compiles on RC1: its runtime ignores the unknown option.
  // A missing helper import or type error is NOT the expected red.
  const memory = { scope: "notes", gate, retrieval: { embedder: { id: "mem1-public-fixture", embed } } };
  const handle = await createOmegaAgent({ provider, workspaceRoot: root, env: {}, memory,
    approval: (request) => request.toolName === "memory_remember" });
  try {
    const result = await handle.run({ task: "Execute the memory fixture.", sessionId: "fixture" });
    expect(result.status).toBe("completed"); expect(result.toolCalls).toBe(3);
    expect(generate).toHaveBeenCalledTimes(4); expect(respond).toHaveBeenCalledTimes(4);
    expect(embed).toHaveBeenCalledWith("puppy", "query");
    expect(embed.mock.calls.filter(([, kind]) => kind === "document")).toHaveLength(2);
    expect(JSON.parse(recalled).results.map((r: { content: string }) => r.content)).toEqual(["Canines enjoy fetching sticks."]);
  } finally { await handle.close(); }
});

it("RED-FIRST invalid retrieval is rejected before public provider dispatch", async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "mem1-invalid-"))); roots.push(root);
  const provider = functionModel({ respond: () => "must not run" });
  const memory = { scope: "notes", gate: createOmegaAgentMemoryGate(), retrieval: { embedder: { id: "", embed: () => [1] } } };
  let handle: Awaited<ReturnType<typeof createOmegaAgent>> | undefined;
  try {
    await expect(createOmegaAgent({ provider, workspaceRoot: root, env: {}, memory }).then((value) => { handle = value; return value; }))
      .rejects.toThrow(/^memory\.retrieval requires only/);
  } finally { await handle?.close(); }
  expect(provider.calls).toBe(0);
});
