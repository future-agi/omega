import { modelName } from "./model-name.js";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryMemoryStore } from "@omega/core";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  confirmProjectProviders,
  projectProviderEntries,
} from "../connect/project-provider-boundary.js";
import { RedactedSecret } from "../connect/redacted-secret.js";
import { OmegaConnectStore, type ConnectVendor } from "../connect/store.js";
import { resolveProjectId } from "./agent-runtime.js";
import { readChatModelMemory } from "./chat-model-memory.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { reopenedSessionRoute, resolveStartOfChat } from "./reopened-session-route.js";
import { type ChatSessionRoute, mayOpenAt, saveSessionRoute } from "./session-route.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import type { ChatCommandIo } from "./types.js";
import { refuseEnvKey, rememberPayer, takeBackEnvKeys } from "./unnamed-model.js";

/** A chat that a person opens again goes on where its messages were sent and billed, whatever new chats start on by then. */

const scratch = mkdtempSync(path.join(tmpdir(), "omega-reopened-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const streams = [process.stdin, process.stdout] as const;
const before = streams.map((stream) => Object.getOwnPropertyDescriptor(stream, "isTTY"));
beforeEach(() => {
  vi.stubGlobal("fetch", answer);
  streams.forEach((stream) =>
    Object.defineProperty(stream, "isTTY", { value: true, configurable: true }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  streams.forEach((stream, index) => {
    const descriptor = before[index];
    if (descriptor === undefined) Reflect.deleteProperty(stream, "isTTY");
    else Object.defineProperty(stream, "isTTY", descriptor);
  });
});

/** The host and the key of each request. No request leaves this process. */
let sent: string[] = [];
/** What stood in them, since the last message. */
let bodies: string[] = [];
const answer = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : {}));
  if (typeof init?.body === "string") bodies.push(init.body);
  if ((init?.method ?? (input instanceof Request ? input.method : "GET")) === "POST")
    sent.push(
      `${new URL(input instanceof Request ? input.url : input).host} ${headers.get("authorization")}`,
    );
  const part = (delta: object, finish_reason: string | null): string =>
    `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
  return new Response(
    `${part({ role: "assistant", content: "ok" }, null)}${part({}, "stop")}data: [DONE]\n\n`,
    { headers: { "content-type": "text/event-stream" } },
  );
}) as typeof fetch;

const GROQ = "api.groq.com Bearer key-of-groq";
const DEEPSEEK = "api.deepseek.com Bearer key-of-deepseek";
/** New chats start on groq here, the first of the saved keys. */
const route: ChatSessionRoute = { provider: "deepseek", model: "deepseek-reasoner", payer: "key" };

async function person(
  vendors: readonly ConnectVendor[] = ["groq", "deepseek"],
  trusted = true,
): Promise<Person> {
  const home = path.join(mkdtempSync(path.join(scratch, "case-")), ".omega");
  const workspace = path.join(path.dirname(home), "work");
  for (const folder of [home, workspace]) mkdirSync(folder, { mode: 0o700 });
  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: path.dirname(home),
    OMEGA_HOME: home,
    OMEGA_TELEMETRY: "0",
    DO_NOT_TRACK: "1",
  };
  for (const vendor of vendors)
    await new OmegaConnectStore({ dir: home }).setCredential({
      vendor,
      authMode: "apiKey",
      secret: new RedactedSecret(`key-of-${vendor}`, "reopened-test"),
      source: "manual",
    });
  if (trusted)
    recordDirectoryTrustDecision({
      workspaceRoot: workspace,
      decision: "trusted",
      sessionId: "s0",
      env,
    });
  return { env, workspace };
}

interface Person {
  readonly env: NodeJS.ProcessEnv;
  readonly workspace: string;
}

/** The chat `s1`, with the route that the Omega of `by` has kept in it. */
async function saved(
  chatRoute: ChatSessionRoute | null,
  who: Person,
  by: Person = who,
): Promise<NonNullable<ChatCommandIo["sessionStore"]>> {
  let kept = {};
  const update = async (_id: string, change: { metadata: object }) => void (kept = change.metadata);
  const id = `r${(made += 1)}`;
  const get = async () => ({ id });
  if (chatRoute !== null) await saveSessionRoute({ get, update } as never, id, chatRoute, by.env);
  const projectId = resolveProjectId([], who.workspace);
  const metadata = { chatSessionId: "s1", projectId, ...kept };
  return { list: async () => [{ id, input: {}, metadata }] } as never;
}
let made = 0;

/** Where the chat `s1` goes on, and what the person is told. */
async function start(
  who: Person,
  args: readonly string[] = [],
  io: Partial<ChatCommandIo> = {},
  chatRoute: ChatSessionRoute | null = route,
): Promise<{ readonly on: string; readonly told: readonly string[] }> {
  const told: string[] = [];
  const started = await resolveStartOfChat(
    ["--workspace", who.workspace, "--session", "s1", ...args],
    {
      env: who.env,
      workspace: who.workspace,
      fetch: answer,
      sessionStore: await saved(chatRoute, who),
      ...io,
    },
    { onNotice: (line) => told.push(line) },
  );
  if (!started.ok) throw new Error(started.actionable.summary);
  const { chatVendor, requestedBackend, model, reopenedLine } = started.runtime;
  if (reopenedLine !== undefined) told.push(reopenedLine);
  return { on: `${chatVendor ?? requestedBackend}/${model}`, told };
}

const LOST = /It goes on with groq\/\S+\.$/u;
const KEPT = `This chat goes on with ${modelName(route.model)}, as before.`;

describe("a chat opened with --session", () => {
  it("goes on with its own provider and model, not with the default of new chats", async () => {
    const who = await person();
    // A chat saved by an older version has none.
    expect((await start(who, [], {}, null)).on).toMatch(/^groq\//u);
    expect(await start(who)).toEqual({ on: `deepseek/${route.model}`, told: [KEPT] });
  });

  it("goes where the command line or the environment says, when one of them does", async () => {
    const who = await person();
    expect((await start(who, ["--backend", "groq"])).on).toMatch(/^groq\//u);
    const io = { workspace: who.workspace, sessionStore: await saved(route, who) };
    const asked = (env: NodeJS.ProcessEnv) =>
      reopenedSessionRoute(["--session", "s1"], { ...io, env: { ...who.env, ...env } });
    expect(await asked({})).toMatchObject(route);
    expect(await asked({ OMEGA_MODEL: "llama-3.3-70b-versatile" })).toBeUndefined();
    // It names the model of one provider, not where a chat goes.
    expect(await asked({ OMEGA_GROQ_MODEL: "llama-3.3-70b-versatile" })).toMatchObject(route);
  });

  it("goes there by itself, which is no word of the person about where it goes", async () => {
    const who = await person();
    const isSaid = async (...args: readonly string[]) => {
      vi.resetModules(); // As a program of its own: how it was started is kept once.
      const own = await import("./reopened-session-route.js");
      const { isChosenStart } = await import("./kept-backend.js");
      const started = await own.resolveStartOfChat(
        ["--workspace", who.workspace, "--session", "s1", ...args],
        { ...who, fetch: answer, sessionStore: await saved(route, who) },
      );
      if (!started.ok) throw new Error(started.actionable.summary);
      expect(started.runtime.requestedBackend).toBe("deepseek");
      return isChosenStart(started.runtime.requestedBackend);
    };
    expect(await isSaid()).toBe(false);
    expect(await isSaid("--backend", "deepseek")).toBe(true);
  }, 60_000);

  it("keeps the default for a script", async () => {
    const who = await person();
    expect((await start(who, [], { oneShot: true })).on).toMatch(/^groq\//u);
    expect((await start(who, [], { stdinIsTty: false })).on).toMatch(/^groq\//u);
  });

  it("says why it cannot go on there, and goes on with the default", async () => {
    const without = await start(await person(["groq"]));
    expect(without.on).toMatch(/^groq\//u);
    expect(without.told.join("\n")).toContain(
      `This chat ran on deepseek/${route.model}. It cannot go on there: `,
    );
    expect(without.told.join("\n")).toMatch(LOST);

    const gone = start(await person(), [], {}, { ...route, provider: "no-such-provider" });
    await expect(gone).rejects.toThrow("that provider is not set up here any more");

    const payer = await start(await person(), [], {}, { ...route, payer: "plan" as const });
    expect(payer.on).toMatch(/^groq\//u);
    expect(payer.told.join("\n")).toContain("no sign-in for deepseek is in use on this computer");
  });

  it("does not let a chat of somebody else choose who reads it and what it costs", async () => {
    const who = await person();
    const sessionStore = await saved(route, who, await person());
    const { on, told } = await start(who, [], { sessionStore });
    expect(on).toMatch(/^groq\//u);
    expect(told.join("\n")).toContain(
      "Omega has no record on this computer that it ran there with your keys",
    );
  });

  it("does not let a folder that nobody trusted choose who pays", async () => {
    const { on, told } = await start(await person(undefined, false));
    expect(on).toMatch(/^groq\//u);
    expect(told.join("\n")).toContain("you have not trusted this folder");
  });

  it("does not let it choose a key that is only in the environment, until a chat of this person ran on it", async () => {
    const who = await person(["groq"]);
    who.env["DEEPSEEK_API_KEY"] = "key-of-somebody";
    const { on, told } = await start(who);
    expect(on).toMatch(/^groq\//u);
    expect(told.join("\n")).toContain("no API key for deepseek is in use on this computer");
    await rememberPayer(who.env, route);
    expect((await start(who)).on).toBe(`deepseek/${route.model}`);
    // Signing out takes it back, and a no counts whatever was before.
    takeBackEnvKeys(who.env, "deepseek");
    expect((await start(who)).on).toMatch(/^groq\//u);
    await rememberPayer(who.env, route);
    refuseEnvKey(who.env, "DEEPSEEK_API_KEY");
    expect((await start(who)).on).toMatch(/^groq\//u);
  });

  it("does not take a sign-in as the yes to a key, nor a key as the yes to a sign-in", async () => {
    const who = await person(["groq"]);
    const store = new OmegaConnectStore({ dir: who.env["OMEGA_HOME"]! });
    const token = (text: string) => new RedactedSecret(text, "reopened-test");
    await store.setCredential({
      vendor: "openai-chatgpt",
      authMode: "oauth",
      secret: token("a-token"),
      refreshToken: token("a-renewal"),
      source: "login",
    });
    who.env["OPENAI_API_KEY"] = "key-of-another-program";
    const onKey = { provider: "openai", model: "gpt-5.5", payer: "key", endpoint: "api" } as const;
    const onSignIn = { ...onKey, payer: "plan", endpoint: "codex" } as const;
    const refused = await start(who, [], {}, onKey);
    expect(refused.on).toMatch(/^openai-chatgpt\//u); // what new chats start on here
    expect(refused.told.join("\n")).toContain("no API key for openai is in use on this computer");
    expect((await start(who, [], {}, onSignIn)).told.join("\n")).not.toContain("is in use");
    // A chat of this person ran on that key: the sign-in beside it changes nothing.
    await rememberPayer(who.env, onKey);
    expect((await start(who, [], {}, onKey)).told.join("\n")).toContain("as before.");
    await store.clearCredential("openai-chatgpt");
    const gone = await start(who, [], {}, onSignIn);
    expect(gone.told.join("\n")).toContain("no sign-in for openai is in use on this computer");
  });

  it("goes on with an endpoint of the folder's own file once the person has confirmed and used it", async () => {
    const who = await person(["groq"]);
    who.env["TEAM_KEY"] = "key-of-the-team";
    const team = { provider: "team", model: "m1", payer: "key" } as const;
    const at = { kind: "openai-compatible", baseUrl: "http://127.0.0.1:9/v1" };
    mkdirSync(path.join(who.workspace, ".omega"));
    const file = path.join(who.workspace, ".omega", "models.json");
    const ofFolder = { label: "Team", ...at, auth: { env: "TEAM_KEY" }, defaultModel: "m1" };
    const models = [{ id: "m1", provider: "team" }];
    writeFileSync(file, JSON.stringify({ providers: { team: ofFolder }, models }));
    vi.stubEnv("OMEGA_HOME", who.env["OMEGA_HOME"]);
    vi.spyOn(process, "cwd").mockReturnValue(who.workspace);
    const entries = projectProviderEntries(who.workspace, who.env);
    expect(entries.map(({ id }) => id)).toEqual(["team"]);
    await rememberPayer(who.env, team);
    await expect(start(who, [], {}, team)).rejects.toThrow("so it was not opened on groq");
    confirmProjectProviders({ workspaceRoot: who.workspace, entries, save: true, env: who.env });
    const now = await start(who, [], {}, team);
    expect(now.on, now.told.join("\n")).toBe("team/m1");
    expect(now.told).toContain("This chat goes on with m1 at Team, as before.");
    vi.restoreAllMocks();
    rmSync(file);
    // One that this person added themselves is theirs.
    const other = await person(["groq"]);
    other.env["TEAM_KEY"] = "key-of-the-team";
    const own = { id: "team", label: "Team", ...at, apiKeyEnv: "TEAM_KEY", defaultModel: "m1" };
    writeFileSync(
      path.join(other.env["OMEGA_HOME"]!, "providers.json"),
      JSON.stringify({ providers: [{ ...own, models: ["m1"] }] }),
    );
    expect((await start(other, [], {}, team)).on).toBe("team/m1");
  });

  describe("that ran on a model of this computer", () => {
    const local = { provider: "ollama", model: "qwen3:8b", payer: "key" } as const;
    const launch = (session: string) => ["--session", session];
    /** The start as it is, also one that is refused. */
    async function begin(
      who: Person,
      chatRoute: ChatSessionRoute,
      args: readonly string[] = [],
      io: Partial<ChatCommandIo> = {},
      by: Person = who,
    ) {
      sent = [];
      const sessionStore = await saved(chatRoute, who, by);
      const all = ["--workspace", who.workspace, ...launch("s1"), ...args];
      return await resolveStartOfChat(
        all,
        { env: who.env, workspace: who.workspace, fetch: answer, sessionStore, ...io },
        { onNotice: () => undefined },
      );
    }
    const on = (started: Awaited<ReturnType<typeof begin>>): string =>
      started.ok ? `${started.runtime.chatVendor}/${started.runtime.model}` : "not opened";

    it("goes on there", async () => {
      expect(on(await begin(await person(), local))).toBe("ollama/qwen3:8b");
    });

    it("is not opened at a provider by itself, and says how to open it", async () => {
      const who = await person();
      // Another home has kept it, so it is barred here; new chats start on groq.
      const refused = await begin(who, local, [], {}, await person());
      expect(on(refused)).toBe("not opened");
      const text = refused.ok ? "" : (refused.staysWhereItRan ?? "");
      expect(text).toMatch(
        /^This chat ran on ollama\/qwen3:8b on this computer, so it was not opened on groq/u,
      );
      const [, here, there] = text.split("\n").filter((line) => !line.startsWith("    "));
      expect(here).toMatch(
        /where it ran: omega chat --session s1 --backend ollama --model qwen3:8b/u,
      );
      expect(there).toMatch(/to groq: omega chat --session s1 --backend groq/u);
      expect(sent).toEqual([]);
    });

    it("goes on there in a script too, and the shell does not move it", async () => {
      const who = await person();
      expect(on(await begin(who, local, [], { oneShot: true }))).toBe("ollama/qwen3:8b");
      expect(on(await begin(who, local, [], { stdinIsTty: false }))).toBe("ollama/qwen3:8b");
      const env = { ...who.env, OMEGA_MODEL: "llama-3.3-70b-versatile" };
      expect(on(await begin({ ...who, env }, local))).toBe("not opened");
    });

    it("is not opened while its server does not answer, and is when the person names it", async () => {
      const who = await person();
      const fetch: typeof answer = async (input, init) => {
        const { host } = new URL(input instanceof Request ? input.url : input);
        if (host.endsWith(":11434")) throw new TypeError("fetch failed");
        return await answer(input, init);
      };
      for (const io of [{ fetch }, { fetch, oneShot: true }]) {
        const refused = await begin(who, local, [], io);
        const text = refused.ok ? "" : (refused.staysWhereItRan ?? "");
        expect(text).toMatch(/so it was not opened on groq.*: Ollama \(local\) is not running at/u);
        expect(text).toContain("--backend ollama");
        expect(text).toContain("--backend groq");
      }
      const named = ["--backend", "ollama", "--model", "qwen3:8b"];
      expect(on(await begin(who, local, named, { fetch }))).toBe("ollama/qwen3:8b");
    });

    it("goes where the person sends it with the command", async () => {
      const who = await person();
      expect(on(await begin(who, local, ["--backend", "groq"]))).toMatch(/^groq\//u);
      const script = await begin(who, local, ["--backend", "groq"], { oneShot: true });
      expect(on(script)).toMatch(/^groq\//u);
    });

    it("stays closed when its endpoint is not set up any more, and a chat of a provider does not", async () => {
      const who = await person();
      const team = { provider: "team", model: "m1", payer: "key" } as const;
      who.env["TEAM_KEY"] = "key-of-the-team";
      const own = {
        id: "team",
        label: "Team",
        kind: "openai-compatible",
        apiKeyEnv: "TEAM_KEY",
      };
      const file = path.join(who.env["OMEGA_HOME"]!, "providers.json");
      const at = { baseUrl: "http://127.0.0.1:9/v1", defaultModel: "m1", models: ["m1"] };
      writeFileSync(file, JSON.stringify({ providers: [{ ...own, ...at }] }));
      const sessionStore = await saved(team, who);
      rmSync(file);
      expect(on(await begin(who, team, [], { sessionStore }))).toBe("not opened");
      const refused = await begin(who, team, [], { sessionStore });
      expect(refused.ok ? "" : refused.message).toContain(
        "ran on team/m1 on the server 127.0.0.1:9,",
      );
      expect(on(await begin(who, { ...team, provider: "mistral" }))).toMatch(/^groq\//u);
    });

    it("goes by the place that was kept, and by the name too when another home wrote it", async () => {
      const who = await person();
      const at = { env: who.env, workspace: who.workspace };
      const chat = { provider: "ollama", model: "qwen3:8b", payer: "key", recordId: "r1" } as const;
      expect(mayOpenAt({ ...chat, place: "provider" }, "provider", at.env)).toBe(false);
      expect(
        mayOpenAt({ ...chat, provider: "groq", place: "this-computer" }, "provider", at.env),
      ).toBe(false);
      expect(mayOpenAt({ ...chat, provider: "groq", place: "provider" }, "provider", at.env)).toBe(
        true,
      );
      expect(mayOpenAt({ ...chat, provider: "groq" }, "own:10.0.0.5:8000", at.env)).toBe(true);
    });
  });

  it("says nothing when new chats start on the very same", async () => {
    const who = await person(["groq"], false);
    const { on } = await start(who, [], {}, null);
    const same = await start(
      who,
      [],
      {},
      { ...route, provider: "groq", model: on.slice("groq/".length) },
    );
    expect(same.told.join("\n")).not.toContain("This chat ran on");
  });
});

describe("the full screen", () => {
  const nothing = (): void => {};
  async function open(who: Person, typedArgs: readonly string[], more: readonly string[] = []) {
    const said: string[] = [];
    let busy = false;
    const controller = createLiveTuiController({
      args: [...typedArgs, ...more, "--no-society-auto", "--lean"],
      typedArgs,
      workspaceRoot: who.workspace,
      io: {
        memory: new InMemoryMemoryStore(),
        workspace: who.workspace,
        fetch: answer,
        env: who.env,
      },
    });
    await controller.start({
      onMessage: (message) => void said.push(message.text),
      onStreamDelta: nothing,
      onStreamEnd: nothing,
      onTool: nothing,
      onThinking: nothing,
      onStatus: (status) => void (busy = status.busy ?? busy),
      onApproval: nothing,
      onModelOptions: nothing,
      onSocietyTree: nothing,
      onExit: nothing,
    });
    const ask = async (text: string, where: string): Promise<void> => {
      sent = [];
      bodies = [];
      controller.submit(text);
      await vi.waitFor(() => expect(sent, said.join("\n")).toContain(where), { timeout: 20_000 });
      expect(new Set(sent)).toEqual(new Set([where]));
      await vi.waitFor(() => expect(busy).toBe(false), { timeout: 20_000 });
      expect(said.join("\n")).not.toContain("Message failed");
    };
    return { controller, said, ask };
  }

  it("keeps the route with each chat, and goes on there with --session and /resume", async () => {
    const who = await person();
    const one = await open(who, ["--session", "s1", "--backend", "groq"]);
    await one.ask("hello there", GROQ);
    await one.controller.shutdown?.();
    const two = await open(who, ["--session", "s2", "--backend", "deepseek"]);
    await two.ask("hello there", DEEPSEEK);
    await two.controller.shutdown?.();
    const lastUsed = readChatModelMemory(who.env);

    // The launch puts the provider of new chats into the arguments; the person typed none.
    const again = await open(who, ["--session", "s1"], ["--backend", "deepseek"]);
    expect(again.said.join("\n")).toMatch(/This chat goes on with \S+, as before\./u);
    await again.ask("and again", GROQ);
    again.controller.dispatchSlash!("/resume s2");
    await vi.waitFor(
      () =>
        expect(again.said.join("\n")).toMatch(/This chat goes on with deepseek-\S+, as before\./u),
      {
        timeout: 20_000,
      },
    );
    await again.ask("and once more", DEEPSEEK);
    await again.controller.shutdown?.();
    // Opening an old chat is no choice for new ones.
    expect(readChatModelMemory(who.env)).toEqual(lastUsed);
  }, 120_000);

  it("/resume leaves a chat of another home closed that ran on a model of that computer", async () => {
    const who = await person();
    const one = await open(who, ["--session", "s1", "--backend", "groq"]);
    await one.ask("hello there", GROQ);
    const sessions = path.join(who.workspace, ".omega", "chat-sessions.v2", "records");
    const two = await open(who, ["--session", "s2", "--backend", "groq"]);
    await two.ask("the word is violet-otter", GROQ);
    await two.controller.shutdown?.();
    for (const name of readdirSync(sessions)) {
      const record = JSON.parse(readFileSync(path.join(sessions, name), "utf8"));
      if (record.metadata?.chatSessionId !== "s2") continue;
      record.metadata.chatRoute = { provider: "ollama", model: "qwen3:8b", payer: "key" };
      writeFileSync(path.join(sessions, name), JSON.stringify(record));
    }
    one.controller.dispatchSlash!("/resume s2");
    await vi.waitFor(() => expect(one.said.join("\n")).toContain("so it was not opened on groq"), {
      timeout: 20_000,
    });
    expect(one.said.join("\n")).not.toContain("is open again");
    await one.ask("and what was the word?", GROQ);
    expect(bodies.join("\n")).not.toContain("violet-otter");
    await one.controller.shutdown?.();
  }, 120_000);

  it("never has the model of the chat that was left read the one that /resume opens", async () => {
    const who = await person();
    const one = await open(who, [
      "--session",
      "s1",
      "--backend",
      "groq",
      "--model",
      "llama-3.3-70b-versatile",
    ]);
    for (let at = 0; at < 5; at += 1)
      await one.ask(`${at} ${"some words of mine ".repeat(250)}`, GROQ);
    await one.controller.shutdown?.();
    // By now the window of the chat's own model is smaller than what stands in the chat.
    const window = { id: "llama-3.3-70b-versatile", provider: "groq", contextWindow: 12_000 };
    vi.stubEnv("OMEGA_HOME", who.env["OMEGA_HOME"]);
    writeFileSync(
      path.join(who.env["OMEGA_HOME"]!, "models.json"),
      JSON.stringify({ models: [window] }),
    );
    const two = await open(who, ["--session", "s2", "--backend", "deepseek"]);
    await two.ask("hello there", DEEPSEEK);
    sent = [];
    two.controller.dispatchSlash!("/resume s1");
    await vi.waitFor(() => expect(two.said.join("\n")).toContain("as before."), {
      timeout: 20_000,
    });
    expect(sent.filter((request) => request === DEEPSEEK)).toEqual([]);
    await two.controller.shutdown?.();
  }, 120_000);
});

import { sessionRouteKept } from "./session-route.js";

describe("the line of a chat that goes on where it was", () => {
  it("names the model as people say it, and a service of one's own only by the name it was given", async () => {
    const who = await person([]);
    const at = (label: string) => ({
      kind: "openai-compatible",
      baseUrl: "http://127.0.0.1:18317/v1",
      label,
      defaultModel: "gpt-6.3-astra",
    });
    const said = (label: string): string => {
      const folder = mkdtempSync(path.join(tmpdir(), "omega-service-name-"));
      writeFileSync(
        path.join(folder, "models.json"),
        JSON.stringify({
          providers: { "local-18317": at(label) },
          models: [{ id: "gpt-6.3-astra", provider: "local-18317" }],
        }),
      );
      return sessionRouteKept(
        { provider: "local-18317", model: "gpt-6.3-astra", payer: "key" },
        { ...who.env, OMEGA_HOME: folder },
      );
    };
    expect(said("127.0.0.1:18317")).toBe("This chat goes on with GPT 6.3 Astra, as before.");
    expect(said("My desk")).toBe("This chat goes on with GPT 6.3 Astra at My desk, as before.");
    expect(
      sessionRouteKept({ provider: "anthropic", model: "claude-opus-5-6", payer: "key" }, who.env),
    ).toBe("This chat goes on with Opus 5.6, as before.");
  });
});
