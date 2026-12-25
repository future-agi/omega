/**
 * A message whose vendor says it is in trouble and then fails in another way, in a chat that has a key for a second
 * vendor: the chat asks the other vendor, as it does when the call ends on the trouble itself. Real controller, provider
 * classes and model switch; only the vendors' answers are scripted, in the order the requests arrive.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryMemoryStore } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setManagedSettingsSystemPathForTests } from "../managed-settings.js";
import { refuseEnvKey } from "../unnamed-model.js";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

/** `second`: a key for the second vendor. `third`: one for a third. */
type Setup = {
  readonly second?: boolean;
  readonly third?: boolean;
  readonly offline?: boolean;
  /** The first vendor is a gateway, which has a retry of its own. */
  readonly gateway?: boolean;
  /** The managed settings of a company, read while the chat runs. */
  readonly rules?: object;
  /** The failover list, `provider:model` pairs in the order they are tried. */
  readonly list?: string;
  /** More keys in the environment. */
  readonly keys?: Readonly<Record<string, string>>;
  /** The person signed out of the second vendor in this chat. Its key is still in the environment. */
  readonly signedOut?: boolean;
  readonly messages?: number;
  /**
   * The chat was started on the second vendor, whose key variable the person said no to: they typed `--backend`, or `/cd`
   * put it there. Then they go to the first vendor with `/model`, or turn automatic choice on.
   */
  readonly startedBy?: "person" | "cd";
  readonly auto?: boolean;
  /** The chat is started with `--model <provider>/<model>` alone, not with `--backend`. */
  readonly named?: boolean;
};
type Answer = number | "silent" | "lost" | "lost thinking" | "lost after 403 events" | "whole";
const streams = [process.stdin, process.stdout].map(
  (stream) => [stream, Object.getOwnPropertyDescriptor(stream, "isTTY")] as const,
);
/** Only a person at a terminal can have said no. */
const atTerminal = (): void => {
  for (const [stream] of streams)
    Object.defineProperty(stream, "isTTY", { value: true, configurable: true });
};
let home: string | undefined;
let controller: ChatTuiController | undefined;
afterEach(async () => {
  if (controller !== undefined)
    await (controller.shutdown?.() ?? Promise.resolve(controller.stop()));
  controller = undefined;
  setManagedSettingsSystemPathForTests(undefined);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  for (const [stream, was] of streams) {
    if (was === undefined) Reflect.deleteProperty(stream, "isTTY");
    else Object.defineProperty(stream, "isTTY", was);
  }
  if (home !== undefined)
    await rm(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  home = undefined;
});

const chunk = (delta: object, finish_reason: string | null = null): Uint8Array =>
  new TextEncoder().encode(
    `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }] })}\n\n`,
  );
const lost = (): Error =>
  Object.assign(new TypeError("fetch failed"), {
    cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
  });

function reply(answer: Answer, signal: AbortSignal | null | undefined): Promise<Response> {
  if (typeof answer === "number")
    return Promise.resolve(
      new Response(JSON.stringify({ error: { message: "try later" } }), { status: answer }),
    );
  if (answer === "lost") return Promise.reject(lost());
  if (answer === "silent")
    return new Promise((_, reject) => {
      signal?.addEventListener("abort", () => reject(signal.reason as Error), { once: true });
    });
  const frames =
    answer === "whole"
      ? [chunk({ role: "assistant", content: "All of it." }), chunk({}, "stop")]
      : [chunk({ role: "assistant", content: "" }), chunk({ reasoning_content: "Let me see" })];
  if (answer === "lost after 403 events")
    while (frames.length < 403) frames.push(chunk({ reasoning_content: "." }));
  const body = new ReadableStream<Uint8Array>({
    pull(stream) {
      const next = frames.shift();
      if (next !== undefined) stream.enqueue(next);
      else if (answer === "whole") stream.close();
      else stream.error(lost());
    },
  });
  return Promise.resolve(new Response(body, { headers: { "content-type": "text/event-stream" } }));
}

/** Sends one message; gives the vendors asked, in order, and whether the whole answer came. */
async function ask(
  answers: readonly Answer[],
  args: readonly string[] = [],
  {
    second = true,
    third = false,
    offline = false,
    gateway = false,
    rules,
    list,
    keys = {},
    signedOut = false,
    messages = 1,
    startedBy,
    auto = false,
    named = false,
  }: Setup = {},
) {
  home = await mkdtemp(path.join(tmpdir(), "omega-second-vendor-"));
  setManagedSettingsSystemPathForTests(undefined);
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: home,
    OMEGA_HOME: home,
    CODEX_HOME: path.join(home, "codex-empty"),
    OMEGA_TELEMETRY: "0",
    ...(gateway ? {} : { OPENROUTER_API_KEY: "fixture-first" }),
    ...(second ? { DEEPSEEK_API_KEY: "fixture-second" } : {}),
    ...(third ? { GROQ_API_KEY: "fixture-third" } : {}),
    ...(offline ? { OMEGA_OFFLINE: "1" } : {}),
    ...(list === undefined ? {} : { OMEGA_BENCH_FAILOVER: list }),
    ...keys,
    ...(gateway
      ? { OMEGA_MODEL_BASE_URL: "http://gateway.invalid/v1", OMEGA_MODEL_API_KEY: "fixture-first" }
      : {}),
  };
  // The limit for a silent request is read from the process.
  vi.stubEnv("OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS", "150");
  const asked: string[] = [];
  const vendors: string[] = startedBy === undefined ? [] : ["openrouter.ai"];
  const fetchStub = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (init?.method !== "POST") return new Response("{}", { status: 404 });
    if (!String(init.body).includes("the only message")) return reply("whole", init.signal);
    const answer = answers[asked.length] ?? "whole";
    if (!vendors.includes(url.hostname)) vendors.push(url.hostname);
    const vendor = ["first", "second", "third"][vendors.indexOf(url.hostname)] ?? url.hostname;
    const { model } = JSON.parse(String(init.body)) as { model: string };
    asked.push(named && vendor === "first" && model !== "openai/gpt-4o-mini" ? "default" : vendor);
    return reply(answer, init.signal);
  }) as typeof fetch;
  vi.stubGlobal("fetch", fetchStub);
  const statuses: TuiStatus[] = [];
  let createController = createLiveTuiController;
  if (startedBy !== undefined) {
    atTerminal();
    refuseEnvKey(env, "DEEPSEEK_API_KEY");
  }
  // The mark for the chat that `/cd` starts is read once, when the chat loads.
  if (startedBy === "cd") vi.stubEnv("OMEGA_CHAT_KEPT_BACKEND", "1");
  if (startedBy !== undefined) {
    // Who named the provider is noted once for each process, so a chat of this kind can not share its modules with another.
    vi.resetModules();
    createController = (await import("./live-controller.js")).createLiveTuiController;
  }
  const live = createController({
    io: { memory: new InMemoryMemoryStore(), workspace: home, env, fetch: fetchStub },
    args: [
      ...(startedBy !== undefined
        ? ["--backend", "deepseek"]
        : [
            ...(named ? [] : ["--backend", gateway ? "gateway" : "openrouter"]),
            "--model",
            `${named ? "openrouter/" : ""}openai/gpt-4o-mini`,
          ]),
      "--no-society-auto",
      ...args,
    ],
    workspaceRoot: home,
  });
  controller = live;
  let shown = "";
  const handlers: TuiEventHandlers = {
    onMessage: (message) => {
      if (message.role === "assistant") shown += message.text;
    },
    onStreamDelta: (text) => {
      shown += text;
    },
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: (status) => statuses.push(status as TuiStatus),
    onApproval: (request) => live.resolveApproval(request.id, "once"),
    onModelOptions: () => {},
    onExit: () => {},
  };
  await live.start(handlers);
  live.setWorkflowMode?.("direct");
  if (auto) live.setAutoModel?.(true);
  else if (startedBy !== undefined) await live.switchModel?.("openrouter", "openai/gpt-4o-mini");
  if (rules !== undefined) {
    const file = path.join(home, "rules.json");
    await writeFile(file, JSON.stringify(rules));
    setManagedSettingsSystemPathForTests(file);
  }
  if (signedOut) await live.invalidateCredentials?.(["deepseek"]);
  for (let sent = 0; sent < messages; sent += 1) {
    statuses.length = 0;
    live.submit("the only message");
    await vi.waitFor(
      () => expect(statuses.some((status) => status.settledTurn === true)).toBe(true),
      { timeout: 40_000 },
    );
  }
  return { asked: asked.join(" "), answered: shown.includes("All of it.") };
}

describe("a vendor in trouble whose call then ends in another way", { timeout: 90_000 }, () => {
  // Each of these got its answer in 1.9.0, which asked the second vendor right after the first line of trouble.
  it.each<[string, readonly Answer[]]>([
    ["429, silent, silent", [429, "silent", "silent"]],
    ["429, silent, 503, silent", [429, "silent", 503, "silent"]],
    ["503, 429, silent, silent", [503, 429, "silent", "silent"]],
    ["silent, 429, silent", ["silent", 429, "silent"]],
    ["500, silent, silent", [500, "silent", "silent"]],
    ["529, silent, silent", [529, "silent", "silent"]],
    ["429, lost while thinking, lost", [429, "lost thinking", "lost"]],
    ["429, a key refused", [429, 401]],
  ])("%s: the second vendor answers", async (_, answers) => {
    const { asked, answered } = await ask(answers);
    expect(answered).toBe(true);
    expect(asked).toMatch(/^first( first)* second/u);
  });

  it.each<[string, readonly Answer[], string]>([
    ["refuses the key", [401], "second"],
    ["is silent too", ["silent", "silent"], "second second"],
  ])("goes back to the first vendor when the second one %s", async (_, answers, second) => {
    expect(await ask([429, "silent", ...answers])).toEqual({
      asked: `first first ${second} first`,
      answered: true,
    });
  });

  // A server error often passes by itself, and the second vendor may be down too: the first one keeps its tries.
  it.each<[string, readonly Answer[]]>([
    ["first first first", [503, "silent"]],
    ["first first first", [502, "lost"]],
    ["first first first", [504, "lost thinking"]],
    ["first first first second", [503, "silent", "silent"]],
    ["first first first second", [503, "lost thinking", "lost"]],
    ["first first first first", [503, "silent", 429]],
    ["first first first", [500, "silent"]],
    ["first first second", [429, "lost"]],
  ])("%s: %j", async (vendors, answers) => {
    expect(await ask(answers)).toEqual({ asked: vendors, answered: true });
  });

  // Only the named model's own provider is there, and its default model is the last way: the named one keeps its tries first.
  it.each<[string, readonly Answer[]]>([
    ["first first first", [429, "silent"]],
    ["first first first", [429, "lost"]],
    ["first first first", [503, "silent"]],
    ["first first first first default", [503, 503, 503, 503]],
    ["first first first first default", [429, 429, 429, 429]],
  ])("a model named with --model, no second vendor, %s: %j", async (vendors, answers) => {
    expect(await ask(answers, [], { second: false, named: true })).toEqual({
      asked: vendors,
      answered: true,
    });
  });

  // `--max-retries` holds for both vendors together. `first` and `second` are the vendors asked, in order.
  it.each<[number, readonly Answer[], string, boolean]>([
    // Each of these was answered in 1.9.0 within the number, or can be now.
    [1, [429], "first second", true],
    [1, [500], "first second", true],
    [1, [529], "first second", true],
    [1, [503], "first second", true],
    [1, ["silent"], "first first", true],
    [2, [429, "silent"], "first first second", true],
    [2, [503, 429], "first first second", true],
    [2, [503, 503], "first first second", true],
    [2, ["silent", 429], "first first second", true],
    [3, [429, "silent", "silent"], "first first second second", true],
    [3, [429, "lost thinking", "lost"], "first first second second", true],
    [3, [429, 401, 401], "first first second first", true],
    [
      5,
      [429, "silent", "silent", "silent", "silent"],
      "first first second second first first",
      true,
    ],
    // The number is used up before the answer.
    [1, [429, 429], "first second", false],
    [1, [503, 503], "first second", false],
    [1, [429, "silent", 503, "silent"], "first second", false],
    [1, ["silent", 429, "silent", 503], "first first", false],
    [2, [429, 429, 429], "first first second", false],
    [2, [429, "silent", 503, "silent"], "first first second", false],
    [3, [429, 429, 429, 429], "first first first second", false],
    [3, [503, 503, 503, 503], "first first first second", false],
  ])("--max-retries %i, %j: %s", async (most, answers, vendors, answered) => {
    const got = await ask(answers, ["--max-retries", String(most)]);
    expect(got).toEqual({ asked: vendors, answered });
  });

  // A refused key brought nothing: the request is given back once, and only for the way back.
  it.each<[number, readonly Answer[], string, boolean]>([
    [1, [429, 401], "first second first", true],
    [2, [503, 503, 401], "first first second first", true],
    [3, [503, 503, "lost thinking", 401], "first first first second first", true],
    [3, [503, "silent", "lost thinking", 401], "first first first second first", true],
    [3, ["silent", 503, "lost thinking", 401], "first first first second first", true],
    [3, ["lost thinking", "silent", 503, 401], "first first first second first", true],
    [1, [429, 401, 429], "first second first", false],
    [2, [503, 503, 401, 503], "first first second first", false],
    // A refusal that is not about the key counts.
    [2, [503, 503, 403], "first first second", false],
  ])(
    "--max-retries %i, %j, the second key refused or not: %s",
    async (most, answers, vendors, answered) => {
      const got = await ask(answers, ["--max-retries", String(most)], { third: true });
      expect(got).toEqual({ asked: vendors, answered });
    },
  );

  // The first vendor is asked again: it is not given up for one that may not be asked.
  it.each<[string, Setup]>([
    ["the person signed out of", { signedOut: true }],
    ["the company does not list", { rules: { auth: { allowedProviders: ["openrouter"] } } }],
    ["whose models the company forbids", { rules: { models: { denylist: ["deepseek/*"] } } }],
    [
      "from the failover list whose model the company forbids",
      { list: "deepseek:deepseek-chat", rules: { models: { denylist: ["deepseek/*"] } } },
    ],
  ])("never asks a vendor %s", async (_, setup) => {
    for (const answers of [
      [429, "silent"],
      [429, "lost"],
    ] as const) {
      const got = await ask(answers, [], setup);
      expect(got).toEqual({
        asked: ["first", ...answers.map(() => "first")].join(" "),
        answered: true,
      });
      await controller?.shutdown?.();
    }
    const allowed = await ask([429, "silent"], [], { ...setup, rules: {}, signedOut: false });
    expect(allowed).toEqual({ asked: "first first second", answered: true });
  });

  it.each<[string, Setup]>([
    [
      "of another vendor",
      {
        list: "deepseek:deepseek-chat,groq:openai/gpt-oss-120b",
        third: true,
        rules: { models: { denylist: ["deepseek/*"] } },
      },
    ],
    [
      "or for the usual choice",
      {
        list: "deepseek:deepseek-chat",
        third: true,
        rules: { models: { denylist: ["deepseek/*"] } },
      },
    ],
    [
      "of the same vendor",
      {
        list: "deepseek:deepseek-reasoner,deepseek:deepseek-chat",
        rules: { models: { denylist: ["deepseek/deepseek-reasoner"] } },
      },
    ],
  ])(
    "passes over a forbidden model in the failover list for the next one, %s",
    async (_, setup) => {
      expect(await ask([429, "silent"], [], setup)).toEqual({
        asked: "first first second",
        answered: true,
      });
    },
  );

  it.each<[number, readonly Answer[]]>([
    [1, [503]],
    [3, [503, 503, 503]],
  ])(
    "--max-retries %i, %j: the last request is not kept for a forbidden model in the failover list",
    async (most, answers) => {
      const got = await ask(answers, ["--max-retries", String(most)], {
        list: "deepseek:deepseek-chat",
        rules: { models: { denylist: ["deepseek/*"] } },
      });
      expect(got).toEqual({
        asked: ["first", ...answers.map(() => "first")].join(" "),
        answered: true,
      });
    },
  );

  it("asks the rules about the model that a short name in the failover list stands for", async () => {
    // `gemini-pro` is no name for Google's default model, which these rules do not permit.
    const permits = { models: { allowlist: ["openai/gpt-4o-mini", "gemini-2.5-pro"] } };
    const google = { list: "google:gemini-pro", keys: { GEMINI_API_KEY: "fixture-google" } };
    expect(await ask([429, "silent"], [], { second: false, ...google, rules: permits })).toEqual({
      asked: "first first second",
      answered: true,
    });
    await controller?.shutdown?.();
    const moonshot = { list: "moonshot:kimi-k2", keys: { MOONSHOT_API_KEY: "fixture-moonshot" } };
    const setup = { second: false, ...moonshot };
    const forbids = { models: { denylist: ["kimi-k3.1-pro"] } };
    expect(await ask([429, "silent"], [], { ...setup, rules: forbids })).toEqual({
      asked: "first first first",
      answered: true,
    });
    await controller?.shutdown?.();
    expect(await ask([503], ["--max-retries", "1"], { ...setup, rules: forbids })).toEqual({
      asked: "first first",
      answered: true,
    });
  });

  it("after /cd nobody named the provider the chat was on, so its refused key is not used", async () => {
    const answers: readonly Answer[] = [429, "silent"];
    expect(await ask(answers, [], { startedBy: "person" })).toEqual({
      asked: "first first second",
      answered: true,
    });
    await controller?.shutdown?.();
    expect(await ask(answers, [], { startedBy: "cd" })).toEqual({
      asked: "first first first",
      answered: true,
    });
    await controller?.shutdown?.();
    expect(await ask([], [], { startedBy: "cd", auto: true })).toEqual({
      asked: "first",
      answered: true,
    });
  });

  it("counts the next message from the start", async () => {
    // Runs in one chat: the first message uses the whole number up.
    const got = await ask([429, 429, 503], ["--max-retries", "1"], { messages: 2 });
    expect(got).toEqual({ asked: "first second first second", answered: true });
  });

  // The gateway sends a cut answer again itself and then lets the 503 through. What it sent counts, no more.
  it.each<[number, readonly Answer[], string, boolean]>([
    [1, ["lost thinking", 503], "first first", false],
    [2, ["lost thinking", 503, 401], "first first second first", true],
    [3, ["lost thinking", 503, 401], "first first second first", true],
    [3, ["lost thinking", 429, 401, 503, 503], "first first second first first", false],
  ])("a gateway, --max-retries %i, %j: %s", async (most, answers, vendors, answered) => {
    const got = await ask(answers, ["--max-retries", String(most)], { gateway: true });
    expect(got).toEqual({ asked: vendors, answered });
  });

  it("asks the second vendor again after its answer was cut, however many events had come", async () => {
    // The number of events is no status 403, which would say that the vendor refuses the key.
    const got = await ask([429, "lost after 403 events", 429], ["--max-retries", "1"], {
      messages: 2,
    });
    expect(got).toEqual({ asked: "first second first second", answered: true });
  });

  it.each<[string, readonly Answer[], readonly string[], Setup]>([
    ["for silence alone", ["silent", "silent"], [], {}],
    ["with no retries", [429], ["--max-retries", "0"], {}],
    ["without a second key", [429, "silent", "silent"], [], { second: false }],
    ["offline", [429, "silent", "silent"], [], { offline: true }],
  ])("asks nobody else %s", async (_, answers, args, setup) => {
    const { asked, answered } = await ask(answers, args, setup);
    expect(answered).toBe(false);
    expect(asked).toMatch(/^first( first)*$/u);
  });
});
