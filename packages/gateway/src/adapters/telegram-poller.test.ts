import { describe, expect, it } from "vitest";
import { createTelegramPoller, pollTelegramOnce, type TelegramUpdate } from "./telegram.js";
import { createGatewayRunner, type GatewayDedupeStore } from "../runner.js";
import type { GatewayBrain } from "../types.js";

const BOT = "123:ABC";
const dm = (text: string, id: number, chatId = 555): TelegramUpdate => ({ update_id: id, message: { message_id: id * 10, from: { id: 7 }, chat: { id: chatId, type: "private" }, text } });
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A scripted Bot API: getUpdates answers from `batches` honouring `offset` like Telegram (drops acknowledged updates, returns at most 100). */
function botApi(initial: TelegramUpdate[]) {
  const pending = [...initial];
  const polls: number[] = [];
  const sent: string[] = [];
  const fetch = (async (url: string, init?: RequestInit) => {
    const u = String(url);
    if (u.includes("getMe")) { return { json: async () => ({ ok: true }) }; }
    if (u.includes("getUpdates")) {
      const offset = Number(new URL(u).searchParams.get("offset"));
      polls.push(offset);
      for (let i = pending.length - 1; i >= 0; i -= 1) { if (pending[i]!.update_id < offset) { pending.splice(i, 1); } }
      await wait(1); // real I/O yields
      return { json: async () => ({ ok: true, result: pending.slice(0, 100) }) };
    }
    if (u.includes("sendMessage")) { sent.push(String((JSON.parse(String(init?.body)) as { text: string }).text)); }
    return { json: async () => ({ ok: true, result: { message_id: 1 } }) };
  }) as unknown as typeof fetch;
  return { fetch, polls, sent, push: (u: TelegramUpdate) => pending.push(u) };
}

describe("telegram long-poll ingress: long runs", () => {
  it("acknowledges every update once: a later poll asks past the highest id and nothing is replied twice", async () => {
    const api = botApi([dm("one", 1), dm("two", 2)]);
    const brain: GatewayBrain = { async runTurn({ text }) { return `re:${text}`; } };
    const poller = createTelegramPoller({ botToken: BOT, runner: createGatewayRunner({ brain, authorize: () => true }), fetch: api.fetch, timeoutSec: 0, sleep: () => wait(1) });
    expect(await poller.start()).toBe(true);
    await wait(60);
    poller.stop();
    expect(api.sent.filter((t) => t === "re:one")).toHaveLength(1);
    expect(api.sent.filter((t) => t === "re:two")).toHaveLength(1);
    expect(Math.max(...api.polls)).toBe(3);
  });

  it("picks up updates that arrive while it is running, in order, across many cycles", async () => {
    const api = botApi([]);
    const brain: GatewayBrain = { async runTurn({ text }) { return `re:${text}`; } };
    const poller = createTelegramPoller({ botToken: BOT, runner: createGatewayRunner({ brain, authorize: () => true }), fetch: api.fetch, timeoutSec: 0 });
    await poller.start();
    for (let i = 1; i <= 8; i += 1) { api.push(dm(`m${i}`, i)); await wait(8); }
    await wait(30);
    poller.stop();
    expect(api.sent.filter((t) => t.startsWith("re:"))).toEqual(Array.from({ length: 8 }, (_, i) => `re:m${i + 1}`));
  });

  it("a message whose turn throws does not make the poller redeliver the messages around it", async () => {
    const api = botApi([dm("good-1", 1), dm("poison", 2), dm("good-2", 3)]);
    const brain: GatewayBrain = { async runTurn({ text }) { if (text === "poison") { throw new Error("brain exploded"); } return `re:${text}`; } };
    const poller = createTelegramPoller({ botToken: BOT, runner: createGatewayRunner({ brain, authorize: () => true }), fetch: api.fetch, timeoutSec: 0, sleep: () => wait(1) });
    await poller.start();
    await wait(80);
    poller.stop();
    expect(api.sent.filter((t) => t === "re:good-1")).toHaveLength(1);
    expect(api.sent.filter((t) => t === "re:good-2")).toHaveLength(1);
    expect(Math.max(...api.polls)).toBe(4);
  });

  it("a dispatch failure inside pollTelegramOnce still returns the offset past every update it saw", async () => {
    const fetch = (async () => ({ json: async () => ({ ok: true, result: [dm("a", 4), dm("b", 5), dm("c", 6)] }) })) as unknown as typeof globalThis.fetch;
    const seen: string[] = [];
    const next = await pollTelegramOnce({ fetch, botToken: BOT, offset: 0, timeoutSec: 0 }, async (e) => { seen.push(e.text); if (e.text === "b") { throw new Error("boom"); } });
    expect(seen).toEqual(["a", "b", "c"]);
    expect(next).toBe(7);
  });

  it("start() twice runs one loop: never two getUpdates in flight at once", async () => {
    let inFlight = 0; let maxInFlight = 0; let polls = 0;
    const fetch = (async (url: string) => {
      const u = String(url);
      if (u.includes("getMe")) { return { json: async () => ({ ok: true }) }; }
      if (u.includes("getUpdates")) { polls += 1; inFlight += 1; maxInFlight = Math.max(maxInFlight, inFlight); await wait(5); inFlight -= 1; return { json: async () => ({ ok: true, result: [] }) }; }
      return { json: async () => ({ ok: true, result: { message_id: 1 } }) };
    }) as unknown as typeof fetch;
    const brain: GatewayBrain = { async runTurn() { return "x"; } };
    const poller = createTelegramPoller({ botToken: BOT, runner: createGatewayRunner({ brain, authorize: () => true }), fetch, timeoutSec: 0 });
    await poller.start();
    await poller.start();
    await wait(60);
    poller.stop();
    await wait(15);
    expect(polls).toBeGreaterThan(3);
    expect(maxInFlight).toBe(1);
  });

  it("a message whose dispatch throws is reported through onDispatchError and the poller carries on", async () => {
    const errors: Array<{ text: string; message: string }> = [];
    const api = botApi([dm("bad", 1), dm("good", 2)]);
    const brain: GatewayBrain = { async runTurn({ text }) { if (text === "bad") { throw new Error("brain exploded"); } return `re:${text}`; } };
    const poller = createTelegramPoller({
      botToken: BOT, runner: { ...createGatewayRunner({ brain, authorize: () => true }), handle: async () => { throw new Error("dispatch down"); } } as never,
      fetch: api.fetch, timeoutSec: 0, sleep: () => wait(1),
      onDispatchError: (event, error) => { errors.push({ text: event.text, message: error instanceof Error ? error.message : String(error) }); }
    });
    await poller.start();
    await wait(40);
    poller.stop();
    expect(errors.map((e) => e.text).sort()).toEqual(["bad", "good"]);
    expect(errors.every((e) => e.message === "dispatch down")).toBe(true);
    expect(api.polls.at(-1)).toBeGreaterThan(2);
  });

  it("stop() ends the loop: no further getUpdates after the in-flight cycle", async () => {
    const api = botApi([]);
    const brain: GatewayBrain = { async runTurn() { return "x"; } };
    const poller = createTelegramPoller({ botToken: BOT, runner: createGatewayRunner({ brain, authorize: () => true }), fetch: api.fetch, timeoutSec: 0 });
    await poller.start();
    await wait(20);
    poller.stop();
    await wait(10);
    const settled = api.polls.length;
    await wait(40);
    expect(api.polls.length).toBe(settled);
  });

  it("survives a fetch that rejects (network down) and recovers when it returns", async () => {
    let down = true;
    const sent: string[] = [];
    const sleeps: number[] = [];
    const fetch = (async (url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("getMe")) { return { json: async () => ({ ok: true }) }; }
      if (u.includes("getUpdates")) {
        if (down) { down = false; throw new Error("ECONNRESET"); }
        await wait(1);
        return { json: async () => ({ ok: true, result: sent.length === 0 ? [dm("back", 1)] : [] }) };
      }
      if (u.includes("sendMessage")) { sent.push(String((JSON.parse(String(init?.body)) as { text: string }).text)); }
      return { json: async () => ({ ok: true, result: { message_id: 1 } }) };
    }) as unknown as typeof globalThis.fetch;
    const brain: GatewayBrain = { async runTurn({ text }) { return `re:${text}`; } };
    const poller = createTelegramPoller({ botToken: BOT, runner: createGatewayRunner({ brain, authorize: () => true }), fetch, timeoutSec: 0, sleep: async (ms) => { sleeps.push(ms); await wait(1); } });
    await poller.start();
    await wait(40);
    poller.stop();
    expect(sleeps).toHaveLength(1);
    expect(sent).toContain("re:back");
  });

  it("reports poll errors with a retry and a recovered connection", async () => {
    let down = true;
    const statuses: string[] = [];
    const fetch = (async (url: string) => {
      if (String(url).includes("getMe")) { return { json: async () => ({ ok: true }) }; }
      if (down) { down = false; throw new Error("ECONNRESET"); }
      await wait(1);
      return { json: async () => ({ ok: true, result: [] }) };
    }) as unknown as typeof globalThis.fetch;
    const poller = createTelegramPoller({
      botToken: BOT, runner: createGatewayRunner({ brain: { async runTurn() { return "x"; } }, authorize: () => true }), fetch,
      timeoutSec: 0, errorBackoffMs: 1, sleep: async () => { await wait(1); }, onStatus: (status) => { statuses.push(status.state); }
    });
    expect(await poller.start()).toBe(true);
    await wait(20);
    poller.stop();
    expect(statuses).toEqual(expect.arrayContaining(["connected", "reconnecting"]));
    expect(statuses.at(-1)).toBe("connected");
  });

  it("retries startup network failures and keeps the cause visible", async () => {
    let attempts = 0;
    const statuses: Array<{ state: string; error?: string }> = [];
    const fetch = (async (url: string) => {
      if (String(url).includes("getMe")) {
        attempts += 1;
        if (attempts === 1) { throw new Error("ENOTFOUND"); }
      }
      return { json: async () => ({ ok: true, result: [] }) };
    }) as unknown as typeof globalThis.fetch;
    const poller = createTelegramPoller({
      botToken: BOT, runner: createGatewayRunner({ brain: { async runTurn() { return "x"; } }, authorize: () => true }), fetch,
      startupRetries: 1, errorBackoffMs: 1, sleep: async () => undefined, onStatus: (status) => { statuses.push(status); }
    });
    expect(await poller.start()).toBe(true);
    poller.stop();
    expect(attempts).toBe(2);
    expect(statuses).toEqual(expect.arrayContaining([{ state: "reconnecting", phase: "startup", error: "ENOTFOUND", retryInMs: 1, retryAt: expect.any(Number), failures: 1 }]));
  });

  it("start() is false (not a throw) when the network is down at startup", async () => {
    const fetch = (async () => { throw new Error("ENOTFOUND"); }) as unknown as typeof globalThis.fetch;
    const poller = createTelegramPoller({ botToken: BOT, runner: createGatewayRunner({ brain: { async runTurn() { return "x"; } }, authorize: () => true }), fetch, startupRetries: 0 });
    await expect(poller.start()).resolves.toBe(false);
  });
});

describe("telegram long-poll ingress: concurrent dispatch", () => {
  it("concurrentDispatch: a turn that hangs does not hold a later message, and its update stays unconfirmed until it settles", async () => {
    const api = botApi([dm("hang", 1, 555), dm("quick", 2, 556)]);
    let release: (reply: string) => void = () => undefined;
    const brain: GatewayBrain = { runTurn({ text }) { return text === "hang" ? new Promise<string>((r) => { release = r; }) : Promise.resolve(`re:${text}`); } };
    const poller = createTelegramPoller({ botToken: BOT, runner: createGatewayRunner({ brain, authorize: () => true }), fetch: api.fetch, timeoutSec: 0, sleep: () => wait(1), concurrentDispatch: true });
    expect(await poller.start()).toBe(true);
    try {
      await wait(60);
      // The later message was answered while the first turn still runs, exactly once although Telegram returned it on every poll.
      expect(api.sent.filter((t) => t === "re:quick")).toHaveLength(1);
      // No poll confirmed the update whose turn is still running.
      expect(Math.max(...api.polls)).toBe(1);
      release("re:hang");
      await wait(60);
      expect(api.sent.filter((t) => t === "re:hang")).toHaveLength(1);
      expect(api.sent.filter((t) => t === "re:quick")).toHaveLength(1);
      expect(Math.max(...api.polls)).toBe(3);
    } finally {
      poller.stop();
      release("re:hang");
    }
  });

  it("concurrentDispatch: a poller started after a crash gets the update whose turn never settled again", async () => {
    const api = botApi([dm("hang", 1, 555), dm("quick", 2, 556)]);
    const hung: GatewayBrain = { runTurn({ text }) { return text === "hang" ? new Promise<string>(() => undefined) : Promise.resolve(`re:${text}`); } };
    const first = createTelegramPoller({ botToken: BOT, runner: createGatewayRunner({ brain: hung, authorize: () => true }), fetch: api.fetch, timeoutSec: 0, sleep: () => wait(1), concurrentDispatch: true });
    await first.start();
    await wait(40);
    first.stop();
    await wait(20);
    const seen: string[] = [];
    const brain: GatewayBrain = { async runTurn({ text }) { seen.push(text); return `again:${text}`; } };
    const second = createTelegramPoller({ botToken: BOT, runner: createGatewayRunner({ brain, authorize: () => true }), fetch: api.fetch, timeoutSec: 0, sleep: () => wait(1), concurrentDispatch: true });
    await second.start();
    await wait(40);
    second.stop();
    expect(seen).toContain("hang");
    expect(api.sent.filter((t) => t === "again:hang")).toHaveLength(1);
  });

  it("concurrentDispatch: a delivery that throws is reported once and its update is confirmed", async () => {
    const api = botApi([dm("bad", 1)]);
    const errors: string[] = [];
    const brain: GatewayBrain = { async runTurn() { return "x"; } };
    const poller = createTelegramPoller({
      botToken: BOT, runner: { ...createGatewayRunner({ brain, authorize: () => true }), handle: async () => { throw new Error("dispatch down"); } } as never,
      fetch: api.fetch, timeoutSec: 0, sleep: () => wait(1), concurrentDispatch: true,
      onDispatchError: (event) => { errors.push(event.text); }
    });
    await poller.start();
    await wait(40);
    poller.stop();
    expect(errors).toEqual(["bad"]);
    expect(Math.max(...api.polls)).toBe(2);
  });

  it("concurrentDispatch: stop with a grace confirms the answered update and leaves the one whose turn never settles", async () => {
    const api = botApi([dm("quick", 1, 555), dm("hang", 2, 556)]);
    const brain: GatewayBrain = { runTurn({ text }) { return text === "hang" ? new Promise<string>(() => undefined) : Promise.resolve(`re:${text}`); } };
    const poller = createTelegramPoller({ botToken: BOT, runner: createGatewayRunner({ brain, authorize: () => true }), fetch: api.fetch, timeoutSec: 0, sleep: () => wait(1), concurrentDispatch: true });
    await poller.start();
    await expect.poll(() => api.sent).toContain("re:quick");
    expect(await poller.stop(20)).toBe(1);
    expect(api.polls.at(-1)).toBe(2);
    expect(Math.max(...api.polls)).toBe(2);
  });

  it("concurrentDispatch: abandon releases the message being answered before it returns, and no other", async () => {
    const api = botApi([dm("done", 1), dm("hang", 2)]);
    const brain: GatewayBrain = { runTurn: ({ text }) => (text === "hang" ? new Promise<string>(() => undefined) : Promise.resolve(`re:${text}`)) };
    const inner = createGatewayRunner({ brain, authorize: () => true });
    const released: string[] = [];
    const runner = { ...inner, release: (event: { text: string }) => { released.push(event.text); } };
    const poller = createTelegramPoller({ botToken: BOT, runner, fetch: api.fetch, timeoutSec: 0, sleep: () => wait(1), concurrentDispatch: true });
    await poller.start();
    await wait(40);
    poller.abandon?.();
    expect(released).toEqual(["hang"]);
  });

  it("concurrentDispatch: a message another process is answering stays unconfirmed, and runs here when that process ends", async () => {
    const api = botApi([dm("theirs", 1), dm("ours", 2)]);
    let state: "running" | "started" = "running";
    const record: string[] = [];
    const dedupeStore: GatewayDedupeStore = {
      claim: () => { throw new Error("not used"); },
      begin: (key) => { record.push(`begin ${key}`); return key.endsWith(":10") ? state : "started"; },
      finish: (key) => { record.push(`finish ${key}`); }, release: (key) => { record.push(`release ${key}`); }
    };
    const brain: GatewayBrain = { async runTurn({ text }) { return `re:${text}`; } };
    const poller = createTelegramPoller({ botToken: BOT, runner: createGatewayRunner({ brain, authorize: () => true, dedupeStore }), fetch: api.fetch, timeoutSec: 0, sleep: () => wait(1), concurrentDispatch: true });
    await poller.start();
    await expect.poll(() => api.sent).toEqual(["re:ours"]);
    await wait(50);
    expect(Math.max(...api.polls)).toBe(1);
    expect(record).toEqual(["begin telegram:555:10", "begin telegram:555:20", "finish telegram:555:20"]);
    state = "started";
    await expect.poll(() => Math.max(...api.polls), { timeout: 5_000 }).toBe(3);
    expect(api.sent).toEqual(["re:ours", "re:theirs"]);
    expect(record.at(-1)).toBe("finish telegram:555:10");
    await poller.stop();
  });

  it("concurrentDispatch: a message that Telegram stops returning, since the other process answered it, holds nothing up", async () => {
    const api = botApi([dm("theirs", 1)]);
    const dedupeStore: GatewayDedupeStore = { claim: () => false, begin: (key) => (key.endsWith(":10") ? "running" : "started") };
    const brain: GatewayBrain = { async runTurn({ text }) { return `re:${text}`; } };
    const poller = createTelegramPoller({ botToken: BOT, runner: createGatewayRunner({ brain, authorize: () => true, dedupeStore }), fetch: api.fetch, timeoutSec: 0, sleep: () => wait(1), concurrentDispatch: true });
    await poller.start();
    await expect.poll(() => api.polls.length).toBeGreaterThan(3);
    await api.fetch(`https://api.telegram.org/bot${BOT}/getUpdates?offset=2`); // the other process confirms it
    api.push(dm("ours", 2));
    await expect.poll(() => api.polls.at(-1)).toBe(3);
    expect(api.sent).toEqual(["re:ours"]);
    await poller.stop();
  });

  it("concurrentDispatch: a message that the other process answered holds nothing up with more than 100 waiting", async () => {
    const api = botApi([dm("theirs", 1), ...Array.from({ length: 159 }, (_, i) => dm(`m${i + 2}`, i + 2))]);
    const dedupeStore: GatewayDedupeStore = { claim: () => false, begin: (key) => (key.endsWith(":10") ? "running" : "started") };
    const brain: GatewayBrain = { async runTurn({ text }) { return `re:${text}`; } };
    const poller = createTelegramPoller({ botToken: BOT, runner: createGatewayRunner({ brain, authorize: () => true, dedupeStore }), fetch: api.fetch, timeoutSec: 0, sleep: () => wait(1), concurrentDispatch: true });
    await poller.start();
    await expect.poll(() => api.sent.length).toBe(99);
    expect(Math.max(...api.polls)).toBe(1);
    await api.fetch(`https://api.telegram.org/bot${BOT}/getUpdates?offset=2`); // the other process confirms it
    await expect.poll(() => api.polls.at(-1)).toBe(161);
    expect(api.sent).toEqual(Array.from({ length: 159 }, (_, i) => `re:m${i + 2}`));
    await poller.stop();
  });

  /** Runs the poller with a scripted answer to each sendMessage, and collects what it records and reports. */
  const sending = async (updates: TelegramUpdate[], answer: (text: string, signal: AbortSignal) => unknown) => {
    const api = botApi(updates);
    const [record, events, lost]: [string[], string[], string[]] = [[], [], []];
    const dedupeStore: GatewayDedupeStore = {
      claim: () => true, begin: () => "started",
      finish: (key, gaveUp) => { record.push(`${gaveUp === true ? "give up" : "finish"} ${key}`); }, release: (key) => { record.push(`release ${key}`); }
    };
    const fetch = (async (url: string, init?: RequestInit) => {
      if (!String(url).includes("sendMessage")) { return api.fetch(url, init); }
      const refusal = await answer((JSON.parse(String(init?.body)) as { text: string }).text, init!.signal!);
      return refusal === undefined ? api.fetch(url, init) : { status: 200, headers: new Headers(), json: async () => refusal };
    }) as unknown as typeof globalThis.fetch;
    const brain: GatewayBrain = { async runTurn({ text }) { return `re:${text}`; } };
    const runner = createGatewayRunner({ brain, authorize: () => true, dedupeStore, onEvent: (e) => { if (e.kind !== "received") { events.push(e.kind === "error" ? e.error : e.kind); } } });
    const poller = createTelegramPoller({
      botToken: BOT, runner, fetch, timeoutSec: 0, sleep: () => wait(1), concurrentDispatch: true,
      onDispatchError: (event, error) => { lost.push(`${event.text}: ${(error as Error).message}`); }
    });
    await poller.start();
    return { api, record, events, lost, poller };
  };
  const closed = (): never => { throw new TypeError("fetch failed", { cause: new Error("other side closed") }); };
  const notReached = (): never => { throw new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) }); };

  it("concurrentDispatch: a reply whose connection was never made is sent again, and is recorded and reported once it is accepted", async () => {
    let tries = 0;
    const { api, record, events, lost, poller } = await sending([dm("one", 1)], () => {
      expect([record, events]).toEqual([[], []]);
      return (tries += 1) === 1 ? notReached() : undefined;
    });
    await expect.poll(() => api.sent, { timeout: 5_000 }).toEqual(["re:one"]);
    await expect.poll(() => Math.max(...api.polls)).toBe(2);
    expect([tries, record, events, lost]).toEqual([2, ["finish telegram:555:10"], ["replied"], []]);
    await poller.stop();
  });

  it("concurrentDispatch: a reply whose connection was closed may have arrived, so it is not sent again and one line says so", async () => {
    let tries = 0;
    const { api, record, events, lost, poller } = await sending([dm("one", 1)], () => (tries += 1) === 1 ? closed() : undefined);
    await expect.poll(() => record, { timeout: 5_000 }).toEqual(["finish telegram:555:10"]);
    expect(api.sent).toEqual([expect.stringContaining("My answer may not have arrived")]);
    expect([tries, events, lost]).toEqual([2, ["replied"], []]);
    await poller.stop();
  });

  it("concurrentDispatch: a reply that cannot be delivered is given up, with a line and without `replied`", async () => {
    const tries: string[] = [];
    const { api, record, events, lost, poller } = await sending([dm("refused", 1), dm("lost", 2)], (text) => {
      tries.push(text);
      return text === "re:lost" ? notReached() : { ok: false, error_code: 403, description: "Forbidden: bot was blocked by the user" };
    });
    await expect.poll(() => record, { timeout: 8_000 }).toEqual(["give up telegram:555:10", "give up telegram:555:20"]);
    expect(tries).toEqual(["re:refused", "re:lost", "re:lost", "re:lost"]); // a refusal is final
    const why = ["Forbidden: bot was blocked by the user", "fetch failed: connect ECONNREFUSED"];
    expect(events).toEqual([1, 2].map((id) => `gave up on message telegram:555:${id}0: its reply could not be delivered: ${why[id - 1]}`));
    expect(lost).toEqual([`refused: the reply could not be delivered: ${why[0]}`, `lost: the reply could not be delivered: ${why[1]}`]);
    await expect.poll(() => Math.max(...api.polls)).toBe(3); // it holds nothing up
    await poller.stop();
  });

  it("concurrentDispatch: a stop cuts off a reply that is being sent, or waits to be sent again, and releases its message", async () => {
    const tries: string[] = [];
    const { record, events, lost, poller } = await sending([dm("hangs", 1), dm("waits", 2)], (text, signal) => {
      tries.push(text);
      if (text === "re:waits") { return { ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 30 } }; }
      return new Promise((_, reject) => { signal.addEventListener("abort", () => { reject(new Error("closed")); }); });
    });
    await expect.poll(() => tries).toHaveLength(2);
    await wait(20);
    expect(await poller.stop(0)).toBe(2);
    await wait(20);
    expect(record).toEqual(["release telegram:555:10", "release telegram:555:20"]);
    expect([tries.length, events, lost]).toEqual([2, [], []]);
  });

  it("without concurrentDispatch, a reply that Telegram refused is reported", async () => {
    const api = botApi([dm("one", 1)]);
    const fetch = (async (url: string, init?: RequestInit) => (String(url).includes("sendMessage")
      ? { status: 403, headers: new Headers(), json: async () => ({ ok: false, error_code: 403, description: "Forbidden" }) } : api.fetch(url, init))) as unknown as typeof globalThis.fetch;
    const lost: string[] = [];
    const brain: GatewayBrain = { async runTurn({ text }) { return `re:${text}`; } };
    const poller = createTelegramPoller({ botToken: BOT, runner: createGatewayRunner({ brain, authorize: () => true }), fetch, timeoutSec: 0, sleep: () => wait(1), onDispatchError: (_event, error) => { lost.push((error as Error).message); } });
    await poller.start();
    await expect.poll(() => Math.max(...api.polls)).toBe(2);
    expect(lost).toEqual(["the reply could not be delivered: Forbidden"]);
    await poller.stop();
  });

  it("concurrentDispatch: stop closes the poll Telegram holds open and starts nothing a late answer brings", async () => {
    let signal: AbortSignal | undefined;
    let answer: (updates: TelegramUpdate[]) => void = () => undefined;
    const seen: string[] = [];
    const fetch = (async (url: string, init?: RequestInit) => {
      if (!String(url).includes("getUpdates")) { return { json: async () => ({ ok: true }) }; }
      signal = init?.signal ?? undefined;
      return { json: async () => ({ ok: true, result: await new Promise<TelegramUpdate[]>((r) => { answer = r; }) }) };
    }) as unknown as typeof globalThis.fetch;
    const brain: GatewayBrain = { async runTurn({ text }) { seen.push(text); return text; } };
    const poller = createTelegramPoller({ botToken: BOT, runner: createGatewayRunner({ brain, authorize: () => true }), fetch, concurrentDispatch: true });
    await poller.start();
    await expect.poll(() => signal).toBeDefined();
    expect(await poller.stop()).toBe(0);
    expect(signal!.aborted).toBe(true);
    answer([dm("late", 1)]);
    await wait(10);
    expect(seen).toEqual([]);
  });

  it("without concurrentDispatch, stop with a grace leaves the reply being sent alone", async () => {
    const api = botApi([dm("one", 1)]);
    const sends: Array<{ signal?: AbortSignal | null; done: () => void }> = [];
    const fetch = (async (url: string, init?: RequestInit) => {
      if (String(url).includes("sendMessage")) { await new Promise<void>((done) => { sends.push({ signal: init?.signal, done }); }); }
      return api.fetch(url, init);
    }) as unknown as typeof globalThis.fetch;
    const brain: GatewayBrain = { async runTurn({ text }) { return `re:${text}`; } };
    const poller = createTelegramPoller({ botToken: BOT, runner: createGatewayRunner({ brain, authorize: () => true }), fetch, timeoutSec: 0, sleep: () => wait(1) });
    await poller.start();
    await expect.poll(() => sends.length).toBe(1);
    expect(await poller.stop(20)).toBe(0);
    expect(sends[0]!.signal?.aborted ?? false).toBe(false);
    sends[0]!.done();
    await expect.poll(() => api.sent).toEqual(["re:one"]);
  });
});
