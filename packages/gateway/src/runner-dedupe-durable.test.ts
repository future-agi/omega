import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFsGatewayDedupeStore } from "./fs-stores.js";
import { createGatewayRunner } from "./runner.js";
import type { GatewayBrain, MessageEvent } from "./types.js";

let home: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-gateway-dedupe-"));
  env = { OMEGA_HOME: home };
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function message(messageId: string): MessageEvent {
  return {
    source: {
      platform: "telegram",
      chatId: "chat-1",
      userId: "user-1",
      chatType: "dm",
      threadId: "thread-1",
    },
    text: "hello",
    messageId,
  };
}

function runner(brain: GatewayBrain) {
  return createGatewayRunner({
    brain,
    authorize: () => true,
    dedupeStore: createFsGatewayDedupeStore(env),
  });
}

describe("durable local gateway dedupe", () => {
  it("returns duplicate after a fresh runner is created without invoking the brain again", async () => {
    let calls = 0;
    const brain: GatewayBrain = {
      async runTurn() {
        calls += 1;
        return "ok";
      },
    };

    expect((await runner(brain).handle(message("m1"))).status).toBe("ok");
    expect((await runner(brain).handle(message("m1"))).status).toBe("duplicate");
    expect(calls).toBe(1);
  });

  it("atomically admits one of two concurrent runners", async () => {
    let calls = 0;
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const brainStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const brain: GatewayBrain = {
      async runTurn() {
        calls += 1;
        started();
        await gate;
        return "ok";
      },
    };

    const first = runner(brain).handle(message("m1"));
    await brainStarted;
    const second = runner(brain).handle(message("m1"));
    expect((await second).status).toBe("duplicate");
    release();
    expect((await first).status).toBe("ok");
    expect(calls).toBe(1);
  });

  it("retains only the newest bounded claims and recovers a malformed file", () => {
    const file = path.join(home, "gateway-dedupe.json");
    writeFileSync(file, "{not json");
    const store = createFsGatewayDedupeStore(env, { cap: 2, now: () => 100 });

    expect(store.claim("first")).toBe(true);
    expect(store.claim("second")).toBe(true);
    expect(store.claim("first")).toBe(false);
    expect(store.claim("third")).toBe(true);
    expect(store.claim("first")).toBe(true);

    const saved = JSON.parse(readFileSync(file, "utf8")) as { rows: Array<{ key: string }> };
    expect(saved.rows).toHaveLength(2);
    expect(saved.rows.map((row) => row.key)).toEqual(["third", "first"]);
    expect(store.claim("second")).toBe(true);
  });

  it("releases a claim when authorization throws so a retry can be admitted", async () => {
    const first = createGatewayRunner({
      brain: {
        async runTurn() {
          return "ok";
        },
      },
      authorize: () => {
        throw new Error("temporarily unavailable");
      },
      dedupeStore: createFsGatewayDedupeStore(env),
    });
    await expect(first.handle(message("m1"))).rejects.toThrow("temporarily unavailable");

    let calls = 0;
    const second = createGatewayRunner({
      brain: {
        async runTurn() {
          calls += 1;
          return "ok";
        },
      },
      authorize: () => true,
      dedupeStore: createFsGatewayDedupeStore(env),
    });
    expect((await second.handle(message("m1"))).status).toBe("ok");
    expect(calls).toBe(1);
  });
});
