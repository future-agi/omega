import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileMemoryStore, type JsonObject, type MemoryRecord, type MemorySearchResult } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { memoryCommand, type MemoryCommandIo } from "./memory-command.js";

// Human-readable `omega memory search` rows label stored chat turns so an assistant reply does not read like a
// stored fact: (user turn), (assistant reply), or (chat turn) when the role was not recorded. `--json` output,
// ranking and the row set stay as they were. Deterministic fixtures through `memoryCommand` on a temp
// FileMemoryStore. Synthetic data only.

const WORKSPACE = "ws-search-labels";
const dirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function createStore(): Promise<{ readonly storePath: string; readonly store: FileMemoryStore }> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-search-turn-label-"));
  dirs.push(dir);
  const storePath = path.join(dir, "memory.json");
  return { storePath, store: new FileMemoryStore(storePath) };
}

async function runMemory(args: readonly string[]): Promise<{ readonly code: number; readonly stdout: string }> {
  const chunks: string[] = [];
  const io: MemoryCommandIo = {
    stdout: { write: (chunk: string) => void chunks.push(chunk) },
    stdin: (async function* () {})()
  };
  const code = await memoryCommand([...args], io);
  return { code, stdout: chunks.join("") };
}

async function runSearch(
  storePath: string,
  extraArgs: readonly string[] = []
): Promise<{ readonly code: number; readonly stdout: string }> {
  return runMemory(["search", "--store", storePath, "--query", "cobalt release", "--workspace-id", WORKSPACE, ...extraArgs]);
}

function rowFor(stdout: string, id: string): string {
  const row = stdout.trimEnd().split("\n").find((line) => line.includes(` ${id} `));
  expect(row, `expected row for ${id} in:\n${stdout}`).toBeDefined();
  return row!;
}

function rowBody(row: string): string {
  expect(row).toMatch(/^\d+\.\d{2} /u);
  return row.slice(row.indexOf(" ") + 1);
}

function makeRecord(id: string, content: string, metadata?: JsonObject): MemoryRecord {
  return {
    id,
    scope: "workspace",
    workspaceId: WORKSPACE,
    content,
    tags: [],
    importance: 0.6,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...(metadata !== undefined ? { metadata } : {})
  };
}

describe("omega memory search human turn labels", () => {
  it("labels assistant turns with (assistant reply) and user turns with (user turn) without dropping or re-ranking rows", async () => {
    const { storePath, store } = await createStore();
    const userTurn = await store.put({
      scope: "workspace",
      workspaceId: WORKSPACE,
      content: "Cobalt release window opens on Thursday.",
      tags: [],
      importance: 0.6,
      metadata: { turnRole: "user" }
    });
    const assistantTurn = await store.put({
      scope: "workspace",
      workspaceId: WORKSPACE,
      content: "Understood: cobalt release checklist is ready for review.",
      tags: [],
      importance: 0.6,
      metadata: { turnRole: "assistant" }
    });
    const plainFact = await store.put({
      scope: "workspace",
      workspaceId: WORKSPACE,
      content: "Cobalt release requires two signoffs.",
      tags: [],
      importance: 0.6,
      metadata: {}
    });

    const human = await runSearch(storePath);
    const jsonRun = await runSearch(storePath, ["--json"]);
    expect(human.code).toBe(0);
    expect(jsonRun.code).toBe(0);

    const payload = JSON.parse(jsonRun.stdout) as {
      readonly count: number;
      readonly results: ReadonlyArray<{ readonly record: MemoryRecord }>;
    };
    expect(payload.count).toBe(3);

    // RED at base: rows print without the turn-role suffix.
    expect(rowBody(rowFor(human.stdout, assistantTurn.id))).toBe(
      `${assistantTurn.id} ${assistantTurn.content} (assistant reply)`
    );
    expect(rowBody(rowFor(human.stdout, userTurn.id))).toBe(
      `${userTurn.id} ${userTurn.content} (user turn)`
    );
    expect(rowBody(rowFor(human.stdout, plainFact.id))).toBe(
      `${plainFact.id} ${plainFact.content}`
    );

    const humanOrder = human.stdout
      .trimEnd()
      .split("\n")
      .filter((line) => /^\d+\.\d{2} /u.test(line))
      .map((line) => line.split(" ")[1]);
    expect(humanOrder).toEqual(payload.results.map((result) => result.record.id));
  });

  it("labels a chat turn with no recorded role (chat turn): a turn checkpoint and a runtime turn written with echo demotion off", async () => {
    const { storePath, store } = await createStore();
    // The shape `omega chat` writes for a turn checkpoint (chat/turn-checkpoint.ts): no turnRole, the checkpointSource mark.
    const checkpoint = await store.put({
      scope: "workspace",
      workspaceId: WORKSPACE,
      content: "Cobalt release notes go out after the smoke test.",
      tags: ["conversation", "project"],
      importance: 0.4,
      metadata: {
        runId: "run-checkpoint-1",
        sessionId: "session-checkpoint-1",
        projectId: WORKSPACE,
        checkpointSource: "omega-chat/turn-checkpoint"
      }
    });
    // A runtime automatic turn with echo demotion off: session scope, the run id and the conversation tag, no turnRole.
    const runtimeTurn = await store.put({
      scope: "session",
      workspaceId: WORKSPACE,
      sessionId: "session-echo-off-1",
      content: "Cobalt release owner is the platform team.",
      tags: ["conversation"],
      importance: 0.4,
      metadata: { runId: "run-echo-off-1" }
    });
    // A record with the conversation tag but no run id is not a chat turn by the erase recogniser.
    const taggedFact = await store.put({
      scope: "workspace",
      workspaceId: WORKSPACE,
      content: "Cobalt release retro is on Friday.",
      tags: ["conversation"],
      importance: 0.4,
      metadata: {}
    });

    const human = await runSearch(storePath, ["--session-id", "session-echo-off-1"]);
    expect(human.code).toBe(0);
    // RED at base: rows print without the chat-turn suffix.
    expect(rowBody(rowFor(human.stdout, checkpoint.id))).toBe(`${checkpoint.id} ${checkpoint.content} (chat turn)`);
    expect(rowBody(rowFor(human.stdout, runtimeTurn.id))).toBe(`${runtimeTurn.id} ${runtimeTurn.content} (chat turn)`);
    expect(rowBody(rowFor(human.stdout, taggedFact.id))).toBe(`${taggedFact.id} ${taggedFact.content}`);
  });

  it("adds no label to a record put by hand with `omega memory put`", async () => {
    const { storePath } = await createStore();
    const put = await runMemory([
      "put",
      "--store",
      storePath,
      "--content",
      "Cobalt release freeze starts Monday.",
      "--importance",
      "0.7",
      "--workspace-id",
      WORKSPACE,
      "--json"
    ]);
    expect(put.code).toBe(0);
    const putRecord = (JSON.parse(put.stdout) as { readonly record?: MemoryRecord }).record
      ?? (JSON.parse(put.stdout) as MemoryRecord);
    expect(typeof putRecord.id).toBe("string");

    const human = await runSearch(storePath);
    expect(human.code).toBe(0);
    expect(rowBody(rowFor(human.stdout, putRecord.id))).toBe(`${putRecord.id} Cobalt release freeze starts Monday.`);
  });

  it("adds no label to facts with no turnRole or an unrecognised turnRole value", async () => {
    const { storePath, store } = await createStore();
    const records = [
      await store.put({
        scope: "workspace",
        workspaceId: WORKSPACE,
        content: "Cobalt release plain fact without metadata.",
        tags: [],
        importance: 0.6
      }),
      await store.put({
        scope: "workspace",
        workspaceId: WORKSPACE,
        content: "Cobalt release plain fact with empty metadata.",
        tags: [],
        importance: 0.6,
        metadata: {}
      }),
      await store.put({
        scope: "workspace",
        workspaceId: WORKSPACE,
        content: "Cobalt release system role note.",
        tags: [],
        importance: 0.6,
        metadata: { turnRole: "system" }
      }),
      await store.put({
        scope: "workspace",
        workspaceId: WORKSPACE,
        content: "Cobalt release uppercase role note.",
        tags: [],
        importance: 0.6,
        metadata: { turnRole: "USER" }
      }),
      await store.put({
        scope: "workspace",
        workspaceId: WORKSPACE,
        content: "Cobalt release empty role note.",
        tags: [],
        importance: 0.6,
        metadata: { turnRole: "" }
      }),
      await store.put({
        scope: "workspace",
        workspaceId: WORKSPACE,
        content: "Cobalt release numeric role note.",
        tags: [],
        importance: 0.6,
        metadata: { turnRole: 1 }
      }),
      await store.put({
        scope: "workspace",
        workspaceId: WORKSPACE,
        content: "Cobalt release null role note.",
        tags: [],
        importance: 0.6,
        metadata: { turnRole: null }
      })
    ];

    const human = await runSearch(storePath);
    expect(human.code).toBe(0);
    for (const record of records) {
      const row = rowFor(human.stdout, record.id);
      expect(rowBody(row)).toBe(`${record.id} ${record.content}`);
      expect(row).not.toContain("(user turn)");
      expect(row).not.toContain("(assistant reply)");
      expect(row).not.toContain("(chat turn)");
    }
  });

  it("keeps --json output identical in structure and bytes with no added fields or label text", async () => {
    const { storePath, store } = await createStore();
    const plainFact = await store.put({
      scope: "workspace",
      workspaceId: WORKSPACE,
      content: "Cobalt release requires two signoffs.",
      tags: [],
      importance: 0.6,
      metadata: {}
    });
    const userTurn = await store.put({
      scope: "workspace",
      workspaceId: WORKSPACE,
      content: "Cobalt release window opens on Thursday.",
      tags: [],
      importance: 0.6,
      metadata: { turnRole: "user" }
    });
    const assistantTurn = await store.put({
      scope: "workspace",
      workspaceId: WORKSPACE,
      content: "Understood: cobalt release checklist is ready for review.",
      tags: [],
      importance: 0.6,
      metadata: { turnRole: "assistant" }
    });

    const jsonRun = await runSearch(storePath, ["--json"]);
    expect(jsonRun.code).toBe(0);
    expect(jsonRun.stdout).not.toContain("(user turn)");
    expect(jsonRun.stdout).not.toContain("(assistant reply)");
    expect(jsonRun.stdout).not.toContain("(chat turn)");

    const payload = JSON.parse(jsonRun.stdout) as {
      readonly store: string;
      readonly query: string;
      readonly count: number;
      readonly results: ReadonlyArray<{ readonly score: number; readonly record: MemoryRecord }>;
    };
    expect(Object.keys(payload).sort()).toEqual(["count", "query", "results", "store"]);
    expect(payload.count).toBe(3);

    const plainRow = payload.results.find((row) => row.record.id === plainFact.id);
    const userRow = payload.results.find((row) => row.record.id === userTurn.id);
    const assistantRow = payload.results.find((row) => row.record.id === assistantTurn.id);
    expect(plainRow).toBeDefined();
    expect(userRow).toBeDefined();
    expect(assistantRow).toBeDefined();

    const plainRowKeys = Object.keys(plainRow!).sort();
    const plainRecordKeys = Object.keys(plainRow!.record).sort();
    expect(Object.keys(userRow!).sort()).toEqual(plainRowKeys);
    expect(Object.keys(assistantRow!).sort()).toEqual(plainRowKeys);
    expect(Object.keys(userRow!.record).sort()).toEqual(plainRecordKeys);
    expect(Object.keys(assistantRow!.record).sort()).toEqual(plainRecordKeys);
    expect(userRow!.record.content).toBe(userTurn.content);
    expect(assistantRow!.record.content).toBe(assistantTurn.content);

    const stubResults: MemorySearchResult[] = [
      { score: 5.5, record: makeRecord("mem_user_stub", "Cobalt release user turn", { turnRole: "user" }) },
      { score: 5.1, record: makeRecord("mem_assistant_stub", "Cobalt release assistant turn", { turnRole: "assistant" }) },
      {
        score: 4.9,
        record: makeRecord("mem_checkpoint_stub", "Cobalt release checkpoint turn", {
          runId: "run-stub-1",
          checkpointSource: "omega-chat/turn-checkpoint"
        })
      },
      { score: 4.8, record: makeRecord("mem_plain_stub", "Cobalt release plain fact", {}) }
    ];
    vi.spyOn(FileMemoryStore.prototype, "search").mockResolvedValueOnce(stubResults);

    const stubJson = await runSearch(storePath, ["--json"]);
    expect(stubJson.code).toBe(0);
    expect(stubJson.stdout).toBe(
      `${JSON.stringify({
        store: storePath,
        query: "cobalt release",
        count: stubResults.length,
        results: stubResults
      }, null, 2)}\n`
    );
  });

  it("ignores turnRole and chat-turn marks defined as an accessor or inherited value (own data only)", async () => {
    const { storePath, store } = await createStore();
    const plainWithMeta = await store.put({
      scope: "workspace",
      workspaceId: WORKSPACE,
      content: "Cobalt release note with empty metadata.",
      tags: [],
      importance: 0.6,
      metadata: {}
    });
    const plainNoMeta = await store.put({
      scope: "workspace",
      workspaceId: WORKSPACE,
      content: "Cobalt release note without metadata.",
      tags: [],
      importance: 0.6
    });

    // Inherited data properties on Object.prototype must not label plain records.
    for (const [field, value] of [["turnRole", "assistant"], ["checkpointSource", "omega-chat/turn-checkpoint"]] as const) {
      let protoDataOut: { readonly code: number; readonly stdout: string };
      Object.defineProperty(Object.prototype, field, { value, configurable: true, writable: true });
      try {
        protoDataOut = await runSearch(storePath);
      } finally {
        Reflect.deleteProperty(Object.prototype, field);
      }
      expect(protoDataOut.code).toBe(0);
      expect(rowBody(rowFor(protoDataOut.stdout, plainWithMeta.id))).toBe(
        `${plainWithMeta.id} ${plainWithMeta.content}`
      );
      expect(rowBody(rowFor(protoDataOut.stdout, plainNoMeta.id))).toBe(
        `${plainNoMeta.id} ${plainNoMeta.content}`
      );
    }

    // Inherited accessor on Object.prototype must not be invoked and must not label plain records.
    let protoGetterCalls = 0;
    let protoGetterOut: { readonly code: number; readonly stdout: string };
    Object.defineProperty(Object.prototype, "turnRole", {
      get() {
        protoGetterCalls += 1;
        return "user";
      },
      configurable: true
    });
    try {
      protoGetterOut = await runSearch(storePath);
    } finally {
      Reflect.deleteProperty(Object.prototype, "turnRole");
    }
    expect(protoGetterOut.code).toBe(0);
    expect(protoGetterCalls).toBe(0);
    expect(rowBody(rowFor(protoGetterOut.stdout, plainWithMeta.id))).toBe(
      `${plainWithMeta.id} ${plainWithMeta.content}`
    );
    expect(rowBody(rowFor(protoGetterOut.stdout, plainNoMeta.id))).toBe(
      `${plainNoMeta.id} ${plainNoMeta.content}`
    );

    // Own accessor on metadata.turnRole, custom-prototype inherited turnRole, and inherited
    // Object.prototype.metadata must all be ignored while own-data turnRole still labels.
    let ownGetterCalls = 0;
    const accessorMeta: JsonObject = {};
    Object.defineProperty(accessorMeta, "turnRole", {
      get() {
        ownGetterCalls += 1;
        return "assistant";
      },
      enumerable: true,
      configurable: true
    });
    const inheritedMeta = Object.create({ turnRole: "user" }) as JsonObject;
    const syntheticResults: MemorySearchResult[] = [
      { score: 5.0, record: makeRecord("mem_accessor", "Cobalt release accessor turn", accessorMeta) },
      { score: 4.5, record: makeRecord("mem_inherited", "Cobalt release inherited turn", inheritedMeta) },
      { score: 4.0, record: makeRecord("mem_no_meta", "Cobalt release no-metadata fact") },
      { score: 3.5, record: makeRecord("mem_own_user", "Cobalt release own-data user turn", { turnRole: "user" }) }
    ];
    vi.spyOn(FileMemoryStore.prototype, "search").mockResolvedValueOnce(syntheticResults);

    let syntheticOut: { readonly code: number; readonly stdout: string };
    Object.defineProperty(Object.prototype, "metadata", {
      value: { turnRole: "assistant", checkpointSource: "omega-chat/turn-checkpoint" },
      configurable: true,
      writable: true
    });
    try {
      syntheticOut = await runSearch(storePath);
    } finally {
      Reflect.deleteProperty(Object.prototype, "metadata");
    }

    expect(syntheticOut.code).toBe(0);
    expect(ownGetterCalls).toBe(0);
    expect(rowBody(rowFor(syntheticOut.stdout, "mem_accessor"))).toBe(
      "mem_accessor Cobalt release accessor turn"
    );
    expect(rowBody(rowFor(syntheticOut.stdout, "mem_inherited"))).toBe(
      "mem_inherited Cobalt release inherited turn"
    );
    expect(rowBody(rowFor(syntheticOut.stdout, "mem_no_meta"))).toBe(
      "mem_no_meta Cobalt release no-metadata fact"
    );
    // Positive control on the same spied search path (RED at base).
    expect(rowBody(rowFor(syntheticOut.stdout, "mem_own_user"))).toBe(
      "mem_own_user Cobalt release own-data user turn (user turn)"
    );
  });
});
