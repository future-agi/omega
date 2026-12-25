/**
 * The provider ended the sign-in of the chat: the full screen says so once, asks how to go on, and sends the refused
 * message after the choice, once. Real sign-in store, provider classes and model switch; only the vendors are scripted.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore } from "@omega/core";
import { RedactedSecret } from "../../connect/redacted-secret.js";
import { asNewSignIn } from "../../connect/shared-renewal.js";
import { OmegaConnectStore } from "../../connect/store.js";
import { createLiveTuiController } from "./live-controller.js";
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

/** A chat on the Claude sign-in. `claude`: what Anthropic answers. */
async function chatOnClaude(
  claude: (token: string) => Response | Promise<Response> = revoked,
  canAsk = true,
  more: NodeJS.ProcessEnv = {},
  retries = "0",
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
    args: ["--backend", "anthropic", "--no-society-auto", "--max-retries", retries],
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
    expect(chat.question()).toMatchObject({ vendor: "anthropic", waits: true });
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
    expect(chat.question()).toMatchObject({ waits: false });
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
