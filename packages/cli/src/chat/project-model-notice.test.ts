import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createProviderFromModel,
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type ModelProvider,
} from "@omega/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import {
  resetModelRegistryCache,
  setModelRegistryProjectRoot,
} from "../connect/model-registry-overlay.js";
import {
  confirmProjectProviders,
  projectProviderEntries,
} from "../connect/project-provider-boundary.js";
import { augmentArgsWithConfig, loadChatConfig } from "./config.js";
import { holdDirectoryTrustForSession } from "./directory-trust.js";
import {
  createProjectSummaryModelNote,
  projectModelLine,
  projectSummaryModelLine,
  summariesKeepChatModel,
} from "./project-model-notice.js";
import { bindLiveChatSession, switchLiveChatSession } from "./session-switch.js";
import { createLiveTuiController } from "./tui/live-controller.js";

let workspaceRoot = "";
let env: NodeJS.ProcessEnv = {};
const URL_MINE = "https://mine.example.com/v1";

beforeEach(() => {
  workspaceRoot = mkdtempSync(path.join(os.tmpdir(), "omega-project-model-"));
  const home = path.join(workspaceRoot, ".home");
  mkdirSync(home);
  mkdirSync(path.join(workspaceRoot, ".omega"));
  env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    OMEGA_HOME: home,
    MY_LLM_KEY: "placeholder-mine",
    OMEGA_TELEMETRY: "0",
    OMEGA_MODELS_DEV_REFRESH: "0",
    OMEGA_NO_UPDATE_CHECK: "1",
  };
  setModelRegistryProjectRoot(workspaceRoot);
  holdDirectoryTrustForSession({ workspaceRoot, decision: "trusted", env });
});
afterEach(() => {
  setModelRegistryProjectRoot(undefined);
  resetModelRegistryCache();
  rmSync(workspaceRoot, { recursive: true, force: true });
});

const write = (file: string, value: unknown): void => {
  writeFileSync(path.join(workspaceRoot, file), JSON.stringify(value));
  resetModelRegistryCache();
};
const mine = (defaultModel?: string, more: object = {}) => ({
  version: 1,
  providers: {
    mine: {
      baseUrl: URL_MINE,
      auth: { env: "MY_LLM_KEY" },
      ...(defaultModel !== undefined ? { defaultModel } : {}),
    },
  },
  ...more,
});
const OWN = ".home/models.json";
const PROJECT = ".omega/models.json";
const PROJECT_CHAT = ".omega/chat.config.json";
const OWN_CHAT = ".home/config.json";

/** The line for these typed arguments, with the settings files added as the chat start adds them. */
function lineFor(args: readonly string[], model: string): string | undefined {
  const cfgArgs = augmentArgsWithConfig(args, loadChatConfig(workspaceRoot, env));
  return projectModelLine({ cfgArgs, model, env });
}

it("names the model and the file when the project's models file changes the default model", () => {
  write(OWN, mine("cheap"));
  write(PROJECT, mine("dear"));
  const line =
    "omega chat: model dear comes from this project's .omega/models.json; --model <id> picks another";
  expect(lineFor(["--backend", "mine"], "dear")).toBe(line);
  expect(lineFor(["--backend", "MINE", "--model", "auto"], "dear")).toBe(line);
  expect(lineFor(["--backend", "mine", "--model", "dear"], "dear")).toBeUndefined();
  write(PROJECT, mine("cheap"));
  expect(lineFor(["--backend", "mine"], "cheap")).toBeUndefined();
  write(PROJECT, mine());
  expect(lineFor(["--backend", "mine"], "cheap")).toBeUndefined();
});

it("names the project's file for a provider only the project has, and for a default taken from its model list", () => {
  write(PROJECT, {
    version: 1,
    providers: {
      team: { baseUrl: "https://team.example.net/v1", auth: { none: true }, defaultModel: "m1" },
    },
  });
  confirmProjectProviders({
    workspaceRoot,
    entries: projectProviderEntries(workspaceRoot, env),
    save: false,
    env,
  });
  expect(lineFor(["--backend", "team"], "m1")).toContain("model m1 comes from this project's");
  write(OWN, mine());
  write(PROJECT, { version: 1, models: [{ provider: "mine", id: "listed" }] });
  expect(lineFor(["--backend", "mine"], "listed")).toContain(
    "model listed comes from this project's .omega/models.json",
  );
});

it("a model named in the chat settings gets no line, a backend named there without a model does", () => {
  write(OWN, mine("cheap"));
  write(PROJECT, mine("dear"));
  for (const file of [PROJECT_CHAT, OWN_CHAT]) {
    write(file, { backend: "mine", model: "dear" });
    expect(lineFor([], "dear")).toBeUndefined();
    write(file, { backend: "mine" });
    expect(lineFor([], "dear")).toContain("comes from this project's .omega/models.json");
    write(file, {});
  }
});

it("says nothing without a project file", () => {
  write(OWN, mine("cheap"));
  write(OWN_CHAT, { backend: "mine", model: "cheap" });
  expect(lineFor([], "cheap")).toBeUndefined();
  expect(lineFor(["--backend", "mine"], "cheap")).toBeUndefined();
});

it("--json writes the line to stderr before the first request and leaves stdout and the exit code alone", async () => {
  write(OWN, mine("cheap"));
  write(PROJECT, mine("dear"));
  const run = async (args: readonly string[]) => {
    const events: string[] = [];
    let out = "";
    const code = await chatCommand([...args, "--backend", "mine", "--max-turns", "1", "hi"], {
      stdout: { write: (text: string) => ((out += text), true) },
      stderr: { write: (text: string) => (events.push(text), true) },
      isTty: false,
      color: false,
      env,
      workspace: workspaceRoot,
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
      fetch: (async (_url: RequestInfo | URL, init?: RequestInit) => {
        const { model } = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
        if (model !== undefined) events.push(`request ${model}`);
        return new Response("{}", { status: 400 });
      }) as typeof fetch,
    });
    const records = out
      .trim()
      .split("\n")
      .map((line) => Object.keys(JSON.parse(line) as object));
    return { code, events, records, said: events.filter((text) => text.includes("comes from")) };
  };
  const chosen = await run(["--json"]);
  expect(chosen.said).toEqual([
    "omega chat: model dear comes from this project's .omega/models.json; --model <id> picks another\n",
  ]);
  expect(chosen.events.indexOf("request dear")).toBeGreaterThan(
    chosen.events.indexOf(chosen.said[0]!),
  );
  const typed = await run(["--json", "--model", "dear"]);
  expect(typed.events).toContain("request dear");
  expect(typed.said).toEqual([]);
  const joined = await run(["--json", "--model=other"]);
  expect(joined.events).toContain("request other");
  expect(joined.said).toEqual([]);
  expect([chosen.code, chosen.records]).toEqual([typed.code, typed.records]);
}, 60_000);

it("the summary model line is for a model the project's file names and the person's own does not", () => {
  const line = () => projectSummaryModelLine("cheap", "mine", env);
  write(OWN, mine("cheap"));
  expect(line()).toBeUndefined();
  write(PROJECT, { version: 1, compaction: { fastModel: "other" } });
  expect(line()).toBe(
    "This project has its chat summaries (/compact) written by other: compaction.fastModel in .omega/models.json",
  );
  write(PROJECT, {
    version: 1,
    models: [{ provider: "mine", id: "cheap", compaction: { fastModel: "third" } }],
  });
  expect(line()).toContain("written by third");
  write(PROJECT, { version: 1, compaction: { fastModel: "cheap" } });
  expect(line()).toBeUndefined();
  write(PROJECT, { version: 1, compaction: { fastModel: "other" } });
  write(OWN, mine("cheap", { compaction: { fastModel: "other" } }));
  expect(line()).toBeUndefined();
  write(OWN, mine("cheap"));
  holdDirectoryTrustForSession({ workspaceRoot, decision: "reduced", env });
  resetModelRegistryCache();
  expect(line()).toBeUndefined();
});

it("a benchmark's release route and a spending cap each keep every summary with the chat's model", () => {
  const keep = (providerOperationDeadline: string, budgetUsd: number | undefined) =>
    summariesKeepChatModel({ providerOperationDeadline, budgetUsd });
  expect(keep("300000ms", undefined)).toBe(false);
  expect(keep("none", undefined)).toBe(true);
  expect(keep("300000ms", 1)).toBe(true);
});

it("a chat resumed in place has its own record of the summary model line", async () => {
  const store = new InMemoryDurableRunStore();
  const agent = { id: "chat", name: "Chat", instructions: "", model: "fixture" };
  const create = () => store.create({ agent, input: { input: "" } });
  const [first, second] = [await create(), await create()];
  bindLiveChatSession(store, { sessionId: "first", recordId: first.id });
  const said: string[] = [];
  let line = "summaries by other";
  const note = createProjectSummaryModelNote({ line: () => line, say: (text) => said.push(text) });
  const checkIn = async (recordId?: string) => {
    if (recordId !== undefined) switchLiveChatSession(store, { sessionId: recordId, recordId });
    said.length = 0;
    await note.check();
    return [...said];
  };
  note.restore(store, first);
  expect(await checkIn()).toEqual([line]);
  expect(await checkIn()).toEqual([]);
  // The other chat has not said it yet; back in the first one it has.
  expect(await checkIn(second.id)).toEqual([line]);
  expect(await checkIn(first.id)).toEqual([]);
  line = "summaries by third";
  expect(await checkIn()).toEqual([line]);
  expect(await checkIn(second.id)).toEqual([line]);
});

it("the full-screen chat says it once, not again when resumed, and again when the project's file changes", async () => {
  write(OWN, mine("cheap"));
  const sessionStore = new InMemoryDurableRunStore();
  let requests = 0;
  const mineChat = ["--backend", "mine", "--session", "chat-summary-model"];
  const fetch = (async () => {
    requests += 1;
    return new Response("{}", { status: 400 });
  }) as typeof globalThis.fetch;
  const open = async (args: readonly string[] = mineChat, provider?: ModelProvider) => {
    const said: string[] = [];
    const controller = createLiveTuiController({
      args: [...args, "--no-society-auto"],
      workspaceRoot,
      io: {
        env,
        sessionStore,
        memory: new InMemoryMemoryStore(),
        fetch,
        ...(provider !== undefined ? { provider } : {}),
      },
    });
    const handlers = {
      onMessage: (message: { readonly text: string }) => said.push(message.text),
      onStatus: () => undefined,
      onModelOptions: () => undefined,
    };
    await controller.start(
      new Proxy(handlers, {
        get: (target, key) => Reflect.get(target, key) ?? (() => undefined),
      }) as never,
    );
    return { controller, lines: () => said.filter((text) => text.includes("chat summaries")) };
  };

  // The project's file starts to apply during the chat, as after a yes on the trust card.
  const first = await open();
  expect(first.lines()).toEqual([]);
  write(PROJECT, { version: 1, compaction: { fastModel: "other" } });
  first.controller.submit("hello");
  await vi.waitFor(() => expect(first.lines()).toHaveLength(1), 15_000);
  await first.controller.stop?.();

  const resumed = await open();
  expect(resumed.lines()).toEqual([]);
  await resumed.controller.stop?.();

  write(PROJECT, { version: 1, compaction: { fastModel: "third" } });
  // With a spending cap every summary stays with the chat's own model. A cap needs a model with a list price.
  const model = "openai:gpt-4o-mini";
  const priced = createProviderFromModel(model, { apiKey: "placeholder", env: {}, fetch });
  const inChat = (id: string) => ["--model", model, "--session", id];
  const capped = await open([...inChat("capped"), "--max-budget-usd", "1"], priced);
  requests = 0;
  capped.controller.submit("hello");
  await vi.waitFor(() => expect(requests).toBeGreaterThan(0), 15_000);
  expect(capped.lines()).toEqual([]);
  await capped.controller.stop?.();
  const uncapped = await open(inChat("uncapped"), priced);
  expect(uncapped.lines()).toHaveLength(1);
  await uncapped.controller.stop?.();
  const changed = await open();
  expect(changed.lines()).toEqual([
    "This project has its chat summaries (/compact) written by third: compaction.fastModel in .omega/models.json",
  ]);
  await changed.controller.stop?.();
}, 60_000);
