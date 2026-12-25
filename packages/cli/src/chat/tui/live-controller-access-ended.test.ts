/**
 * The provider ended the sign-in of the chat: the full screen says so once, asks how to go on, and sends the refused
 * message after the choice, once. Real sign-in store, provider classes and model switch; only the vendors are scripted.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore } from "@omega/core";
import { RedactedSecret } from "../../connect/redacted-secret.js";
import { asNewSignIn } from "../../connect/shared-renewal.js";
import { OmegaConnectStore } from "../../connect/store.js";
import { createLiveTuiController } from "./live-controller.js";
import { tuiTurnQueueOf } from "./turn-queue.js";
import type { ChatTuiController, TuiAccessQuestion, TuiEventHandlers, TuiStatus } from "./types.js";

let home: string;
const open: ChatTuiController[] = [];
beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "omega-access-ended-"));
  const store = new OmegaConnectStore({ dir: home });
  const secret = (vendor: string) => new RedactedSecret(`fixture-${vendor}-token`, vendor);
  const signIn = { authMode: "oauth", source: "login" } as const;
  await store.setCredential({ ...signIn, vendor: "anthropic", secret: secret("anthropic") });
  const meta = { chatgptAccountId: "acct_fixture" };
  await store.setCredential({ ...signIn, vendor: "openai", secret: secret("openai"), meta });
});
afterEach(async () => {
  for (const live of open.splice(0)) await (live.shutdown?.() ?? Promise.resolve(live.stop()));
  vi.unstubAllGlobals();
  await rm(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});

const answer = (): Response => {
  const content = [{ type: "output_text", text: "plan answer", annotations: [] }];
  const output = [{ type: "message", id: "m1", role: "assistant", status: "completed", content }];
  const usage = { input_tokens: 10, output_tokens: 2, total_tokens: 12 };
  const events = [
    {
      type: "response.output_text.delta",
      item_id: "m1",
      output_index: 0,
      content_index: 0,
      delta: "plan answer",
    },
    {
      type: "response.completed",
      response: { id: "r1", object: "response", status: "completed", output, usage },
    },
  ];
  const text = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
  return new Response(text, { headers: { "content-type": "text/event-stream" } });
};
const revoked = (): Response => {
  const error = { type: "authentication_error", message: "OAuth access token has been revoked." };
  return Response.json({ type: "error", error }, { status: 401 });
};

const claudeAnswer = (): Response => {
  const usage = { input_tokens: 5, output_tokens: 0 };
  const message = { id: "m", type: "message", role: "assistant", model: "c", content: [], usage };
  const events = [
    { type: "message_start", message },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "claude answer" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } },
    { type: "message_stop" },
  ];
  const text = events
    .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    .join("");
  return new Response(text, { headers: { "content-type": "text/event-stream" } });
};

/** An answer that asks for the list of files first. */
const claudeLists = (): Response => {
  const message = { id: "m", type: "message", role: "assistant", model: "c", content: [], usage: { input_tokens: 5, output_tokens: 0 } };
  const block = { type: "tool_use", id: "tool_1", name: "file_list", input: {} };
  const events = [
    { type: "message_start", message },
    { type: "content_block_start", index: 0, content_block: block },
    { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{}" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5 } },
    { type: "message_stop" },
  ];
  const text = events
    .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    .join("");
  return new Response(text, { headers: { "content-type": "text/event-stream" } });
};

/** A chat on the Claude sign-in. `claude`: what Anthropic answers. */
async function chatOnClaude(
  claude: (token: string) => Response | Promise<Response> = revoked,
  canAsk = true,
  more: NodeJS.ProcessEnv = {},
  retries = "0",
  backend = "anthropic",
) {
  /** Each request with a message of the person: its host, and how often the message is in it. */
  const asked: string[] = [];
  const fetchStub = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const times = String(init?.body).split("message one").length - 1;
    if (init?.method !== "POST" || times === 0) return new Response("{}", { status: 404 });
    asked.push(`${url.hostname} ${times}`);
    const token = new Headers(init.headers).get("authorization") ?? "";
    return url.hostname === "chatgpt.com" ? answer() : claude(token);
  }) as typeof fetch;
  vi.stubGlobal("fetch", fetchStub);
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    OMEGA_HOME: home,
    CODEX_HOME: path.join(home, "codex-empty"),
    OMEGA_TELEMETRY: "0",
    ...more,
  };
  const live = createLiveTuiController({
    io: { memory: new InMemoryMemoryStore(), workspace: home, env, fetch: fetchStub },
    args: ["--backend", backend, "--no-society-auto", ...(retries === "" ? [] : ["--max-retries", retries])],
    workspaceRoot: home,
  });
  open.push(live);
  const messages: string[] = [];
  const failed: string[] = [];
  const verbose: string[] = [];
  const returned: string[] = [];
  const statuses: TuiStatus[] = [];
  let question: TuiAccessQuestion | undefined;
  const handlers: TuiEventHandlers = {
    onMessage: (message) => {
      (message.verboseOnly === true ? verbose : messages).push(message.text);
      if (message.failed !== undefined) failed.push(message.failed);
    },
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: (status) => statuses.push(status as TuiStatus),
    onApproval: (request) => live.resolveApproval(request.id, "deny"),
    onModelOptions: () => {},
    ...(canAsk
      ? {
          onAccessQuestion: (next) => {
            question = next;
          },
        }
      : {}),
    onTextReturned: (text) => returned.push(text),
    onExit: () => {},
  };
  await live.start(handlers);
  live.setWorkflowMode?.("direct");
  return { live, asked, messages, failed, verbose, returned, statuses, question: () => question };
}

const saved = async () => (await new OmegaConnectStore({ dir: home }).load()).credentials;
const SENTENCE = "Your Claude sign-in has ended. Anthropic no longer accepts it.";
const wait = { timeout: 30_000 };

describe("a chat whose sign-in the provider ended", () => {
  it("asks once, sends the message to the chosen provider once, and remembers the end", async () => {
    const chat = await chatOnClaude();
    chat.live.submit("message one");
    await vi.waitFor(() => expect(chat.question()).toBeDefined(), wait);
    expect(chat.messages).toContain(`${SENTENCE} Your message is kept.`);
    expect(chat.messages.join("\n")).not.toMatch(/Diagnosis|TUI-TURN|withheld/u);
    expect(chat.verbose.join("\n")).toContain("status=HTTP 401");
    expect(chat.failed).toEqual(["Claude sign-in ended"]);
    expect(chat.question()).toMatchObject({ vendor: "anthropic", waits: 1 });
    expect(chat.question()?.choices.map(({ label }) => label)).toEqual([
      "Sign in to Claude again",
      expect.stringMatching(/^Go on with OpenAI \(\S+\), paid with your ChatGPT plan$/u),
      "Not now",
    ]);
    await vi.waitFor(async () =>
      expect((await saved()).anthropic?.ended).toEqual({ why: "revoked" }),
    );
    expect(chat.live.modelOptionsNow?.().find(({ vendor }) => vendor === "anthropic")?.ended).toBe(
      "sign-in ended",
    );
    expect(chat.asked.filter((request) => request.startsWith("chatgpt"))).toEqual([]);

    // Typed before the choice is made: it waits, and comes after the first one.
    chat.live.submit("message one, more");
    expect(await chat.live.switchModel!("openai")).toMatchObject({ ok: true });
    expect(chat.question()).toBeUndefined();
    const settled = () => chat.statuses.filter((status) => status.settledTurn === true).length;
    await vi.waitFor(() => expect(settled()).toBeGreaterThan(0), wait);
    // The refused try is not in the request, and the message is in it once.
    expect(chat.asked.filter((request) => request.startsWith("chatgpt"))).toEqual([
      "chatgpt.com 1",
    ]);
    expect((await saved()).anthropic?.ended).toEqual({ why: "revoked" });
  }, 90_000);

  it("not now gives back every message that waits, in their order, and leaves a command in the queue", async () => {
    const chat = await chatOnClaude();
    const queue = tuiTurnQueueOf(chat.live)!;
    chat.live.submit("message one");
    queue.add("message two");
    queue.add("/status", "/status", { run: "slash" });
    queue.add("message three");
    await vi.waitFor(() => expect(chat.question()).toBeDefined(), wait);
    expect(chat.messages).toContain(`${SENTENCE} Your 3 messages are kept.`);
    expect(chat.question()).toMatchObject({ waits: 3 });
    chat.live.submit("message four"); // typed while the question stands
    chat.live.dismissAccessQuestion!();
    expect(chat.returned).toEqual(["message one", "message two", "message three", "message four"]);
    expect(queue.snapshot().items.map(({ input }) => input)).toEqual(["/status"]);
  }, 90_000);

  it("sends nothing after not now, and gives the message back", async () => {
    const chat = await chatOnClaude();
    chat.live.submit("message one");
    await vi.waitFor(() => expect(chat.question()).toBeDefined(), wait);
    const before = chat.asked.length;
    chat.live.dismissAccessQuestion!();
    expect(chat.question()).toBeUndefined();
    expect(chat.returned).toEqual(["message one"]);
    expect(await chat.live.switchModel!("openai")).toMatchObject({ ok: true });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(chat.asked).toHaveLength(before);
  }, 90_000);

  it("says so at the next start, before anything is sent, and forgets it when the sign-in answers", async () => {
    await new OmegaConnectStore({ dir: home }).markEnded("anthropic", { why: "revoked" });
    const chat = await chatOnClaude();
    expect(chat.messages).toContain(SENTENCE);
    expect(chat.question()).toMatchObject({ waits: 0 });
    chat.live.submit("message one");
    expect(chat.asked).toEqual([]);
    expect(await chat.live.switchModel!("openai")).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(chat.asked).toEqual(["chatgpt.com 1"]), wait);

    const again = await chatOnClaude(claudeAnswer);
    again.live.dismissAccessQuestion!();
    again.live.submit("message one");
    await vi.waitFor(
      async () => expect((await saved()).anthropic).not.toHaveProperty("ended"),
      wait,
    );
  }, 90_000);

  it.each([
    [
      "a busy provider",
      () =>
        Response.json(
          { error: { type: "overloaded_error", message: "Overloaded" } },
          { status: 529 },
        ),
    ],
    [
      "a lost connection",
      () => {
        throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
      },
    ],
  ])(
    "asks nothing and remembers nothing after %s",
    async (_, claude: () => Response) => {
      const chat = await chatOnClaude(claude);
      chat.live.submit("message one");
      await vi.waitFor(() => expect(chat.messages.join("\n")).toContain("Message failed: "), wait);
      expect(chat.question()).toBeUndefined();
      expect((await saved()).anthropic).not.toHaveProperty("ended");
    },
    90_000,
  );

  it("ends the turn as before on a surface that cannot ask", async () => {
    const chat = await chatOnClaude(revoked, false);
    chat.live.submit("message one");
    await vi.waitFor(
      () => expect(chat.statuses.some((status) => status.settledTurn === true)).toBe(true),
      wait,
    );
    expect(chat.messages.join("\n")).toContain(
      "Message failed: the AI provider rejected the current credential.",
    );
    expect((await saved()).anthropic).not.toHaveProperty("ended");
  }, 90_000);

  it("goes on with the sign-in that the person made in another window, and does not call it ended", async () => {
    let signedIn = false;
    const chat = await chatOnClaude(async (token) => {
      if (token.includes("fixture-newer-token")) return claudeAnswer();
      if (signedIn) return revoked();
      signedIn = true;
      const secret = new RedactedSecret("fixture-newer-token", "anthropic");
      const newer = asNewSignIn({
        vendor: "anthropic",
        authMode: "oauth",
        source: "login",
        secret,
      });
      await new OmegaConnectStore({ dir: home }).setCredential(newer);
      return revoked();
    });
    chat.live.submit("message one");
    const settled = () => chat.statuses.filter((status) => status.settledTurn === true).length;
    await vi.waitFor(() => expect(settled()).toBe(1), wait);
    expect(chat.messages).toContain(
      "You signed in to Claude again in the meantime. Your message is sent with that sign-in.",
    );
    expect(chat.messages.join("\n")).toContain("claude answer");
    expect(chat.question()).toBeUndefined();
    // Each request has the message once: the refused tries are not in the last one.
    expect(new Set(chat.asked)).toEqual(new Set(["api.anthropic.com 1"]));
    expect((await saved()).anthropic?.secret.reveal()).toBe("fixture-newer-token");
    expect((await saved()).anthropic).not.toHaveProperty("ended");
  }, 90_000);

  it("asks one question only: a no to a paid route gives the message back", async () => {
    await new OmegaConnectStore({ dir: home }).clearCredential("openai");
    const usedUp = () => Response.json({ error: { type: "usage_limit_reached" } }, { status: 429 });
    const chat = await chatOnClaude(usedUp, true, { OPENROUTER_API_KEY: "fixture-paid-key" }, "2");
    chat.live.submit("message one");
    await vi.waitFor(() => expect(chat.returned).toEqual(["message one"]), wait);
    expect(chat.messages).toContain("Your Claude plan is used up. Your message is kept.");
    expect(chat.question()).toBeUndefined();
    expect([...new Set(chat.asked)]).toEqual(["api.anthropic.com 1"]);
  }, 90_000);
});

describe("a chat on a server of the person's own", () => {
  const OWN = {
    ANTHROPIC_API_KEY: "fixture-own-key",
    ANTHROPIC_BASE_URL: "https://proxy.example.test/team/secret-path",
    GROQ_API_KEY: "fixture-groq-key",
  };
  const busy = () =>
    Response.json({ error: { type: "overloaded_error", message: "Overloaded" } }, { status: 529 });
  const lost = (): Response => {
    throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
  };

  it.each([
    ["busy", busy, "Your server proxy.example.test does not answer (HTTP 529)."],
    ["gone", lost, "Your server proxy.example.test does not answer."],
  ])(
    "asks before another provider reads the messages when it is %s",
    async (_, server, sentence) => {
      let isBack = false;
      const chat = await chatOnClaude(() => (isBack ? claudeAnswer() : server()), true, OWN, "1");
      chat.live.submit("message one");
      await vi.waitFor(() => expect(chat.question()).toBeDefined(), wait);
      expect(chat.messages).toContain(`${sentence} Your message is kept.`);
      expect(chat.messages.join("\n")).not.toContain("secret-path");
      expect(chat.question()?.choices.map(({ label }) => label)).toEqual([
        "Wait and try again",
        expect.stringMatching(/^Go on with OpenAI \(\S+\), paid with your ChatGPT plan$/u),
        expect.stringMatching(/^Go on with Groq \(\S+\), each request charged to the key in GROQ_API_KEY$/u),
        "Go on with Groq now and whenever this happens in this chat, each request charged to the key in GROQ_API_KEY",
        "Not now",
      ]);
      // The next chat starts on the server again.
      expect(
        chat.question()?.choices.every((choice) => choice.kind !== "go-on" || choice.forNow === true),
      ).toBe(true);
      expect(new Set(chat.asked)).toEqual(new Set(["proxy.example.test 1"]));
      isBack = true;
      const before = chat.asked.length;
      chat.live.repeatAfterAccessQuestion!();
      await vi.waitFor(() => expect(chat.asked.length).toBeGreaterThan(before), wait);
      expect(chat.question()).toBeUndefined();
      expect(new Set(chat.asked)).toEqual(new Set(["proxy.example.test 1"]));
    },
    90_000,
  );

  it("sends the message to the provider that the person chose, and only then", async () => {
    const chat = await chatOnClaude(busy, true, OWN, "1");
    chat.live.submit("message one");
    await vi.waitFor(() => expect(chat.question()).toBeDefined(), wait);
    expect(chat.asked.filter((request) => !request.startsWith("proxy"))).toEqual([]);
    expect(await chat.live.switchModel!("openai")).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(chat.asked).toContain("chatgpt.com 1"), wait);
  }, 90_000);

  it("asks in the middle of a piece of work too, and sends nothing again", async () => {
    let requests = 0;
    const chat = await chatOnClaude(() => (requests++ === 0 ? claudeLists() : busy()), true, OWN, "1");
    chat.live.submit("message one");
    await vi.waitFor(() => expect(chat.question()).toBeDefined(), wait);
    expect(chat.messages).toContain(
      "Your server proxy.example.test does not answer (HTTP 529). The chat is kept.",
    );
    expect(chat.question()).toMatchObject({ waits: 0 });
    const kinds = chat.question()!.choices.map(({ kind }) => kind);
    expect(kinds).toContain("go-on");
    expect(kinds).not.toContain("again");
    expect(new Set(chat.asked)).toEqual(new Set(["proxy.example.test 1"]));
  }, 90_000);

  it("ends the turn and says why where nobody can answer", async () => {
    const chat = await chatOnClaude(busy, false, OWN, "1");
    chat.live.submit("message one");
    await vi.waitFor(
      () => expect(chat.statuses.some((status) => status.settledTurn === true)).toBe(true),
      wait,
    );
    const last = chat.messages.join("\n");
    expect(last).toMatch(/^Message failed: /mu); // a chat channel shows its people this headline alone
    expect(last).toContain(
      "Your server proxy.example.test does not answer (HTTP 529). No other provider was asked.",
    );
    expect(new Set(chat.asked)).toEqual(new Set(["proxy.example.test 1"]));
  }, 90_000);

  it("goes on by itself as before with OMEGA_ALLOW_REMOTE_FAILOVER", async () => {
    const chat = await chatOnClaude(busy, true, { ...OWN, OMEGA_ALLOW_REMOTE_FAILOVER: "1" }, "1");
    chat.live.submit("message one");
    await vi.waitFor(() => expect(chat.asked).toContain("api.groq.com 1"), wait);
    expect(chat.question()).toBeUndefined();
  }, 90_000);
});

describe("a chat on a key, beside the key of another company", () => {
  const KEYS = { GROQ_API_KEY: "fixture-groq-key", GEMINI_API_KEY: "fixture-google-key" };
  const busy = () => Response.json({ error: { message: "Overloaded" } }, { status: 529 });
  const google = (request: string) => request.startsWith("generativelanguage");
  const onGroq = (canAsk = true, more: NodeJS.ProcessEnv = {}) =>
    chatOnClaude(busy, canAsk, { ...KEYS, ...more }, "1", "groq");

  it("asks before the other company reads the message, and only once when the person says whenever", async () => {
    const chat = await onGroq();
    chat.live.submit("message one");
    await vi.waitFor(() => expect(chat.question()).toBeDefined(), { timeout: 100_000 });
    expect(chat.messages).toContain("Groq does not answer (HTTP 529). Your message is kept.");
    expect(new Set(chat.asked)).toEqual(new Set(["api.groq.com 1"]));
    const always = chat.question()!.choices.filter(
      (choice) => choice.kind === "go-on" && choice.always === true,
    );
    expect(always.map(({ label }) => label)).toEqual([
      "Go on with Google now and whenever this happens in this chat, each request charged to the key in GEMINI_API_KEY",
    ]);
    chat.live.agreeToOther!("google");
    expect(await chat.live.switchModel!("google")).toMatchObject({ ok: true });
    // Google is busy as well: the chat goes back to Groq without another question.
    await vi.waitFor(() => expect(chat.asked.some(google)).toBe(true), wait);
    const before = chat.asked.filter((request) => request.startsWith("api.groq")).length;
    await vi.waitFor(
      () =>
        expect(chat.asked.filter((request) => request.startsWith("api.groq")).length).toBeGreaterThan(before),
      { timeout: 100_000 },
    );
  }, 240_000);

  it("asks again in the next chat of the same window", async () => {
    const own = { ANTHROPIC_API_KEY: "fixture-own-key", ANTHROPIC_BASE_URL: "https://proxy.example.test" };
    let isBusy = false;
    const chat = await chatOnClaude(() => (isBusy ? busy() : claudeAnswer()), true, { ...KEYS, ...own }, "1");
    chat.live.submit("message one");
    await vi.waitFor(() => expect(chat.statuses.some((status) => status.settledTurn === true)).toBe(true), wait);
    chat.live.agreeToOther!("google");
    isBusy = true;
    await new Promise((resolve) => setTimeout(resolve, 3_000)); // only a saved chat is left for a new one
    const before = chat.live.currentSessionId!();
    chat.live.dispatchSlash!("/new");
    await vi.waitFor(() => expect(chat.live.currentSessionId!()).not.toBe(before), wait);
    chat.live.submit("message one");
    await vi.waitFor(() => expect(chat.question()).toBeDefined(), { timeout: 100_000 });
    expect(chat.asked.some(google)).toBe(false);
  }, 150_000);

  it("waits the whole time in the turn of a goal, where nobody has to be at the chat", async () => {
    const own = { ANTHROPIC_API_KEY: "fixture-own-key", ANTHROPIC_BASE_URL: "https://proxy.example.test" };
    let left = 5;
    const chat = await chatOnClaude(() => (left-- > 0 ? busy() : claudeAnswer()), true, { ...KEYS, ...own }, "");
    chat.live.dispatchSlash!("/goal run say message one --max-iterations 1");
    await vi.waitFor(() => expect(left).toBeLessThan(0), { timeout: 90_000 });
    expect(chat.question()).toBeUndefined();
    expect(chat.asked.every((request) => request.startsWith("proxy.example.test"))).toBe(true);
  }, 120_000);

  it("waits for the provider the whole time when the person chooses that", async () => {
    const chat = await chatOnClaude(busy, true, KEYS, "", "groq");
    chat.live.submit("message one");
    await vi.waitFor(() => expect(chat.question()?.choices[0]).toMatchObject({ kind: "again", byItself: true }), wait);
    const before = chat.asked.length;
    chat.live.repeatAfterAccessQuestion!();
    await new Promise((resolve) => setTimeout(resolve, 15_000));
    expect(chat.question()).toBeUndefined();
    expect(chat.asked.length).toBeGreaterThan(before);
    expect(chat.asked.every((request) => request.startsWith("api.groq.com"))).toBe(true);
  }, 90_000);

  it("asks as early as it used to change over, and the next chat starts where this one began", async () => {
    const chat = await chatOnClaude(busy, true, KEYS, "", "groq");
    const from = Date.now();
    chat.live.submit("message one");
    await vi.waitFor(() => expect(chat.question()).toBeDefined(), { timeout: 60_000 });
    expect(Date.now() - from).toBeLessThan(20_000);
    expect(chat.asked.every((request) => request.startsWith("api.groq.com"))).toBe(true);
    expect(await chat.live.switchModel!("openai")).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(chat.asked).toContain("chatgpt.com 1"), wait);
    await new Promise((resolve) => setTimeout(resolve, 3_000)); // the answer is noted after it came
    const choice = await readFile(path.join(home, "chat-model-choice.json"), "utf8").catch(() => "");
    expect(choice).not.toContain("openai");
  }, 120_000);

  it("offers no taking over with --max-retries 0, where no request is left for it", async () => {
    const chat = await chatOnClaude(busy, true, KEYS, "0", "groq");
    chat.live.submit("message one");
    await vi.waitFor(() => expect(chat.question()).toBeDefined(), { timeout: 100_000 });
    expect(
      chat.question()?.choices.some((choice) => choice.kind === "go-on" && choice.always === true),
    ).toBe(false);
  }, 150_000);

  it("asks again on another provider: a yes to whenever counts for the two it was said about", async () => {
    const chat = await onGroq(true, {
      ANTHROPIC_API_KEY: "fixture-own-key",
      ANTHROPIC_BASE_URL: "https://proxy.example.test",
    });
    chat.live.submit("message one");
    await vi.waitFor(() => expect(chat.question()).toBeDefined(), { timeout: 100_000 });
    expect(chat.question()?.choices.map(({ label }) => label).join("\n")).toMatch(
      /Go on with your server proxy\.example\.test \(\S+\), with the key in ANTHROPIC_API_KEY/u,
    );
    chat.live.agreeToOther!("google");
    chat.live.dismissAccessQuestion!();
    expect(await chat.live.switchModel!("anthropic")).toMatchObject({ ok: true });
    chat.live.submit("message one");
    await vi.waitFor(() => expect(chat.question()).toBeDefined(), { timeout: 100_000 });
    expect(chat.asked.some((request) => request.startsWith("proxy.example.test"))).toBe(true);
    expect(chat.asked.some(google)).toBe(false);
  }, 240_000);

  it.each([
    ["OMEGA_ALLOW_REMOTE_FAILOVER", { OMEGA_ALLOW_REMOTE_FAILOVER: "1" }, true],
    ["an order in OMEGA_BENCH_FAILOVER", { OMEGA_BENCH_FAILOVER: "google:gemini-3.5-flash" }, true],
    ["nobody who can answer", {}, false],
  ] as const)("goes on by itself as before with %s", async (_, more, canAsk) => {
    const chat = await onGroq(canAsk, more);
    chat.live.submit("message one");
    await vi.waitFor(() => expect(chat.asked.some(google)).toBe(true), { timeout: 100_000 });
    expect(chat.question()).toBeUndefined();
  }, 150_000);
});

describe("a chat on a model of this computer", () => {
  const CLOUD = {
    GROQ_API_KEY: "fixture-groq-key",
    GEMINI_API_KEY: "fixture-google-key",
    OMEGA_MODEL_BASE_URL: "https://gateway.example.test/v1",
    OMEGA_MODEL_API_KEY: "fixture-gateway-key",
  };
  const failing = (status: number) => () =>
    Response.json({ error: { message: "the model runner has stopped" } }, { status });
  const lost = (): Response => {
    throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
  };
  const isElsewhere = (request: string) => !/^(?:localhost|127\.0\.0\.1) /u.test(request);

  it.each(
    [
      ["ollama", "Ollama", {}],
      ["ollama", "Ollama", { OLLAMA_API_KEY: "fixture-local-key" }],
      ["lmstudio", "LM Studio", {}],
      ["lmstudio", "LM Studio", { LMSTUDIO_API_KEY: "fixture-local-key" }],
    ].flatMap(([vendor, name, key]) =>
      [
        ["503", failing(503)],
        ["429", failing(429)],
        ["a cut connection", lost],
      ].map(([what, server]) => [vendor, key, what, server, name] as const),
    ) as readonly (readonly [string, NodeJS.ProcessEnv, string, () => Response, string])[],
  )("%s with %o and %s: nothing leaves, and the question comes", async (vendor, key, what, server, name) => {
    const chat = await chatOnClaude(server, true, { ...CLOUD, ...key }, "1", vendor);
    chat.live.submit("message one");
    await vi.waitFor(() => expect(chat.question()).toBeDefined(), { timeout: 100_000 });
    expect(chat.asked.length).toBeGreaterThan(0);
    expect(chat.asked.filter(isElsewhere)).toEqual([]);
    expect(chat.question()).toMatchObject({ vendor, waits: 1 });
    const kinds = chat.question()!.choices.map(({ kind }) => kind);
    expect([kinds.at(0), kinds.includes("go-on"), kinds.at(-1)]).toEqual(["again", true, "not-now"]);
    const said = what === "429" ? "takes no more requests right now (HTTP 429)" : `does not answer${what === "503" ? " (HTTP 503)" : ""}`;
    expect(chat.messages.join("\n")).toContain(`${name} ${said}. No other provider was asked.`);
  }, 150_000);

  it("goes on with the provider that the person agreed to, without another question", async () => {
    const chat = await chatOnClaude(failing(503), true, CLOUD, "1", "ollama");
    chat.live.submit("message one");
    await vi.waitFor(() => expect(chat.question()).toBeDefined(), { timeout: 100_000 });
    chat.live.agreeToOther!("groq");
    chat.live.dismissAccessQuestion!();
    chat.live.submit("message one");
    await vi.waitFor(() => expect(chat.asked.some(isElsewhere)).toBe(true), { timeout: 100_000 });
    expect(chat.asked.filter(isElsewhere).every((request) => request.startsWith("api.groq.com "))).toBe(true);
  }, 240_000);

  it.each([
    ["nobody can answer", false, {}],
    ["OMEGA_LOCAL_ONLY is set", true, { OMEGA_LOCAL_ONLY: "1" }],
  ] as const)("stays without a question where %s", async (_, canAsk, more) => {
    const env = { ...CLOUD, OLLAMA_API_KEY: "fixture-local-key", ...more };
    const chat = await chatOnClaude(failing(503), canAsk, env, "1", "ollama");
    chat.live.submit("message one");
    await vi.waitFor(
      () => expect(chat.statuses.some((status) => status.settledTurn === true)).toBe(true),
      { timeout: 100_000 },
    );
    expect(chat.asked.length).toBeGreaterThan(0);
    expect(chat.asked.filter(isElsewhere)).toEqual([]);
    expect(chat.question()).toBeUndefined();
  }, 150_000);

  it("is not asked unasked by a chat on another provider", async () => {
    const env = { ...CLOUD, OLLAMA_API_KEY: "fixture-local-key" };
    const chat = await chatOnClaude(failing(503), true, env, "1", "groq");
    chat.live.submit("message one");
    await vi.waitFor(() => expect(chat.question()).toBeDefined(), { timeout: 100_000 });
    expect(new Set(chat.asked)).toEqual(new Set(["api.groq.com 1"]));
  }, 150_000);
});
