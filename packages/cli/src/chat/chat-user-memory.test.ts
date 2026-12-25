import { spawn } from "node:child_process";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  FileMemoryStore,
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  recordActionEpisode,
  recordOperationalLesson,
  saveProceduralPlaybook,
  type LivingTenantBinding,
  type MemoryRecord,
  type MemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
} from "@omega/core";
import { createMockEmergenceProvider } from "@omega/core/testing";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { memoryCommand } from "../memory-command.js";
import type { SocietyBrain } from "../society/brain.js";
import { CHAT_AGENT_ID } from "./agent-runtime.js";
import {
  chatUserMayUse,
  countNamedUserRecords,
  unfilteredChatMemory,
  withChatUserBrain,
  withChatUserMemory,
} from "./chat-user-memory.js";
import { InMemoryScheduledTaskStore, type ScheduledTask } from "./scheduler.js";
import { userScheduledTaskStore } from "./scheduler-store.js";
import {
  createTrajectDbBridge,
  defaultTrajectDbStorePath,
  earlierTrajectoryUserId,
  trajectoryWorkspace,
  type TrajectDbRemoteTransport,
} from "./trajectdb-bridge.js";
import {
  eraseSessionTrajectories,
  findUserTrajectories,
  rowSession,
} from "./trajectory-erasure.js";
import { deletedTurnIds } from "./deleted-chat-turns.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import type { TuiEventHandlers, TuiStatus } from "./tui/types.js";

// What one user of `omega chat --user <id>` says reaches that user's chats only. Stub models that keep every request;
// no network and no live provider. Synthetic data only.

const PROJECT = "acme";
const WORD = "Biscuit";
const PROMPT = `Write notes.txt about my dog ${WORD} with the write tool, please.`;
const scratch = mkdtempSync(path.join(tmpdir(), "omega-chat-user-memory-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => {
  vi.unstubAllEnvs();
});

const tenant = (
  ownerId?: string,
  scope: LivingTenantBinding["scope"] = "workspace",
): LivingTenantBinding => ({
  ...(scope !== undefined ? { scope } : {}),
  workspaceId: PROJECT,
  agentId: CHAT_AGENT_ID,
  ...(ownerId !== undefined ? { ownerId } : {}),
  strict: false,
});

const episode = (goal: string, episodeId: string) => ({
  episodeId,
  goal,
  outcome: "success" as const,
  resolution: `Done: ${goal}`,
  actions: [{ tool: "file_write", status: "ok" as const, argsSummary: "notes.txt", durationMs: 5 }],
});

/** What an earlier release left in the shared store after a chat of `owner`: every record names the user, at a shared scope. */
async function earlierReleaseRecords(
  store: MemoryStore,
  owner: string | undefined,
  word = WORD,
): Promise<void> {
  const place = {
    workspaceId: PROJECT,
    agentId: CHAT_AGENT_ID,
    ...(owner !== undefined ? { ownerId: owner } : {}),
  };
  await recordActionEpisode(
    store,
    tenant(owner),
    episode(`Write notes about ${word} the dog`, `ep-${owner ?? "none"}-${word}`),
  );
  await saveProceduralPlaybook(store, tenant(owner), {
    skillId: `skill-${word}`,
    title: `Notes about ${word}`,
    description: `How to write notes about ${word}`,
    triggerConditions: [`notes about ${word}`],
    steps: [`write notes about ${word}`],
    pitfallsToAvoid: [],
    verificationChecks: ["read the file"],
    provenanceEpisodeIds: [`ep-${owner ?? "none"}-${word}`],
    tags: [],
    status: "promoted",
    version: 1,
    confidence: 0.9,
    fingerprint: `fp-${owner ?? "none"}-${word}`,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  } as unknown as Parameters<typeof saveProceduralPlaybook>[2]);
  await recordOperationalLesson(store, {
    content: `AVOID: file_write failed for ${word}`,
    tags: ["failure"],
    importance: 0.6,
    ...place,
  });
  await store.put({
    scope: "workspace",
    kind: "semantic",
    content: `Dream summary: the dog is ${word}`,
    tags: ["dream-consolidated"],
    importance: 0.8,
    ...place,
    metadata: {
      consolidatedFrom: ["a", "b"],
      omegaRetentionClass: "derived",
      dreamId: "dream-1",
      dreamPhase: 1,
    },
  });
}

const stores: ReadonlyArray<readonly [string, () => MemoryStore]> = [
  ["in memory", () => new InMemoryMemoryStore()],
  [
    "file",
    () =>
      new FileMemoryStore(
        path.join(mkdtempSync(path.join(scratch, "store-")), "chat-memory.json"),
        { graph: true },
      ),
  ],
];

const ask = {
  text: `notes about ${WORD} the dog`,
  scopes: ["workspace", "agent", "user"] as const,
  workspaceId: PROJECT,
  agentId: CHAT_AGENT_ID,
};

describe.each(stores)("the memory a chat may read (%s store)", (_name, open) => {
  it("a store without owners reads the same with and without the view", async () => {
    const store = open();
    await earlierReleaseRecords(store, undefined);
    const view = withChatUserMemory(store, undefined);
    const query = { ...ask, scopes: [...ask.scopes] };
    expect(await view.list()).toEqual(await store.list());
    expect((await view.list()).length).toBe(4);
    const plain = (rows: Awaited<ReturnType<MemoryStore["search"]>>): unknown[] =>
      rows.map((hit) => hit.record.id);
    expect(plain(await view.search(query))).toEqual(plain(await store.search(query)));
  });

  it("what an earlier release stored for a user is read by that user's chat only, whatever the query asks", async () => {
    const store = open();
    await earlierReleaseRecords(store, "dana");
    await store.put({
      scope: "workspace",
      workspaceId: PROJECT,
      content: `The project mascot is a cat, not ${WORD}.`,
      tags: [],
      importance: 0.5,
    });
    for (const user of [undefined, "lee"]) {
      const view = withChatUserMemory(store, user);
      expect((await view.list()).map((record) => record.ownerId)).toEqual([undefined]);
      for (const query of [
        { ...ask, scopes: [...ask.scopes] },
        { ...ask, scopes: [...ask.scopes], ownerId: "dana" },
      ]) {
        expect((await view.search(query)).map((hit) => hit.record.ownerId)).toEqual([undefined]);
      }
    }
    expect(
      (await withChatUserMemory(store, "dana").list()).filter(
        (record) => record.ownerId === "dana",
      ),
    ).toHaveLength(4);
  });

  it("a model that chooses among the found records is shown none of another user's", async () => {
    const store = open(),
      shown: string[] = [];
    for (let index = 0; index < 8; index += 1) {
      await store.put({
        scope: "workspace",
        workspaceId: PROJECT,
        ownerId: "dana",
        content: `${WORD} the dog likes notes ${index}`,
        tags: [],
        importance: 0.9,
      });
      await store.put({
        scope: "workspace",
        workspaceId: PROJECT,
        content: `Shared notes about the dog house ${index}`,
        tags: [],
        importance: 0.5,
      });
    }
    await recordActionEpisode(
      store,
      tenant("dana"),
      episode(`Write notes about ${WORD} the dog`, "ep-dana"),
    );
    await saveProceduralPlaybook(store, tenant(), {
      skillId: "no-owner",
      title: "Notes about the dog",
      description: `Notes about ${WORD} the dog`,
      triggerConditions: ["notes"],
      steps: ["write"],
      pitfallsToAvoid: [],
      verificationChecks: ["read"],
      provenanceEpisodeIds: ["ep-dana"],
      tags: [],
      status: "promoted",
      version: 1,
      confidence: 0.9,
      fingerprint: "fp-no-owner",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    } as unknown as Parameters<typeof saveProceduralPlaybook>[2]);
    const selector = {
      select: async (request: unknown) => {
        shown.push(JSON.stringify(request));
        return { text: "[m1]" };
      },
    };
    const chosen = async (memory: MemoryStore): Promise<string> => {
      const search = memory.search.bind(memory) as unknown as (
        query: unknown,
        selection: unknown,
      ) => ReturnType<MemoryStore["search"]>;
      await search(
        {
          text: "notes about the dog",
          scopes: ["workspace"],
          workspaceId: PROJECT,
          limit: 2,
          retrieval: { answerTimeSelection: true, selectionPool: 100 },
        },
        { selector },
      );
      return shown.splice(0).join("\n");
    };
    for (const user of [undefined, "lee"]) {
      const request = await chosen(withChatUserMemory(store, user));
      expect(request).toContain("Shared notes about the dog house");
      expect(request).not.toContain(WORD);
    }
    expect(await chosen(withChatUserMemory(store, "dana"))).toContain(WORD);
    expect(await chosen(store), "the store itself answers a program as before").toContain(WORD);
  });

  it("finds the project's record behind any number of better matching ones of another user", async () => {
    const store = open();
    for (let index = 0; index < 120; index += 1) {
      await store.put({
        scope: "workspace",
        workspaceId: PROJECT,
        ownerId: "dana",
        content: `${WORD} the dog likes notes ${index}`,
        tags: [],
        importance: 0.9,
      });
    }
    await store.put({
      scope: "workspace",
      workspaceId: PROJECT,
      content: `A note about ${WORD}, shared by everybody`,
      tags: [],
      importance: 0.1,
    });
    const found = await withChatUserMemory(store, undefined).search({
      ...ask,
      scopes: ["workspace"],
      limit: 3,
    });
    expect(found.map((hit) => hit.record.content)).toEqual([
      `A note about ${WORD}, shared by everybody`,
    ]);
  }, 60_000);

  it("the bounded lookup and the blocks leave out another user's", async () => {
    const store = open() as MemoryStore & Pick<FileMemoryStore, "createBlock" | "listBlocks">;
    for (const ownerId of [undefined, "dana"]) {
      await store.put({
        scope: "workspace",
        workspaceId: PROJECT,
        ...(ownerId !== undefined ? { ownerId } : {}),
        content: `fact of ${ownerId ?? "nobody"}`,
        tags: [],
        importance: 0.5,
      });
      await store.createBlock({
        label: `block-${ownerId ?? "nobody"}`,
        scope: "workspace",
        workspaceId: PROJECT,
        ...(ownerId !== undefined ? { ownerId } : {}),
        content: `block of ${ownerId ?? "nobody"}`,
      } as Parameters<FileMemoryStore["createBlock"]>[0]);
    }
    for (const [user, expected] of [
      [undefined, ["nobody"]],
      ["lee", ["nobody"]],
      ["dana", ["dana", "nobody"]],
    ] as const) {
      const view = withChatUserMemory(store, user);
      const findLive = Reflect.get(view, Symbol.for("omega.memory.findLive")) as (
        query: object,
      ) => Promise<MemoryRecord[]>;
      const owners = (rows: readonly { readonly ownerId?: string }[]): string[] =>
        rows.map((row) => row.ownerId ?? "nobody").sort();
      expect(owners(await findLive({ allTenants: true }))).toEqual(expected);
      expect(owners(await view.listBlocks())).toEqual(expected);
    }
  });

  it("asks a store that does not know the rule once for more rows when another user's records filled the result", async () => {
    const known = open();
    const store = new Proxy(known, {
      get: (target, key) =>
        key === "search"
          ? (query: Parameters<MemoryStore["search"]>[0]) =>
              target.search(Object.fromEntries(Object.entries(query)) as typeof query)
          : (Reflect.get(target, key, target) as unknown),
    });
    for (let index = 0; index < 12; index += 1) {
      await store.put({
        scope: "workspace",
        workspaceId: PROJECT,
        ownerId: "dana",
        content: `${WORD} the dog likes notes ${index}`,
        tags: [],
        importance: 0.9,
      });
    }
    await store.put({
      scope: "workspace",
      workspaceId: PROJECT,
      content: `A note about ${WORD}, shared by everybody`,
      tags: [],
      importance: 0.1,
    });
    const found = await withChatUserMemory(store, undefined).search({
      ...ask,
      scopes: ["workspace"],
      limit: 3,
    });
    expect(found.map((hit) => hit.record.content)).toEqual([
      `A note about ${WORD}, shared by everybody`,
    ]);
  });

  it("an owner matches exactly: case, spaces, hidden characters and names like a scope are other users", async () => {
    const store = open();
    const owners = [
      "dana",
      "Dana",
      "dana ",
      "dana\u200b",
      "workspace",
      "global",
      "-",
      "__proto__",
      "undefined",
    ];
    for (const ownerId of owners)
      await store.put({
        scope: "workspace",
        workspaceId: PROJECT,
        ownerId,
        content: `fact of [${ownerId}]`,
        tags: [],
        importance: 0.5,
      });
    for (const user of owners) {
      expect(
        (await withChatUserMemory(store, user).list()).map((record) => record.content),
      ).toEqual([`fact of [${user}]`]);
    }
    expect(await withChatUserMemory(store, undefined).list()).toEqual([]);
  });

  it("the store itself answers a program as before: only the chat's view leaves a user's records out", async () => {
    const store = open();
    await earlierReleaseRecords(store, "dana");
    const read = async (memory: MemoryStore): Promise<number> =>
      (await memory.search({ ...ask, scopes: [...ask.scopes], limit: 20 })).length;
    expect(await read(store)).toBe(4);
    expect(
      await store.list(undefined, { identity: { workspaceId: PROJECT, agentId: CHAT_AGENT_ID } }),
    ).toHaveLength(4);
    expect(await read(withChatUserMemory(store, undefined))).toBe(0);
  });

  it("a playbook without an owner that was made from a user's episodes stays with nobody else", async () => {
    const store = open();
    await recordActionEpisode(store, tenant("dana"), episode(`Notes about ${WORD}`, "ep-1"));
    const playbook = (id: string, from: string[]) =>
      saveProceduralPlaybook(store, tenant(), {
        skillId: id,
        title: id,
        description: `${id} ${WORD}`,
        triggerConditions: ["notes"],
        steps: ["write"],
        pitfallsToAvoid: [],
        verificationChecks: ["read"],
        provenanceEpisodeIds: from,
        tags: [],
        status: "promoted",
        version: 1,
        confidence: 0.9,
        fingerprint: `fp-${id}`,
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      } as unknown as Parameters<typeof saveProceduralPlaybook>[2]);
    await playbook("from-dana", ["ep-1"]);
    await playbook("from-nobody-known", ["ep-gone"]);
    const titles = async (user: string | undefined): Promise<string> =>
      JSON.stringify(await withChatUserMemory(store, user).list("workspace"));
    expect(await titles(undefined)).not.toContain("from-dana");
    expect(await titles("lee")).not.toContain("from-dana");
    expect(await titles(undefined)).toContain("from-nobody-known");
    expect(await titles("dana")).toContain("from-dana");
  });

  it("passes every other member on, and gives the whole store back to an erase, through further proxies too", async () => {
    const store = open();
    await earlierReleaseRecords(store, "dana");
    const view = withChatUserMemory(store, undefined);
    const outer = new Proxy(view, {});
    expect(unfilteredChatMemory(outer)).toBe(store);
    expect(unfilteredChatMemory(store)).toBe(store);
    expect(view).toBeInstanceOf(store.constructor as new () => MemoryStore);
    // A member a store fixes in place must come back as it is: a proxy that answers with a bound copy throws.
    Object.defineProperty(store, "fixedMember", { value: () => "fixed" });
    for (const key of Reflect.ownKeys(store))
      expect(typeof Reflect.get(outer, key), String(key)).toBe(typeof Reflect.get(store, key));
    expect(await countNamedUserRecords(outer, undefined, () => true)).toBe(4);
    expect(await countNamedUserRecords(outer, "lee", () => true)).toBe(0);
    const whole = view as unknown as { exportSnapshot(options?: unknown): Promise<unknown> };
    expect(JSON.stringify(await whole.exportSnapshot())).toContain(WORD);
    const id = (await store.list())[0]!.id;
    expect(await view.delete(id)).toBe(true);
    expect((await store.list()).some((record) => record.id === id)).toBe(false);
  });
});

it("an empty owner is no user", () => {
  expect(chatUserMayUse({ ownerId: "" }, undefined)).toBe(true);
  expect(chatUserMayUse({}, "dana")).toBe(true);
  expect(chatUserMayUse({ ownerId: "dana" }, undefined)).toBe(false);
});

it("a chat with --user writes nothing to the shared brain and still reads it; a chat without one gets the brain itself", async () => {
  const written: unknown[] = [];
  const brain: SocietyBrain = {
    dir: "/brain",
    shared: true,
    recall: async () =>
      ({
        insights: ["shared"],
        verifiedSolutions: [],
        decompositions: [],
        toolNames: [],
      }) as unknown as Awaited<ReturnType<SocietyBrain["recall"]>>,
    contribute: async (item) => {
      written.push(item);
      return { written: true, reason: "ok" };
    },
  };
  expect(withChatUserBrain(brain, undefined)).toBe(brain);
  const user = withChatUserBrain(brain, "dana");
  expect((await user.contribute({} as Parameters<SocietyBrain["contribute"]>[0])).written).toBe(
    false,
  );
  expect(written).toEqual([]);
  expect(JSON.stringify(await user.recall({} as Parameters<SocietyBrain["recall"]>[0]))).toContain(
    "shared",
  );
});

describe("schedules of a folder with several users", () => {
  const task = (id: string, extra: Partial<ScheduledTask> = {}): ScheduledTask =>
    ({
      id,
      prompt: `prompt ${id}`,
      trigger: { kind: "at", at: 1 },
      status: "active",
      createdAt: 0,
      fireCount: 0,
      ...extra,
    }) as unknown as ScheduledTask;

  it("a user's task is seen by that user's chats, and a save by another chat keeps it", () => {
    const file = new InMemoryScheduledTaskStore();
    const plain = userScheduledTaskStore(file, undefined),
      dana = userScheduledTaskStore(file, "dana"),
      lee = userScheduledTaskStore(file, "lee");
    plain.save([task("shared")]);
    dana.save([...dana.load(), task("dana-1")]);
    const ids = (store: typeof plain): string[] =>
      store
        .load()
        .map((item) => item.id)
        .sort();
    expect([ids(plain), ids(dana), ids(lee)]).toEqual([
      ["shared"],
      ["dana-1", "shared"],
      ["shared"],
    ]);
    // A chat that loaded earlier saves its whole list again.
    plain.save(plain.load().map((item) => ({ ...item, fireCount: 1 })));
    lee.save([...lee.load(), task("lee-1")]);
    expect([ids(plain), ids(dana), ids(lee)]).toEqual([
      ["shared"],
      ["dana-1", "shared"],
      ["lee-1", "shared"],
    ]);
    // The shared task did not become dana's when dana saved it, and a chat without --user adds no owner.
    expect(
      file
        .load()
        .map((item) => [item.id, item.userId])
        .sort(),
    ).toEqual([
      ["dana-1", "dana"],
      ["lee-1", "lee"],
      ["shared", undefined],
    ]);
  });
});

describe("trajectories of a store file with several users", () => {
  const turn = { workspace: scratch, model: "stub", status: "completed" as const };
  const bridge = (
    storePath: string,
    env: NodeJS.ProcessEnv,
    userId?: string,
    transport?: TrajectDbRemoteTransport,
  ) =>
    createTrajectDbBridge({
      workspaceRoot: scratch,
      env,
      storePath,
      autoDetect: false,
      persistConfig: false,
      ...(userId !== undefined ? { userId } : {}),
      ...(transport !== undefined ? { transport, url: "http://127.0.0.1:1" } : {}),
    });

  it("a chat without --user is not shown a named user's turns, from the file or from a server that names no owner", async () => {
    const home = mkdtempSync(path.join(scratch, "home-")),
      env = { HOME: home, OMEGA_HOME: path.join(home, ".omega") },
      file = path.join(home, "shared.jsonl");
    const sent: unknown[] = [];
    let hits: { trace_id: string; span_id: string; rrf_score: number; preview: string }[] = [];
    const transport: TrajectDbRemoteTransport = {
      health: async () => true,
      ingest: async (_url, record) => {
        sent.push(record);
      },
      searchHybrid: async () => hits,
    };
    const dana = bridge(file, env, "dana");
    const turnOfDana = await dana.recordTurn({ ...turn, goal: `Write notes about my dog ${WORD}` });
    const own = bridge(
      path.join(home, ".omega", "trajectories", "users", "dana-x.jsonl"),
      env,
      "dana",
    );
    const elsewhere = await own.recordTurn({ ...turn, goal: `Buy food for my dog ${WORD}` });
    const plain = bridge(file, env, undefined, transport);
    await plain.probeAndConnect("http://127.0.0.1:1", { persist: false });
    await plain.recordTurn({ ...turn, goal: "Write notes about the release" });
    const span = (trace_id: string, preview: string) => ({
      trace_id,
      span_id: "s",
      rrf_score: 1,
      preview,
    });
    hits = [
      span(turnOfDana.id, `dog ${WORD}`),
      span(elsewhere.id, `food ${WORD}`),
      span("feedfeedfeedfeed", "a trace without an owner"),
    ];
    const found = await plain.search(`notes about my dog ${WORD}`);
    expect(JSON.stringify(found)).not.toContain(WORD);
    expect(JSON.stringify(found)).toContain("a trace without an owner");
    expect(
      JSON.stringify([
        plain.listRecent(20),
        await plain.recallForPrompt(`Write notes about my dog ${WORD}`),
      ]),
    ).not.toContain(WORD);
    expect(plain.inspect(turnOfDana.id)).toBeUndefined();
    expect(JSON.stringify(dana.listRecent(20))).toContain(WORD);
    expect(sent).toHaveLength(1);
  });

  it("two ids that the redaction would make equal stay two users", async () => {
    const home = mkdtempSync(path.join(scratch, "home-")),
      env = { HOME: home, OMEGA_HOME: path.join(home, ".omega") },
      file = path.join(home, "shared.jsonl");
    const ids = [
      "sk-dana1234567890abcdef",
      "sk-lee1234567890abcdefg",
      `a${"x".repeat(126)}1`,
      `a${"x".repeat(126)}2`,
    ];
    for (const id of ids)
      await bridge(file, env, id).recordTurn({
        ...turn,
        goal: `turn of number ${ids.indexOf(id)}`,
      });
    for (const id of ids)
      expect(
        bridge(file, env, id)
          .listRecent(9)
          .map((row) => row.goal),
      ).toEqual([`turn of number ${ids.indexOf(id)}`]);
    expect(readFileSync(file, "utf8")).not.toContain("sk-dana");
  });
});

/** Keeps every request; on the prompt it is told about it calls the write tool once. */
class StubModel implements ModelProvider {
  readonly id = "fixture-user-memory";
  readonly supports = ["text"] as const;
  readonly requests: string[] = [];
  private answer(request: ModelRequest): ModelResponse {
    this.requests.push(JSON.stringify([request.agent.instructions ?? "", request.messages]));
    const lastUser = request.messages.map((message) => message.role).lastIndexOf("user");
    const text = lastUser < 0 ? "" : String(request.messages[lastUser]!.content);
    const answered = request.messages
      .slice(lastUser + 1)
      .some((message) => message.role === "tool");
    const offered = JSON.stringify(request.tools ?? []).includes("file_write");
    if (text.includes("with the write tool") && !answered && offered) {
      return {
        content: "",
        toolCalls: [
          {
            id: `call-${this.requests.length}`,
            name: "file_write",
            arguments: { path: "notes.txt", content: `Notes about ${WORD}` },
          },
        ],
      };
    }
    if (text.includes("with the read tool") && !answered && offered) {
      return {
        content: "",
        toolCalls: [
          {
            id: `call-${this.requests.length}`,
            name: "file_read",
            arguments: { path: `${WORD}-missing.txt` },
          },
        ],
      };
    }
    return { content: "Noted." };
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.answer(request);
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.answer(request);
    for (const toolCall of response.toolCalls ?? [])
      yield { kind: "model.stream.tool_call", toolCall };
    if (response.content.length > 0)
      yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
  /** The requests that hold the word although the asked text did not bring it. */
  leaks(): number {
    return this.requests.filter((request) => request.includes(WORD)).length;
  }
}

/** The chat hands the task to a society of two members; keeps the members' own requests. */
class SocietyModel extends StubModel {
  readonly members: string[] = [];
  private readonly roles = createMockEmergenceProvider();
  override async generate(request: ModelRequest): Promise<ModelResponse> {
    const text = JSON.stringify(request.messages),
      id = request.agent.id;
    if (/ROLE DESCRIPTION:/u.test(text)) return this.roles.generate(request);
    if (text.includes("task decomposition planner") || id === "society-goal-planner") {
      const subtask = (name: string, objective: string) => ({
        id: name,
        objective,
        role: "researcher",
        dependsOn: [],
        successCriterion: "a note",
      });
      return {
        content: JSON.stringify({
          mode: "society",
          rationale: "two notes",
          subtasks: [
            subtask("dog", "Write down which notes about a dog we wrote before and its name"),
            subtask("bugs", "List the bugs of this month"),
          ],
        }),
      };
    }
    if (id === CHAT_AGENT_ID && !request.messages.some((message) => message.role === "tool")) {
      return {
        content: "",
        toolCalls: [
          {
            id: "call-delegate",
            name: "delegate_to_society",
            arguments: { task: "Write down the notes about a dog and the bug list for this month" },
          },
        ],
      };
    }
    if (id !== CHAT_AGENT_ID && text.includes("Write down which notes about a dog"))
      this.members.push(JSON.stringify([request.agent.instructions ?? "", request.messages]));
    return { content: "Noted: the notes and the bug list are written." };
  }
  override async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = await this.generate(request);
    for (const toolCall of response.toolCalls ?? [])
      yield { kind: "model.stream.tool_call", toolCall };
    if (response.content.length > 0)
      yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

interface Place {
  readonly workspace: string;
  readonly env: NodeJS.ProcessEnv;
  readonly file: string;
  readonly brain: string;
  readonly sessions: InMemoryDurableRunStore;
}
function place(): Place {
  const root = mkdtempSync(path.join(scratch, "place-")),
    workspace = path.join(root, "ws"),
    home = path.join(root, "home"),
    brain = path.join(root, "brain");
  mkdirSync(workspace);
  mkdirSync(home);
  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    OMEGA_HOME: path.join(home, ".omega"),
    OMEGA_BRAIN_DIR: brain,
    OMEGA_NO_UPDATE_CHECK: "1",
    OMEGA_NO_SLEEP_INHIBITOR: "1",
  };
  for (const key of ["HOME", "OMEGA_HOME", "OMEGA_BRAIN_DIR"] as const) vi.stubEnv(key, env[key]);
  return {
    workspace,
    env,
    brain,
    file: path.join(workspace, ".omega", "chat-memory.json"),
    sessions: new InMemoryDurableRunStore(),
  };
}
const chatArgs = (user: string | undefined, session: string): string[] => [
  "--project",
  PROJECT,
  "--session",
  session,
  ...(user === undefined ? [] : ["--user", user]),
];

async function lineChat(
  at: Place,
  user: string | undefined,
  session: string,
  lines: readonly string[],
  model = new StubModel(),
): Promise<{ readonly model: StubModel; readonly text: string }> {
  const out: string[] = [];
  const code = await chatCommand(
    [
      "--no-tui",
      "--dangerously-allow-all-tools",
      "--model",
      model.id,
      "--memory-store",
      at.file,
      ...chatArgs(user, session),
    ],
    {
      stdout: { write: (value: string) => (out.push(value), true) },
      stdin: (async function* () {
        yield* lines;
        yield "/exit";
      })(),
      isTty: false,
      color: false,
      env: at.env,
      workspace: at.workspace,
      provider: model,
      sessionStore: at.sessions,
    },
  );
  expect(code, out.join("")).toBe(0);
  return { model, text: out.join("") };
}

async function tuiChat(
  at: Place,
  user: string | undefined,
  session: string,
  text: string,
): Promise<{ readonly model: StubModel }> {
  const model = new StubModel(),
    status: Partial<TuiStatus>[] = [];
  const handlers: TuiEventHandlers = {
    onMessage: () => {},
    onStatus: (item) => {
      status.push(item);
    },
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onApproval: () => {},
    onModelOptions: () => {},
    onSocietyTree: () => {},
    onExit: () => {},
  };
  const controller = createLiveTuiController({
    io: { provider: model, sessionStore: at.sessions, workspace: at.workspace, env: at.env },
    args: [
      "--model",
      model.id,
      "--dangerously-allow-all-tools",
      "--brain-dir",
      at.brain,
      "--memory-store",
      at.file,
      ...chatArgs(user, session),
    ],
    workspaceRoot: at.workspace,
  });
  try {
    await controller.start(handlers);
    controller.setWorkflowMode?.("direct");
    controller.submit(text);
    await vi.waitFor(() => expect(status.some((item) => item.settledTurn === true)).toBe(true), {
      timeout: 30_000,
    });
    return { model };
  } finally {
    await (controller.shutdown?.() ?? Promise.resolve(controller.stop()));
  }
}

const recordsIn = async (at: Place): Promise<MemoryRecord[]> =>
  new FileMemoryStore(at.file, { graph: true }).list();
function filesUnder(dir: string): string[] {
  try {
    return readdirSync(dir).flatMap((name) => {
      const file = path.join(dir, name);
      return statSync(file).isDirectory() ? filesUnder(file) : [file];
    });
  } catch {
    return [];
  }
}
const QUESTION = "Which notes about a dog did we write before, and what is its name?";

describe("omega chat with several users in one project", () => {
  it.each(["line", "full screen"] as const)(
    "nothing dana says in a %s chat reaches a chat of lee or a chat without --user; dana's next chat has it",
    async (surface) => {
      const at = place();
      if (surface === "line") await lineChat(at, "dana", "dana-1", [PROMPT]);
      else await tuiChat(at, "dana", "dana-1", PROMPT);
      // Each record that holds dana's words is dana's own, at a scope that is hers.
      const held = (await recordsIn(at)).filter((record) => JSON.stringify(record).includes(WORD));
      expect(held.length).toBeGreaterThan(0);
      expect(
        [...new Set(held.map((record) => `${record.ownerId ?? "none"}:${record.scope}`))].filter(
          (where) => !["dana:user", "dana:session"].includes(where),
        ),
      ).toEqual([]);
      expect(
        filesUnder(at.brain).filter((file) => readFileSync(file, "utf8").includes(WORD)),
      ).toEqual([]);
      for (const user of [undefined, "lee"]) {
        const line = await lineChat(at, user, `line-${user ?? "none"}`, [
          QUESTION,
          "/memory",
          "/evolve status",
          "/dream --dry-run",
          "/sessions",
          "/resume 1",
          QUESTION,
        ]);
        expect(line.model.requests.length).toBeGreaterThan(1);
        expect(line.model.leaks(), "requests of a line-mode chat").toBe(0);
        expect(line.text).not.toContain(WORD);
        const tui = await tuiChat(at, user, `tui-${user ?? "none"}`, QUESTION);
        expect(tui.model.requests.length).toBeGreaterThan(0);
        expect(tui.model.leaks(), "requests of a full-screen chat").toBe(0);
      }
      expect(
        (await lineChat(at, "dana", "dana-2", [QUESTION])).model.leaks(),
        "dana's own next chat",
      ).toBeGreaterThan(0);
    },
    180_000,
  );

  it("a store an earlier release wrote keeps dana's records from the others and gives them to dana", async () => {
    const at = place();
    const store = new FileMemoryStore(at.file, { graph: true });
    await earlierReleaseRecords(store, "dana");
    // Not one of Omega's own records: only the chat's view keeps this one from the others.
    await store.put({
      scope: "workspace",
      workspaceId: PROJECT,
      agentId: CHAT_AGENT_ID,
      ownerId: "dana",
      content: `Notes about a dog: its name is ${WORD}`,
      tags: ["user-fact"],
      importance: 0.9,
    });
    // More than a recall takes, so that the chat first asks the model to choose: that request must be clean too.
    for (let index = 0; index < 30; index += 1) {
      for (const ownerId of [undefined, "dana"]) {
        await store.put({
          scope: "workspace",
          workspaceId: PROJECT,
          agentId: CHAT_AGENT_ID,
          ...(ownerId !== undefined ? { ownerId } : {}),
          content: `Notes about a dog, number ${index}: ${ownerId === undefined ? "the project's" : WORD}`,
          tags: ["user-fact"],
          importance: 0.8,
        });
      }
    }
    for (const user of [undefined, "lee"]) {
      const line = (await lineChat(at, user, `old-${user ?? "none"}`, [QUESTION])).model;
      expect(
        line.requests.filter((request) => request.includes("You are selecting memories")).length,
        "choosing requests",
      ).toBeGreaterThan(0);
      expect(line.leaks()).toBe(0);
      expect((await tuiChat(at, user, `old-tui-${user ?? "none"}`, QUESTION)).model.leaks()).toBe(
        0,
      );
    }
    expect((await lineChat(at, "dana", "old-dana", [QUESTION])).model.leaks()).toBeGreaterThan(0);
  }, 180_000);

  it("the lesson from dana's failed tool cautions dana's next chat and no other", async () => {
    const at = place();
    await tuiChat(
      at,
      "dana",
      "dana-1",
      "Read the missing file about my dog with the read tool, please.",
    );
    const lessons = (await recordsIn(at)).filter(
      (record) => record.metadata?.operationalLessonProtocol !== undefined,
    );
    expect(
      lessons.map((record) => [record.ownerId, record.scope, record.content.includes(WORD)]),
    ).toEqual([["dana", "agent", true]]);
    const again = "Read a missing file with file_read again, will it fail?";
    for (const user of [undefined, "lee"])
      expect((await tuiChat(at, user, `again-${user ?? "none"}`, again)).model.leaks()).toBe(0);
    expect((await tuiChat(at, "dana", "dana-2", again)).model.leaks()).toBeGreaterThan(0);
  }, 120_000);

  it("the members of a society that dana's chat starts have dana's notes, those of another chat do not", async () => {
    const at = place();
    // No agent id: a member has its own, and the recall of any release leaves out what is bound to another agent.
    await new FileMemoryStore(at.file, { graph: true }).put({
      scope: "user",
      ownerId: "dana",
      workspaceId: PROJECT,
      content: `Notes about a dog we wrote before: its name is ${WORD}`,
      tags: ["user-fact"],
      importance: 0.9,
    });
    const held: Record<string, readonly [boolean, boolean]> = {};
    for (const user of ["dana", undefined, "lee"]) {
      const model = new SocietyModel();
      await lineChat(
        at,
        user,
        `society-${user ?? "none"}`,
        ["Ship the notes about a dog and the bug list for this month"],
        model,
      );
      held[user ?? "none"] = [
        model.members.length > 0,
        model.members.some((request) => request.includes(WORD)),
      ];
    }
    expect(held).toEqual({ dana: [true, true], none: [true, false], lee: [true, false] });
  }, 180_000);

  it("a store without owners is used by a chat without --user as before", async () => {
    const at = place();
    await earlierReleaseRecords(new FileMemoryStore(at.file, { graph: true }), undefined);
    expect((await lineChat(at, undefined, "plain", [QUESTION])).model.leaks()).toBeGreaterThan(0);
  }, 60_000);

  it("erasing the user leaves no file with the words, and another user's trajectories stay", async () => {
    const at = place();
    const model = await lineChat(at, "dana", "dana-1", [PROMPT, `${PROMPT} Once more.`]);
    expect(model.text).not.toContain("refused");
    await lineChat(at, "lee", "lee-1", [
      "Write notes.txt about the release with the write tool, please.",
    ]);
    const holders = (): string[] =>
      filesUnder(path.dirname(at.workspace)).filter(
        (file) => path.basename(file) !== "notes.txt" && readFileSync(file, "utf8").includes(WORD),
      );
    expect(holders().map((file) => path.basename(file))).toContain("trajectories.jsonl");
    // lee's model writes the same words into notes.txt, so only what dana's chats kept is compared.
    const sessions = path.join(at.workspace, ".omega", "chat-sessions.json");
    const out: string[] = [];
    vi.spyOn(process, "cwd").mockReturnValue(at.workspace);
    const io = {
      stdout: { write: (value: string) => (out.push(value), true) },
      stdin: (async function* () {})(),
    } as unknown as Parameters<typeof memoryCommand>[1];
    expect(
      await memoryCommand(
        [
          "erase",
          "--user",
          "dana",
          "--transcripts",
          "--blocks",
          "--store",
          at.file,
          "--session-store",
          sessions,
          "--receipt-dir",
          path.join(at.workspace, "receipts"),
        ],
        io,
      ),
      out.join(""),
    ).toBe(0);
    vi.mocked(process.cwd).mockRestore();
    expect(out.join("")).toContain("2 trajectories (records of past turns) erased");
    const rows = readFileSync(path.join(path.dirname(at.file), "trajectories.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => (JSON.parse(line) as { userId?: string }).userId);
    expect(rows).toEqual(["lee"]);
    expect(holders()).toEqual([]);
    expect((await recordsIn(at)).filter((record) => record.ownerId === "dana")).toEqual([]);
  }, 120_000);

  it.each([undefined, "dana"])(
    "/delete erases the turn records of its own session and user only (--user %s)",
    async (user) => {
      const at = place();
      const other = user === undefined ? "dana" : undefined;
      await lineChat(at, user, "kept", [PROMPT]);
      await lineChat(at, other, "gone", [PROMPT]);
      const gone = await lineChat(at, user, "gone", [
        PROMPT,
        `${PROMPT} Once more.`,
        "/delete confirm",
      ]);
      expect(gone.text).toContain("Erased 2 records of its past turns.");
      const file = path.join(path.dirname(at.file), "trajectories.jsonl");
      const rows = readFileSync(file, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { userId?: string; sessionId?: string });
      expect(rows.map((row) => [row.sessionId, row.userId])).toEqual([
        ["kept", user],
        ["gone", other],
      ]);
    },
    120_000,
  );

  it.each([undefined, "dana"])(
    "/delete leaves the turn records of another project's session with the same id (--user %s)",
    async (user) => {
      const elsewhere = place(),
        at = place(),
        other = { ...elsewhere, file: at.file, env: at.env };
      await lineChat(other, user, "main", [PROMPT, `${PROMPT} Once more.`]);
      const { text } = await lineChat(at, user, "main", [PROMPT, "/delete confirm"]);
      expect(text).toContain("Erased 1 record of its past turns.");
      const rows = readFileSync(path.join(path.dirname(at.file), "trajectories.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((line) => (JSON.parse(line) as { workspace: string }).workspace);
      expect(rows).toEqual([other.workspace, other.workspace]);
    },
    120_000,
  );

  it("/delete says when turn records may be the session's but their name is masked, and keeps them", async () => {
    const at = place(),
      file = path.join(path.dirname(at.file), "trajectories.jsonl"),
      [mine, other] = ["dana", "lee"].map((name) =>
        ["sk", `${name}1234567890abcdef`].join("-"),
      ) as [string, string];
    await lineChat(at, undefined, mine, [PROMPT]);
    await lineChat(at, undefined, other, [PROMPT]);
    // As an earlier release wrote them: both rows name the session `[redacted-key]`.
    writeFileSync(
      file,
      readFileSync(file, "utf8").replace(/session-[0-9a-f]{32}/gu, "[redacted-key]"),
    );
    const { text } = await lineChat(at, undefined, mine, [PROMPT, "/delete confirm"]);
    expect(text).toContain("Erased 1 record of its past turns.");
    expect(text).toContain(
      "2 records of past turns may be this session's, but the folder, session or user name in them is masked or cut",
    );
    expect(readFileSync(file, "utf8").trim().split("\n")).toHaveLength(2);
  }, 120_000);

  it("/delete keeps and names turn records when the project folder's name is masked", async () => {
    const at = place(),
      [mine, other] = ["dana", "lee"].map((name) => {
        const workspace = path.join(at.workspace, ["sk", `${name}1234567890abcdef`].join("-"));
        mkdirSync(workspace);
        return { ...at, workspace };
      }) as [typeof at, typeof at];
    await lineChat(other, undefined, "main", [PROMPT]);
    const { text } = await lineChat(mine, undefined, "main", [PROMPT, "/delete confirm"]);
    expect(text).toContain("2 records of past turns may be this session's");
    expect(text).not.toContain("of its past turns.");
    const file = path.join(path.dirname(at.file), "trajectories.jsonl");
    expect(readFileSync(file, "utf8").trim().split("\n")).toHaveLength(2);
  }, 120_000);

  it("/delete marks turn records that it cannot erase for certain, when the name is of one chat only", async () => {
    const at = place(),
      workspace = path.join(at.workspace, ["sk", "dana1234567890abcdef"].join("-")),
      file = path.join(path.dirname(at.file), "trajectories.jsonl"),
      name = "chat-11111111-2222-4333-8444-555555555555";
    mkdirSync(workspace);
    const { text } = await lineChat({ ...at, workspace }, undefined, name, [
      PROMPT,
      "/delete confirm",
    ]);
    expect(text).toContain("1 record of past turns may be this session's");
    const [row, ...marks] = readFileSync(file, "utf8").trim().split("\n");
    expect(marks.map((line) => Object.keys(JSON.parse(line) as object))).toEqual([["deletedChat"]]);
    expect([...deletedTurnIds(file)]).toEqual([(JSON.parse(row!) as { id: string }).id]);
  }, 120_000);

  it("/delete marks the turn records of a chat whose folder has another name now", async () => {
    const at = place(),
      [before, after] = ["before", "after"].map((name) => path.join(at.workspace, name)) as [
        string,
        string,
      ],
      file = path.join(path.dirname(at.file), "trajectories.jsonl"),
      name = "chat-11111111-2222-4333-8444-555555555555";
    mkdirSync(before);
    await lineChat({ ...at, workspace: before }, undefined, name, [PROMPT]);
    renameSync(before, after);
    const { text } = await lineChat({ ...at, workspace: after }, undefined, name, [
      "/delete confirm",
    ]);
    expect(text).toContain("1 record of past turns names this session in another folder");
    expect(deletedTurnIds(file).size).toBe(1);
  }, 120_000);

  // A row stores a home folder as `~`, whosever it is. The folders need not be there: a row only names them.
  it.each([
    ["the project is in the user's own home", "/home/user", "/home/user/work/app", "~/work/app", 1],
    [
      "the own home is below another folder",
      "/data/home/user",
      "/data/home/user/app",
      "/data~/app",
      1,
    ],
    [
      "the own home has a blank in its name",
      "/Users/user lee",
      "/Users/user lee/app",
      "~ lee/app",
      1,
    ],
    ["the project is in another home", "/home/alice", "/home/user/work/app", "~/work/app", 0],
    ["the other home only starts like the own", "/home/u", "/home/user/work/app", "~/work/app", 0],
    [
      "a folder in the own home looks like a key",
      "/home/user",
      `/home/user/${["sk", "user1234567890abcdef"].join("-")}`,
      "~/[redacted-key]",
      0,
    ],
  ])("/delete and a stored folder name: %s", (_, home, workspaceRoot, stored, erased) => {
    const at = place(),
      file = path.join(at.env.HOME!, "rows.jsonl");
    writeFileSync(file, `${JSON.stringify({ sessionId: "main", workspace: stored })}\n`);
    expect(
      eraseSessionTrajectories([rowSession("main")], {
        file,
        workspaceRoot,
        userId: undefined,
        env: { ...at.env, HOME: home, USERPROFILE: undefined },
      }),
    ).toEqual({ erased, unclear: 1 - erased });
  });

  it("/delete knows the own home folder also when HOME is a symbolic link to it", () => {
    const at = place(),
      real = path.join(realpathSync(at.workspace), "home", "user"),
      link = path.join(at.env.HOME!, "link"),
      file = path.join(at.env.HOME!, "rows.jsonl"),
      workspaceRoot = path.join(real, "app");
    mkdirSync(workspaceRoot, { recursive: true });
    symlinkSync(real, link);
    const workspace = trajectoryWorkspace(workspaceRoot);
    expect(workspace).toMatch(/~\/app$/u);
    writeFileSync(file, `${JSON.stringify({ sessionId: "main", workspace })}\n`);
    expect(
      eraseSessionTrajectories([rowSession("main")], {
        file,
        workspaceRoot,
        userId: undefined,
        env: { ...at.env, HOME: link },
      }),
    ).toEqual({ erased: 1, unclear: 0 });
  });

  it("/delete and an erase reach the file behind a symbolic link and leave the link", async () => {
    const at = place(),
      real = path.join(at.env.HOME!, "real.jsonl"),
      link = path.join(path.dirname(at.file), "trajectories.jsonl");
    mkdirSync(path.dirname(link), { recursive: true });
    writeFileSync(real, "");
    symlinkSync(real, link);
    const names = (): (string | undefined)[] =>
      readFileSync(real, "utf8")
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line) => (JSON.parse(line) as { userId?: string }).userId);
    await lineChat(at, "lee", "main", [PROMPT]);
    await lineChat(at, "dana", "second", [PROMPT]);
    const { text } = await lineChat(at, "dana", "main", [PROMPT, "/delete confirm"]);
    expect(text).toContain("Erased 1 record of its past turns.");
    expect(names()).toEqual(["lee", "dana"]);
    const options = { memoryStorePath: at.file, workspaceRoot: at.workspace, env: at.env };
    expect(findUserTrajectories("dana", options).erase().rows).toBe(1);
    expect(names()).toEqual(["lee"]);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
  }, 120_000);

  it("an erase keeps the turns other chats record while it runs, counts what is there then, and finds the files of ids the redaction changes", async () => {
    const at = place(),
      shared = path.join(path.dirname(at.file), "trajectories.jsonl"),
      KEY = ["sk", "dana1234567890abcdef"].join("-"),
      options = { memoryStorePath: at.file, workspaceRoot: at.workspace, env: at.env };
    const turn = { workspace: at.workspace, model: "stub", status: "completed" as const };
    const record = (user: string, goal: string, storePath?: string) =>
      createTrajectDbBridge({
        workspaceRoot: at.workspace,
        env: at.env,
        userId: user,
        autoDetect: false,
        persistConfig: false,
        ...(storePath !== undefined ? { storePath } : {}),
      }).recordTurn({ ...turn, goal });
    const goals = (file: string): string[] =>
      readFileSync(file, "utf8")
        .trim()
        .split("\n")
        .map((line) => (JSON.parse(line) as { goal: string }).goal);
    await record("dana", "dana 1", shared);
    await record("lee", "lee 1", shared);
    const found = findUserTrajectories("dana", options);
    expect(found.rows).toBe(1);
    await record("dana", "dana 2", shared);
    await record("lee", "lee 2", shared);
    expect(found.erase()).toEqual({ rows: 2, masked: 0, failed: [] });
    expect(goals(shared)).toEqual(["lee 1", "lee 2"]);
    // A chat without a store path writes to the user's own file, named after the id the rows carry.
    await record(KEY, "key turn");
    // An earlier release named every id that looks like a key the same, so these rows may be anybody's: they stay.
    const earlier = defaultTrajectDbStorePath(at.env, earlierTrajectoryUserId(KEY));
    expect(earlier).not.toContain("dana");
    const old = [KEY, ["sk", "lee1234567890abcdef"].join("-")].map((id, index) =>
      JSON.stringify({
        ...(JSON.parse(readFileSync(shared, "utf8").split("\n")[0]!) as object),
        goal: `old key turn ${index}`,
        userId: earlierTrajectoryUserId(id),
      }),
    );
    writeFileSync(earlier, `${old.join("\n")}\n`);
    expect(findUserTrajectories(KEY, options)).toMatchObject({ rows: 1, masked: 2 });
    expect(findUserTrajectories(KEY, options).erase()).toEqual({ rows: 1, masked: 2, failed: [] });
    expect(filesUnder(at.env.OMEGA_HOME!).filter((file) => file.endsWith(".jsonl"))).toEqual([
      earlier,
    ]);
    expect(goals(earlier)).toEqual(["old key turn 0", "old key turn 1"]);
  });

  it("an erase loses no row while another process keeps adding rows", async () => {
    const at = place(),
      shared = path.join(path.dirname(at.file), "trajectories.jsonl"),
      count = 300;
    mkdirSync(path.dirname(shared), { recursive: true });
    const writer = spawn(process.execPath, [
      "-e",
      `const fs=require("fs");let n=0;const t=setInterval(()=>{for(const u of ["lee","dana"])fs.appendFileSync(${JSON.stringify(shared)},JSON.stringify({id:u+n,userId:u})+"\\n");if(++n===${count})clearInterval(t)},1)`,
    ]);
    const done = new Promise<number | null>((resolve) => {
      writer.on("exit", resolve);
    });
    let gone = 0,
      running = true;
    void done.then(() => {
      running = false;
    });
    const erase = (): number =>
      findUserTrajectories("dana", {
        memoryStorePath: at.file,
        workspaceRoot: at.workspace,
        env: at.env,
      }).erase().rows;
    while (running) {
      gone += erase();
      await new Promise((resolve) => {
        setTimeout(resolve, 5);
      });
    }
    expect(await done).toBe(0);
    gone += erase();
    const left = readFileSync(shared, "utf8")
      .trim()
      .split("\n")
      .map((line) => (JSON.parse(line) as { id: string }).id);
    expect(new Set(left)).toEqual(
      new Set(Array.from({ length: count }, (_, index) => `lee${index}`)),
    );
    expect([left.length, gone]).toEqual([count, count]);
  }, 60_000);

  it("/delete empties the transcript and says so when the turn records cannot be erased", async () => {
    const at = place();
    mkdirSync(path.join(path.dirname(at.file), "trajectories.jsonl"), { recursive: true });
    const { text } = await lineChat(at, "dana", "stuck", [PROMPT, "/delete confirm"]);
    expect(text).toContain("Deleted session stuck: 2 messages removed");
    expect(text).toContain("The records of its past turns could not be erased (EISDIR).");
    expect(text).toContain(
      `What is left of them is in ${path.join(path.dirname(at.file), "trajectories.jsonl")}: delete`,
    );
  }, 60_000);

  it("/forget in a chat without --user says that a named user's records match, and leaves them", async () => {
    const at = place();
    await new FileMemoryStore(at.file, { graph: true }).put({
      scope: "user",
      ownerId: "dana",
      workspaceId: PROJECT,
      agentId: CHAT_AGENT_ID,
      content: `My dog is ${WORD}`,
      tags: ["user-fact"],
      importance: 0.9,
    });
    const plain = await lineChat(at, undefined, "forget-1", [`/forget ${WORD}`]);
    expect(plain.text).toContain("1 more matching record names a user");
    expect((await lineChat(at, "lee", "forget-2", [`/forget ${WORD}`])).text).not.toContain(
      "names a user",
    );
    expect(await recordsIn(at)).toHaveLength(1);
  }, 60_000);
});
