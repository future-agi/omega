/**
 * A short message such as "Go on." has the memory of the task before it: in the full screen and in the line chat, with a scripted
 * model that writes down what it is given.
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  FileMemoryStore,
  InMemoryDurableRunStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
  type Message,
} from "@omega/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { CHAT_AGENT_ID } from "./agent-runtime.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import type { ChatTuiController, TuiStatus } from "./tui/types.js";
import { filterRelevantFactHits, ownHitsFirst, ownRecallText, turnRecallQuery } from "./turn-recall-query.js";

const FACT = "The weekly files start with three stars";
const ASKED = "Write the weekly files with their stars.";
const PROJECT = "go-on";
const SESSION = "go-on-session";

class Scripted implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  readonly requests: ModelRequest[] = [];
  private answer(request: ModelRequest): ModelResponse {
    if (request.agent.id === CHAT_AGENT_ID) this.requests.push(request);
    return { content: "Noted." };
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.answer(request);
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.answer(request);
    yield { kind: "model.stream.delta", content: response.content as string };
    yield { kind: "model.stream.completed", response };
  }
}

let root: string;
let workspace: string;
let file: string;
const open: ChatTuiController[] = [];
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "omega-own-words-"));
  workspace = path.join(root, "workspace");
  file = path.join(root, "memory.json");
  await mkdir(workspace);
  await mkdir(path.join(root, "home"));
  vi.stubEnv("HOME", path.join(root, "home"));
  vi.stubEnv("OMEGA_HOME", path.join(root, "omega-home"));
  vi.stubEnv("OMEGA_BRAIN_DIR", path.join(root, "brain"));
});
afterEach(async () => {
  for (const controller of open.splice(0)) {
    if (controller.shutdown !== undefined) await controller.shutdown();
    else controller.stop();
  }
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});

const fact = (store: FileMemoryStore, content = FACT) =>
  store.put({
    scope: "workspace",
    workspaceId: PROJECT,
    agentId: CHAT_AGENT_ID,
    content,
    tags: ["user-fact", "conversation"],
    importance: 0.9,
  });
/** So many others that they do not all fit into the instructions (few-facts.ts). */
const crowd = async (store: FileMemoryStore): Promise<void> => {
  for (let nth = 0; nth < 30; nth += 1) await fact(store, `Small ${nth}: teal`);
  for (let nth = 0; nth < 10; nth += 1) await fact(store, `Note ${nth}: ${"purple melon ".repeat(38)}`);
};
const given = (request: ModelRequest | undefined): string =>
  JSON.stringify(request?.messages ?? []);
const last = (request: ModelRequest | undefined): string =>
  String(request?.messages.filter(({ role }) => role === "user").at(-1)?.content);

/** A chat in the full screen; `turn` sends a message and gives the first request to the model for it. */
async function fullScreen(isVendor = false) {
  const provider = new Scripted();
  if (isVendor)
    Object.assign(provider, {
      keepsTurnHints: true,
      route: { providerId: "openai", endpointId: "api", modelId: "fixture" },
    });
  const status: Partial<TuiStatus>[] = [];
  const nothing = () => undefined;
  const controller = createLiveTuiController({
    io: {
      provider,
      memory: new FileMemoryStore(file),
      sessionStore: new InMemoryDurableRunStore(),
      workspace,
    },
    args: [
      "--model",
      "fixture",
      "--project",
      PROJECT,
      "--session",
      SESSION,
      "--brain-dir",
      path.join(root, "brain"),
    ],
    workspaceRoot: workspace,
  });
  open.push(controller);
  await controller.start({
    onStatus: (next) => status.push(next),
    onMessage: nothing,
    onStreamDelta: nothing,
    onStreamEnd: nothing,
    onTool: nothing,
    onThinking: nothing,
    onApproval: nothing,
    onModelOptions: nothing,
    onSocietyTree: nothing,
    onExit: nothing,
  });
  const settled = () => status.filter((one) => one.settledTurn === true).length;
  return async (text: string): Promise<ModelRequest | undefined> => {
    const turns = settled();
    const before = provider.requests.length;
    controller.submit(text);
    await vi.waitFor(() => expect(settled()).toBeGreaterThan(turns), { timeout: 20_000 });
    return provider.requests[before];
  };
}

it("the full screen", async () => {
  await fact(new FileMemoryStore(file));
  await crowd(new FileMemoryStore(file));
  const turn = await fullScreen();
  await turn(ASKED);
  const next = await turn("Go on.");
  expect(last(next)).toContain(FACT);
  expect(last(next).endsWith("Go on.")).toBe(true);
}, 60_000);

it.each([
  ["a vendor's own address", true],
  ["a gateway", false],
] as const)("with few facts, which stand at every message, \"Go on.\" still finds what was said of the task: %s", async (_name, isVendor) => {
  const store = new FileMemoryStore(file);
  await fact(store, "The person likes tea");
  await store.put({
    scope: "workspace",
    workspaceId: PROJECT,
    agentId: CHAT_AGENT_ID,
    content: "user: the weekly files with their stars went to the printer in Riga",
    tags: ["conversation"],
    importance: 0.8,
  });
  const turn = await fullScreen(isVendor);
  await turn(ASKED);
  const next = await turn("Go on.");
  const messages = next?.messages ?? [];
  const at = messages.map(({ role }) => role).lastIndexOf("user");
  // At a vendor's own address the rows of a message stand behind it; those of the first message are not looked at.
  const rows = isVendor ? messages.slice(at) : messages;
  expect(JSON.stringify(rows)).toContain("printer in Riga");
  expect(JSON.stringify(rows)).toContain("The person likes tea");
}, 60_000);

it("a short message with a word of its own finds the fact that has it, among many of the task", async () => {
  const landlord = "My landlord is Mr Okafor";
  const store = new FileMemoryStore(file);
  for (let index = 0; index < 20; index += 1)
    await fact(store, `The weekly files of part ${index} start with their stars`);
  await fact(store, landlord);
  await crowd(store);
  const turn = await fullScreen();
  await turn(ASKED);
  const next = last(await turn("Landlord name?"));
  expect(next).toContain(landlord);
  expect(next).toContain("start with their stars");
}, 60_000);

it("the line chat", async () => {
  await fact(new FileMemoryStore(file));
  const provider = new Scripted();
  const quiet = { write: () => true };
  const sessionStore = new InMemoryDurableRunStore();
  const turn = (text: string) =>
    chatCommand(
      ["--no-tui", "--model", "fixture", "--project", PROJECT, "--session", SESSION, text],
      {
        stdout: quiet,
        stderr: quiet,
        provider,
        memory: new FileMemoryStore(file),
        sessionStore,
        workspace,
      } as unknown as Parameters<typeof chatCommand>[1],
    );
  await turn(ASKED);
  const before = provider.requests.length;
  await turn("Go on.");
  expect(given(provider.requests[before])).toContain(FACT);
}, 60_000);

it("searches by the same rule as a run of core", async () => {
  // Not public, and not of this package: read from its source.
  const source = new URL("../../../core/src/turn-recall-query.ts", import.meta.url).href;
  const core = (await import(source)) as {
    turnRecallQuery: (input: { input: string; history: Message[] }) => string;
    ownRecallText: (input: { input: string; history: Message[] }) => string | undefined;
    ownHitsFirst: typeof ownHitsFirst;
  };
  const history: Message[] = [
    { role: "user", content: "Write the weekly files." },
    { role: "user", content: [{ type: "text", text: "Yes." }] },
    { role: "assistant", content: "Shall I go on with those of May?" },
  ];
  const notes: Message[] = [
    {
      role: "user",
      content: "Continue the work from the last state of the run.",
      metadata: { runtimeContinuation: "task_check" },
    },
    {
      role: "user",
      content: "Look at the disk every day and write a report.",
      metadata: { omegaSyntheticTurn: "scheduled" },
    },
  ];
  for (const asked of [
    "Go on.",
    "继续",
    "ok",
    "What opens the monthly sheet?",
    "Internationalisation configuration",
    "Write the tests",
    "Landlord name?",
    "房东是谁?",
  ])
    for (const turns of [history, [...history, ...notes], history.slice(1), []]) {
      expect(turnRecallQuery(asked, turns)).toBe(
        core.turnRecallQuery({ input: asked, history: turns }),
      );
      expect(ownRecallText(asked, turns)).toBe(
        core.ownRecallText({ input: asked, history: turns }),
      );
    }
  const hits = ["my landlord", "landlords", "Mr Okafor", "我的房东是谁?奥卡福", "the landlord"].map(
    (content, id) => ({
      record: { id: `${id}`, content },
    }),
  );
  for (const asked of ["Landlord name?", "房东是谁?", "Go on."])
    for (const places of [1, 4, 5])
      expect(ownHitsFirst(asked, hits, hits.slice(2, 4), places)).toEqual(
        core.ownHitsFirst(asked, hits, hits.slice(2, 4), places),
      );
  expect(turnRecallQuery("Go on.", [...history, ...notes])).toBe("Write the weekly files.\nGo on.");
});

it("filterRelevantFactHits abstains on unrelated coding prompts while keeping specific matches", () => {
  const mkHit = (id: string, content: string, score: number, reason = "lexical match") => ({
    record: {
      id,
      scope: "workspace" as const,
      content,
      tags: ["user-fact"],
      importance: 0.9,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
    score,
    reason,
    signals: { lexical: score, embeddingCosine: 0 },
  });

  // Unrelated CS prompt should abstain from weak generic-token matches.
  const unrelated = filterRelevantFactHits(
    "Write a binary search function in Rust with generic Ord bounds.",
    [mkHit("1", "Search results use a Redis cache in staging.", 0.35)],
  );
  expect(unrelated).toEqual([]);

  // Specific identifier match passes, and weak trailing distractor is pruned.
  const specific = filterRelevantFactHits("Where do we store analytics clickstreams?", [
    mkHit("1", "We store analytics clickstreams in ClickHouse cluster ch-east-04.", 0.92),
    mkHit("2", "We store temporary uploads in an S3 bucket.", 0.35),
  ]);
  expect(specific.map((h) => h.record.id)).toEqual(["1"]);

  // Neural semantic hits (embeddingCosine >= 0.4) pass even with zero lexical overlap.
  const semantic = filterRelevantFactHits("How do releases roll out to Kubernetes?", [
    {
      ...mkHit("3", "We deploy with ArgoCD on GKE.", 0.72, "semantic match"),
      signals: { lexical: 0, embeddingCosine: 0.78 },
    },
  ]);
  expect(semantic.map((h) => h.record.id)).toEqual(["3"]);
});

it("recalls short direct lookups and project component questions without false positives on greetings or generic CS prompts", () => {
  const mkHit = (id: string, content: string, score: number) => ({
    record: {
      id,
      scope: "workspace" as const,
      content,
      tags: ["user-fact"],
      importance: 0.9,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
    score,
    reason: "lexical",
  });

  const logoHits = filterRelevantFactHits("what colour is our logo?", [
    mkHit("logo-1", "Our logo is green.", 0.8),
    mkHit("other-1", "Production deploys happen on Tuesdays.", 0.3),
  ]);
  expect(logoHits.map((h) => h.record.id)).toEqual(["logo-1"]);

  const nameHits = filterRelevantFactHits("what is my name?", [
    mkHit("name-1", "The user's name is Tomasz Nowak.", 0.78),
    mkHit("other-2", "Staging database is Postgres 16.", 0.3),
  ]);
  expect(nameHits.map((h) => h.record.id)).toEqual(["name-1"]);

  const greetingHits = filterRelevantFactHits("hello there", [
    mkHit("name-1", "The user's name is Tomasz Nowak.", 0.6),
    mkHit("logo-1", "Our logo is green.", 0.6),
  ]);
  expect(greetingHits).toEqual([]);

  const apiDb = filterRelevantFactHits("which database does the api use?", [
    mkHit("api-db", "Our API uses Postgres.", 0.8),
    mkHit("noise-1", "Service 1 runs on cluster ch-east-01.", 0.2),
  ]);
  expect(apiDb.map((h) => h.record.id)).toEqual(["api-db"]);

  const backendCache = filterRelevantFactHits("what cache does the backend use?", [
    mkHit("cache", "Our backend uses Valkey 8.", 0.75),
    mkHit("noise-2", "My dog is called Rex.", 0.1),
  ]);
  expect(backendCache.map((h) => h.record.id)).toEqual(["cache"]);

  const csTree = filterRelevantFactHits("What is a binary search tree?", [
    mkHit("unrelated", "Our API uses Postgres.", 0.4),
  ]);
  expect(csTree).toEqual([]);
});
