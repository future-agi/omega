import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryDurableRunStore, type DurableRunPatch, type Message } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InstructionFileEvents } from "./instruction-file-events.js";
import { restAfterWrite } from "./save-pace.js";
import {
  afterPendingToolOutputs,
  outputsNotListed,
  outputsWithoutCard,
  persistToolOutputArtifact,
  restoreToolOutputArtifacts,
  saveWaitingToolOutputs,
  toolOutputSessionDirectory,
  writeToolOutputFile,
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

  it("writes the cards of a running turn when as many are new as the saved chat holds, and the rest at the end of the turn", async () => {
    vi.useFakeTimers();
    const { store, id, write } = await slowStore(() => 0);
    const saved = async () => restoreToolOutputArtifacts((await store.get(id))!);
    for (let n = 0; n < 300; n += 1) await persistToolOutputArtifact(store, id, card(n), 1);
    expect(write.mock.calls.length).toBeLessThanOrEqual(10);
    expect((await saved()).length).toBeGreaterThanOrEqual(150);
    await saveWaitingToolOutputs(store);
    const rows = await saved();
    expect(rows.map((row) => row.artifactId)).toEqual(
      Array.from({ length: 300 }, (_, n) => `card-${n}`),
    );
    expect(rows.filter((row) => row.output !== undefined)).toHaveLength(200);
    // One that comes between two messages does not wait.
    await persistToolOutputArtifact(store, id, card(300));
    expect(await saved()).toHaveLength(301);
    await saveWaitingToolOutputs(store);
    expect(write.mock.calls.length).toBeLessThanOrEqual(12);
  });

  it("brings nothing back into a chat that another window has deleted meanwhile", async () => {
    vi.useFakeTimers({ now: 10_000 });
    const { store, id, sessionId, record } = await slowStore(() => 0);
    const folder = mkdtempSync(path.join(tmpdir(), "omega-cards-"));
    const outputs = path.join(folder, "tool-output", "chat");
    mkdirSync(outputs, { recursive: true });
    const onDisk = (n: number) => {
      const outputPath = path.join(outputs, `${n}.txt`);
      writeFileSync(outputPath, `text ${n}`);
      return { ...card(n), outputPath };
    };
    const events = new InstructionFileEvents();
    events.restore(sessionId, record, store, "/work");
    const read = async (n: number) =>
      events.record(
        sessionId,
        { id: `c${n}`, name: "file_read", ok: true, content: { path: `f${n}.txt` } },
        { id: `c${n}`, name: "file_read", arguments: {} },
      );
    try {
      for (let n = 0; n < 7; n += 1) {
        await persistToolOutputArtifact(store, id, onDisk(n), 10_000);
        await read(n);
      }
      await vi.advanceTimersByTimeAsync(1_000);
      const metadata = (await store.get(id))!.metadata ?? {};
      const names = Object.keys(metadata).filter((key) => key.startsWith("instructionFileTouch:"));
      expect(names).toHaveLength(4);
      await store.update(id, {
        metadata: { deletedAt: new Date(11_000).toISOString(), chatToolOutputArtifacts: [] },
      });
      await vi.advanceTimersByTimeAsync(1_000);
      // The turn goes on in this window: what it reads now can hold the deleted words too.
      await persistToolOutputArtifact(store, id, onDisk(7), 10_000);
      await saveWaitingToolOutputs(store);
      await events.endTurn();
      const after = (await store.get(id))!;
      expect(restoreToolOutputArtifacts(after)).toEqual([]);
      expect([4, 5, 6, 7].map((n) => existsSync(path.join(outputs, `${n}.txt`)))).toEqual([
        false,
        false,
        false,
        false,
      ]);
      expect(
        Object.keys(after.metadata ?? {}).filter((key) => key.startsWith("instructionFileTouch:")),
      ).toHaveLength(4);
      await persistToolOutputArtifact(store, id, onDisk(8), 12_000);
      expect(restoreToolOutputArtifacts((await store.get(id))!)).toHaveLength(1);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("finds the long outputs again whose card the end of the process took, and says how many it does not know", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-cards-"));
    try {
      const outputs = path.join(root, "tool-output");
      const [first, second] = ["call_1", "call_2", "call_3"].map(
        (id) => writeToolOutputFile(outputs, "chat", id, `text of ${id}`)!,
      );
      const record = {
        metadata: { chatToolOutputArtifacts: [{ ...card(1), outputPath: first!.outputPath }] },
      };
      const call = { id: "call_2", name: "file_read", arguments: { path: "notes/2.md" } };
      const steps = [
        { role: "assistant", content: "", toolCalls: [call] },
        { role: "tool", name: "file_read", toolCallId: "call_2", content: "text" },
      ] as unknown as Message[];
      const folder = toolOutputSessionDirectory(outputs, "chat");
      // The chat keeps more in its folder than long outputs.
      for (const name of ["beside.json", "printed-1798300800000-0a1b2c3d.txt", "list-1798300800000-0a1b2c3d.jsonl"])
        writeFileSync(path.join(folder, name), "{}\n");
      const { found, others } = outputsWithoutCard(record, folder, steps);
      const { artifactId, outputPath } = second!;
      const seen = { artifactId, outputPath, name: "file_read", state: "ok", detail: "notes/2.md" };
      expect(found).toEqual([seen]);
      expect(others).toBe(1);
      expect(outputsNotListed(others, folder).text).toContain(
        `1 more long output is not listed here`,
      );
      expect(outputsWithoutCard({}, path.join(outputs, "none"), steps)).toEqual({
        found: [],
        others: 0,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("removes what it wrote for a chat that was erased meanwhile", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-cards-"));
    try {
      const { store, id } = await slowStore(() => 0);
      const file = writeToolOutputFile(path.join(root, "tool-output"), "chat", "call_1", "text")!;
      vi.spyOn(store, "get").mockResolvedValue(undefined);
      await persistToolOutputArtifact(store, id, { ...card(1), outputPath: file.outputPath }, 1);
      expect(existsSync(file.outputPath)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("writes the names of read files when as many are new as the saved chat holds, and the rest at the end of the turn", async () => {
    vi.useFakeTimers();
    const { store, id, sessionId, record, write } = await slowStore(() => 0);
    const events = new InstructionFileEvents();
    events.restore(sessionId, record, store, "/work");
    for (let n = 0; n < 50; n += 1) {
      const call = { id: `c${n}`, name: "file_read", arguments: { path: `f${n}.txt` } };
      await events.record(
        sessionId,
        { id: call.id, name: call.name, ok: true, content: { path: `f${n}.txt` } },
        call,
      );
    }
    const names = async () =>
      Object.keys((await store.get(id))!.metadata ?? {}).filter((key) =>
        key.startsWith("instructionFileTouch:"),
      );
    expect(write.mock.calls.length).toBeLessThanOrEqual(7);
    expect((await names()).length).toBeGreaterThanOrEqual(25);
    await events.endTurn();
    expect(await names()).toHaveLength(50);
    await events.endTurn();
    expect(write.mock.calls.length).toBeLessThanOrEqual(8);
  });
});
