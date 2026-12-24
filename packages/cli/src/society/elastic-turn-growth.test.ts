/**
 * An elastic turn nobody set limits for: its time grows with its plan, and the members at work at once grow while the
 * provider refuses nothing. A limit or a width somebody set is used as given.
 */
import {
  createRetryingModelProvider,
  ModelProviderHttpError,
  withRefusedRetry,
  type ModelProvider,
} from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runElasticSocietyChatTurn } from "./elastic-turn.js";

type Turn = Parameters<typeof runElasticSocietyChatTurn>[0];

const usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
const after = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(signal.reason);
    });
  });

/** Plans `count` parts. `member` answers for one member, given its parts; the join answers with `joined`. */
function team(
  count: number,
  member: (parts: number, signal: AbortSignal | undefined) => Promise<void>,
  options: { large?: boolean; joined?: string } = {},
) {
  const stats = { plans: 0, members: 0, now: 0, peak: 0, done: 0 };
  const provider: ModelProvider = {
    id: "scripted-growth",
    supports: ["text"],
    async generate(request) {
      if (request.agent.id === "elastic-decomposer") {
        stats.plans += 1;
        const subtasks = Array.from({ length: count }, (_, i) => `check area ${i + 1}`);
        return {
          content: JSON.stringify({
            subtasks,
            ...(options.large === true ? { large: "all" } : {}),
          }),
          usage,
        };
      }
      if (request.agent.id === "elastic-joiner") {
        await after(10_000, request.signal);
        return { content: options.joined ?? "Every area is in order.", usage };
      }
      stats.members += 1;
      stats.now += 1;
      stats.peak = Math.max(stats.peak, stats.now);
      const text = JSON.stringify(request.messages);
      const parts = new Set(text.match(/check area \d+/gu)).size;
      try {
        await member(parts, request.signal);
      } finally {
        stats.now -= 1;
      }
      stats.done += parts;
      return { content: `The ${parts} areas of this part are in order.`, usage };
    },
  };
  return { provider, stats };
}

async function finish(input: Omit<Turn, "text">) {
  vi.useFakeTimers();
  const startedAt = Date.now();
  let result: Awaited<ReturnType<typeof runElasticSocietyChatTurn>> | undefined;
  const turn = runElasticSocietyChatTurn({ text: "check every area", ...input }).then((r) => {
    result = r;
  });
  while (result === undefined && Date.now() - startedAt < 7_200_000)
    await vi.advanceTimersByTimeAsync(500);
  await turn;
  return { result: result!, seconds: Math.round((Date.now() - startedAt) / 1000) };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("the time of a turn nobody set a limit for", () => {
  it("48 short parts are all done, sooner than one after the other in twelve members", async () => {
    const { provider, stats } = team(48, (parts, signal) => after(6_000 + 6_000 * parts, signal));
    const { result, seconds } = await finish({ provider, expectedMembers: 12 });
    expect(result.deliverable).toBe(true);
    expect(stats).toMatchObject({ plans: 1, members: 8, done: 48 });
    expect(seconds).toBeLessThanOrEqual(75);
  });

  it("48 large parts, four members at once and a minute each, are all done", async () => {
    const { provider, stats } = team(48, (_, signal) => after(60_000, signal), { large: true });
    const { result, seconds } = await finish({ provider, maxConcurrent: 4 });
    expect(result.deliverable).toBe(true);
    expect(stats.done).toBe(48);
    expect(seconds).toBeGreaterThan(700);
  });

  it("a member that never answers still ends the turn, with what the others did", async () => {
    let calls = 0;
    const { provider, stats } = team(3, (_, signal) =>
      after((calls += 1) === 1 ? 1e9 : 1_000, signal),
    );
    const { result, seconds } = await finish({ provider });
    expect(result.deliverable).toBe(false);
    expect(result.text).toContain("wall-clock deadline");
    expect(stats.done).toBe(2);
    expect(seconds).toBeLessThanOrEqual(730);
  });

  it("a limit that was set is exact: the caller's, or OMEGA_SOCIETY_MAX_WALL_CLOCK_MS", async () => {
    const large = () => team(48, (_, signal) => after(60_000, signal), { large: true }).provider;
    const own = await finish({ provider: large(), maxConcurrent: 4, deadlineMs: 100_000 });
    expect(own.seconds).toBe(100);
    expect(own.result.deliverable).toBe(false);
    vi.stubEnv("OMEGA_SOCIETY_MAX_WALL_CLOCK_MS", "90000");
    expect((await finish({ provider: large(), maxConcurrent: 4 })).seconds).toBe(90);
  });

  it("a plan whose joined answer is never usable is made again for two minutes, not for as long as the plan has", async () => {
    const joined =
      "We need to answer the user. Let me think about what the user wants. I should check it.";
    const { provider, stats } = team(3, (_, signal) => after(1_000, signal), { joined });
    const { result, seconds } = await finish({ provider });
    expect(result.deliverable).toBe(false);
    expect(seconds).toBeLessThanOrEqual(150);
    expect(stats.plans).toBeLessThanOrEqual(13);
  });
});

describe("the members at work at once when nobody set a width", () => {
  it("grow from 4 while nothing is refused", async () => {
    const { provider, stats } = team(200, (_, signal) => after(10_000, signal), { large: true });
    const { result, seconds } = await finish({ provider });
    expect(result.deliverable).toBe(true);
    expect(stats).toMatchObject({ members: 200, peak: 32 });
    expect(seconds).toBeLessThanOrEqual(110); // 500 s with four at once
  });

  it("stay near what a provider allows that refuses calls past 10 at once, and every part is done", async () => {
    let now = 0;
    let refused = 0;
    const { provider, stats } = team(
      100,
      async (_, signal) => {
        if (now >= 10) {
          refused += 1;
          throw new ModelProviderHttpError("rate limited", 429, 1);
        }
        now += 1;
        try {
          await after(10_000, signal);
        } finally {
          now -= 1;
        }
      },
      { large: true },
    );
    const { result, seconds } = await finish({
      provider: createRetryingModelProvider(provider, withRefusedRetry({ maxRetries: 6 })),
    });
    expect(result.deliverable).toBe(true);
    expect(stats.done).toBe(100);
    expect(refused).toBeLessThan(60);
    expect(seconds).toBeLessThan(250); // four at once: 260 s
  });

  it("are as many as OMEGA_SOCIETY_FAN_OUT_CONCURRENCY or the caller says", async () => {
    const parts = () => team(40, (_, signal) => after(1_000, signal), { large: true });
    const own = parts();
    await finish({ provider: own.provider, maxConcurrent: 6 });
    expect(own.stats.peak).toBe(6);
    vi.stubEnv("OMEGA_SOCIETY_FAN_OUT_CONCURRENCY", "4");
    const set = parts();
    await finish({ provider: set.provider });
    expect(set.stats.peak).toBe(4);
    vi.unstubAllEnvs();
    const budget = parts();
    await finish({
      provider: budget.provider,
      spend: { blockReason: () => undefined, limited: true },
    });
    // A budget holds room for each call before it starts, so it needs no narrower team.
    expect(budget.stats.peak).toBeGreaterThan(4);
  });
});

it("a provider that refuses every member gets a few calls a round, not one for each part", async () => {
  const { provider, stats } = team(
    200,
    async () => {
      throw new ModelProviderHttpError("Incorrect API key provided", 401);
    },
    { large: true },
  );
  const { result } = await finish({ provider });
  expect(result.deliverable).toBe(false);
  expect(stats.plans).toBe(3);
  expect(stats.members).toBeLessThanOrEqual(12);
  expect(result.unfinished).toHaveLength(200);
  expect(result.unfinished?.[199]?.reason).toContain("Incorrect API key provided");
  expect(result.unfinished?.[199]?.reason).toMatch(/^not sent, /u);
});

/** `count` parts; the provider answers `status` and `text` for the first `refused` of them. */
function refusingFirst(count: number, refused: number, status: number, text: string) {
  const { provider, stats } = team(count, (_, signal) => after(1_000, signal), { large: true });
  const refusing: ModelProvider = {
    ...provider,
    async generate(request) {
      const own = /check area (\d+)/u.exec(JSON.stringify(request.messages.at(-1)))?.[1];
      if (request.agent.id === "elastic-member" && Number(own) <= refused) {
        stats.members += 1;
        throw new ModelProviderHttpError(
          `Model provider gateway failed: ${status} ${text}`,
          status,
        );
      }
      return await provider.generate(request);
    },
  };
  return { provider: refusing, stats };
}

it.each([
  ["says so", 12, "your input was flagged"],
  ["does not say why", 12, "Forbidden"],
  ["names a policy", 3, "Request blocked by the usage policy of this gateway"],
  ["names whose policy", 3, "Blocked by a usage policy of your organization: 2 key terms found"],
])(
  "the first parts refused for what they hold do not stop the others: the provider %s",
  async (_name, refused, text) => {
    const { provider, stats } = refusingFirst(40, refused, 403, text);
    const { result } = await finish({ provider });
    expect(stats.done).toBe(40 - refused);
    const unfinished = result.unfinished ?? [];
    expect(unfinished.map(({ part }) => part).sort()).toEqual(
      Array.from({ length: refused }, (_, i) => `check area ${i + 1}`).sort(),
    );
    for (const { reason } of unfinished) expect(reason).toContain(text);
  },
);

it.each([
  "Your API key does not have permission to use this model",
  '{"error":{"type":"permission_error","message":"Forbidden"}}',
  "Project `team` does not have access to model `large-1`",
  "This account has been disabled",
])(
  "a key or an account refused every call with 403 makes a few calls a round: %s",
  async (text) => {
    const { provider, stats } = refusingFirst(200, 200, 403, text);
    const { result } = await finish({ provider });
    expect(result.deliverable).toBe(false);
    expect(stats.done).toBe(0);
    expect(stats.members).toBeLessThanOrEqual(12);
  },
);

it("a provider that answers every call with a bare 403 is sent each part once", async () => {
  const { provider, stats } = refusingFirst(200, 200, 403, "Forbidden");
  const { result } = await finish({ provider });
  expect(result.deliverable).toBe(false);
  expect(stats.members).toBe(200);
  expect(result.unfinished).toHaveLength(200);
  expect(result.unfinished?.[199]?.reason).toContain("Forbidden");
});

it("a part the provider refuses for what it holds does not stop the round", async () => {
  let calls = 0;
  const { provider, stats } = team(
    40,
    async (_, signal) => {
      calls += 1;
      if (calls > 1 && calls <= 12) throw new ModelProviderHttpError("prompt is too long", 400);
      await after(5, signal);
    },
    { large: true },
  );
  const { result } = await finish({ provider });
  expect(result.deliverable).toBe(true);
  expect(stats.done).toBe(40);
});

it("a member of several parts that fails loses only its own, and each of them is named", async () => {
  const { provider, stats } = team(60, async () => undefined);
  const failing: ModelProvider = {
    ...provider,
    async generate(request) {
      const ownParts: readonly string[] =
        JSON.stringify(request.messages).match(/check area \d+/gu) ?? [];
      if (request.agent.id === "elastic-member" && ownParts.includes("check area 3"))
        throw new Error("the connection was cut");
      return await provider.generate(request);
    },
  };
  const { result } = await finish({ provider: failing });
  const unfinished = (result.unfinished ?? []).map(({ part }) => part);
  expect(unfinished).toContain("check area 3");
  expect(unfinished.length).toBeGreaterThan(1); // the member had more than one part
  expect(stats.done).toBe(60 - unfinished.length); // every other part was done, and once
  expect(new Set(unfinished).size).toBe(unfinished.length);
  for (const part of unfinished) expect(result.text).toContain(part);
});

it("a stop ends the turn at once while a member's call never answers", async () => {
  const { provider } = team(48, (_, signal) => after(1e9, signal), { large: true });
  const stop = new AbortController();
  vi.useFakeTimers();
  const startedAt = Date.now();
  const turn = runElasticSocietyChatTurn({
    text: "check every area",
    provider,
    signal: stop.signal,
  });
  await vi.advanceTimersByTimeAsync(20_000);
  stop.abort(new Error("interrupted"));
  const result = await turn; // no timer has to pass
  expect(Date.now() - startedAt).toBe(20_000);
  expect(result.deliverable).toBe(false);
});

it("a part whose call never answers is tried again for two minutes, and the other parts are kept", async () => {
  const { provider, stats } = team(12, () => after(1_000));
  const silent: ModelProvider = {
    ...provider,
    async generate(request) {
      const parts: readonly string[] =
        JSON.stringify(request.messages).match(/check area \d+/gu) ?? [];
      if (request.agent.id !== "elastic-member" || !parts.includes("check area 3"))
        return await provider.generate(request);
      await after(60_000, request.signal);
      throw new Error("no answer within 60 s"); // what the transport says of such a call
    },
  };
  const { result, seconds } = await finish({ provider: silent });
  expect(result.deliverable).toBe(false);
  expect(stats.done).toBeGreaterThanOrEqual(10);
  expect((result.unfinished ?? []).map(({ part }) => part)).toContain("check area 3");
  expect(seconds).toBeLessThanOrEqual(195);
});

it("a part done on its last try is joined, however long that takes", async () => {
  let tries = 0;
  const { provider } = team(12, () => after(1_000));
  const late: ModelProvider = {
    ...provider,
    async generate(request) {
      const parts: readonly string[] =
        JSON.stringify(request.messages).match(/check area \d+/gu) ?? [];
      if (request.agent.id === "elastic-joiner") {
        await after(90_000, request.signal);
        return { content: `Every area is in order: ${new Set(parts).size} read.`, usage };
      }
      if (request.agent.id !== "elastic-member" || !parts.includes("check area 3"))
        return await provider.generate(request);
      tries += 1;
      if (tries === 1) throw new Error("the connection was cut");
      await after(100_000, request.signal);
      return { content: `Areas read: ${parts.join(", ")}.`, usage };
    },
  };
  const { result } = await finish({ provider: late });
  expect(result.deliverable).toBe(true);
  expect(result.text).toContain("12 read");
  expect(result.unfinished ?? []).toEqual([]);
});
