/** No part of a reply is sent twice within one process: a lost answer, a retry, a dead letter and its replay. */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTelegramAdapter } from "./adapters/telegram.js";
import { deliverStreaming } from "./delivery.js";
import { createFsGatewayDedupeStore } from "./fs-stores.js";
import { createGatewayRunner } from "./runner.js";
import { noAnswer } from "./send-retry.js";
import type { GatewayLogEvent, MessageEvent, PlatformAdapter, SendResult } from "./types.js";
import { createMemoryWebhookDlq, replayWebhookDeadLetter } from "./webhook-dlq.js";
import { createGatewayWebhookRegistry } from "./webhook-registry.js";

const event = (messageId = "m1"): MessageEvent => ({
  source: { platform: "demo", chatId: "c", userId: "u", chatType: "dm" },
  text: "hi",
  messageId,
});
const LOST: SendResult = {
  success: false,
  error: "socket hang up",
  retryable: true,
  unanswered: true,
};
const BUSY: SendResult = { success: false, error: "429", retryable: true };
const NO: SendResult = { success: false, error: "forbidden", retryable: false };
const retry = { sleep: async () => undefined, random: () => 0 };

/** A platform that takes every message but says what `says` answers for it (by its first word), each time it comes. */
function platform(says: Record<string, readonly SendResult[]> = {}) {
  const sent: string[] = [];
  const adapter: PlatformAdapter = {
    platform: "demo",
    maxMessageLength: 200,
    async send(_chat, text) {
      const word = text.split(" ")[0]!;
      sent.push(word);
      return (
        says[word]?.[sent.filter((one) => one === word).length - 1] ?? {
          success: true,
          messageId: `id-${word}`,
        }
      );
    },
  };
  return { sent, adapter };
}
const long = (word: string): string => `${word} ${"x".repeat(180 - word.length)}`;
const REPLY = ["one", "two", "three"].map(long).join("\n");
let turns = 0;
const brain = { runTurn: async () => ((turns += 1), REPLY) };
const runner = () => createGatewayRunner({ brain, authorize: () => true });
beforeEach(() => {
  turns = 0;
});

describe("a part whose send got no answer", () => {
  it("is not sent again, the later ones follow, and the sender is told once", async () => {
    const { sent, adapter } = platform({ two: [LOST] });
    const result = await deliverStreaming({ adapter, runner: runner(), event: event(), retry });
    expect(sent).toEqual(["one", "two", "three", "⚠️"]);
    expect(result.delivered).toBe(true);
  });

  it("is sent again when the platform answered that it did not take it", async () => {
    const { sent, adapter } = platform({ two: [BUSY, BUSY] });
    expect(
      (await deliverStreaming({ adapter, runner: runner(), event: event(), retry })).delivered,
    ).toBe(true);
    expect(sent).toEqual(["one", "two", "two", "two", "three"]);
  });

  it("ends the reply when the next one gets none either: the platform is away", async () => {
    const { sent, adapter } = platform({ one: [LOST], two: [LOST] });
    const result = await deliverStreaming({ adapter, runner: runner(), event: event(), retry });
    expect(sent).toEqual(["one", "two"]);
    expect(result).toMatchObject({
      delivered: false,
      deliveryError: "socket hang up",
      left: { accepted: [], open: [0, 1] },
    });
  });

  it("is known by what broke: a connection that was never made left nothing behind", () => {
    const failed = (code: string) =>
      new TypeError("fetch failed", { cause: Object.assign(new Error(code), { code }) });
    for (const code of ["ECONNREFUSED", "ENOTFOUND", "UND_ERR_CONNECT_TIMEOUT"])
      expect(noAnswer(failed(code))).toEqual({ retryable: true });
    for (const code of ["ECONNRESET", "UND_ERR_SOCKET", "UND_ERR_HEADERS_TIMEOUT"])
      expect(noAnswer(failed(code))).toEqual({ retryable: true, unanswered: true });
    expect(noAnswer(new DOMException("timed out", "TimeoutError"))).toEqual({
      retryable: true,
      unanswered: true,
    });
    const both = Object.assign(
      new AggregateError([
        Object.assign(new Error(), { code: "ECONNREFUSED" }),
        Object.assign(new Error(), { code: "ECONNRESET" }),
      ]),
      { code: "ECONNREFUSED" },
    );
    expect(noAnswer(both)).toEqual({ retryable: true, unanswered: true });
  });

  it("is what Telegram's adapter reports for a connection that broke behind the request", async () => {
    const adapter = createTelegramAdapter({
      botToken: "1:t",
      fetch: async () => {
        throw new TypeError("fetch failed", {
          cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }),
        });
      },
    });
    expect(await adapter.send("c", "hi")).toMatchObject({ success: false, unanswered: true });
    expect(await adapter.edit!("c", "1", "hi")).toMatchObject({ success: false, unanswered: true });
    const refuses = createTelegramAdapter({
      botToken: "1:t",
      fetch: (async () => ({
        status: 400,
        json: async () => ({ ok: false, description: "no" }),
      })) as unknown as typeof fetch,
    });
    expect(await refuses.send("c", "hi")).not.toHaveProperty("unanswered"); // it answered, however odd the answer
  });
});

describe("an edit of the streamed message that got no answer", () => {
  it("is made again, and never followed by the same text as a new message", async () => {
    const { sent, adapter } = platform();
    let edits = 0;
    const streaming: PlatformAdapter = {
      ...adapter,
      edit: async (_chat, id) => ((edits += 1) < 3 ? LOST : { success: true, messageId: id }),
    };
    const shown = createGatewayRunner({
      authorize: () => true,
      brain: {
        runTurn: async ({ onProgress }) => {
          onProgress?.("draft");
          return REPLY;
        },
      },
    });
    expect(
      (await deliverStreaming({ adapter: streaming, runner: shown, event: event() })).delivered,
    ).toBe(true);
    expect(sent).toEqual(["draft", "two", "three"]);
    expect(edits).toBe(3);
  });
});

describe("a dead letter", () => {
  async function dead(says: Record<string, readonly SendResult[]>) {
    const { sent, adapter } = platform(says);
    const dlq = createMemoryWebhookDlq();
    const own = runner();
    const registry = createGatewayWebhookRegistry({
      runner: own,
      dlq,
      onDeliveryError: () => undefined,
    });
    registry.register({
      platform: "demo",
      secret: "s",
      adapter,
      verify: () => true,
      decode: () => event(),
    });
    await registry.handle({ platform: "demo", rawBody: "{}", header: () => undefined });
    await registry.settled();
    const [entry] = dlq.list();
    return {
      sent,
      dlq,
      replay: () => replayWebhookDeadLetter({ dlq, id: entry!.id, adapter, runner: own }),
    };
  }

  it("is replayed from the part that was refused, with the answer that was begun", async () => {
    const { sent, replay } = await dead({ two: [NO] });
    expect(sent).toEqual(["one", "two"]);
    expect((await replay()).ok).toBe(true);
    expect(sent).toEqual(["one", "two", "two", "three"]);
    expect(turns).toBe(1);
  });

  it("goes on from where a replay that failed too left it", async () => {
    const { sent, replay } = await dead({ two: [NO], three: [NO] });
    expect((await replay()).ok).toBe(false);
    expect((await replay()).ok).toBe(true);
    expect(sent).toEqual(["one", "two", "two", "three", "three"]);
    expect(turns).toBe(1);
  });

  it("runs again when nothing of its reply went out", async () => {
    const { sent, replay } = await dead({ one: [NO] });
    expect((await replay()).ok).toBe(true);
    expect(sent).toEqual(["one", "one", "two", "three"]);
    expect(turns).toBe(2);
  });
});

describe("a store that cannot keep the reply", () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-reply-parts-"));
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it("is reported once, and the answer goes out all the same", async () => {
    const store = createFsGatewayDedupeStore({ OMEGA_HOME: home });
    const events: GatewayLogEvent[] = [];
    const own = createGatewayRunner({
      brain,
      authorize: () => true,
      onEvent: (one) => events.push(one),
      dedupeStore: {
        ...store,
        keepReply: () => {
          throw new Error("disk full");
        },
      },
    });
    const { sent, adapter } = platform();
    const message = event();
    expect(
      (
        await deliverStreaming({
          adapter,
          event: message,
          runner: { handle: (one, opts) => own.handle(one, { ...opts, confirms: true }) },
        })
      ).delivered,
    ).toBe(true);
    own.finish!(message);
    expect(sent).toEqual(["one", "two", "three"]);
    expect(events.filter(({ kind }) => kind === "error")).toHaveLength(1);
  });

  it("reads a damaged file as empty", () => {
    const row = {
      key: "k",
      at: Date.now(),
      reply: { reply: "r", parts: ["r"], accepted: [], open: [] },
    };
    for (const rows of [
      "no list",
      [null],
      [{ ...row, at: "x" }],
      [{ ...row, reply: { ...row.reply, parts: [] } }],
      [{ ...row, reply: { ...row.reply, open: [4] } }],
      [{ ...row, at: Date.now() - 8 * 86_400_000 }],
    ]) {
      writeFileSync(path.join(home, "gateway-replies.json"), JSON.stringify({ rows }));
      expect(createFsGatewayDedupeStore({ OMEGA_HOME: home }).reply!("k")).toBeUndefined();
    }
    writeFileSync(path.join(home, "gateway-replies.json"), JSON.stringify({ rows: [row] }));
    expect(createFsGatewayDedupeStore({ OMEGA_HOME: home }).reply!("k")).toEqual(row.reply);
  });
});
