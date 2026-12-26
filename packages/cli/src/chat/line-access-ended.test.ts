import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryDurableRunStore, InMemoryMemoryStore } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rememberLaunch } from "./go-on-command.js";
import { chatCommand } from "../chat-command.js";
import { RedactedSecret } from "../connect/redacted-secret.js";
import { asNewSignIn } from "../connect/shared-renewal.js";
import { OmegaConnectStore } from "../connect/store.js";
import {
  type LineAccessQuestion,
  savedAfterSignIn,
  typedAfterQuestion,
} from "./line-access-ended.js";

/** What the person types while a provider answers: it waits in the queue, as at a terminal. */
const terminal = vi.hoisted(() => ({ type: (_line: string): void => {} }));
vi.mock("./input-source.js", async (original) => {
  const real = await original<typeof import("./input-source.js")>();
  const lineSource: typeof real.lineSource = (io, completion, options) => {
    terminal.type = (line) => options?.bufferedLineQueue?.enqueue(line);
    return real.lineSource(io, completion, options);
  };
  return { ...real, lineSource };
});
const login = vi.hoisted(() =>
  vi.fn<(args: readonly string[], io: { readonly signal?: AbortSignal }) => Promise<number>>(),
);
vi.mock("../auth-command.js", async (original) => ({
  ...(await original<typeof import("../auth-command.js")>()),
  loginCommand: login,
}));
// The terminal of the test run is not the one of the chat.
vi.mock("./unnamed-model.js", async (original) => ({
  ...(await original<typeof import("./unnamed-model.js")>()),
  personAtTerminal: (io: { readonly isTty?: boolean }) => io.isTty === true,
}));

const SENTENCE = "Your Claude sign-in has ended. Anthropic no longer accepts it.";
let home: string;
let env: NodeJS.ProcessEnv;
/** Each request with the message of the person: its host, and how often the message is in it. */
let sent: string[];
/** The host and the last message of each request, without repeats. */
let messages: string[];
/** The lines the person types while Claude answers. */
let typedAhead: string[];
/** What another window does while a provider answers. */
let meanwhile: (() => Promise<unknown>) | undefined;
/** What the sign-in server says to a renewal. */
let renew: () => Response;
let shown: string;
const store = () => new OmegaConnectStore({ dir: path.join(home, ".omega") });
const signIn = (vendor: "anthropic" | "openai", secret: string, refresh?: string) =>
  store().setCredential(
    asNewSignIn({
      vendor,
      authMode: "oauth",
      secret: new RedactedSecret(secret, "test"),
      ...(refresh !== undefined ? { refreshToken: new RedactedSecret(refresh, "test") } : {}),
      source: "login",
      ...(vendor === "openai" ? { meta: { chatgptAccountId: "acct_fixture" } } : {}),
    }),
  );

beforeEach(async () => {
  home = mkdtempSync(path.join(tmpdir(), "omega-line-access-"));
  mkdirSync(path.join(home, "work"));
  env = {
    PATH: process.env.PATH,
    HOME: home,
    OMEGA_HOME: path.join(home, ".omega"),
    CODEX_HOME: path.join(home, "codex-empty"),
    OMEGA_TELEMETRY: "0",
    OMEGA_MODELS_DEV_REFRESH: "0",
  };
  sent = [];
  messages = [];
  typedAhead = [];
  meanwhile = undefined;
  renew = () => Response.json({ error: "invalid_grant" }, { status: 400 });
  shown = "";
  await signIn("anthropic", "fixture-old");
  await signIn("openai", "fixture-openai");
  vi.stubGlobal("fetch", (async (input: RequestInfo | URL, init?: RequestInit) => {
    const { hostname } = new URL(String(input instanceof Request ? input.url : input));
    if (String(init?.body).includes("refresh_token")) return renew();
    const last = lastMessage(String(init?.body));
    if (last === undefined) return new Response("{}", { status: 404 });
    if (messages.at(-1) !== `${hostname}: ${last}`) messages.push(`${hostname}: ${last}`);
    const times = String(init?.body).split("message one").length - 1;
    if (times > 0) sent.push(`${hostname} ${times}`);
    for (const line of typedAhead.splice(0)) terminal.type(line);
    const isRevoked = new Headers(init?.headers).get("authorization")?.includes("fixture-old");
    await meanwhile?.();
    meanwhile = undefined;
    // The other answer is an error of the request: it is enough to see who was asked.
    const error = isRevoked
      ? { type: "authentication_error", message: "OAuth access token has been revoked." }
      : { type: "invalid_request_error", message: "stub" };
    return Response.json({ type: "error", error }, { status: isRevoked ? 401 : 400 });
  }) as typeof fetch);
  vi.spyOn(process.stderr, "write").mockReturnValue(true);
  login.mockReset();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

/** The last thing the person said in a request to a model; undefined for any other request. */
function lastMessage(body: string): string | undefined {
  if (!body.startsWith("{")) return undefined;
  const { messages: rows, input } = JSON.parse(body) as Record<string, unknown>;
  const said = [rows, input].flatMap((list) => (Array.isArray(list) ? list : []));
  const row = said.filter((entry: { role?: string }) => entry.role === "user").at(-1);
  if (row === undefined) return undefined;
  const parts: readonly { text?: string }[] =
    typeof row.content === "string" ? [{ text: row.content }] : row.content;
  return parts.map(({ text }) => text ?? "").join("");
}

const sessions = new InMemoryDurableRunStore();
type Line = string | (() => Promise<string>);
const chat = async (lines: readonly Line[], isTty = true, backend = "anthropic"): Promise<void> => {
  const left = [...lines];
  await chatCommand(["--no-tui", "--backend", backend, "--trust-directory", "trusted"], {
    isTty,
    workspace: path.join(home, "work"),
    memory: new InMemoryMemoryStore(),
    sessionStore: sessions,
    env,
    sleep: async () => {},
    stdout: { write: (text: string) => ((shown += text), true) } as never,
    stdin: {
      async *[Symbol.asyncIterator]() {
        for (let line = left.shift(); line !== undefined; line = left.shift())
          yield `${typeof line === "string" ? line : await line()}\n`;
      },
    } as never,
  });
};
const asked = (host: string) => sent.filter((request) => request.startsWith(host));

describe("a line chat whose sign-in the provider ended", () => {
  it("asks with the same words, and a typed number sends the message to that provider, once", async () => {
    await chat(["message one", "2", "/exit"]);
    expect(shown).toContain(`${SENTENCE} Your message is kept.`);
    expect(shown).toContain(
      "  1  Sign in to Claude again, and send your message\n  2  Go on with OpenAI (",
    );
    expect(shown).toContain(
      "paid with your ChatGPT plan, and send your message\n  3  Not now (your message goes back to the input)\n",
    );
    expect([...new Set(asked("chatgpt.com"))]).toEqual(["chatgpt.com 1"]);
    expect(shown).toMatch(
      /\n {2}Now with OpenAI \(gpt-\S+\)\. The next chat in this project starts with it too\.\n/u,
    );
    expect(shown).not.toContain("no credential mutation"); // the receipt of /model
  }, 60_000);

  it("signs in again, and goes on with the same conversation", async () => {
    login.mockImplementation(async () => {
      await signIn("anthropic", "fixture-new");
      return 0;
    });
    await chat(["message one", "1", "/exit"]);
    expect(login).toHaveBeenCalledExactlyOnceWith(["anthropic", "--oauth"], expect.anything());
    expect(asked("chatgpt.com")).toEqual([]);
    expect(asked("api.anthropic.com").at(-1)).toBe("api.anthropic.com 1");
    expect(shown.split(SENTENCE)).toHaveLength(2);
  }, 60_000);

  it("says it at the next start, sends nothing by itself, and takes any other line as a message", async () => {
    await store().markEnded("anthropic", { why: "revoked" });
    await chat(["3", "/exit"]);
    expect(shown).toContain(SENTENCE);
    expect(shown).toContain("  3  Not now\n"); // no message waits
    expect(sent).toEqual([]);
  }, 60_000);

  it("asks a script nothing, also with the note in the store", async () => {
    await store().markEnded("anthropic", { why: "revoked" });
    await chat(["message one", "2", "/exit"], false);
    expect(shown).not.toContain("sign-in has ended");
    expect(asked("chatgpt.com")).toEqual([]);
  }, 60_000);

  it("takes what was typed before the question for messages, also a number, and sends all after the choice", async () => {
    typedAhead = ["2", "message two"];
    await chat(["message one", "3", "/exit"]);
    expect(shown).toContain(`${SENTENCE} Your 3 messages are kept.`);
    expect(shown).toContain("plan, and send your messages\n  3  Not now (your messages go back");
    expect(messages).toEqual(["api.anthropic.com: message one"]); // 3 is "Not now"

    messages = [];
    typedAhead = ["2", "message two"];
    await chat(["message one", "2", "/exit"]);
    expect(messages).toEqual([
      "api.anthropic.com: message one",
      "chatgpt.com: message one",
      "chatgpt.com: 2",
      "chatgpt.com: message two",
    ]);
  }, 60_000);

  it("is over once the chat has another connection: a number is a message again", async () => {
    await store().setCredential({
      vendor: "groq",
      authMode: "apiKey",
      secret: new RedactedSecret("fixture-groq", "test"),
      source: "manual",
    });
    for (const between of [[], ["/retry"]]) {
      messages = [];
      shown = "";
      await chat(["message one", "/model openai/gpt-6-luna", ...between, "3", "/exit"]);
      expect(shown).toContain("  3  Go on with Groq (");
      expect(shown).toContain("Your last message was not sent again. /retry sends it.");
      expect(messages.filter((message) => message.startsWith("api.groq.com"))).toEqual([]);
      expect(messages.at(-1)).toBe("chatgpt.com: 3");
      expect(messages.includes("chatgpt.com: message one")).toBe(between.length > 0);
    }
  }, 90_000);

  it("keeps the waiting messages over a new sign-in", async () => {
    login.mockImplementation(async () => {
      await signIn("anthropic", "fixture-new");
      return 0;
    });
    typedAhead = ["message two"];
    await chat(["message one", "1", "/exit"]);
    expect(messages).toEqual(["api.anthropic.com: message one", "api.anthropic.com: message two"]);
  }, 60_000);

  it("asks again with the kept message after a sign-in that did not work", async () => {
    login.mockResolvedValue(1);
    await chat(["message one", "1", "2", "/exit"]);
    expect(shown.split(`${SENTENCE} Your message is kept.`)).toHaveLength(3);
    expect([...new Set(asked("chatgpt.com"))]).toEqual(["chatgpt.com 1"]);
  }, 60_000);

  it("Ctrl+C ends the sign-in and not the chat: the question comes back with the message", async () => {
    const before = process.listenerCount("SIGINT");
    login.mockImplementation(
      (_args, { signal }) =>
        new Promise((resolve) => {
          signal?.addEventListener("abort", () => resolve(1));
          process.emit("SIGINT");
        }),
    );
    await chat(["message one", "1", "2", "/exit"]);
    expect(shown.split(`${SENTENCE} Your message is kept.`)).toHaveLength(3);
    expect([...new Set(asked("chatgpt.com"))]).toEqual(["chatgpt.com 1"]);
    expect(process.listenerCount("SIGINT")).toBe(before);
  }, 60_000);

  it("Ctrl+C after the sign-in and before the chat stands says what is saved and how to go on", async () => {
    const before = process.listenerCount("SIGINT");
    login.mockImplementation(async () => {
      await signIn("anthropic", "fixture-new");
      setImmediate(() => process.emit("SIGINT"));
      return 0;
    });
    const exit = vi.spyOn(process, "exit").mockReturnValue(undefined as never);
    await chat(["message one", "1", "/exit"]);
    const said = vi
      .mocked(process.stderr.write)
      .mock.calls.map(([text]) => String(text))
      .join("");
    expect(said).toMatch(
      /Your sign-in and your message are saved\. To go on: omega chat --session \S+(?: --\S+(?: [^-\s]\S*)?)*, then \/retry sends the message\.(?: Keep OMEGA_\w+ set as now\.)?\n/u,
    );
    expect(exit).toHaveBeenCalledWith(130);
    expect(process.listenerCount("SIGINT")).toBe(before);
  }, 60_000);

  it("says only what is saved", () => {
    rememberLaunch([], {});
    const words = (account: boolean, isStored: boolean, refused?: string, waiting: string[] = []) =>
      savedAfterSignIn(
        { vendor: "openai", account, sessionId: "chat-1", kept: { refused, waiting } },
        isStored,
      );
    expect(words(false, true)).toBe("Your key is saved. To go on: omega chat --session chat-1.");
    expect(words(true, false, "one")).toBe(
      "Your message is saved. To go on: omega chat --session chat-1, then /retry sends the message.",
    );
    expect(words(true, true, "one", ["two"])).toMatch(/What you typed after it is not saved\.$/u);
    expect(words(true, false)).toBeUndefined();
  });

  it("stays when the chosen provider does not connect, and sends nothing", async () => {
    const signedOutThenTwo = async (): Promise<string> => {
      await store().clearCredential("openai");
      return "2";
    };
    await chat(["message one", signedOutThenTwo, "3", "/exit"]);
    expect(shown).toContain("The chat could not change to it, so nothing was sent.");
    expect(messages).toEqual(["api.anthropic.com: message one"]);
  }, 60_000);

  it("says nothing of an end, and saves none, when only the sign-in server does not answer", async () => {
    await signIn("openai", "fixture-old", "fixture-refresh");
    renew = () => {
      throw new TypeError("fetch failed");
    };
    await chat(["message one", "/exit"], true, "openai");
    expect(shown).toContain("Omega could not renew your ChatGPT sign-in just now");
    expect(shown).not.toMatch(/has ended|has expired|Type a number/u);
    expect((await store().load()).credentials.openai).not.toHaveProperty("ended");
    shown = "";
    await chat(["/exit"], true, "openai");
    expect(shown).not.toMatch(/has ended|has expired|could not renew|Type a number/u);
  }, 60_000);

  it("goes on with the sign-in that the person made in another window, and does not call it ended", async () => {
    await signIn("anthropic", "fixture-old", "fixture-refresh");
    meanwhile = () => signIn("anthropic", "fixture-newer", "fixture-refresh-2");
    await chat(["message one", "/exit"]);
    expect(shown).toContain(
      "You signed in to Claude again in the meantime. Your message is sent with that sign-in.",
    );
    expect(shown).not.toMatch(/has ended|Type a number/u);
    expect(sent.length).toBeGreaterThan(1);
    expect(new Set(sent)).toEqual(new Set(["api.anthropic.com 1"]));
    const saved = (await store().load()).credentials.anthropic;
    expect(saved?.secret.reveal()).toBe("fixture-newer");
    expect(saved).not.toHaveProperty("ended");
  }, 60_000);

  it("takes no line for an answer that was begun before the question or sent in its first moment", () => {
    const question = { begun: "", shownAt: 1_000 } as LineAccessQuestion;
    expect(typedAfterQuestion(question, "2", 1_300)).toBe(false);
    expect(typedAfterQuestion(question, "2", 900)).toBe(false);
    expect(typedAfterQuestion(question, "2", 1_700)).toBe(true);
    expect(typedAfterQuestion(question, "2", undefined)).toBe(true); // no terminal is read
    expect(typedAfterQuestion({ ...question, begun: "2" }, "2", 9_000)).toBe(false);
    expect(typedAfterQuestion({ ...question, begun: "and" }, "2", 9_000)).toBe(true);
  });
});
