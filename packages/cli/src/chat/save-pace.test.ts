import { InMemoryDurableRunStore, type DurableRunPatch } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InstructionFileEvents } from "./instruction-file-events.js";
import { restAfterWrite } from "./save-pace.js";
import {
  afterPendingToolOutputs,
  persistToolOutputArtifact,
  restoreToolOutputArtifacts,
  type StoredToolOutputArtifact,
} from "./tui/tool-output-artifacts.js";

const card = (n: number): StoredToolOutputArtifact => ({
  artifactId: `card-${n}`,
  name: "file_read",
  state: "ok",
  outputPath: `/store/tool-output/chat/${n}.txt`,
  detail: `f${n}.txt`,
  output: `text ${n}`,
  raw: `raw ${n}`,
});

/** A store whose writes take `ms`, as those of a long chat do. */
const slowStore = async (ms: () => number) => {
  const store = new InMemoryDurableRunStore();
  const record = await store.create({
    agent: { id: "chat", name: "Chat", instructions: "", model: "fixture" },
    input: { input: "" },
  });
  const update = store.update.bind(store);
  const write = vi
    .spyOn(store, "update")
    .mockImplementation(async (id: string, patch: DurableRunPatch) => {
      await vi.advanceTimersByTimeAsync(ms());
      return update(id, patch);
    });
  return { store, id: record.id, sessionId: record.sessionId, record, write };
};

describe("saving with every step", () => {
  afterEach(() => vi.useRealTimers());

  it("rests after a long write, not after a short one", () => {
    expect(restAfterWrite(30)).toBe(0);
    expect(restAfterWrite(300)).toBe(6_000);
    expect(restAfterWrite(30_000)).toBe(60_000);
  });

  it("writes the cards of many steps together once a write takes long, and loses none", async () => {
    vi.useFakeTimers();
    const { store, id, write } = await slowStore(() => 200);
    const saved: Promise<void>[] = [persistToolOutputArtifact(store, id, card(0))];
    await vi.advanceTimersByTimeAsync(1_000);
    for (let n = 1; n < 100; n += 1) {
      saved.push(persistToolOutputArtifact(store, id, card(n)));
      await vi.advanceTimersByTimeAsync(100);
    }
    await vi.advanceTimersByTimeAsync(60_000);
    await Promise.all(saved);
    expect(write.mock.calls.length).toBeLessThanOrEqual(6);
    expect(restoreToolOutputArtifacts((await store.get(id))!).map((row) => row.artifactId)).toEqual(
      Array.from({ length: 100 }, (_, n) => `card-${n}`),
    );
  });

  it("does not let a deletion wait for the rest", async () => {
    vi.useFakeTimers();
    const { store, id } = await slowStore(() => 300);
    await persistToolOutputArtifact(store, id, card(0));
    void persistToolOutputArtifact(store, id, card(1));
    await vi.advanceTimersByTimeAsync(10);
    let seen: number | undefined;
    const work = afterPendingToolOutputs(store, id, async () => {
      seen = restoreToolOutputArtifacts((await store.get(id))!).length;
    });
    await vi.advanceTimersByTimeAsync(700);
    await work;
    expect(seen).toBe(2);
  });

  it("keeps the text of the newest 200 cards in the saved chat, and of older ones the file", async () => {
    const { store, id } = await slowStore(() => 0);
    vi.mocked(store.update).mockRestore();
    for (let n = 0; n < 230; n += 1) void persistToolOutputArtifact(store, id, card(n));
    await afterPendingToolOutputs(store, id, async () => {});
    const rows = restoreToolOutputArtifacts((await store.get(id))!);
    expect(rows).toHaveLength(230);
    expect(
      rows
        .filter((row) => row.output !== undefined)
        .map((row) => row.artifactId)
        .at(0),
    ).toBe("card-30");
    expect(rows[0]).toEqual({
      artifactId: "card-0",
      name: "file_read",
      state: "ok",
      outputPath: "/store/tool-output/chat/0.txt",
      detail: "f0.txt",
    });
  });

  it("writes the names of read files together once a write takes long", async () => {
    vi.useFakeTimers();
    const { store, id, sessionId, record, write } = await slowStore(() => 100);
    const events = new InstructionFileEvents();
    events.restore(sessionId, record, store, "/work");
    for (let n = 0; n < 50; n += 1) {
      const call = { id: `c${n}`, name: "file_read", arguments: { path: `f${n}.txt` } };
      await events.record(
        sessionId,
        { id: call.id, name: call.name, ok: true, content: { path: `f${n}.txt` } },
        call,
      );
      await vi.advanceTimersByTimeAsync(20);
    }
    await vi.advanceTimersByTimeAsync(5_000);
    expect(write.mock.calls.length).toBeLessThanOrEqual(3);
    const names = Object.keys((await store.get(id))!.metadata ?? {}).filter((key) =>
      key.startsWith("instructionFileTouch:"),
    );
    expect(names).toHaveLength(50);
  });
});
