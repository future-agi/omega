import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FileDurableRunStore, InMemoryDurableRunStore } from "./runs.js";
import { SqliteDurableRunStore } from "./sqlite.js";
import type { AgentSpec, RunOutput } from "./types.js";

const agent: AgentSpec = { id: "w4-mutations", name: "Mutation fixture", instructions: "Synthetic work.", model: "synthetic" };
const directories: string[] = [];
const opened = new Set<SqliteDurableRunStore>();
type Backend = "memory" | "file-one-handle" | "file-two-handles" | "sqlite-one-handle" | "sqlite-two-handles";

function output(sessionId: string): RunOutput {
  return {
    id: "synthetic-output", agentId: agent.id, sessionId, traceId: "synthetic-trace",
    content: "The completed result", messages: [], toolResults: [], learningItems: [], memoriesWritten: []
  };
}

async function fixture(backend: Backend) {
  if (backend === "memory") {
    const store = new InMemoryDurableRunStore();
    return { store, peer: store, reopen: async () => store };
  }
  const directory = await mkdtemp(join(tmpdir(), "omega-w4-mutations-"));
  directories.push(directory);
  if (backend === "file-one-handle" || backend === "file-two-handles") {
    const file = join(directory, "runs.json"), store = new FileDurableRunStore(file);
    return { store, peer: backend === "file-two-handles" ? new FileDurableRunStore(file) : store, reopen: async () => new FileDurableRunStore(file) };
  }
  const database = join(directory, "runs.sqlite");
  const open = async () => {
    const store = await SqliteDurableRunStore.open(database);
    opened.add(store);
    return store;
  };
  const store = await open();
  const peer = backend === "sqlite-two-handles" ? await open() : store;
  return {
    store, peer,
    reopen: async () => {
      for (const handle of new Set([store, peer])) {
        handle.close();
        opened.delete(handle);
      }
      return open();
    }
  };
}

afterEach(async () => {
  for (const store of opened) store.close();
  opened.clear();
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

for (const backend of ["memory", "file-one-handle", "file-two-handles", "sqlite-one-handle", "sqlite-two-handles"] as const) {
  describe(`W4-A09-1 concurrent durable mutations (${backend})`, () => {
    it("retains completion and its output when metadata is acknowledged concurrently, including after reopen", async () => {
      const { store, peer, reopen } = await fixture(backend);
      const queued = await store.create({ agent, input: { input: "save my result" }, metadata: { retained: true } });
      await store.claim(queued.id, { status: "running", startedAt: "2026-11-09T00:00:00.000Z" });
      const result = output(queued.sessionId);
      // Both public calls start before either is awaited. At BASE they capture the same
      // running snapshot, and the metadata write restores running and discards the output.
      await Promise.all([
        store.update(queued.id, { status: "succeeded", output: result }),
        peer.update(queued.id, { metadata: { progress: "done" } })
      ]);
      const reader = await reopen();
      expect(await reader.get(queued.id)).toMatchObject({
        status: "succeeded", output: result, metadata: { retained: true, progress: "done" }
      });
      expect((await reader.list("succeeded")).map((record) => record.id)).toEqual([queued.id]);
      expect(await reader.list("running")).toEqual([]);
    });

    it("retains every acknowledged concurrent checkpoint, including after reopen", async () => {
      const { store, peer, reopen } = await fixture(backend);
      const queued = await store.create({ agent, input: { input: "save both steps" } });
      await store.claim(queued.id, { status: "running", startedAt: "2026-11-09T00:00:00.000Z" });
      const acknowledged = await Promise.all([
        store.checkpoint(queued.id, { status: "running", reason: "first step", metadata: { step: 1 } }),
        peer.checkpoint(queued.id, { status: "running", reason: "second step", metadata: { step: 2 } })
      ]);
      const reader = await reopen();
      const saved = await reader.get(queued.id);
      expect(saved?.checkpoints.map((checkpoint) => checkpoint.reason)).toEqual(["first step", "second step"]);
      expect(saved?.checkpoints.map((checkpoint) => checkpoint.id)).toEqual(
        acknowledged.map((record) => record.checkpoints.at(-1)?.id)
      );
      expect(saved?.status).toBe("running");
    });

    it("preserves both completion and a simultaneous checkpoint", async () => {
      const { store, peer, reopen } = await fixture(backend);
      const queued = await store.create({ agent, input: { input: "complete with an audit step" } });
      await store.claim(queued.id, { status: "running", startedAt: "2026-11-09T00:00:00.000Z" });
      const result = output(queued.sessionId);
      await Promise.all([
        store.update(queued.id, { status: "succeeded", output: result }),
        peer.checkpoint(queued.id, { status: "running", reason: "last step acknowledged" })
      ]);
      const reader = await reopen();
      expect(await reader.get(queued.id)).toMatchObject({
        status: "succeeded", output: result, checkpoints: [{ reason: "last step acknowledged" }]
      });
    });
  });
}
