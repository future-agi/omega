/**
 * A rate limit is mostly counted by the minute, so a chat waits longer than one before it gives a turn up: with one
 * request for each try, one line for each wait, and nothing new on the stdout of a script.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createProviderFromModel, hardenIntrinsics, type ModelRequest } from "@omega/core";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { wrapCliModelRetry } from "../backend-provider.js";
import { chatCommand } from "../chat-command.js";
import { societyCallProvider, withSocietyModelRetry } from "../society/society-model-retry.js";
import { sendOnceAfterText, withLineModelRetry } from "./chat-model-retry.js";
import { CHAT_MODEL_SKEPTIC_VERIFIER_IMPLEMENTATION_ID } from "./omega-runtime.js";
import { modelRetryOption } from "./retry-policy.js";

const request: ModelRequest = {
  agent: { id: "chat", name: "Chat", instructions: "Answer.", model: "stand-in" },
  messages: [{ role: "user", content: "hello" }],
  tools: [],
  modalities: ["text"],
};
const KEY = ["stand", "in", "key"].join("-");
const refused = (
  status = 429,
  error: object = { message: "Rate limit reached", type: "requests" },
  headers = {},
) => Response.json({ error }, { status, headers });
const stream = (...frames: object[]) =>
  new Response(
    `${frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("")}data: [DONE]\n\n`,
    {
      headers: { "content-type": "text/event-stream" },
    },
  );
const chunk = (delta: object, finish_reason: string | null = null) => ({
  id: "c",
  object: "chat.completion.chunk",
  choices: [{ index: 0, delta, finish_reason }],
});
const answered = () =>
  stream(
    chunk({ role: "assistant", content: "" }),
    chunk({ content: "All done." }),
    chunk({}, "stop"),
  );
const MINUTE = 60_000;
const total = (waits: readonly number[]): number => waits.reduce((sum, ms) => sum + ms, 0);

const roots: string[] = [];
beforeAll(() => void hardenIntrinsics());
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});

/** A provider whose n-th request gets `reply(n, waited)`, with a clock that only the waits move. */
function world(
  reply: (n: number, waitedMs: number) => Response,
  model = "openrouter:openai/gpt-4o-mini",
  key = "OPENROUTER_API_KEY",
) {
  const waits: number[] = [];
  let sent = 0;
  const fetch = (async () =>
    reply((sent += 1), total(waits))) as unknown as typeof globalThis.fetch;
  return {
    waits,
    sent: () => sent,
    fetch,
    sleep: async (ms: number): Promise<void> => void waits.push(ms),
    provider: createProviderFromModel(model, { env: { [key]: KEY }, retry: false, fetch }),
  };
}
const call = async (provider: {
  stream?: (request: ModelRequest) => AsyncIterable<unknown>;
}): Promise<unknown> => {
  try {
    for await (const _ of provider.stream!(request)) void _;
    return undefined;
  } catch (error) {
    return error;
  }
};

describe("line mode and scripts", () => {
  const line = (at: ReturnType<typeof world>, maxRetries?: number, rateLimits = true) => {
    sendOnceAfterText(at.provider);
    return withLineModelRetry(at.provider, maxRetries, {
      sleep: at.sleep,
      script: true,
      rateLimits,
    });
  };

  it("send one request for each wait, for longer than a minute, and then end the call for every layer above", async () => {
    const at = world(() => refused());
    expect(await call(line(at))).toMatchObject({ status: 429 });
    expect(total(at.waits)).toBeGreaterThan(MINUTE);
    expect(total(at.waits)).toBeLessThanOrEqual(90_001);
    expect(at.sent()).toBe(at.waits.length + 1);
  });

  it("get the answer when the minute is over", async () => {
    const at = world((_n, waited) => (waited > MINUTE ? answered() : refused()));
    expect(await call(line(at))).toBeUndefined();
  });

  it("wait once and not once for each layer, where the provider says in a stream that it is overloaded", async () => {
    const start = {
      type: "message_start",
      message: {
        id: "m",
        type: "message",
        role: "assistant",
        model: "c",
        content: [],
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    };
    const at = world(
      () =>
        stream(start, {
          type: "error",
          error: { type: "overloaded_error", message: "Overloaded" },
        }),
      "anthropic:claude-sonnet-4-5-20250929",
      "ANTHROPIC_API_KEY",
    );
    expect(await call(line(at))).toMatchObject({ status: 529 });
    expect(total(at.waits)).toBeGreaterThan(MINUTE);
    expect(total(at.waits)).toBeLessThanOrEqual(90_001);
    expect(at.sent()).toBe(at.waits.length + 1);
  });

  it("leave the usual three tries to another failure after it", async () => {
    const at = world((n) => (n <= 4 ? refused() : refused(500, { message: "internal" })));
    await call(line(at));
    expect(at.sent()).toBe(4 + 4);
    expect(at.waits.slice(4)).toEqual([500, 1_000, 2_000]);
  });

  it.each([
    ["the number the user gave", 3, false, refused, 4],
    ["none at all", 0, true, refused, 1],
    ["the usual tries, with the retry switched off", undefined, false, refused, 4],
    [
      "one try, where the plan is used up",
      undefined,
      true,
      () =>
        refused(429, { type: "usage_limit_reached", message: "The usage limit has been reached" }),
      1,
    ],
    [
      "one try, for an account without credit",
      undefined,
      true,
      () =>
        refused(429, { code: "insufficient_quota", message: "You exceeded your current quota" }),
      1,
    ],
    [
      "the usual tries, for a limit of each day",
      undefined,
      true,
      () => refused(429, { message: "Rate limit exceeded: free-models-per-day" }),
      4,
    ],
    [
      "one try, where the provider names more than a minute",
      undefined,
      true,
      () => refused(429, undefined, { "retry-after": "61" }),
      1,
    ],
  ] as const)("keep to %s", async (_name, maxRetries, rateLimits, reply, requests) => {
    const at = world(() => reply());
    await call(line(at, maxRetries, rateLimits));
    expect(at.sent()).toBe(requests);
    expect(total(at.waits)).toBeLessThanOrEqual(3_500);
  });
});

describe("the other model calls of the command", () => {
  it.each([
    CHAT_MODEL_SKEPTIC_VERIFIER_IMPLEMENTATION_ID,
    "chat-metacognition-monitor",
    "chat-forage-relevance",
    "chat-compaction",
  ])("%s keeps to the usual tries, because the work does not need it", async (id) => {
    const beside = { ...request, agent: { ...request.agent, id } };
    const at = world(() => refused());
    await withLineModelRetry(at.provider, undefined, { sleep: at.sleep, rateLimits: true })
      .generate(beside)
      .catch(() => undefined);
    expect(at.sent()).toBe(4);
    expect(total(at.waits)).toBeLessThanOrEqual(3_500);
    const work = world(() => refused());
    await withLineModelRetry(work.provider, undefined, { sleep: work.sleep, rateLimits: true })
      .generate(request)
      .catch(() => undefined);
    expect(total(work.waits)).toBeGreaterThan(MINUTE);
  });

  it("wait as long: `--backend` commands and the members of a society, each at a time of its own", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const { provider, sent } = world(() => refused());
      const member = societyCallProvider(provider, {});
      const ends = [
        wrapCliModelRetry(provider, {}),
        ...Array.from({ length: 6 }, () => withSocietyModelRetry(member)!),
      ].map(async (each) => {
        await call(each);
        return Date.now();
      });
      const from = Date.now();
      await vi.advanceTimersByTimeAsync(MINUTE);
      const inTheFirstMinute = sent();
      await vi.advanceTimersByTimeAsync(MINUTE);
      const seconds = (await Promise.all(ends)).map((end) => Math.floor((end - from) / 1_000));
      expect(Math.min(...seconds)).toBeGreaterThanOrEqual(74);
      expect(Math.max(...seconds)).toBeLessThanOrEqual(91);
      expect(new Set(seconds).size).toBeGreaterThan(2);
      expect(sent()).toBeGreaterThan(inTheFirstMinute);
    } finally {
      vi.useRealTimers();
    }
  });

  it("do so for a provider with a retry of its own, unless the user gave a number", () => {
    const waits = (maxRetries?: number): boolean =>
      Symbol.for("omega.model-retry.rate-limit-backoff") in
      Object(modelRetryOption(maxRetries, {}).retry);
    expect(waits()).toBe(true);
    expect(waits(5)).toBe(false);
    expect(modelRetryOption(undefined, { OMEGA_MODEL_RETRY: "off" })).toEqual({});
  });
});

describe("what a chat says while it waits", () => {
  const chat = async (
    refusals: number,
    args: readonly string[],
    { person = false, reply = () => refused() } = {},
  ) => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-rate-limit-"));
    roots.push(root);
    const workspace = path.join(root, "ws");
    const home = path.join(root, "home");
    mkdirSync(workspace);
    mkdirSync(home);
    vi.stubEnv("OMEGA_HOME", home);
    const waits: number[] = [];
    let sent = 0;
    const fetch = (async (target: RequestInfo | URL, init?: RequestInit) => {
      if (
        typeof init?.body !== "string" ||
        !String(target instanceof Request ? target.url : target).includes("/chat/completions")
      )
        return Response.json({ data: [] });
      sent += 1;
      return sent <= refusals ? reply() : answered();
    }) as typeof globalThis.fetch;
    vi.stubGlobal("fetch", fetch);
    let out = "";
    let err = "";
    async function* typed() {
      yield "hello\n";
    }
    const code = await chatCommand(
      [
        ...(person ? [] : ["hello"]),
        "--backend",
        "openrouter",
        "--model",
        "openai/gpt-4o-mini",
        "--no-tui",
        "--no-onboarding",
        "--lean",
        ...args,
      ],
      {
        stdout: { isTTY: person, write: (text: string) => ((out += text), true) },
        stderr: { write: (text: string) => ((err += text), true) },
        ...(person ? { stdin: typed(), stdinIsTty: true } : {}),
        isTty: person,
        workspace,
        fetch,
        sleep: async (ms) => void waits.push(ms),
        env: {
          PATH: process.env.PATH,
          HOME: root,
          OMEGA_HOME: home,
          OPENROUTER_API_KEY: KEY,
          OMEGA_TELEMETRY: "0",
          OMEGA_MODELS_DEV_REFRESH: "0",
          OMEGA_NO_UPDATE_CHECK: "1",
        } as NodeJS.ProcessEnv,
      },
    );
    return { code, out, err, waits, sent: () => sent };
  };
  const PAUSE = /^omega chat: The provider asks for a pause; trying again in \d+ s\.$/gmu;

  it("a script: its stdout holds the lines it always had, for the usual tries, and stderr tells the time", async () => {
    const two = await chat(2, []);
    expect(two.code).toBe(0);
    expect(two.out.match(/↻ transient error \(.*\); retrying \d\/3…/gu)).toHaveLength(2);
    expect(two.out).toContain("All done.");
    expect(two.err.match(PAUSE)).toHaveLength(2);
    const six = await chat(6, []);
    expect(six.code).toBe(0);
    expect(six.out.match(/↻ transient error \(.*\); retrying \d\/3…/gu)).toHaveLength(3);
    expect(six.out).not.toContain("asks for a pause");
    expect(six.err.match(PAUSE)).toHaveLength(6);
  });

  it("--json: one record on stdout as without a refusal, and the lines on stderr", async () => {
    const { code, out, err } = await chat(5, ["--json"]);
    expect(code).toBe(0);
    expect(
      out
        .trim()
        .split("\n")
        .map((row) => JSON.parse(row) as { output?: string; error?: string }),
    ).toEqual([expect.not.objectContaining({ error: expect.anything() })]);
    expect(out).not.toContain("asks for a pause");
    expect(err.match(PAUSE)).toHaveLength(5);
  });

  it("a person: what it waits for, how long, and how to stop it; an overload by its own name", async () => {
    const limited = await chat(1, [], { person: true });
    expect(limited.out).toMatch(/The provider asks for a pause; trying again in 1 s\./u);
    expect(limited.out).not.toContain("transient error");
    const overloaded = await chat(1, [], {
      person: true,
      reply: () => refused(529, { type: "overloaded_error", message: "Overloaded" }),
    });
    expect(overloaded.out).toMatch(/The provider is overloaded; trying again in 1 s\./u);
  });
});
