/**
 * The plan of the chat is used up: the full screen says until when, waits without a request, and goes on with what was cut
 * off, at most once while nobody is there. Real sign-in store and provider classes; only the vendors and the clock are scripted.
 */
import { readdirSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore } from "@omega/core";
import { RedactedSecret } from "../../connect/redacted-secret.js";
import { OmegaConnectStore } from "../../connect/store.js";
import type { LimitWaitOptions } from "../limit-wait.js";
import { createLiveTuiController } from "./live-controller.js";
import { tuiTurnQueueOf } from "./turn-queue.js";
import type { ChatTuiController, TuiAccessQuestion, TuiEventHandlers, TuiStatus } from "./types.js";

/** The waits that have begun, with the clock in the hand of the test. */
const clocks = vi.hoisted(() => [] as LimitWaitOptions[]);
vi.mock("../limit-wait.js", async (original) => ({
  ...(await original<typeof import("../limit-wait.js")>()),
  startLimitWait: (options: LimitWaitOptions) => {
    clocks.push(options);
    return { until: options.until, stop: () => void clocks.splice(0) };
  },
}));

let home: string;
const open: ChatTuiController[] = [];
beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "omega-limit-wait-"));
  const store = new OmegaConnectStore({ dir: home });
  const secret = (vendor: string) => new RedactedSecret(`fixture-${vendor}-token`, vendor);
  const signIn = { authMode: "oauth", source: "login" } as const;
  await store.setCredential({ ...signIn, vendor: "anthropic", secret: secret("anthropic") });
  const meta = { chatgptAccountId: "acct_fixture" };
  await store.setCredential({ ...signIn, vendor: "openai", secret: secret("openai"), meta });
});
afterEach(async () => {
  clocks.splice(0);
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
  const message = {
    id: "m",
    type: "message",
    role: "assistant",
    model: "c",
    content: [],
    usage: { input_tokens: 5, output_tokens: 0 },
  };
  const block = { type: "tool_use", id: "tool_1", name: "file_list", input: {} };
  const events = [
    { type: "message_start", message },
    { type: "content_block_start", index: 0, content_block: block },
    {
      type: "content_block_delta",
      index: 0,
      delta: { type: "input_json_delta", partial_json: "{}" },
    },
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
  claude: (token: string) => Response | Promise<Response>,
  canAsk = true,
  more: NodeJS.ProcessEnv = {},
  retries = "0",
  backend = "anthropic",
  args: readonly string[] = [],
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
    args: [
      "--backend",
      backend,
      "--no-society-auto",
      ...(retries === "" ? [] : ["--max-retries", retries]),
      ...args,
    ],
    workspaceRoot: home,
  });
  open.push(live);
  const messages: string[] = [];
  const failed: string[] = [];
  const verbose: string[] = [];
  const returned: string[] = [];
  const statuses: TuiStatus[] = [];
  const goesOn: (number | undefined)[] = [];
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
    onLimitWait: (until) => goesOn.push(until),
    onTextReturned: (text) => returned.push(text),
    onExit: () => {},
  };
  await live.start(handlers);
  live.setWorkflowMode?.("direct");
  return {
    live,
    asked,
    messages,
    failed,
    verbose,
    returned,
    statuses,
    goesOn,
    question: () => question,
  };
}

/** The answer of a Claude plan that is used up for the next two hours. */
const usedUp = (): Response => {
  const end = String(Math.floor(Date.now() / 1000) + 7_200);
  const error = {
    type: "rate_limit_error",
    message: "This request would exceed your account's rate limit.",
  };
  const headers = {
    "anthropic-ratelimit-unified-status": "rejected",
    "anthropic-ratelimit-unified-representative-claim": "five_hour",
    "anthropic-ratelimit-unified-reset": end,
  };
  return Response.json({ type: "error", error }, { status: 429, headers });
};
/** Claude answers with the first of `answers`, then with the next; the last one stays. */
const inTurn =
  (...answers: (() => Response)[]) =>
  () =>
    (answers.length > 1 ? answers.shift()! : answers[0]!)();
const wait = { timeout: 30_000 };
const isWaitingNote = (file: string | Buffer) => /waiting-work.*\.json$/u.test(String(file));
const labels = (question: TuiAccessQuestion | undefined) =>
  question?.choices.map(({ label }) => label);

describe("a chat whose plan is used up", () => {
  it("says until when, waits untouched, and sends the message again at the time", async () => {
    const chat = await chatOnClaude(inTurn(usedUp, claudeAnswer));
    chat.live.submit("message one");
    await vi.waitFor(() => expect(chat.question()).toBeDefined(), wait);
    expect(chat.messages.at(-1)).toMatch(
      /^Your Claude plan is used up until .*\d\d:\d\d\. Your message is kept\.$/u,
    );
    expect(labels(chat.question())).toEqual([
      expect.stringMatching(/^Go on by itself (?:at|tomorrow at) \d\d:\d\d$/u),
      expect.stringMatching(/^Go on with OpenAI \(\S+\), paid with your ChatGPT plan$/u),
      "Stop here",
    ]);
    expect(chat.goesOn).toEqual([clocks[0]!.until]);
    expect(chat.asked).toEqual(["api.anthropic.com 1"]);
    clocks[0]!.onTime({});
    await vi.waitFor(
      () => expect(chat.asked).toEqual(["api.anthropic.com 1", "api.anthropic.com 1"]),
      wait,
    );
    expect(chat.question()).toBeUndefined();
    expect(chat.goesOn.at(-1)).toBeUndefined();
    expect(chat.messages.join("\n")).toMatch(/Going on at \d\d:\d\d\./u);
    expect(chat.returned).toEqual([]);
  }, 60_000); // the first one loads the whole chat

  it("goes on alone only once: used up again, it stays where it is and says why", async () => {
    const chat = await chatOnClaude(usedUp);
    chat.live.submit("message one");
    await vi.waitFor(() => expect(clocks).toHaveLength(1), wait);
    clocks.shift()!.onTime({});
    await vi.waitFor(
      () =>
        expect(chat.messages.at(-1)).toMatch(
          /^Used up again at \d\d:\d\d\. I stopped here so that .* Your Claude plan is used up until .* Your message is kept\.$/u,
        ),
      wait,
    );
    expect(clocks).toEqual([]);
    expect(labels(chat.question())?.[0]).toMatch(/^Go on by itself/u);
    expect(chat.asked).toHaveLength(2);
  });

  it("waits again when somebody has pressed a key since", async () => {
    const chat = await chatOnClaude(usedUp);
    chat.live.submit("message one");
    await vi.waitFor(() => expect(clocks).toHaveLength(1), wait);
    clocks.shift()!.onTime({});
    chat.live.personIsHere?.();
    await vi.waitFor(() => expect(chat.asked).toHaveLength(2), wait);
    chat.live.personIsHere?.();
    await vi.waitFor(() => expect(chat.question()).toBeDefined(), wait);
  });

  it("goes on no more by itself once the project has moved on, however often the time comes round", async () => {
    const git = path.join(home, ".git");
    const commit = async (sha: string) => {
      await mkdir(path.join(git, "refs", "heads"), { recursive: true });
      await mkdir(path.join(git, "objects"), { recursive: true });
      await writeFile(path.join(git, "HEAD"), "ref: refs/heads/main\n");
      await writeFile(path.join(git, "refs", "heads", "main"), `${sha.repeat(40)}\n`);
    };
    await commit("a");
    const chat = await chatOnClaude(inTurn(usedUp, claudeAnswer));
    chat.live.submit("message one");
    await vi.waitFor(() => expect(clocks).toHaveLength(1), wait);
    await commit("b");
    clocks[0]!.onTime({});
    await vi.waitFor(
      () => expect(chat.messages.join("\n")).toContain("new commits or another branch"),
      wait,
    );
    await vi.waitFor(() => expect(chat.question()?.choices[0]?.kind).toBe("wait"), wait);
    expect(clocks).toHaveLength(0); // no clock runs any more
    expect(chat.question()?.choices[0]).not.toHaveProperty("byItself");
    expect(chat.asked).toHaveLength(1);
    chat.live.personIsHere?.();
    chat.live.waitForLimit?.(chat.question()!.choices[0] as never);
    expect(clocks).toHaveLength(1); // the person chose it
  }, 60_000);

  it.each([
    ["it was refused", [usedUp, claudeAnswer]],
    ["it had begun", [claudeLists, usedUp, claudeAnswer]],
  ])(
    "waits on when a planned message comes round, and sends it after the work: %s",
    async (_name, answers) => {
      const chat = await chatOnClaude(inTurn(...answers));
      chat.live.onScheduledFire?.((prompt) => chat.live.submit(prompt));
      await chat.live.scheduleTask!({
        prompt: "planned message one",
        trigger: { kind: "event", event: "nightly" },
      });
      chat.live.submit("message one");
      await vi.waitFor(() => expect(clocks).toHaveLength(1), wait);
      chat.live.waitForLimit?.(chat.question()!.choices[0] as never);
      chat.live.fireSchedulerEvent?.("nightly");
      await vi.waitFor(
        () => expect(chat.messages.join("\n")).toContain("It waits until the chat goes on."),
        wait,
      );
      expect(clocks).toHaveLength(1);
      expect(chat.goesOn.at(-1)).toBeDefined();
      expect(chat.messages.join("\n")).not.toContain("until you choose how to go on");
      clocks[0]!.onTime({});
      await vi.waitFor(() => expect(chat.asked).toHaveLength(answers.length), wait);
      const waiting = () => tuiTurnQueueOf(chat.live)?.snapshot().items ?? [];
      await vi.waitFor(() => expect(waiting()).toHaveLength(1), wait);
      // The screen sends it behind the answer, and shows its words then.
      expect(waiting()[0]?.input).toBe("planned message one");
      expect(waiting()[0]).not.toHaveProperty("echoOnDrain");
    },
    60_000,
  );

  it("is over when the chat is deleted, and nothing of it goes out again or comes back", async () => {
    const chat = await chatOnClaude(inTurn(usedUp, claudeAnswer));
    chat.live.onScheduledFire?.((prompt) => chat.live.submit(prompt));
    await chat.live.scheduleTask!({
      prompt: "planned message one",
      trigger: { kind: "event", event: "nightly" },
    });
    chat.live.submit("message one");
    await vi.waitFor(() => expect(clocks).toHaveLength(1), wait);
    chat.live.waitForLimit?.(chat.question()!.choices[0] as never);
    chat.live.fireSchedulerEvent?.("nightly"); // it is held while the chat waits
    await vi.waitFor(() => expect(chat.messages.join("\n")).toContain("It waits until"), wait);
    const notes = () => readdirSync(home, { recursive: true }).filter(isWaitingNote);
    expect(notes()).toHaveLength(1);
    const [clock] = clocks;
    chat.live.dispatchSlash?.("/delete confirm");
    await vi.waitFor(
      () => expect(chat.messages.join("\n")).toContain("This chat is deleted"),
      wait,
    );
    expect(chat.goesOn.at(-1)).toBeUndefined();
    expect(notes()).toEqual([]);
    expect(clocks).toEqual([]);
    clock!.onTime({}); // the clock had struck already
    chat.live.submit("message one of a new subject");
    await vi.waitFor(() => expect(chat.asked).toHaveLength(2), wait);
    expect(chat.messages.join("\n")).not.toContain("Going on at");
    expect(chat.asked[1]).toBe("api.anthropic.com 1"); // the new one alone
    expect(chat.returned).toEqual([]);
  }, 60_000);

  it.each([
    [
      "the time comes",
      (chat: Awaited<ReturnType<typeof chatOnClaude>>) => clocks[0]!.onTime({}) ?? chat,
    ],
    [
      "the person goes on with another model",
      (chat: Awaited<ReturnType<typeof chatOnClaude>>) => chat.live.repeatAfterAccessQuestion?.(),
    ],
  ])(
    "is over when another window has deleted the chat before %s",
    async (_name, goOn) => {
      const chat = await chatOnClaude(inTurn(usedUp, claudeAnswer));
      chat.live.submit("message one");
      await vi.waitFor(() => expect(clocks).toHaveLength(1), wait);
      const other = await chatOnClaude(claudeAnswer, true, {}, "0", "anthropic", [
        "--session",
        chat.live.currentSessionId?.() ?? "",
      ]);
      other.live.dispatchSlash?.("/delete confirm");
      await vi.waitFor(
        () => expect(other.messages.join("\n")).toContain("This chat is deleted"),
        wait,
      );
      goOn(chat);
      await vi.waitFor(
        () => expect(chat.messages.join("\n")).toContain("deleted in another window"),
        wait,
      );
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(chat.asked).toHaveLength(1);
      expect(chat.question()).toBeUndefined();
      expect(chat.messages.join("\n")).not.toContain("Going on at");
      expect(chat.returned).toEqual([]);
    },
    60_000,
  );

  it("takes up nothing in a chat that has no messages any more", async () => {
    const chat = await chatOnClaude(claudeAnswer);
    const sessionId = chat.live.currentSessionId?.() ?? "";
    chat.live.takeUpWork?.({
      sessionId,
      since: Date.now() - 60_000,
      until: Date.now() - 1_000,
      vendor: "anthropic",
      isOnPlan: true,
    });
    await vi.waitFor(
      () =>
        expect(chat.messages.at(-1)).toBe("The chat with your work is empty, so nothing went on."),
      wait,
    );
    expect(chat.asked).toEqual([]);
    expect(clocks).toEqual([]);
  });

  it("gives the message back after Esc, and sends nothing", async () => {
    const chat = await chatOnClaude(usedUp);
    chat.live.submit("message one");
    await vi.waitFor(() => expect(chat.question()).toBeDefined(), wait);
    expect(chat.live.stopLimitWait?.()).toBe(false); // the question has its own Esc
    const [choice] = chat.question()!.choices;
    if (choice?.kind !== "wait") throw new Error("no wait");
    chat.live.waitForLimit?.(choice);
    expect(chat.question()).toBeUndefined();
    expect(chat.goesOn.at(-1)).toBe(choice.until);
    expect(chat.live.stopLimitWait?.()).toBe(true);
    expect(chat.returned).toEqual(["message one"]);
    expect(chat.goesOn.at(-1)).toBeUndefined();
    expect(chat.asked).toHaveLength(1);
  });

  it("ends the waiting when the person writes something else, which goes out", async () => {
    const chat = await chatOnClaude(inTurn(usedUp, claudeAnswer));
    chat.live.submit("message one");
    await vi.waitFor(() => expect(chat.question()).toBeDefined(), wait);
    const [choice] = chat.question()!.choices;
    if (choice?.kind === "wait") chat.live.waitForLimit?.(choice);
    chat.live.submit("message one, or rather this");
    await vi.waitFor(() => expect(chat.asked).toHaveLength(2), wait);
    expect(chat.returned).toEqual(["message one"]);
    expect(clocks).toEqual([]);
  });

  it("asks one question when another company's key is there too, and charges nothing before the choice", async () => {
    const chat = await chatOnClaude(usedUp, true, { GROQ_API_KEY: "gsk_fixture_limit_wait" }, "");
    chat.live.submit("message one");
    await vi.waitFor(() => expect(chat.question()).toBeDefined(), wait);
    const ways = labels(chat.question());
    expect(ways?.[0]).toMatch(/^Go on by itself/u);
    expect(ways).toContainEqual(
      expect.stringMatching(/^Go on with Groq \(\S+\), each request charged to /u),
    );
    expect(chat.messages.join("\n")).not.toMatch(/failover|subscription route/u);
    expect(chat.asked).toEqual(["api.anthropic.com 1"]);
  });

  it("asks at the next start when the window was closed meanwhile, once", async () => {
    const first = await chatOnClaude(usedUp);
    first.live.submit("message one");
    await vi.waitFor(() => expect(first.question()).toBeDefined(), wait);
    const sessionId = first.live.currentSessionId?.() ?? "";
    await (first.live.shutdown?.() ?? Promise.resolve(first.live.stop()));

    const second = await chatOnClaude(claudeAnswer);
    await vi.waitFor(
      () =>
        expect(second.question()?.title).toMatch(/^Your work waits since \d\d:\d\d\. Go on\?$/u),
      wait,
    );
    expect(second.question()?.choices).toEqual([
      {
        kind: "take-up",
        label: expect.stringMatching(/^Go on by itself /u),
        work: {
          sessionId,
          since: expect.any(Number),
          until: expect.any(Number),
          vendor: "anthropic",
          isOnPlan: true,
          noted: expect.any(String),
        },
      },
      { kind: "not-now", label: "Not now" },
    ]);
    expect(second.asked).toEqual([]);
    second.live.dismissAccessQuestion?.();
    await (second.live.shutdown?.() ?? Promise.resolve(second.live.stop()));

    const third = await chatOnClaude(claudeAnswer);
    expect(third.question()?.title).toBeUndefined();
  });

  it.each([
    ["waits on until the time", 0],
    ["goes on at once when the time is over", 3 * 3_600_000],
  ])(
    "takes the work of a closed window up in its own chat, and %s",
    async (_name, later) => {
      const first = await chatOnClaude(usedUp);
      first.live.submit("message one");
      await vi.waitFor(() => expect(first.question()).toBeDefined(), wait);
      const sessionId = first.live.currentSessionId?.() ?? "";
      await (first.live.shutdown?.() ?? Promise.resolve(first.live.stop()));
      clocks.splice(0);

      const second = await chatOnClaude(claudeAnswer);
      const own = second.live.currentSessionId?.();
      const [choice] = second.question()?.choices ?? [];
      if (choice?.kind !== "take-up") throw new Error("nothing to take up");
      expect(second.live.claimWork?.(choice.work)).toBe(true);
      second.live.dispatchSlash?.(`/resume ${sessionId}`);
      second.live.takeUpWork?.({ ...choice.work, until: choice.work.until - later });
      expect(second.live.currentSessionId?.()).toBe(own); // the other chat is not open yet
      expect(second.asked).toEqual([]);
      if (later === 0) {
        await vi.waitFor(() => expect(clocks).toHaveLength(1), wait);
        expect(second.goesOn.at(-1)).toBe(choice.work.until);
        expect(second.asked).toEqual([]);
        clocks[0]!.onTime({});
      }
      await vi.waitFor(() => expect(second.asked).toHaveLength(1), wait);
      expect(second.live.currentSessionId?.()).toBe(sessionId);
    },
    30_000,
  );

  /** A chat whose work waits, and whose window is closed. */
  async function closedWhileItWaits() {
    const first = await chatOnClaude(usedUp);
    first.live.submit("message one");
    await vi.waitFor(() => expect(first.question()).toBeDefined(), wait);
    const sessionId = first.live.currentSessionId?.() ?? "";
    await (first.live.shutdown?.() ?? Promise.resolve(first.live.stop()));
    clocks.splice(0);
    return sessionId;
  }

  it("never goes on by itself with a key that is paid per request: it names who pays", async () => {
    const sessionId = await closedWhileItWaits();
    const plan = await chatOnClaude(answer, true, {}, "0", "openai");
    // Another plan pays here: it is named, and nothing waits for the one that is not used in this window.
    expect(labels(plan.question())).toEqual([
      expect.stringMatching(/^Go on with OpenAI \(\S+\), paid with your ChatGPT plan$/u),
      "Not now",
    ]);
    await (plan.live.shutdown?.() ?? Promise.resolve(plan.live.stop()));
    const secret = new RedactedSecret("sk-made-up-for-this-test", "openai");
    const key = { vendor: "openai", authMode: "apiKey", source: "login", secret } as const;
    await new OmegaConnectStore({ dir: home }).setCredential(key);
    const second = await chatOnClaude(answer, true, {}, "0", "openai");
    await vi.waitFor(() => expect(second.question()).toBeDefined(), wait);
    expect(labels(second.question())).toEqual([
      expect.stringMatching(
        /^Go on with OpenAI \(\S+\), each request charged to your saved OpenAI key$/u,
      ),
      "Not now",
    ]);
    const choice = second.question()!.choices[0]!;
    if (choice.kind !== "take-up") throw new Error("nothing to take up");
    expect(second.live.claimWork?.(choice.work)).toBe(true);
    second.live.dispatchSlash?.(`/resume ${sessionId}`);
    second.live.takeUpWork?.(choice.work, choice.atOnce);
    await vi.waitFor(() => expect(second.asked).toEqual(["api.openai.com 1"]), wait);
    expect(clocks).toEqual([]); // it did not wait for a plan that is not used here
  }, 60_000);

  it("asks no more once somebody was back in the chat", async () => {
    const sessionId = await closedWhileItWaits();
    const back = await chatOnClaude(claudeAnswer, true, {}, "0", "anthropic", [
      "--session",
      sessionId,
    ]);
    expect(back.question()?.title).toBeUndefined();
    back.live.dismissAccessQuestion?.(); // the plan was used up when this window was opened
    back.live.submit("go on");
    await vi.waitFor(() => expect(back.asked).toHaveLength(1), wait);
    await (back.live.shutdown?.() ?? Promise.resolve(back.live.stop()));
    expect((await chatOnClaude(claudeAnswer)).question()?.title).toBeUndefined();
  }, 60_000);

  it("asks no more once the chat was opened by /resume, also when nothing was sent there", async () => {
    const sessionId = await closedWhileItWaits();
    const other = await chatOnClaude(claudeAnswer);
    expect(other.question()?.title).toMatch(/^Your work waits/u);
    expect(readdirSync(home, { recursive: true }).filter(isWaitingNote)).toHaveLength(1);
    other.live.dispatchSlash?.(`/resume ${sessionId}`);
    await vi.waitFor(() => expect(other.live.currentSessionId?.()).toBe(sessionId), wait);
    await vi.waitFor(
      () => expect(readdirSync(home, { recursive: true }).filter(isWaitingNote)).toEqual([]),
      wait,
    );
    expect(other.asked).toEqual([]);
  }, 60_000);

  it("is taken up by one of two windows that ask", async () => {
    await closedWhileItWaits();
    const windows = [await chatOnClaude(claudeAnswer), await chatOnClaude(claudeAnswer)] as const;
    const took = windows.map(({ live, question }) => {
      const [choice] = question()?.choices ?? [];
      if (choice?.kind !== "take-up") throw new Error("nothing to take up");
      return live.claimWork?.(choice.work);
    });
    expect(took).toEqual([true, false]);
    expect(windows[1].messages.at(-1)).toContain("Another window has answered this already");
    expect(windows[1].question()).toBeUndefined();
  }, 60_000);

  it("goes on with work that had begun, and does not send its message again", async () => {
    const chat = await chatOnClaude(inTurn(claudeLists, usedUp, claudeAnswer));
    chat.live.submit("message one");
    await vi.waitFor(() => expect(chat.question()).toBeDefined(), wait);
    expect(chat.messages.at(-1)).toMatch(/ What was done so far is kept\.$/u);
    clocks[0]!.onTime({});
    await vi.waitFor(() => expect(chat.asked).toHaveLength(3), wait);
    expect(chat.asked.at(-1)).toBe("api.anthropic.com 1");
    expect(chat.question()).toBeUndefined();
  });
});

describe("a used-up plan behind a finished step, with --retry-window", () => {
  const isParkedLine = (text: string) => text.includes("the run is parked at its last finished step");

  it("is waited out in one way: the parked run goes on, and no question comes beside it", async () => {
    const chat = await chatOnClaude(
      inTurn(claudeLists, usedUp, usedUp, claudeAnswer),
      true,
      {},
      "1",
      "anthropic",
      ["--retry-window", "20"],
    );
    chat.live.submit("message one");
    await vi.waitFor(() => expect(chat.messages.join("\n")).toContain("claude answer"), wait);
    expect(chat.messages.filter(isParkedLine)).toHaveLength(1);
    expect(chat.question()).toBeUndefined();
    expect([clocks.length, chat.goesOn.filter((until) => until !== undefined)]).toEqual([0, []]);
  }, 60_000);

  it("is asked about once when that time is over, and does not wait on by itself past it", async () => {
    const chat = await chatOnClaude(
      inTurn(claudeLists, usedUp),
      true,
      {},
      "1",
      "anthropic",
      ["--retry-window", "1"],
    );
    chat.live.submit("message one");
    await vi.waitFor(() => expect(chat.question()).toBeDefined(), wait);
    expect(chat.messages.filter(isParkedLine)).toHaveLength(1);
    expect(labels(chat.question())![0]).toMatch(/^Go on by itself/u);
    expect(clocks).toHaveLength(0);
  }, 60_000);
});
