import { describe, expect, it } from "vitest";
import { createGatewayRunner } from "./runner.js";
import { buildSessionKey } from "./session-key.js";
import type { GatewayBrain, MessageEvent, MessageSource } from "./types.js";

const ev = (chatId: string, text: string, messageId?: string, extra: Partial<MessageSource> = {}): MessageEvent => ({
  source: { platform: "p", chatId, userId: "u", chatType: "dm", ...extra }, text, ...(messageId !== undefined ? { messageId } : {})
});
const okBrain = (seen: string[] = []): GatewayBrain => ({ async runTurn({ text }) { seen.push(text); return `r:${text}`; } });

describe("buildSessionKey isolation", () => {
  it("two different ids never share a session, even when they differ only by a colon or an underscore", () => {
    const base = { platform: "slack", chatType: "group" as const, chatId: "C1" };
    const pairs: Array<[Partial<MessageSource>, Partial<MessageSource>]> = [
      [{ userId: "a:b" }, { userId: "a_b" }],
      [{ userId: "a:b" }, { userId: "a%3Ab" }],
      [{ chatId: "x:u:y", userId: "z" }, { chatId: "x", userId: "y:z" }],
      [{ userId: "u", threadId: "t:1" }, { userId: "u", threadId: "t_1" }]
    ];
    for (const [a, b] of pairs) {
      expect(buildSessionKey({ ...base, userId: "u", ...a }), JSON.stringify([a, b])).not.toBe(buildSessionKey({ ...base, userId: "u", ...b }));
    }
  });
  it("is stable for plain ids and ignores an empty thread id", () => {
    const s: MessageSource = { platform: "telegram", chatId: "1", userId: "2", chatType: "channel" };
    expect(buildSessionKey(s)).toBe("telegram:channel:1:u:2");
    expect(buildSessionKey({ ...s, threadId: "" })).toBe(buildSessionKey(s));
  });
});

describe("runner limits and ordering", () => {
  it("the dedupe ring forgets the oldest id once over its cap, and still refuses recent ones", async () => {
    const turns: string[] = [];
    const runner = createGatewayRunner({ brain: okBrain(turns), authorize: () => true, dedupeCap: 3 });
    for (const id of ["1", "2", "3", "4"]) await runner.handle(ev("c", `m${id}`, id));
    expect((await runner.handle(ev("c", "again4", "4"))).status).toBe("duplicate");
    expect((await runner.handle(ev("c", "again1", "1"))).status).toBe("ok"); // aged out
    expect(turns).toContain("again1");
    expect(turns).not.toContain("again4");
  });

  it("traffic in another chat evicts a key from the shared runner-wide ring", async () => {
    const turns: string[] = [];
    const runner = createGatewayRunner({ brain: okBrain(turns), authorize: () => true, dedupeCap: 2 });
    await runner.handle(ev("A", "first-a", "1"));
    await runner.handle(ev("B", "first-b", "1"));
    expect((await runner.handle(ev("A", "duplicate-a", "1"))).status).toBe("duplicate");
    await runner.handle(ev("B", "second-b", "2"));
    expect((await runner.handle(ev("A", "redelivered-a", "1"))).status).toBe("ok");
    expect(turns).toEqual(["first-a", "first-b", "second-b", "redelivered-a"]);
  });

  it("the same message id in two threads of one chat is two messages", async () => {
    const runner = createGatewayRunner({ brain: okBrain(), authorize: () => true });
    expect((await runner.handle(ev("c", "a", "9", { threadId: "t1" }))).status).toBe("ok");
    expect((await runner.handle(ev("c", "b", "9", { threadId: "t2" }))).status).toBe("ok");
    expect((await runner.handle(ev("c", "c", "9", { threadId: "t1" }))).status).toBe("duplicate");
  });

  it("ids holding ':' never make one chat's message a duplicate of another chat's", async () => {
    const pairs: Array<[MessageEvent, MessageEvent]> = [
      [ev("a", "1", "x", { threadId: "b" }), ev("a:t:b", "2", "x")],
      [ev("a", "3", "b:c"), ev("a:b", "4", "c")]
    ];
    for (const [first, second] of pairs) {
      const turns: string[] = [];
      const runner = createGatewayRunner({ brain: okBrain(turns), authorize: () => true });
      expect((await runner.handle(first)).status).toBe("ok");
      expect((await runner.handle(second)).status, second.text).toBe("ok");
      expect(turns).toHaveLength(2);
    }
  });

  it("a failing turn does not block the next turn of the same session, and its error reply is the generic one", async () => {
    let n = 0;
    const brain: GatewayBrain = { async runTurn({ text }) { n += 1; if (n === 1) throw new Error("secret-db-password"); return `r:${text}`; } };
    const runner = createGatewayRunner({ brain, authorize: () => true });
    const [a, b] = await Promise.all([runner.handle(ev("c", "one")), runner.handle(ev("c", "two"))]);
    expect(a.reply).not.toContain("secret-db-password");
    expect(b.reply).toBe("r:two");
  });

  it("different sessions run concurrently while one session stays strictly ordered", async () => {
    const log: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const brain: GatewayBrain = {
      async runTurn({ text, sessionKey }) { log.push(`start:${text}`); if (text === "slow") await gate; log.push(`end:${text}`); return sessionKey; }
    };
    const runner = createGatewayRunner({ brain, authorize: () => true });
    const slow = runner.handle(ev("A", "slow"));
    const behind = runner.handle(ev("A", "behind"));
    await runner.handle(ev("B", "other"));
    expect(log).toEqual(["start:slow", "start:other", "end:other"]); // B ran while A's first turn was blocked
    release();
    await Promise.all([slow, behind]);
    expect(log.slice(3)).toEqual(["end:slow", "start:behind", "end:behind"]);
  });

  it("a throwing onAdmitted or onEvent hook cannot break the turn; a challenge never runs the brain or onAdmitted", async () => {
    const turns: string[] = [];
    const runner = createGatewayRunner({ brain: okBrain(turns), authorize: () => true, onEvent: () => { throw new Error("telemetry"); } });
    const r = await runner.handle(ev("c", "hi"), { onAdmitted: () => { throw new Error("hook"); } });
    expect(r).toMatchObject({ status: "ok", reply: "r:hi" });
    let admitted = false;
    const gated = createGatewayRunner({ brain: okBrain(turns), gate: () => ({ kind: "challenge", reply: "pair me" }) });
    expect(await gated.handle(ev("c", "x"), { onAdmitted: () => { admitted = true; } })).toMatchObject({ status: "challenge", reply: "pair me" });
    expect(admitted).toBe(false);
    expect(turns).toEqual(["hi"]);
  });

  it("forwards onProgress to the brain and the account the gate resolved", async () => {
    const got: unknown[] = [];
    const brain: GatewayBrain = { async runTurn(i) { i.onProgress?.("par"); got.push(i.accountId, i.dedupeKey); return "done"; } };
    const runner = createGatewayRunner({ brain, gate: () => ({ kind: "allow", accountId: "acct-1" }) });
    const partials: string[] = [];
    await runner.handle(ev("c", "x", "m1"), { onProgress: (p) => partials.push(p) });
    expect(partials).toEqual(["par"]);
    expect(got).toEqual(["acct-1", "m1"]);
  });
});
