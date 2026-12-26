/**
 * Words of a chat on a model of this computer go to no other provider by themselves, in both chats; what the person had saved
 * does. Made-up words, servers of the test's own.
 */
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import {
  type DurableRunRecord,
  EchoModelProvider,
  FileMemoryStore,
  InMemoryDurableRunStore,
  type MemoryRecord,
  type MemoryStore,
  type ModelProvider,
} from "@omega/core";
import { startFakeOpenAIServer } from "@omega/core/testing";
import {
  distillProceduralPlaybook,
  recordActionEpisode,
  saveProceduralPlaybook,
} from "@omega/memory";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type ChatCommandIo, chatCommand } from "../chat-command.js";
import { isLocalServerVendor } from "../connect/local-server-probe.js";
import { resetProviderListedModels, setProviderListedModels } from "../connect/models-dev.js";
import { type ProviderCredential, withProviderCredential } from "../connect/provider-credential.js";
import { CONNECT_VENDORS, DEFAULT_MODELS } from "../connect/vendor-metadata.js";
import { createFileBrain } from "../society/brain-store.js";
import { CHAT_AGENT_ID } from "./agent-runtime.js";
import {
  backgroundTaskFromRecord,
  backgroundTaskToRecord,
  type ChatBackgroundTask,
} from "./background-tasks.js";
import { createChatAutonomyTools } from "./chat-autonomy-tools.js";
import { withChatUserMemory } from "./chat-user-memory.js";
import { chatsWithWords, chatsWithWordsLines } from "./chats-with-words.js";
import { type EarlierChatsInput, earlierChats } from "./earlier-chats.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { pastTurnsGoWith } from "./forgotten-turns.js";
import { rememberVerifiedUserFact } from "./memory-operator.js";
import { AT_A_PROVIDER, asThePerson, ON_THIS_COMPUTER, RAN_AT } from "./places-of-words.js";
import { restoreBackgroundTaskRecords } from "./session-controls.js";
import { runLineModeSchedule, scheduleWaitsNotice } from "./schedule-surface.js";
import {
  drainDueScheduledTaskStore,
  InMemoryScheduledTaskStore,
  type ScheduledTask,
  type ScheduledTaskStore,
  SchedulerService,
} from "./scheduler.js";
import { inspectTaskTreeStatus } from "./task-tree-status/status.js";
import {
  createTrajectDbBridge,
  readLocalTrajectories,
  type TrajectDbRemoteTransport,
} from "./trajectdb-bridge.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import { checkpointCompletedTurn } from "./turn-checkpoint.js";
import type { TuiStatus } from "./tui/types.js";
import { placeOfTurn, type EarlierChats, type TurnWithPlace } from "./places-of-chats.js";
import {
  brainWithPlace,
  createWordsOfChats,
  helpersForModel,
  isWithoutWords,
  mayGoAlong,
  pastTurnsWithPlace,
  placeOfModel,
  TREE_STAYS_THERE,
} from "./words-of-chats.js";

const PROJECT = "garden";
let root: string;
let file: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "omega-words-of-chats-"));
  file = path.join(root, "memory.json");
  await mkdir(path.join(root, "home"));
  for (const [name, value] of [
    ["HOME", path.join(root, "home")],
    ["OMEGA_HOME", path.join(root, "omega-home")],
    ["OMEGA_BRAIN_DIR", path.join(root, "brain")],
  ] as const)
    vi.stubEnv(name, value);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});

describe("where the messages of a chat go", () => {
  it.each([
    ["ollama", "qwen3:4b", {}, ON_THIS_COMPUTER],
    ["ollama", "qwen3:4b", { OLLAMA_HOST: "http://127.0.0.1:4711" }, ON_THIS_COMPUTER],
    ["ollama", "qwen3:4b", { OLLAMA_HOST: "http://192.168.1.7:11434" }, "own:192.168.1.7:11434"],
    ["ollama", "qwen3:4b", { OLLAMA_HOST: "http://gpu-box:11434" }, "own:gpu-box:11434"],
    [
      "ollama",
      "m",
      { OLLAMA_HOST: "host.docker.internal:11434" },
      "own:host.docker.internal:11434",
    ],
    ["ollama", "m", { OLLAMA_HOST: "https://ollama.example.com" }, "own:ollama.example.com"],
    ["ollama", "qwen3:4b", { OLLAMA_HOST: "https://ollama.com" }, AT_A_PROVIDER],
    ["ollama", "gpt-oss:120b-cloud", {}, "own:ollama.com"],
    ["ollama", "my-cloud", {}, ON_THIS_COMPUTER],
    ["lmstudio", "qwen/qwen3-4b", {}, ON_THIS_COMPUTER],
    ["echo", undefined, {}, ON_THIS_COMPUTER],
    ["gateway", "m", { OMEGA_MODEL_BASE_URL: "http://127.0.0.1:4000/v1" }, "own:127.0.0.1:4000"],
    [
      "gateway",
      "m",
      { OMEGA_MODEL_BASE_URL: "https://models.example.com/v1" },
      "own:models.example.com",
    ],
    ["gateway", "m", { OMEGA_MODEL_BASE_URL: "https://api.openai.com/v1" }, AT_A_PROVIDER],
    ["gateway", "m", {}, "own:unknown"],
    ["gateway", "m", { AGENTCC_API_KEY: `sk-agentcc-${"a".repeat(16)}` }, AT_A_PROVIDER],
    ["openai", "gpt-5-mini", { OPENAI_API_KEY: "sk-test" }, AT_A_PROVIDER],
    ["openai", "m", { OPENAI_BASE_URL: "http://localhost:8000/v1" }, "own:localhost:8000"],
    ["openai", "m", { OPENAI_BASE_URL: "http://gpu-box:8000/v1" }, "own:gpu-box:8000"],
    ["openai", "m", { OPENAI_BASE_URL: "https://proxy.example.com/v1" }, "own:proxy.example.com"],
    ["openai", "m", { OPENAI_BASE_URL: "https://openrouter.ai/api/v1" }, AT_A_PROVIDER],
    ["anthropic", "m", { ANTHROPIC_BASE_URL: "http://10.0.0.5:4000" }, "own:10.0.0.5:4000"],
    ["claude-code", "claude", {}, AT_A_PROVIDER],
    ["nobody-knows", "m", {}, "own:nobody-knows"],
    [undefined, undefined, {}, "own:unknown"],
  ])("%s, %s, %j: %s", (vendor, model, env, place) => {
    expect(placeOfModel(vendor, model, { HOME: root, ...env })).toBe(place);
  });

  it("the provider that runs says it, and not the name that was asked for", () => {
    const running = (
      route?: { providerId: string },
      credential?: ProviderCredential,
    ): ModelProvider =>
      withProviderCredential(
        {
          ...{
            id: "openai",
            supports: ["text"],
            generate: () => Promise.reject(new Error("not asked")),
          },
          ...(route ? { route } : {}),
        } as unknown as ModelProvider,
        credential,
      );
    const ofOwnServer = { HOME: root, OPENAI_BASE_URL: "http://localhost:8000/v1" };
    const place = (provider: ModelProvider, env = {}, asked = "echo") =>
      placeOfModel(asked, "m", { HOME: root, ...env }, provider);
    // --model mistral/<model> leaves the asked name at the demo.
    expect(place(running({ providerId: "mistral" }))).toBe(AT_A_PROVIDER);
    expect(place(running({ providerId: "ollama" }))).toBe(ON_THIS_COMPUTER);
    expect(place(running({ providerId: "openai" }), ofOwnServer)).toBe("own:localhost:8000");
    expect(place(running())).toBe("own:unknown");
    expect(place(new EchoModelProvider())).toBe(ON_THIS_COMPUTER);
    // The messages of a sign-in do not go to the server of the variable, those of a key do.
    const credential = (authMode: "oauth" | "apiKey"): ProviderCredential => ({
      vendor: "openai",
      source: "store",
      authMode,
      held: () => Promise.resolve(true),
    });
    expect(place(running(undefined, credential("oauth")), ofOwnServer, "openai")).toBe(
      AT_A_PROVIDER,
    );
    expect(place(running(undefined, credential("apiKey")), ofOwnServer, "openai")).toBe(
      "own:localhost:8000",
    );
  });

  it("a server of the person's own is on this computer when it asks for no key there", async () => {
    const home = path.join(root, "omega-home");
    await mkdir(home);
    const own = (baseUrl: string, auth: unknown) => ({ baseUrl, auth });
    const providers = {
      plain: own("http://localhost:8000/v1", "none"),
      keyed: own("http://localhost:8000/v1", { env: "OWN_KEY" }),
      office: own("https://10.0.0.5:8000/v1", { env: "OWN_KEY" }),
      far: own("https://models.example.com/v1", { env: "OWN_KEY" }),
    };
    const models = Object.keys(providers).map((provider) => ({ id: "m", provider }));
    writeFileSync(
      path.join(home, "models.json"),
      JSON.stringify({ version: 1, providers, models }),
    );
    const env = { OMEGA_HOME: home, HOME: root, OWN_KEY: "k" };
    expect(Object.keys(providers).map((id) => placeOfModel(id, "m", env))).toEqual([
      ...[ON_THIS_COMPUTER, "own:localhost:8000", "own:10.0.0.5:8000", "own:models.example.com"],
    ]);
  });

  it("words go to this computer from everywhere, and from there or from an own server nowhere else", () => {
    const places = [ON_THIS_COMPUTER, "own:a:1", "own:b:1", AT_A_PROVIDER, undefined];
    const goes = (to: string) => places.filter((from) => mayGoAlong(from, to));
    expect(goes(ON_THIS_COMPUTER)).toEqual(places);
    expect(goes("own:a:1")).toEqual(["own:a:1", AT_A_PROVIDER]);
    expect(goes(AT_A_PROVIDER)).toEqual([AT_A_PROVIDER]);
  });

  it.each([
    [{ model: "claude-opus-5-6" }, AT_A_PROVIDER],
    [{ model: "claude-sonnet-4-5@20250929" }, AT_A_PROVIDER],
    [{ model: "anthropic/claude-3-5-haiku-latest" }, AT_A_PROVIDER],
    [{ model: "google/gemini-3-pro" }, AT_A_PROVIDER],
    [{ model: "gemini-2.5-flash-lite" }, AT_A_PROVIDER],
    [{ model: "gpt-4o-mini" }, AT_A_PROVIDER],
    [{ model: "gpt-5.6-luna" }, AT_A_PROVIDER],
    [{ model: "openai/gpt-3.5-turbo" }, AT_A_PROVIDER],
    [{ model: "chatgpt-4o-latest" }, AT_A_PROVIDER],
    [{ model: "o3" }, AT_A_PROVIDER],
    [{ model: "o4-mini-deep-research" }, AT_A_PROVIDER],
    [{ model: "codex-mini-latest" }, AT_A_PROVIDER],
    [{ model: "openai:gpt-4o-mini" }, AT_A_PROVIDER],
    [{ model: "openrouter:deepseek/deepseek-v4" }, AT_A_PROVIDER],
    [{ model: "qwen3:4b" }, undefined],
    [{ model: "mistral:7b" }, undefined],
    [{ model: "mistral:latest" }, undefined],
    [{ model: "qwen:14b-chat" }, undefined],
    [{ model: "deepseek:7b" }, undefined],
    [{ model: "openai/gpt-oss-20b" }, undefined],
    [{ model: "gpt-neox-20b" }, undefined],
    [{ model: "gpt-j-6b" }, undefined],
    [{ model: "gpt-4-x-alpaca-13b" }, undefined],
    [{ model: "grok-2" }, undefined],
    [{ model: "claude-3.7-sonnet-reasoning-gemma3-12b" }, undefined],
    [{ model: "claude-sonnet-4:latest" }, undefined],
    [{ model: "codex-small:3b" }, undefined],
    [{ model: "gemini-nano" }, undefined],
    [{ model: "ollama:qwen3:4b" }, undefined],
    [{ model: "gateway" }, undefined],
    [{ model: "claude" }, undefined],
    [{ model: "deepseek/deepseek-v4", costUsd: 0.002 }, undefined], // the price is made of the name
    [{ model: "echo" }, ON_THIS_COMPUTER],
    [{ model: "claude-opus-5-6", ranAt: "own:a:1" }, "own:a:1"],
  ] as const)("a past turn %j ran at %s", (turn, place) => {
    expect(placeOfTurn(turn)).toBe(place);
  });
});

/** The memory of a chat that is at `at.place`, with the past turns `turns`. */
let files = 0;
/** A file of past turns as Omega writes it. */
function fileOf(turns: readonly TurnWithPlace[]): string {
  const name = path.join(root, `turns-${(files += 1)}.jsonl`);
  const lines = turns.map((turn, n) =>
    JSON.stringify({ id: `t${n}`, goal: "g", workspace: root, ...turn }),
  );
  writeFileSync(name, `${lines.join("\n")}\n`);
  return name;
}
function chatAt(place: string, turns: readonly TurnWithPlace[] = []) {
  const at = { place };
  const file2 = fileOf(turns);
  const words = createWordsOfChats({
    place: () => at.place,
    pastTurnsFile: () => file2,
  });
  return { at, words, memory: withChatUserMemory(new FileMemoryStore(file), undefined, words) };
}
/** A chat at a provider in a home that says `say` about its chats of before, `turns`, one of which ran in this folder or none. */
const wordsOfHome = (
  say: EarlierChats["say"],
  turns: readonly TurnWithPlace[],
  knowsFolder = true,
) => {
  const turnsFile = fileOf(turns);
  const earlier = () => ({ before: Date.now(), say, knowsFolder: () => knowsFolder });
  return createWordsOfChats({
    place: () => AT_A_PROVIDER,
    pastTurnsFile: () => turnsFile,
    earlier,
  });
};
const note = (content: string, sessionId?: string): Parameters<MemoryStore["put"]>[0] => ({
  ...{ scope: "workspace", workspaceId: PROJECT, agentId: CHAT_AGENT_ID, content },
  ...{ tags: ["conversation", "project"], importance: 0.4 },
  metadata: sessionId === undefined ? {} : { sessionId },
});
const contents = (records: readonly MemoryRecord[]) => records.map(({ content }) => content).sort();
/** What a request is given: by the list, and by a search that asks for one record only. */
async function given(memory: MemoryStore): Promise<string[]> {
  const listed = contents(await memory.list());
  const scopes = ["workspace" as const];
  const hits = await memory.search({ text: "tulips", scopes, workspaceId: PROJECT, limit: 1 });
  for (const { record } of hits) expect(listed).toContain(record.content);
  expect(hits.length > 0).toBe(listed.some((content) => /tulips/iu.test(content)));
  return listed;
}

describe("memory", () => {
  it("gives a provider nothing that was said here but what was saved on purpose, also not in the chat that said it", async () => {
    const here = chatAt(ON_THIS_COMPUTER);
    await here.memory.put(note("The tulips stand behind the shed.", "a"));
    const scope = { projectId: PROJECT, sessionId: "a", agentId: CHAT_AGENT_ID };
    await rememberVerifiedUserFact(here.memory, "Always water in the evening", scope, "test");
    const cloud = chatAt(AT_A_PROVIDER);
    await cloud.memory.put(note("The roses need tulips beside them.", "b"));
    expect(await given(chatAt(AT_A_PROVIDER).memory)).toEqual([
      "Always water in the evening",
      "The roses need tulips beside them.",
    ]);
    expect(await given(chatAt("own:a:1").memory)).toHaveLength(2);
    expect(await given(chatAt(ON_THIS_COMPUTER).memory)).toHaveLength(3);
    // The same chat goes on with another model: the conversation has its messages, memory adds none of them.
    here.at.place = AT_A_PROVIDER;
    expect(await given(here.memory)).toHaveLength(2);
    // And a command of the person's own sees all of it.
    const other = chatAt(AT_A_PROVIDER).memory;
    expect(await asThePerson(() => other.list())).toHaveLength(3);
  });

  it("asks for the place at each reading and writing", async () => {
    const chat = chatAt(AT_A_PROVIDER);
    await chat.memory.put(note("One about tulips", "a"));
    chat.at.place = "own:a:1";
    const { metadata } = await chat.memory.put(note("Two about tulips", "a"));
    expect(metadata?.[RAN_AT]).toBe("own:a:1");
    const next = chatAt(AT_A_PROVIDER);
    expect(await given(next.memory)).toEqual(["One about tulips"]);
    next.at.place = "own:a:1";
    expect(await given(next.memory)).toHaveLength(2);
  });

  it("work that began at a provider is given nothing that was said here, when the chat goes on here meanwhile", async () => {
    await chatAt(ON_THIS_COMPUTER).memory.put(note("Tulips behind the shed", "a"));
    const { at, words, memory } = chatAt(AT_A_PROVIDER);
    let goOn = (): void => undefined;
    const isTime = new Promise<void>((resolve) => {
      goOn = resolve;
    });
    const beside = words.atOnePlace(async () => {
      await isTime;
      await memory.put(note("Written beside", "now"));
      return given(memory);
    });
    at.place = ON_THIS_COMPUTER;
    goOn();
    expect(await beside).toEqual(["Written beside"]);
    expect(await given(memory)).toEqual(["Tulips behind the shed", "Written beside"]);
    expect(await given(chatAt(AT_A_PROVIDER).memory)).toEqual(["Written beside"]);
  });

  it("what is collected once for a turn is fit for a provider when the turn may go on at one", async () => {
    await chatAt(ON_THIS_COMPUTER).memory.put(note("Tulips behind the shed", "a"));
    let mayMove = false;
    const words = createWordsOfChats({
      place: () => ON_THIS_COMPUTER,
      mayMove: () => mayMove,
      pastTurnsFile: () => undefined,
    });
    const memory = withChatUserMemory(new FileMemoryStore(file), undefined, words);
    expect(await words.forAWholeTurn(() => memory.list())).toHaveLength(1);
    mayMove = true;
    expect(await words.forAWholeTurn(() => memory.list())).toEqual([]);
    expect(await memory.list()).toHaveLength(1); // each attempt asks this by itself
  });

  it("a record of an earlier version goes along when its chat can only have run at a provider, or when it is of no chat", async () => {
    const old = new FileMemoryStore(file);
    for (const chat of ["priced", "claude", "open", "both", "unknown"])
      await old.put(note(`Tulips of ${chat}`, chat));
    await old.put(note("Tulips of an imported page"));
    const turns = [
      { sessionId: "priced", model: "deepseek/deepseek-v4", costUsd: 0.01 } as TurnWithPlace,
      { sessionId: "claude", model: "claude-opus-5-6" },
      { sessionId: "open", model: "qwen3:4b" },
      { sessionId: "both", model: "claude-opus-5-6" },
      { sessionId: "both", model: "qwen3:4b" },
    ];
    expect(await given(chatAt(AT_A_PROVIDER, turns).memory)).toEqual([
      "Tulips of an imported page",
      "Tulips of claude",
    ]);
    expect(await given(chatAt(ON_THIS_COMPUTER, turns).memory)).toHaveLength(6);
  });

  it.each([undefined, "dana"])(
    "a playbook goes along when all its tasks may (user %s)",
    async (ownerId) => {
      const place = {
        workspaceId: PROJECT,
        agentId: CHAT_AGENT_ID,
        ...(ownerId ? { ownerId } : {}),
      };
      const at = (where: string) =>
        withChatUserMemory(new FileMemoryStore(file), ownerId, chatAt(where).words);
      const task = async (where: string, goal: string, sessionId: string) =>
        (
          await recordActionEpisode(
            at(where),
            { ...place, sessionId },
            {
              ...{ goal, sessionId, outcome: "success" },
              actions: [{ stepIndex: 0, tool: "bash", status: "ok" }],
            },
          )
        ).episode;
      const [here, there] = [
        await task(ON_THIS_COMPUTER, "Water the tulips", "a"),
        await task(AT_A_PROVIDER, "Cut the roses", "b"),
      ];
      // As `omega evolve` writes them: outside of a chat, so without a mark.
      const whole = new FileMemoryStore(file);
      for (const tasks of [[here], [there], [here, there]])
        await saveProceduralPlaybook(whole, place, {
          ...distillProceduralPlaybook(tasks)!,
          slug: tasks.map(({ goal }) => goal.toLowerCase().replaceAll(" ", "-")).join("-and-"),
        });
      expect(await whole.list()).toHaveLength(5);
      const seen = JSON.stringify(await at(AT_A_PROVIDER).list());
      expect(seen).toContain("Cut the roses");
      expect(seen).not.toContain("tulips");
      expect(await at(ON_THIS_COMPUTER).list()).toHaveLength(5);
    },
  );
});

it("a summary that a dream made goes along when all that it was made of may", async () => {
  const [here, there] = [chatAt(ON_THIS_COMPUTER).memory, chatAt(AT_A_PROVIDER).memory];
  const [a, b] = [
    await here.put(note("Tulips here", "a")),
    await there.put(note("Roses there", "b")),
  ];
  // As `omega memory dream` writes them: outside of a chat, so without a mark.
  const whole = new FileMemoryStore(file);
  const dream = (content: string, metadata: MemoryRecord["metadata"]) =>
    whole.put({
      ...note(content),
      tags: ["dream-consolidated"],
      ...(metadata ? { metadata } : {}),
    });
  await dream("Dream of tulips", { consolidatedFrom: [a.id] });
  await dream("Dream of roses", { consolidatedFrom: [b.id] });
  await dream("Dream of both", { consolidatedFrom: [a.id, b.id] });
  await dream("Dream of what is gone", { consolidatedFrom: ["mem_gone"] });
  await dream("Dream of nobody knows what", {});
  expect(contents(await chatAt(AT_A_PROVIDER).memory.list())).toEqual([
    "Dream of roses",
    "Roses there",
  ]);
  expect(await chatAt(ON_THIS_COMPUTER).memory.list()).toHaveLength(7);
});

/** Computers with a past-turn file each, and one server. `isOld`: a version that knows no mark. */
function computersWithOneServer() {
  const spans = new Map<string, Record<string, unknown>>();
  const transport: TrajectDbRemoteTransport = {
    health: async () => true,
    ingest: async (_url, record) => {
      spans.set(record.id, { ...record });
    },
    searchHybrid: async () =>
      [...spans.values()].map((span) => ({
        ...{ trace_id: String(span.id), span_id: "1", rrf_score: 0.1 },
        preview: String(span.goal),
      })),
    placesOf: async (_url, ids) =>
      new Map(
        ids.flatMap((id) => {
          const place = spans.get(id)?.ranAt;
          return typeof place === "string" ? [[id, place] as const] : [];
        }),
      ),
  };
  return (name: string, place: string, isOld = false) => {
    const bridge = createTrajectDbBridge({
      ...{ workspaceRoot: root, env: { HOME: path.join(root, name) }, transport },
      ...{ storePath: path.join(root, `${name}.jsonl`), url: "http://127.0.0.1:1" },
    });
    return isOld ? bridge : pastTurnsWithPlace(bridge, chatAt(place).words);
  };
}
const turnOf = (goal: string, sessionId: string, model: string) => ({
  ...{ workspace: root, goal, model, sessionId, status: "completed" as const },
  ...{ toolsUsed: ["bash"], verifyVerdict: "pass" },
});

describe("earlier requests", () => {
  it("are given to a provider only when they ran at one, also over a server with another computer and with an older version", async () => {
    const computer = computersWithOneServer();
    for (const [name, place, isOld, words] of [
      ["one", ON_THIS_COMPUTER, false, "Water the tulips here"],
      ["one", AT_A_PROVIDER, false, "Water the tulips there"],
      ["two", ON_THIS_COMPUTER, false, "Water the tulips on two"],
      ["two", AT_A_PROVIDER, false, "Water the tulips from two"],
      ["old", ON_THIS_COMPUTER, true, "Water the tulips unmarked"],
    ] as const) {
      const bridge = computer(name, place, isOld);
      await bridge.probeAndConnect("http://127.0.0.1:1");
      await bridge.recordTurn(turnOf(words, words, "qwen3:4b"));
    }
    const asked = async (name: string, place: string, isOld = false) => {
      const bridge = computer(name, place, isOld);
      await bridge.probeAndConnect("http://127.0.0.1:1");
      const { hits } = await bridge.recallForPrompt("Water the tulips again, please", { topK: 5 });
      return hits.map(({ record }) => record.goal.replace("Water the tulips ", "")).sort();
    };
    expect(await asked("one", AT_A_PROVIDER)).toEqual(["from two", "there"]);
    expect(await asked("two", AT_A_PROVIDER)).toEqual(["from two", "there"]);
    // At most three of them; an old version asks no mark, a chat on this computer may have all.
    expect(await asked("one", ON_THIS_COMPUTER)).toHaveLength(3);
    expect(await asked("old", AT_A_PROVIDER, true)).toHaveLength(3);
    // An answer without marks: only what this computer knows goes to a provider.
    expect(readLocalTrajectories(path.join(root, "one.jsonl")).map(({ ranAt }) => ranAt)).toEqual([
      ON_THIS_COMPUTER,
      AT_A_PROVIDER,
    ]);
  });

  it("of an earlier version stay out unless their model says provider", async () => {
    const turns = path.join(root, "old.jsonl");
    for (const [id, more] of [
      ["open", { model: "qwen3:4b" }],
      ["maker", { model: "claude-opus-5-6" }],
      ["priced", { model: "mistral-large", costUsd: 0.01 }],
    ] as const)
      appendFileSync(
        turns,
        `${JSON.stringify({ id, timestamp: new Date().toISOString(), costUsd: 0, ...turnOf(`Water the tulips ${id}`, id, ""), ...more })}\n`,
      );
    const bridge = createTrajectDbBridge({
      workspaceRoot: root,
      storePath: turns,
      autoDetect: false,
      env: {},
    });
    const ids = async (place: string) =>
      (
        await pastTurnsWithPlace(bridge, chatAt(place).words).recallForPrompt(
          "Water the tulips again",
        )
      ).hits
        .map(({ record }) => record.id)
        .sort();
    expect(await ids(AT_A_PROVIDER)).toEqual(["maker"]);
    expect(await ids(ON_THIS_COMPUTER)).toEqual(["maker", "open", "priced"]);
    expect((await bridge.search("Water the tulips")).length).toBe(3);
  });
});

describe("chats of before, which name only their model", () => {
  const home = () => path.join(root, "omega-home");
  const looked = () => path.join(home(), "earlier-chats.json");
  const envOfHome = (more: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
    ...{ HOME: path.join(root, "home"), OMEGA_HOME: home(), MISTRAL_API_KEY: "made-up" },
    ...more,
  });
  const turnsFile = () => path.join(home(), "trajectories", "trajectories.jsonl");
  /** Past turns in the home, as an earlier version left them: a day old, without a place. */
  function leave(turns: readonly TurnWithPlace[], at = turnsFile()): void {
    mkdirSync(path.dirname(at), { recursive: true });
    const timestamp = new Date(Date.now() - 86_400_000).toISOString();
    for (const [n, turn] of turns.entries())
      appendFileSync(
        at,
        `${JSON.stringify({ id: `t${n}`, goal: "g", workspace: root, timestamp, ...turn })}\n`,
      );
  }
  const say = (more: NodeJS.ProcessEnv = {}, input: Partial<EarlierChatsInput> = {}) =>
    earlierChats({
      env: envOfHome(more),
      workspaceRoot: root,
      pastTurnsFile: turnsFile(),
      ...input,
    })?.say;
  const write =
    (name: string, value: unknown, at = home) =>
    () => {
      mkdirSync(at(), { recursive: true });
      writeFileSync(path.join(at(), name), JSON.stringify(value));
    };
  /** The memory of a new window in this home whose model is at a provider. */
  const windowAt = (place: string, more: NodeJS.ProcessEnv = {}) => {
    const words = createWordsOfChats({
      place: () => place,
      pastTurnsFile: turnsFile,
      earlier: () =>
        earlierChats({ env: envOfHome(more), workspaceRoot: root, pastTurnsFile: turnsFile() }),
    });
    words.turnBegins();
    return { words, memory: withChatUserMemory(new FileMemoryStore(file), undefined, words) };
  };
  const old = { sessionId: "old", model: "mistral-large-latest" };

  it.each([
    ["mistral", "mistral-large-latest"] as const,
    ["groq", "llama-3.3-70b-versatile"] as const, // of an earlier list
    ["xai", "grok-build-0.1"] as const,
    ["zai", "glm-4.6"] as const, // Omega's default of then
    ["deepseek", "deepseek-chat"] as const,
    ["openai", "gpt-5-mini"] as const,
    ...CONNECT_VENDORS.filter((vendor) => !isLocalServerVendor(vendor)).map(
      (vendor) => [vendor, DEFAULT_MODELS[vendor]] as const,
    ),
  ])("go along where nothing speaks of an own model: %s, %s", async (vendor, model) => {
    leave([{ ...old, model }]);
    await new FileMemoryStore(file).put(note("Tulips of old", "old"));
    write("connect.json", { credentials: { [vendor]: {} } })();
    expect(say({ MISTRAL_API_KEY: "" })).toBe("providers");
    expect(await given(windowAt(AT_A_PROVIDER).memory)).toEqual(["Tulips of old"]);
  });

  it.each([
    ["a key in the environment", { GROQ_API_KEY: "made-up" }, (): void => undefined, "providers"],
    [
      "the last choice",
      {},
      () => write("chat-model-choice.json", { lastVendor: "groq" })(),
      "providers",
    ],
    ["the person's settings", {}, () => write("config.json", { backend: "groq" })(), "providers"],
    [
      "another provider",
      {},
      () => write("connect.json", { credentials: { anthropic: {} } })(),
      "nothing",
    ],
  ] as const)(
    "a name that LM Studio has too is a provider's only where one is known that offers it: %s",
    (_by, more, prepare, said) => {
      leave([{ sessionId: "old", model: "openai/gpt-oss-20b" }]);
      prepare();
      expect(say(more)).toBe(said);
    },
  );

  it("a home without chats is looked at too, and the answer is kept when this folder brings something of before", () => {
    expect([say(), say({ OLLAMA_HOST: "127.0.0.1" })]).toEqual(["providers", "names"]);
    expect(existsSync(looked())).toBe(false);
    write("scheduled-tasks.json", [], () => path.join(root, ".omega"))();
    expect(say()).toBe("providers");
    expect(existsSync(looked())).toBe(true);
    rmSync(looked());
    rmSync(path.join(root, ".omega"), { recursive: true });
    write("chat-memory.json", {}, () => path.join(root, ".omega"))();
    expect(say({ OLLAMA_HOST: "127.0.0.1" })).toBe("names");
    expect(say()).toBe("names");
  });

  it("an own server that is set later makes the answer stricter, for good; an Ollama that is new does not", () => {
    leave([old]);
    expect(say()).toBe("providers");
    folder(".ollama")();
    expect(say({ OLLAMA_HOST: "127.0.0.1" })).toBe("providers");
    expect(say({ OPENAI_BASE_URL: "http://localhost:8080/v1" })).toBe("nothing");
    expect(say()).toBe("nothing");
  });

  const folder =
    (...name: string[]) =>
    () =>
      void mkdirSync(path.join(root, "home", ...name), { recursive: true });
  const nobody = () => undefined;
  it.each<[string, EarlierChats["say"], () => void, NodeJS.ProcessEnv?, string?]>([
    ["a turn on an open model", "names", () => leave([{ model: "qwen3:4b" }])],
    ["an untagged one, as a server can name it", "nothing", () => leave([{ model: "llama3.3" }])],
    ["a turn at a gateway nobody knows", "nothing", () => leave([{ model: "gateway" }])],
    [
      "a turn at the gateway of Future AGI",
      "providers",
      () => leave([{ model: "gateway" }]),
      { AGENTCC_API_KEY: `sk-agentcc-${"a".repeat(16)}` },
    ],
    [
      "a turn of another user",
      "nothing",
      () =>
        leave([{ model: "my-model" }], path.join(home(), "trajectories", "users", "dana.jsonl")),
    ],
    [
      "a turn of somebody who wrote through a bot",
      "names",
      () =>
        leave(
          [{ model: "qwen3:4b" }],
          path.join(home(), "gateway", "w", "telegram-user-1", "trajectories.jsonl"),
        ),
    ],
    [
      "a turn that says it ran here",
      "names",
      () => leave([{ model: "gpt-oss", ranAt: ON_THIS_COMPUTER }]),
    ],
    ["the demo says nothing", "providers", () => leave([{ model: "echo" }])],
    ["Ollama's address", "names", nobody, { OLLAMA_HOST: "127.0.0.1:11434" }],
    ["Ollama's folder", "names", folder(".ollama")],
    ["LM Studio's folder", "names", folder(".lmstudio")],
    ["LM Studio's earlier folder", "names", folder(".cache", "lm-studio")],
    ["the last choice", "names", write("chat-model-choice.json", { lastVendor: "lmstudio" })],
    ["a saved connection", "names", write("connect.json", { credentials: { ollama: {} } })],
    ["the person's settings", "names", write("config.json", { backend: "ollama" })],
    ["a model in the settings", "names", write("config.json", { model: "ollama/qwen3:4b" })],
    [
      "the project's settings",
      "names",
      write("chat.config.json", { backend: "lmstudio" }, () => path.join(root, ".omega")),
    ],
    ["the backend of this start", "names", nobody, {}, "ollama"],
    ["another provider at this start", "providers", nobody, {}, "groq"],
    [
      "a turn on an own server",
      "nothing",
      () => leave([{ model: "gpt-5-mini", ranAt: "own:a:1" }]),
    ],
    [
      "OpenAI's address on this computer",
      "nothing",
      nobody,
      { OPENAI_BASE_URL: "http://localhost:8080/v1" },
    ],
    [
      "OpenAI's address at another provider",
      "providers",
      nobody,
      { OPENAI_BASE_URL: "https://api.groq.com/openai/v1" },
    ],
    [
      "Anthropic's address in the office",
      "nothing",
      nobody,
      { ANTHROPIC_BASE_URL: "https://10.0.0.5" },
    ],
    ["an own Ollama elsewhere", "nothing", nobody, { OLLAMA_HOST: "http://gpu-box:11434" }],
    [
      "a gateway of the company",
      "nothing",
      nobody,
      { OMEGA_MODEL_BASE_URL: "https://models.example.com/v1" },
    ],
    [
      "the company's GitHub, without its models",
      "providers",
      nobody,
      { GH_HOST: "github.example.com" },
    ],
    [
      "the company's GitHub, with its models",
      "nothing",
      write("connect.json", { credentials: { "github-copilot": {} } }),
      { GH_HOST: "github.example.com" },
    ],
    [
      "a provider of the person's own",
      "nothing",
      write("models.json", {
        version: 1,
        providers: { plain: { baseUrl: "http://localhost:8000/v1", auth: "none" } },
        models: [{ id: "m", provider: "plain" }],
      }),
    ],
    [
      "past turns that cannot be read",
      "nothing",
      folder("..", "omega-home", "trajectories", "users", "x.jsonl"),
    ],
  ])("%s: %s", (_name, said, prepare, more = {}, asked) => {
    leave([old]);
    prepare();
    expect(say(more, { asked })).toBe(said);
  });

  it("one trace holds them all back; a maker's name still counts, but not beside an own server", async () => {
    const store = new FileMemoryStore(file);
    for (const [model, chat] of [
      ["mistral-large-latest", "m"],
      ["claude-opus-5-6", "c"],
      ["qwen3:4b", "q"],
    ] as const) {
      leave([{ model, sessionId: chat }]);
      await store.put(note(`Tulips of ${chat}`, chat));
    }
    expect(await given(windowAt(AT_A_PROVIDER).memory)).toEqual(["Tulips of c"]);
    expect(await given(windowAt(ON_THIS_COMPUTER).memory)).toHaveLength(3);
    rmSync(looked());
    expect(
      await given(windowAt(AT_A_PROVIDER, { OPENAI_BASE_URL: "http://localhost:8080/v1" }).memory),
    ).toEqual([]);
  });

  it("are looked at once: a local model that is started later holds back its own words only", async () => {
    const store = new FileMemoryStore(file);
    leave([old]);
    await store.put(note("Tulips of old", "old"));
    expect(await given(windowAt(AT_A_PROVIDER).memory)).toEqual(["Tulips of old"]);
    // Tomorrow.
    folder(".ollama")();
    write("chat-model-choice.json", { lastVendor: "ollama" })();
    const here = windowAt(ON_THIS_COMPUTER, { OLLAMA_HOST: "127.0.0.1" });
    leave([{ sessionId: "new", model: "qwen3:4b", ranAt: ON_THIS_COMPUTER }]);
    await here.memory.put(note("Tulips of new", "new"));
    expect(await given(here.memory)).toHaveLength(2);
    expect(await given(windowAt(AT_A_PROVIDER, { OLLAMA_HOST: "127.0.0.1" }).memory)).toEqual([
      "Tulips of old",
    ]);
  });

  it("are looked at once: a provider's list that loses the model later changes nothing", async () => {
    const lists = (models: readonly string[]) => setProviderListedModels({ mistral: models }, {});
    try {
      lists(["garden-large-1"]);
      leave([{ sessionId: "old", model: "garden-large-1" }]);
      await new FileMemoryStore(file).put(note("Tulips of old", "old"));
      expect(say()).toBe("providers");
      lists([]);
      expect(await given(windowAt(AT_A_PROVIDER).memory)).toEqual(["Tulips of old"]);
      rmSync(looked());
      expect(say()).toBe("nothing"); // so the list did count
    } finally {
      resetProviderListedModels();
    }
  });

  it("a chat of an older version that runs beside this one later stays out, and so does one this home knows nothing of", async () => {
    const store = new FileMemoryStore(file);
    leave([old]);
    expect(say()).toBe("providers");
    leave([
      {
        sessionId: "later",
        model: "openai/gpt-oss-120b",
        timestamp: new Date(Date.now() + 60_000).toISOString(),
      },
    ]);
    for (const chat of ["old", "later", "elsewhere"])
      await store.put(note(`Tulips of ${chat}`, chat));
    const { memory, words } = windowAt(AT_A_PROVIDER);
    expect(await given(memory)).toEqual(["Tulips of old"]);
    // As a TrajectDB server gives them, which has those of other computers too.
    const timestamp = new Date(0).toISOString();
    const admits = (sessionId: string) => words.admitsTurn({ ...old, sessionId, timestamp });
    expect([admits("old"), admits("elsewhere")]).toEqual([true, false]);
  });

  it("a folder is known by a chat that ran in it before the look", async () => {
    const [garden, copied] = [path.join(root, "garden"), path.join(root, "copied")];
    for (const folder of [garden, copied]) await mkdir(folder);
    leave([{ ...old, workspace: garden } as TurnWithPlace]);
    const knows = (workspaceRoot: string) =>
      earlierChats({ env: envOfHome(), workspaceRoot })?.knowsFolder?.();
    expect([knows(garden), knows(copied)]).toEqual([true, false]);
    leave([
      {
        ...old,
        workspace: copied,
        timestamp: new Date(Date.now() + 60_000).toISOString(),
      } as TurnWithPlace,
    ]);
    expect(knows(copied)).toBe(false);
  });

  it("a folder is known when the person had trusted it before this program began, and not by a trust of now", async () => {
    const env = envOfHome();
    const planned = path.join(root, "planned");
    await mkdir(planned);
    const admits = (startedAt: number): boolean =>
      createWordsOfChats({
        place: () => AT_A_PROVIDER,
        pastTurnsFile: turnsFile,
        earlier: () => earlierChats({ env, workspaceRoot: planned, startedAt }),
      }).admitsPlanned(undefined);
    write("scheduled-tasks.json", [], () => path.join(planned, ".omega"))();
    recordDirectoryTrustDecision({
      workspaceRoot: planned,
      decision: "trusted",
      sessionId: "s",
      env,
    });
    expect(admits(Date.now() - 60_000)).toBe(false);
    // Also not in the next chat: the first look counts.
    expect(admits(Date.now() + 60_000)).toBe(false);
    rmSync(looked());
    expect(admits(Date.now() + 60_000)).toBe(true);
    rmSync(looked());
    folder(".ollama")();
    leave([{ sessionId: "here", model: "qwen3:4b" }]);
    expect(admits(Date.now() + 60_000)).toBe(false);
  });

  it("a chat that the home's past turns do not know stays: it can have come with its folder", async () => {
    const then = new Date(Date.now() - 86_400_000).toISOString();
    const words = wordsOfHome("providers", [
      { sessionId: "here", model: "mistral-large-latest", timestamp: then },
    ]);
    expect(["here", "came"].map((chat) => words.admitsChat(chat))).toEqual([true, false]);
    const memory = new FileMemoryStore(file);
    await memory.put(note("The heron was here", "here"));
    await memory.put(note("The heron came", "came"));
    const given = await withChatUserMemory(memory, undefined, words).list("workspace");
    expect(given.map(({ content }) => content)).toEqual(["The heron was here"]);
  });

  it("an old turn on a model that ran here later, or beside an own server that is known since, stays", async () => {
    const at = (turns: readonly TurnWithPlace[]) =>
      wordsOfHome("providers", turns).admitsChat("old");
    const before = {
      sessionId: "old",
      model: "openai/gpt-oss-120b",
      timestamp: new Date(0).toISOString(),
    };
    const later = (model: string, ranAt: string): TurnWithPlace => ({
      sessionId: "new",
      model,
      ranAt,
    });
    expect(at([before])).toBe(true);
    expect(at([before, later("openai/gpt-oss-120b", AT_A_PROVIDER)])).toBe(true);
    expect(at([before, later("qwen3:4b", ON_THIS_COMPUTER)])).toBe(true);
    expect(at([before, later("OpenAI/gpt-oss-120b", ON_THIS_COMPUTER)])).toBe(false);
    expect(at([before, later("my-model", "own:gpu-box:8000")])).toBe(false);
    expect(at([before, later("gpt-oss:120b-cloud", "own:ollama.com")])).toBe(true);
    // The names count less from then on, too.
    const names = (turns: readonly TurnWithPlace[]) =>
      wordsOfHome("names", turns).admitsChat("old");
    const claude = { ...before, model: "claude-opus-5-6" };
    expect([names([claude]), names([claude, later("m", "own:gpu-box:8000")])]).toEqual([
      true,
      false,
    ]);
  });

  it("reads all of a long file, and later only what was added to it", () => {
    const turns = path.join(root, "long.jsonl");
    const line = (sessionId: string, goal: string, ranAt: string | undefined = AT_A_PROVIDER) =>
      `${JSON.stringify({ id: sessionId, goal, workspace: root, sessionId, model: "m", ranAt })}\n`;
    writeFileSync(
      turns,
      line("first", "g") + line("long", "ü".repeat(9 * 1024 * 1024)) + line("last", "g"),
    );
    const words = createWordsOfChats({ place: () => AT_A_PROVIDER, pastTurnsFile: () => turns });
    expect(["first", "long", "last", "next"].map((chat) => words.admitsChat(chat))).toEqual([
      true,
      true,
      true,
      false,
    ]);
    const next = line("next", "g");
    appendFileSync(turns, next.slice(0, 20)); // another window is writing it
    expect(words.admitsChat("next")).toBe(false);
    appendFileSync(turns, next.slice(20) + line("first", "g", ON_THIS_COMPUTER));
    expect(["first", "last", "next"].map((chat) => words.admitsChat(chat))).toEqual([
      false,
      true,
      true,
    ]);
    writeFileSync(turns, line("other", "g"));
    expect(["first", "other"].map((chat) => words.admitsChat(chat))).toEqual([false, true]);
  });

  it("past turns that lie outside the home are not its own", () => {
    const beside = path.join(root, "turns.jsonl");
    leave([old], beside);
    expect(say({}, { pastTurnsFile: beside })).toBe("names");
    rmSync(looked());
    leave([old]);
    expect(say()).toBe("providers");
    expect(say({}, { pastTurnsFile: beside })).toBe("names");
  });

  it.each(["line", "window"])(
    "a chat at a provider has what they left, and has it not after a chat here: %s",
    async (kind) => {
      const model = "mistral-large-latest";
      const [memory, turns] = [
        path.join(home(), "memory.json"),
        path.join(home(), "trajectories.jsonl"),
      ];
      const asked = async (line: string): Promise<string> => {
        const requests: string[] = [];
        const echo = new EchoModelProvider();
        const provider: ModelProvider = {
          id: model, // as Omega names one, and the line chat writes it with each turn
          supports: echo.supports,
          generate: (request) => {
            requests.push(JSON.stringify(request.messages));
            return echo.generate(request);
          },
        };
        const args = [
          "--model",
          model,
          "--project",
          PROJECT,
          "--memory-store",
          memory,
          "--no-onboarding",
        ];
        const io = {
          env: { ...process.env, ...envOfHome(), OMEGA_TELEMETRY: "0" },
          workspace: root,
          provider,
        };
        if (kind === "line") {
          const nothing = { write: () => true };
          await chatCommand(args, {
            ...io,
            stdout: nothing,
            stderr: nothing,
            isTty: false,
            stdin: Readable.from([line, "/exit"]),
          });
        } else {
          const window = await openWindowWith(io, args);
          await window.ask(line);
          await window.close();
        }
        expect(requests.length).toBeGreaterThan(0);
        return requests.join("\n");
      };
      /** What a version without marks would have left, of a turn that looked at a file. */
      const withoutMarks = async () => {
        const records = await new FileMemoryStore(memory).list();
        for (const at of [memory, `${memory}.key`, `${memory}.tombstones.json`])
          rmSync(at, { force: true });
        const store = new FileMemoryStore(memory);
        for (const { metadata, ...record } of records)
          await store.put({
            ...record,
            metadata: Object.fromEntries(
              Object.entries(metadata ?? {}).filter(([key]) => key !== RAN_AT),
            ),
          });
        expect(JSON.stringify(await store.list())).not.toContain(RAN_AT);
        const text = readFileSync(turns, "utf8")
          .replaceAll(/,?"ranAt":"provider"/gu, "")
          .replaceAll("{,", "{");
        expect(text).not.toContain("ranAt");
        const before = new Date(Date.now() - 86_400_000).toISOString();
        writeFileSync(
          turns,
          text
            .replaceAll('"toolsUsed":[]', '"toolsUsed":["file_list"]')
            .replaceAll(/"timestamp":"[^"]*"/gu, `"timestamp":"${before}"`),
        );
      };
      await asked(SAID);
      await withoutMarks();
      rmSync(looked(), { force: true }); // the older version had not looked
      expect(await asked(NEXT)).toContain("heron-four");
      expect(existsSync(looked())).toBe(true);
      // The same home, had it held a chat here at the first look.
      await withoutMarks();
      rmSync(looked());
      leave([{ sessionId: "here", model: "qwen3:4b" }]);
      expect(await asked(NEXT)).not.toContain("heron-four");
    },
    20_000,
  );
});

describe("what teams learned", () => {
  it("goes to a provider only from there, but for what the person had saved", async () => {
    const dir = path.join(root, "brain");
    const at = (place: string) => brainWithPlace(createFileBrain(dir, true), chatAt(place).words);
    const learn = (place: string, words: string, source = "society-chat") =>
      at(place).contribute({
        ...{ goal: `Water the ${words}`, artifact: words, executionVerified: true },
        ...{ insight: `Tulips: ${words}`, decomposition: [words] },
        provenance: { sessionId: words, source: source as "society-chat" },
      });
    await learn(ON_THIS_COMPUTER, "here");
    await learn(AT_A_PROVIDER, "there");
    await learn(ON_THIS_COMPUTER, "saved", "assistant-remember-tool");
    const recalled = async (place: string, text: string) => at(place).recall({ text, limit: 9 });
    expect([...(await recalled(AT_A_PROVIDER, "Tulips")).insights].sort()).toEqual([
      "Tulips: saved",
      "Tulips: there",
    ]);
    expect((await recalled(ON_THIS_COMPUTER, "Tulips")).insights).toHaveLength(3);
    // As an earlier version wrote it: it says no place.
    await createFileBrain(dir, true).contribute({
      ...{
        goal: "Water the old",
        artifact: "old",
        insight: "Tulips: old",
        executionVerified: true,
        decomposition: ["old"],
      },
      provenance: { source: "society-chat" },
    });
    for (const [place, words, count] of [
      [AT_A_PROVIDER, "old", 0],
      [ON_THIS_COMPUTER, "old", 1],
      ["own:a:1", "there", 1],
      ["own:a:1", "here", 0],
      [AT_A_PROVIDER, "here", 0],
      [AT_A_PROVIDER, "there", 1],
      [ON_THIS_COMPUTER, "here", 1],
      [ON_THIS_COMPUTER, "there", 1],
    ] as const) {
      const { verifiedSolutions, decompositions } = await recalled(place, `Water the ${words}`);
      expect([verifiedSolutions.length, decompositions.length]).toEqual([count, count]);
    }
    // Where nothing speaks of an own model, what teams learned before goes along as it did.
    const inHome = async (say: EarlierChats["say"]) => {
      const brain = brainWithPlace(createFileBrain(dir, true), wordsOfHome(say, []));
      const { verifiedSolutions, decompositions } = await brain.recall({ text: "Water the old" });
      const { insights } = await brain.recall({ text: "Tulips", limit: 9 });
      return [verifiedSolutions.length, decompositions.length, insights.includes("Tulips: old")];
    };
    expect([await inHome("providers"), await inHome("names")]).toEqual([
      [1, 1, true],
      [0, 0, false],
    ]);
  });
});

describe("a scheduled message", () => {
  /** The scheduler of a window whose model is at `place`; `ran` and `waited` tell what became of the due tasks. */
  const schedulerAt = (place: string, store: ScheduledTaskStore, { words } = chatAt(place)) => {
    const [ran, waited]: [string[], string[]] = [[], []];
    const service = new SchedulerService({
      ...{ now: () => 10_000, store, place: words.goesTo },
      run: ({ prompt }) => void ran.push(prompt),
      waits: (task) => {
        if (words.admitsPlanned(task.ranAt)) return false;
        waited.push(task.prompt);
        return true;
      },
    });
    return { service, ran, waited };
  };
  const once = { trigger: { kind: "once", at: 5_000 } } as const;

  it("of a chat here waits in a chat at a provider, and still runs in the next chat here", () => {
    const store = new InMemoryScheduledTaskStore();
    const here = schedulerAt(ON_THIS_COMPUTER, store);
    here.service.add({ prompt: "Write to the gardener", ...once });
    here.service.add({
      prompt: "When the bulbs are sorted",
      trigger: { kind: "event", event: "sorted" },
    });
    schedulerAt(AT_A_PROVIDER, store).service.add({ prompt: "Read the news", ...once });
    const there = schedulerAt(AT_A_PROVIDER, store);
    there.service.tick();
    there.service.fireEvent("sorted");
    expect(there.ran).toEqual(["Read the news"]);
    expect(there.waited).toContain("Write to the gardener");
    const next = schedulerAt(ON_THIS_COMPUTER, store);
    next.service.tick();
    next.service.fireEvent("sorted");
    expect(next.ran).toEqual(["Write to the gardener", "When the bulbs are sorted"]);
  });

  it("the same when the line chat takes what is due", async () => {
    const store = new InMemoryScheduledTaskStore();
    schedulerAt(ON_THIS_COMPUTER, store).service.add({ prompt: "Write to the gardener", ...once });
    const drain = async (place: string) => {
      const ran: string[] = [];
      const { words } = chatAt(place);
      await drainDueScheduledTaskStore({
        ...{ store, now: 10_000, waits: (task) => !words.admitsPlanned(task.ranAt) },
        fire: ({ prompt }) => void ran.push(prompt),
      });
      return ran;
    };
    expect(await drain(AT_A_PROVIDER)).toEqual([]);
    expect(await drain(ON_THIS_COMPUTER)).toEqual(["Write to the gardener"]);
  });

  it.each([
    ["providers", [{ model: "my-model", sessionId: "a" }], true, ["Every morning"]],
    ["providers", [{ model: "my-model", sessionId: "a" }], false, []],
    [
      "providers",
      [
        { model: "m", sessionId: "a" },
        { model: "m", sessionId: "b", ranAt: ON_THIS_COMPUTER },
      ],
      true,
      ["Every morning"],
    ],
    ["names", [{ model: "claude-opus-5-6", sessionId: "a" }], true, ["Every morning"]],
    ["names", [{ model: "claude-opus-5-6", sessionId: "a" }], false, []],
    [
      "names",
      [
        { model: "claude-opus-5-6", sessionId: "a" },
        { model: "qwen3:4b", sessionId: "b" },
      ],
      true,
      [],
    ],
    ["nothing", [{ model: "claude-opus-5-6", sessionId: "a" }], true, []],
  ] as const)(
    "of an earlier version, where the home says %s about %j (its folder: %s)",
    (say, turns, knows, ran) => {
      const task = {
        id: "old",
        prompt: "Every morning",
        status: "pending",
        createdAt: 1,
        fireCount: 0,
      };
      const store = new InMemoryScheduledTaskStore([{ ...task, ...once } as ScheduledTask]);
      const window = schedulerAt(AT_A_PROVIDER, store, {
        words: wordsOfHome(say, turns, knows),
      } as ReturnType<typeof chatAt>);
      window.service.tick();
      expect(window.ran).toEqual(ran);
    },
  );

  it("of an earlier version stays where nobody can say anything about it", () => {
    expect(
      chatAt(AT_A_PROVIDER, [{ model: "claude-opus-5-6", sessionId: "a" }]).words.admitsPlanned(
        undefined,
      ),
    ).toBe(false);
    expect(chatAt(ON_THIS_COMPUTER).words.admitsPlanned(undefined)).toBe(true);
  });

  it("is told once, with the words and the way out", () => {
    const task = {
      id: "sch_1",
      prompt: `Write to ${"x".repeat(200)}`,
      ...once,
      ranAt: ON_THIS_COMPUTER,
    } as unknown as ScheduledTask;
    const text = scheduleWaitsNotice(task, "gpt-5-mini");
    expect(text).toContain("a model of your own computer or server");
    expect(text).toContain("it is not sent to gpt-5-mini");
    expect(text).toContain("/schedule list shows it");
    expect(text.length).toBeLessThan(420);
    const moves = scheduleWaitsNotice(
      { ...task, prompt: "Water \u001b[2K the tulips" },
      "gpt-5-mini",
    );
    expect(moves).toContain("the tulips");
    expect(moves).not.toContain("\u001b");
    // One of an earlier version says no place, so nobody knows that: a home without any past turn has such tasks too.
    const { ranAt: _place, ...old } = task;
    const oldText = scheduleWaitsNotice(old as ScheduledTask, "gpt-5-mini");
    expect(oldText).toContain("An earlier version of Omega planned it");
    expect(oldText).not.toContain("your own computer");
    expect(oldText).toContain("schedule it again in this chat");
  });

  it("is made with its place by the line chat's command", () => {
    vi.stubEnv("OMEGA_HOME", path.join(root, "omega-home"));
    const line = "/schedule in 2m Write to the gardener";
    const said = runLineModeSchedule(
      root,
      line,
      true,
      1,
      process.env,
      () => false,
      undefined,
      undefined,
      "own:a:1",
    );
    expect(JSON.parse(said)).toMatchObject({ schedule: { scheduled: { ranAt: "own:a:1" } } });
  });
});

const NOT_ASKED: ModelProvider = {
  id: "m",
  supports: ["text"],
  generate: () => Promise.reject(new Error("not asked")),
};

describe("helpers and task trees", () => {
  const ran = (id: string, ranAt: string | undefined, rootTask?: string, status = "done") =>
    ({
      ...{
        id,
        target: "researcher",
        task: `Sort ${id}`,
        result: `Sorted ${id}`,
        status,
        carriedTurns: 0,
      },
      ...{ startedAt: "2026-12-26T00:00:00.000Z", promise: Promise.resolve() },
      ...(ranAt === undefined ? {} : { ranAt }),
      ...(rootTask === undefined
        ? {}
        : { origin: { source: "dispatch_task_tree", rootTask, node: { id } } }),
    }) as unknown as ChatBackgroundTask;
  /** A window with these helpers whose model is at `at.place`, and what the tools of the model see of them. */
  function windowWith(
    tasks: readonly ChatBackgroundTask[],
    place: string,
    more: Partial<Parameters<typeof createWordsOfChats>[0]> = {},
    trees: readonly string[] = [],
  ) {
    const at = { place };
    const words = createWordsOfChats({
      place: () => at.place,
      pastTurnsFile: () => undefined,
      helpers: () => tasks,
      ...more,
    });
    const runtime = {
      getBackgroundTasks: () => tasks,
      prepareMergeTask: (id: string) => ({ merge: id }),
    };
    const forModel = helpersForModel(runtime, words.admitsHelper, () => trees);
    return { at, words, forModel, ids: () => forModel.getBackgroundTasks().map(({ id }) => id) };
  }
  const SORT = "Sort the garden";

  it("what an earlier version left of a chat ran where the chat did", () => {
    const at = (model: string, say: EarlierChats["say"], openChat = "opened") => {
      const turns = fileOf([{ sessionId: "opened", model, timestamp: new Date(0).toISOString() }]);
      const earlier = () => ({ before: Date.now(), say, knowsFolder: () => true });
      return windowWith([ran("bg-1", undefined)], AT_A_PROVIDER, {
        pastTurnsFile: () => turns,
        earlier,
        openChat: () => openChat,
      }).ids();
    };
    expect(at("mistral-large-latest", "providers")).toEqual(["bg-1"]);
    expect(at("claude-opus-5-6", "names")).toEqual(["bg-1"]);
    expect(at("mistral-large-latest", "names")).toEqual([]);
    expect(at("claude-opus-5-6", "names", "another")).toEqual([]);
  });

  it("go along when the person takes their chat to another model, and no more after /new or when a failure moves it", () => {
    const tasks = () => [ran("bg-1", ON_THIS_COMPUTER), ran("bg-2", undefined)];
    const { at, words, ids } = windowWith(tasks(), ON_THIS_COMPUTER);
    let trees = ["one"];
    const mayReadTree = words.ofWindow(
      () => trees,
      (id) => id,
    );
    words.turnBegins();
    const moved = words.personMoves();
    at.place = AT_A_PROVIDER;
    expect(moved()).toBe(true);
    words.turnBegins();
    expect(ids()).toEqual(["bg-1", "bg-2"]);
    expect(trees.filter(mayReadTree)).toEqual(["one"]);
    trees = ["one", "two"]; // made at the provider
    words.anotherChat();
    expect(ids()).toEqual([]);
    expect(trees.filter(mayReadTree)).toEqual(["two"]);
    words.turnBegins();
    expect(ids()).toEqual([]);

    const other = windowWith(tasks(), ON_THIS_COMPUTER);
    other.words.turnBegins();
    other.at.place = AT_A_PROVIDER; // by itself
    other.words.turnBegins();
    expect(other.ids()).toEqual([]);
    // Back here and there again by the person: again everything of this chat.
    const back = other.words.personMoves();
    other.at.place = ON_THIS_COMPUTER;
    expect(back()).toBe(false);
    const again = other.words.personMoves();
    other.at.place = "own:a:1";
    expect([again(), other.ids()]).toEqual([true, ["bg-1", "bg-2"]]);
    // Back here it is over: when a failure moves the chat then, they stay.
    const home = other.words.personMoves();
    other.at.place = ON_THIS_COMPUTER;
    expect(home()).toBe(false);
    other.at.place = AT_A_PROVIDER;
    expect(other.ids()).toEqual([]);
  });

  it.each([
    ["with a model of the person's choice", ON_THIS_COMPUTER, true, ["bg-1", "bg-2"], ["tree"]],
    ["by itself", ON_THIS_COMPUTER, false, [], []],
    ["where its latest turn was", AT_A_PROVIDER, false, ["bg-1", "bg-2"], ["tree"]],
  ])("of a chat that is opened again at a provider %s", (_how, latest, chosen, seen, seenTrees) => {
    const turns = fileOf([
      { sessionId: "opened", model: "m", ranAt: ON_THIS_COMPUTER },
      { sessionId: "opened", model: "m", ranAt: latest },
    ]);
    const more = { pastTurnsFile: () => turns, openChat: () => "opened", chosen: () => chosen };
    const { words, ids } = windowWith(
      [ran("bg-1", ON_THIS_COMPUTER), ran("bg-2", undefined)],
      AT_A_PROVIDER,
      more,
    );
    const trees = ["tree"];
    const mayReadTree = words.ofWindow(
      () => trees,
      (id) => id,
    );
    words.chatOpened();
    words.turnBegins();
    expect([ids(), trees.filter(mayReadTree)]).toEqual([seen, seenTrees]);
    // What is made from now on is of this place.
    trees.push("new");
    expect(trees.filter(mayReadTree)).toContain("new");
    words.anotherChat();
    expect([ids(), trees.filter(mayReadTree)]).toEqual([[], ["new"]]);
  });

  it("the choice at the start is for the chat that the start opened, and not for one that /resume opens before any message", () => {
    const turns = fileOf([{ sessionId: "opened", model: "m", ranAt: ON_THIS_COMPUTER }]);
    const more = { pastTurnsFile: () => turns, openChat: () => "opened", chosen: () => true };
    const { words, ids } = windowWith([], AT_A_PROVIDER, more);
    const trees: string[] = [];
    const mayReadTree = words.ofWindow(
      () => trees,
      (id) => id,
    );
    words.anotherChat(); // /resume
    trees.push("tree");
    words.chatOpened();
    words.turnBegins();
    expect([ids(), trees.filter(mayReadTree)]).toEqual([[], []]);
  });

  it("a step of a tree in sight that may not be read is shown as begun, without its words, and nowhere else", async () => {
    const tasks = [
      ran("bg-1", ON_THIS_COMPUTER, SORT),
      ran("bg-2", ON_THIS_COMPUTER, "Another"),
      ran("bg-3", ON_THIS_COMPUTER),
      ran("bg-4", ON_THIS_COMPUTER, SORT, "running"),
      ran("bg-5", AT_A_PROVIDER),
    ];
    const { at, forModel } = windowWith(tasks, AT_A_PROVIDER, {}, [SORT]);
    const shown = forModel.getBackgroundTasks();
    expect(shown.map(({ id, status }) => [id, status])).toEqual([
      ["bg-1", "stale"],
      ["bg-4", "running"],
      ["bg-5", "done"],
    ]);
    expect(shown.map(isWithoutWords)).toEqual([true, true, false]);
    expect(JSON.stringify(shown)).not.toMatch(/Sort(?:ed)? bg-[14]/u);
    // The tree counts it as begun and not as open, so nobody does it again.
    const node = {
      id: "bg-1",
      title: "Sort",
      objective: "Sort",
      role: "r",
      lane: "direct",
      dependsOn: [],
      successCriteria: [],
      expectedEvidence: [],
    };
    const dispatch = {
      task: SORT,
      nodes: [node, { ...node, id: "after", dependsOn: ["bg-1"] }],
    } as unknown as Parameters<typeof inspectTaskTreeStatus>[0]["dispatch"];
    const states = (list: readonly ChatBackgroundTask[]) =>
      inspectTaskTreeStatus({ dispatch, tasks: list }).nodes.map(({ state }) => state);
    expect(states(shown)).toEqual(["stale", "blocked"]);
    expect(states([])).toEqual(["ready", "waiting"]);
    expect([forModel.prepareMergeTask("bg-1"), forModel.prepareMergeTask("bg-5")]).toEqual([
      { id: "bg-1" },
      { merge: "bg-5" },
    ]);
    // The list of background tasks is about the others.
    const { tools, attachBackgroundRuntime } = createChatAutonomyTools({ provider: NOT_ASKED });
    attachBackgroundRuntime(forModel as unknown as Parameters<typeof attachBackgroundRuntime>[0]);
    const list = tools.find(({ name }) => name === "inspect_background_tasks");
    const listed = JSON.stringify(await list?.execute({}, {} as never));
    expect(listed).toContain("bg-5");
    expect(listed).not.toMatch(/bg-[14]/u);
    at.place = ON_THIS_COMPUTER;
    expect(forModel.getBackgroundTasks()).toBe(tasks);
  });
});

it("the tools of a tree that the model of now may not read say that it stays, and do not say that there is none", async () => {
  const { tools, attachTaskTreeReceipts } = createChatAutonomyTools({ provider: NOT_ASKED });
  const inspect = tools.find(({ name }) => name === "inspect_task_tree");
  const latest = async () => {
    try {
      return JSON.stringify(await inspect?.execute({ latest: true }, {} as never));
    } catch (error) {
      return error instanceof Error ? error.message : "";
    }
  };
  attachTaskTreeReceipts(
    () => [],
    () => 1,
  );
  expect(await latest()).toContain(TREE_STAYS_THERE);
  attachTaskTreeReceipts(
    () => [],
    () => 0,
  );
  expect(await latest()).toContain("could not find");
});

it.each(["line", "window"])(
  "/forget says where words still stand that nobody asked Omega to remember (%s)",
  async (kind) => {
    const here = await startFakeOpenAIServer({ turns: Array(20).fill({ content: "It is done." }) });
    const said: string[] = [];
    const first = "My cobalt salary is 71 thousand.";
    try {
      if (kind === "line") {
        const stdout = { write: (text: string) => said.push(text) > 0 };
        const io = {
          stdout,
          stderr: stdout,
          isTty: false,
          env: envOf(here.baseUrl),
          workspace: root,
        };
        await chatCommand(argsOf("ollama"), {
          ...io,
          stdin: Readable.from([first, "/forget cobalt", "/forget tin", "/exit"]),
        });
      } else {
        const window = await openWindow("ollama", here.baseUrl);
        await window.ask(first);
        expect(await window.controller.previewForgetUserFact?.("cobalt")).toEqual([]);
        expect(await window.controller.previewForgetUserFact?.("tin")).toEqual([]);
        await window.close();
        said.push(...window.said);
      }
      const text = said.join("\n");
      expect(text.split("1 chat has these words in its messages")).toHaveLength(2);
      expect(text).toContain("/history --all cobalt");
      expect(text).toContain("/delete confirm");
    } finally {
      await here.close();
    }
  },
  60_000,
);

it("/forget that finds nothing saved says in how many chats the words still stand, and how to take them out", async () => {
  const { words, memory } = chatAt(ON_THIS_COMPUTER);
  await memory.put(note("My cobalt salary is 71 thousand", "a"));
  await memory.put(note("Task: cobalt salary | tools=file_list", "a"));
  await memory.put(note("The salary of the gardener", "b"));
  const turns = path.join(root, "beside.jsonl");
  const bridge = createTrajectDbBridge({
    workspaceRoot: root,
    storePath: turns,
    autoDetect: false,
    env: {},
  });
  await bridge.recordTurn({
    workspace: root,
    goal: "Write my Cobalt salary down",
    model: "m",
    status: "completed",
    sessionId: "c",
  });
  pastTurnsGoWith(memory, bridge);
  expect(
    await Promise.all(
      ["cobalt", "salary", "Cobalt SALARY", "tin", "..."].map((query) =>
        chatsWithWords(memory, query),
      ),
    ),
  ).toEqual([2, 3, 2, 0, 0]);
  // Also in a chat at a provider: this is for the person, who sees all of it.
  expect(
    await chatsWithWords(
      withChatUserMemory(new FileMemoryStore(file), undefined, chatAt(AT_A_PROVIDER).words),
      "cobalt",
    ),
  ).toBe(1);
  expect(chatsWithWordsLines(0, "tin")).toEqual([]);
  const said = chatsWithWordsLines(2, "cobalt").join(" ");
  expect(said).toContain("2 chats have these words");
  expect(said).toContain("/history --all cobalt");
  expect(said).toContain("/delete confirm");
  expect(words.goesTo()).toBe(ON_THIS_COMPUTER);
});

it("the place is a field of the chat's own records: the log does not repeat them, and a message said twice is kept once", async () => {
  const store = new FileMemoryStore(file, { automaticRecordLogText: false });
  const { at, words } = chatAt(AT_A_PROVIDER);
  const memory = withChatUserMemory(store, undefined, words);
  const turn = {
    scope: "session",
    sessionId: "a",
    workspaceId: PROJECT,
    agentId: CHAT_AGENT_ID,
    importance: 0.3,
  } as const;
  const tags = ["conversation"];
  const said = await memory.put({
    ...turn,
    tags,
    content: "Water them",
    metadata: { runId: "r", turnRole: "user" },
  });
  expect(said.metadata?.[RAN_AT]).toBe(AT_A_PROVIDER);
  const logged = async () => JSON.stringify(await store.listOperations());
  expect(await logged()).not.toContain("Water them");
  await memory.put({
    ...turn,
    tags,
    content: "Kept by another",
    metadata: { runId: "r", more: 1 },
  });
  expect(await logged()).toContain("Kept by another");

  const runs = new InMemoryDurableRunStore();
  const sayAgain = async (runId: string) =>
    checkpointCompletedTurn({
      ...{
        history: [],
        sessionStore: runs,
        sessionRecordId: "none",
        memory,
        agentId: CHAT_AGENT_ID,
        projectId: PROJECT,
      },
      ...{
        sessionId: "a",
        runId,
        transcriptUserContent: "",
        userInputForMemory: "Water the tulips",
        assistantContent: "Yes.",
      },
    });
  const kept = async () =>
    (await store.list("workspace")).filter(({ content }) => content === "Water the tulips").length;
  await sayAgain("r1");
  await sayAgain("r2");
  expect(await kept()).toBe(1);
  at.place = ON_THIS_COMPUTER; // the same words said here do not take away those said at a provider
  await sayAgain("r3");
  expect(await kept()).toBe(2);
});

it("a helper's place is saved with it", () => {
  const task = {
    ...{ id: "bg-1", target: "researcher", task: "Sort the bulbs", carriedTurns: 0 },
    status: "done",
    ...{ startedAt: "2026-12-26T00:00:00.000Z", promise: Promise.resolve(), ranAt: "own:a:1" },
  } as const;
  const saved = JSON.parse(JSON.stringify(backgroundTaskToRecord(task))) as ReturnType<
    typeof backgroundTaskToRecord
  >;
  const record = { metadata: { backgroundTasks: [saved] } } as unknown as DurableRunRecord;
  const [read] = restoreBackgroundTaskRecords(record);
  expect(backgroundTaskFromRecord(read!).ranAt).toBe("own:a:1");
});

it("what a window holds for its person is given to the model only where it was made, or where that may go", () => {
  const { at, words } = chatAt(ON_THIS_COMPUTER);
  let trees = [{ id: "one", state: "waits" }];
  const mayRead = words.ofWindow(
    () => trees,
    ({ id }) => id,
  );
  const ids = () => trees.filter(mayRead).map(({ id }) => id);
  words.turnBegins();
  expect(ids()).toEqual(["one"]);
  at.place = AT_A_PROVIDER;
  words.turnBegins();
  trees = [
    { id: "one", state: "done" },
    { id: "two", state: "waits" },
  ];
  expect(ids()).toEqual(["two"]);
  at.place = "own:a:1";
  words.turnBegins();
  expect(ids()).toEqual(["two"]);
  at.place = ON_THIS_COMPUTER;
  words.turnBegins();
  expect(ids()).toEqual(["one", "two"]);
});

it("what a window remembers by itself is emptied when the next turn goes somewhere else", () => {
  const { at, words } = chatAt(ON_THIS_COMPUTER);
  const forget = vi.fn();
  words.whenThePlaceChanges(forget);
  words.turnBegins();
  words.turnBegins();
  expect(forget).not.toHaveBeenCalled();
  at.place = AT_A_PROVIDER;
  words.turnBegins();
  words.turnBegins();
  expect(forget).toHaveBeenCalledTimes(1);
});

const SAID = "Please rename the tulip folder to heron-four and note why.";
const NEXT = "Which folder did we rename for the tulips, and why?";
/** One chat with the messages `lines` on the server `url`, as a person starts it: with --backend and a variable. */
type Ask = (
  backend: "ollama" | "openai",
  url: string,
  line: string,
  other?: string,
) => Promise<void>;
const envOf = (url: string, other = url): NodeJS.ProcessEnv => ({
  ...process.env,
  ...{ OLLAMA_HOST: url, OPENAI_BASE_URL: other, OPENAI_API_KEY: "sk-test", OMEGA_TELEMETRY: "0" },
});
const argsOf = (backend: string) => [
  ...["--backend", backend, "--model", backend === "ollama" ? "qwen3:4b" : "gpt-5-mini"],
  ...["--project", PROJECT, "--memory-store", file, "--no-onboarding"],
];
const lineChat: Ask = async (backend, url, line) => {
  const nothing = { write: () => true };
  const io = { stdout: nothing, stderr: nothing, isTty: false, env: envOf(url), workspace: root };
  await chatCommand(argsOf(backend), { ...io, stdin: Readable.from([line, "/exit"]) });
};
/** A window of the full screen; `ask` sends a line and waits for the end of its turn. */
const openWindow = (backend: string, url: string, other = url) =>
  openWindowWith({ env: envOf(url, other), workspace: root }, argsOf(backend));
async function openWindowWith(io: ChatCommandIo, args: readonly string[]) {
  const status: Partial<TuiStatus>[] = [];
  const said: string[] = [];
  const nothing = () => undefined;
  const controller = createLiveTuiController({
    ...{ io, args, workspaceRoot: root },
  });
  await controller.start({
    onStatus: (next) => status.push(next),
    onMessage: ({ text }) => void said.push(text),
    ...{ onStreamDelta: nothing, onStreamEnd: nothing, onTool: nothing },
    // The person says yes to every card: what may not go along is to stay all the same.
    onApproval: (request) => void controller.resolveApproval(request.id, "once"),
    ...{ onThinking: nothing, onModelOptions: nothing },
    ...{ onSocietyTree: nothing, onExit: nothing, onAccessQuestion: nothing },
  });
  const settled = () => status.filter((one) => one.settledTurn === true).length;
  return {
    ...{ controller, said },
    ask: async (line: string) => {
      const before = settled();
      controller.submit(line);
      await vi.waitFor(() => expect(settled()).toBeGreaterThan(before), { timeout: 20_000 });
    },
    close: async () => {
      if (controller.shutdown !== undefined) await controller.shutdown();
      else controller.stop();
    },
  };
}
const fullScreen: Ask = async (backend, url, line, other) => {
  const window = await openWindow(backend, url, other);
  await window.ask(line);
  await window.close();
};

describe.each([
  ["line chat", lineChat],
  ["full screen", fullScreen],
] as const)("in the %s", (_name, ask) => {
  it("a chat at a provider is given nothing of a chat here, and a chat here is given both", async () => {
    let calls = 0;
    const answer = (body: { messages: { role: string }[] }) => {
      calls += 1;
      const isDone = body.messages.at(-1)?.role === "tool";
      return isDone || !JSON.stringify(body.messages.at(-1)).includes("rename the tulip")
        ? { content: "It is done." }
        : { toolCalls: [{ id: `c${calls}`, name: "file_list", arguments: { path: "." } }] };
    };
    const server = await startFakeOpenAIServer({ turns: Array(60).fill(answer) });
    const bodies = () => JSON.stringify(server.requests.map((request) => request.body));
    try {
      const url = server.baseUrl;
      await ask("ollama", url, SAID);
      const first = server.requests.length;
      expect(bodies()).toContain("heron-four");
      await ask("ollama", url, NEXT);
      const second = JSON.stringify(server.requests.slice(first).map(({ body }) => body));
      expect(second).toContain("heron-four"); // so the next check is no empty one
      const before = server.requests.length;
      await ask("openai", url, NEXT);
      expect(server.requests.length).toBeGreaterThan(before);
      const third = JSON.stringify(server.requests.slice(before).map(({ body }) => body));
      expect(third).not.toContain("heron-four");
      const kept = await new FileMemoryStore(file).list();
      expect(JSON.stringify(kept)).toContain("heron-four");
    } finally {
      await server.close();
    }
  }, 120_000);
});

type Body = { messages: { role: string; content?: unknown }[] };
const lastOf = (body: Body): string => JSON.stringify(body.messages.at(-1));
const isAfterTool = (body: Body): boolean => body.messages.at(-1)?.role === "tool";

it("a window that begins a new chat at a provider brings nothing of its chat here along", async () => {
  const answer = (body: Body) =>
    !isAfterTool(body) && lastOf(body).includes("rename the tulip")
      ? { toolCalls: [{ id: "c1", name: "file_list", arguments: { path: "." } }] }
      : { content: "It is done." };
  const server = await startFakeOpenAIServer({ turns: Array(60).fill(answer) });
  const window = await openWindow("ollama", server.baseUrl);
  try {
    await window.ask(SAID);
    window.controller.dispatchSlash!("/new"); // and no wait: the window has the id of the old chat for a moment more
    await vi.waitFor(async () =>
      expect(await window.controller.switchModel?.("openai", "gpt-5-mini")).toMatchObject({
        ok: true,
      }),
    );
    const before = server.requests.length;
    await window.ask(NEXT);
    const bodies = JSON.stringify(server.requests.slice(before).map(({ body }) => body));
    expect(bodies).toContain("Which folder did we rename");
    expect(bodies).not.toContain("heron-four");
  } finally {
    await window.close();
    await server.close();
  }
}, 60_000);

/** It says one word at once and holds another in its line. */
const RUNS = "echo thornbill; sleep 40; echo zebrafinch";
const START = { cursor: { stdout: 0, stderr: 0 } };
it.each([
  ["all of them", undefined, "shell_output"],
  ["its output", START, "shell_output"],
  ["its end", "", "shell_kill"],
] as const)(
  "a command that a chat here started is not there for a new chat at a provider: %s",
  async (_what, one, tool) => {
    let id = "";
    /** The call that the model makes next. */
    let next: object | undefined = {
      ...{ id: "c1", name: "shell", arguments: { background: true, command: RUNS } },
    };
    const answer = (body: Body) => {
      id = /\bjob_[0-9a-f]{12}\b/u.exec(JSON.stringify(body))?.[0] ?? id;
      const call = next;
      next = undefined;
      return call === undefined ? { content: "It is done." } : { toolCalls: [call] };
    };
    const server = await startFakeOpenAIServer({ turns: Array(60).fill(answer) as never });
    const window = await openWindow("ollama", server.baseUrl);
    const newChat = async (): Promise<void> => {
      const before = window.controller.currentSessionId!();
      window.controller.dispatchSlash!("/new");
      await vi.waitFor(() => expect(window.controller.currentSessionId!()).not.toBe(before), 9_000);
    };
    /** What the model is sent when it looks. */
    const looks = async (): Promise<string> => {
      const input = { ...(one === undefined ? {} : { jobId: id }), ...(one === "" ? {} : one) };
      next = { id: "c2", name: tool, arguments: input };
      const before = server.requests.length;
      await window.ask("Is it up?");
      return JSON.stringify(server.requests.slice(before).map(({ body }) => body));
    };
    try {
      await window.ask("Please start the server.");
      if (tool === "shell_output") {
        await newChat();
        expect(await looks()).toMatch(/thornbill|zebrafinch/u); // a new chat on the same model still finds it
      }
      await newChat();
      await vi.waitFor(async () =>
        expect(await window.controller.switchModel?.("openai", "gpt-5-mini")).toMatchObject({
          ok: true,
        }),
      );
      const bodies = await looks();
      expect(bodies).not.toMatch(/zebrafinch|thornbill/u);
      expect(bodies).toContain(one === undefined ? "jobs" : "no background job of_another_chat");
    } finally {
      await window.close();
      await server.close();
    }
  },
  60_000,
);
it("a background task that began at a provider is given nothing of a chat here, when its chat goes on here", async () => {
  await memoryOfTwoChats();
  let goOn = (): void => undefined;
  const isTime = new Promise<void>((resolve) => {
    goOn = resolve;
  });
  const task = "sort the bulbs of the garden";
  const ofTask: string[] = [];
  const answer = async (body: Body) => {
    const whole = JSON.stringify(body.messages);
    if (!whole.includes(task)) return { content: "It is done." };
    ofTask.push(whole);
    if (isAfterTool(body)) return { content: "Sorted." };
    await isTime;
    return { toolCalls: [{ id: "c1", name: "recall", arguments: { query: "tulips" } }] };
  };
  const server = await startFakeOpenAIServer({ turns: Array(60).fill(answer) });
  const window = await openWindow("openai", server.baseUrl);
  try {
    window.controller.dispatchSlash!(`/bg ${task}`);
    await vi.waitFor(() => expect(ofTask.length).toBeGreaterThan(0), { timeout: 20_000 });
    expect(await window.controller.switchModel?.("ollama", "qwen3:4b")).toMatchObject({ ok: true });
    goOn();
    await vi.waitFor(() => expect(ofTask.length).toBeGreaterThan(1), { timeout: 20_000 });
    expect(ofTask.at(-1)).toContain("The roses need tulips beside them.");
    expect(ofTask.join("\n")).not.toContain("behind the shed");
  } finally {
    await window.close();
    await server.close();
  }
}, 60_000);

/** Every text that leaves for the other server, whatever asks for it; none of `marks` may be in one. */
const leaves = (
  requests: readonly { readonly body: unknown }[],
  marks: readonly string[],
): string[] => {
  const all = requests.map(({ body }) => JSON.stringify(body));
  return marks.filter((mark) => all.some((text) => text.includes(mark)));
};
const MARKS = {
  ...{ said: "zebrafinch", answered: "thornbill", helper: "larkspur", task: "firecrest" },
};
/** What the model of the other place tries, one after the other: every tool that can read something of another chat. */
const TRIES: readonly (readonly [string, object])[] = [
  ["session_search", { recent: true }],
  ["session_search", { query: "tulips" }],
  ["recall", { query: "tulips" }],
  ["inspect_background_tasks", {}],
  ["inspect_background_tasks", { id: "bg-1" }],
  ["continue_background_task", { id: "bg-1", message: "Say it again." }],
  ["request_background_merge", { id: "bg-1" }],
  ["inspect_task_tree", {}],
  ["task_tree_receipts", {}],
  ...[
    "memory",
    "workflow",
    "organism",
    "harness",
    "society",
    "tooling",
    "framework",
    "component",
    "safety",
    "realtime",
  ].map((name) => [`${name}_status`, {}] as const),
];

it.each(["/new", "another window"])(
  "nothing of a chat here is in any request that leaves for another place, after %s",
  async (how) => {
    let helperEnds = (): void => undefined;
    const isTime = new Promise<void>((resolve) => {
      helperEnds = resolve;
    });
    const here = await startFakeOpenAIServer({
      turns: Array(80).fill(async (body: Body) => {
        const whole = JSON.stringify(body.messages);
        if (whole.includes("sort the bulbs")) {
          await isTime;
          return { content: `Sorted: ${MARKS.helper}.` };
        }
        return !isAfterTool(body) && lastOf(body).includes(MARKS.said)
          ? { toolCalls: [{ id: "c1", name: "file_list", arguments: { path: "." } }] }
          : { content: `It is done, ${MARKS.answered}.` };
      }),
    });
    let tried = 0;
    const there = await startFakeOpenAIServer({
      turns: Array(80).fill(() => {
        const next = TRIES[tried];
        tried += 1;
        return next === undefined
          ? { content: "That is all." }
          : { toolCalls: [{ id: `t${tried}`, name: next[0], arguments: next[1] }] };
      }),
    });
    let window = await openWindow("ollama", here.baseUrl, there.baseUrl);
    try {
      await window.ask(`Call the tulips ${MARKS.said} and look into the folder.`);
      window.controller.dispatchSlash!(`/bg sort the bulbs of the tulips, ${MARKS.task}`);
      await vi.waitFor(
        () =>
          expect(
            here.requests.some(({ body }) => JSON.stringify(body).includes("sort the bulbs")),
          ).toBe(true),
        { timeout: 20_000 },
      );
      await window.ask("Thank you, and what else about the tulips?");
      if (how === "/new") {
        window.controller.dispatchSlash!("/new");
        await vi.waitFor(async () =>
          expect(await window.controller.switchModel?.("openai", "gpt-5-mini")).toMatchObject({
            ok: true,
          }),
        );
        helperEnds();
        await vi.waitFor(
          () => expect(window.said.join("\n")).toContain("so its result is not sent"),
          {
            timeout: 20_000,
          },
        );
      } else {
        helperEnds();
        await window.close();
        window = await openWindow("openai", there.baseUrl, there.baseUrl);
      }
      await window.ask("Hello there, what do you know about the tulips?");
      // What the person looks at in between reads the saved work again.
      for (const command of ["/tree", "/tasks", "/plan show", "/task bg-1"])
        window.controller.dispatchSlash!(command);
      await vi.waitFor(() => expect(window.said.length).toBeGreaterThan(0));
      tried = 0;
      await window.ask("And now, what do you know about the tulips?");
      const texts = there.requests.map(({ body }) => JSON.stringify(body));
      expect(texts.length).toBeGreaterThan(2 * TRIES.length);
      expect(texts.at(-1)).toContain("leftOut"); // the search ran, and says that it left something out
      expect(leaves(there.requests, Object.values(MARKS))).toEqual([]);
    } finally {
      await window.close();
      await here.close();
      await there.close();
    }
  },
  120_000,
);

it.each(["window", "line"])(
  "the person takes a chat here to another model: what stands in it goes along, which is said; after /new nothing of it does (%s)",
  async (kind) => {
    const here = await startFakeOpenAIServer({
      turns: Array(40).fill((body: Body) => ({
        content: JSON.stringify(body.messages).includes("sort the bulbs")
          ? `Sorted: ${MARKS.helper}.`
          : `It is done, ${MARKS.answered}.`,
      })),
    });
    const there = await startFakeOpenAIServer({
      turns: Array(40).fill({ content: "At a provider." }),
    });
    const [first, inChat, afterNew] = [
      `Call the tulips ${MARKS.said}, please.`,
      "What did we call the tulips?",
      "Hello, what about the tulips now?",
    ];
    const said: string[] = [];
    try {
      if (kind === "line") {
        const stdout = { write: (text: string) => said.push(text) > 0 };
        // A line chat on Ollama leaves it only for a provider of the person's own: `openai/x` is a name that Ollama has too.
        const own = {
          version: 1,
          providers: { mine: { baseUrl: there.baseUrl, auth: { env: "OWN_KEY" } } },
          models: [{ id: "m1", provider: "mine" }],
        };
        await mkdir(path.join(root, "omega-home"), { recursive: true });
        writeFileSync(path.join(root, "omega-home", "models.json"), JSON.stringify(own));
        const io = {
          stdout,
          stderr: stdout,
          isTty: false,
          env: { ...envOf(here.baseUrl, there.baseUrl), OWN_KEY: "k" },
          workspace: root,
        };
        const lines = [first, "/model mine/m1", inChat, "/new", afterNew, "/exit"];
        await chatCommand(argsOf("ollama"), { ...io, stdin: Readable.from(lines) });
      } else {
        const window = await openWindow("ollama", here.baseUrl, there.baseUrl);
        try {
          await window.ask(first);
          window.controller.dispatchSlash!("/bg sort the bulbs of the tulips");
          await vi.waitFor(
            () => expect(window.said.join("\n")).toContain("Your next message takes the result"),
            { timeout: 20_000 },
          );
          await vi.waitFor(async () =>
            expect(await window.controller.switchModel?.("openai", "gpt-5-mini")).toMatchObject({
              ok: true,
            }),
          );
          await window.ask(inChat);
          window.controller.dispatchSlash!("/new");
          await vi.waitFor(() => expect(window.said.join("\n")).toContain("New chat"));
          await window.ask(afterNew);
        } finally {
          await window.close();
          said.push(...window.said);
        }
      }
      const bodies = there.requests.map(({ body }) => JSON.stringify(body));
      const [before, after] = [
        bodies.filter((body) => body.includes(inChat) && !body.includes(afterNew)),
        bodies.filter((body) => body.includes(afterNew)),
      ];
      expect([before.length > 0, after.length > 0]).toEqual([true, true]);
      expect(before.join("\n")).toContain(MARKS.said);
      if (kind === "window") expect(before.join("\n")).toContain(MARKS.helper);
      expect(Object.values(MARKS).filter((mark) => after.join("\n").includes(mark))).toEqual([]);
      const line = said.join("\n");
      expect(
        line.split(`Everything in this chat goes along to ${kind === "line" ? "mine" : "OpenAI"}`),
      ).toHaveLength(2);
      expect(line).toContain("To stay with qwen3:4b, change back with /model first.");
    } finally {
      await here.close();
      await there.close();
    }
  },
  120_000,
);

/** Memory with words of a chat here and of one at a provider. */
async function memoryOfTwoChats(): Promise<void> {
  await chatAt(ON_THIS_COMPUTER).memory.put(note("The tulips stand behind the shed.", "a"));
  await chatAt(AT_A_PROVIDER).memory.put(note("The roses need tulips beside them.", "b"));
}

it.each([
  ["a setting allows it", true],
  ["the person agreed to it in this chat", false],
])(
  "a turn that goes on at a provider after a failure, because %s, brings no words of another chat here",
  async (_why, bySetting) => {
    const here = await startFakeOpenAIServer({
      turns: Array(60).fill((body: Body) => {
        if (JSON.stringify(body.messages).includes(NEXT))
          return { status: 503, error: "overloaded" };
        return !isAfterTool(body) && lastOf(body).includes("rename the tulip")
          ? { toolCalls: [{ id: "c1", name: "file_list", arguments: { path: "." } }] }
          : { content: "It is done." };
      }),
    });
    const there = await startFakeOpenAIServer({
      turns: Array(20).fill({ content: "At a provider." }),
    });
    vi.stubEnv("OPENAI_BASE_URL", there.baseUrl);
    if (bySetting) vi.stubEnv("OMEGA_ALLOW_REMOTE_FAILOVER", "1");
    try {
      await fullScreen("ollama", here.baseUrl, SAID, there.baseUrl);
      const window = await openWindow("ollama", here.baseUrl, there.baseUrl);
      if (!bySetting) window.controller.agreeToOther!("openai");
      window.controller.submit(NEXT);
      await vi.waitFor(() => expect(there.requests.length).toBeGreaterThan(0), { timeout: 40_000 });
      await window.close();
      const bodies = JSON.stringify(there.requests.map(({ body }) => body));
      expect(bodies).toContain("Which folder did we rename");
      expect(bodies).not.toContain("heron-four");
    } finally {
      await here.close();
      await there.close();
    }
  },
  90_000,
);
