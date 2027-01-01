import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createManagedTuiController,
  fileManagedTuiStateStore,
  managedTuiStatePath,
  type ManagedTuiClient,
  type ManagedTuiControllerOptions,
  type ManagedTuiResumeState,
  type ManagedTuiStateStore,
} from "./managed-controller.js";
import type { ManagedStreamFrame } from "./managed-stream.js";
import type { TuiEventHandlers, TuiStatus } from "./types.js";

const HERE = "http://127.0.0.1:8787";
const CONVERSATION = { id: "conversation-1", status: "active" as const, phase: "thinking" };
const SAVED: ManagedTuiResumeState = {
  conversationId: CONVERSATION.id,
  sequence: 7,
  updatedAt: "2026-01-01T00:00:00.000Z",
};
const answer = (status: number): Error =>
  Object.assign(new Error("Bearer secret-token was in the reply"), { status });
const frame = (id: number): ManagedStreamFrame => ({
  id,
  event: { seq: id, type: "status", status: "active", conversationId: CONVERSATION.id },
});

/** A daemon whose stream gives each entry of `streams` in turn: an error to throw, or frames and then an open connection. */
function setUp(
  streams: readonly (Error | readonly ManagedStreamFrame[])[],
  options: Partial<ManagedTuiControllerOptions> & {
    readonly gets?: readonly (Error | undefined)[];
    readonly saved?: ManagedTuiResumeState;
  } = {},
) {
  const { gets = [], saved = SAVED, ...rest } = options;
  let state: ManagedTuiResumeState | undefined = saved,
    opened = 0,
    got = 0,
    creates = 0;
  const after: number[] = [],
    messages: string[] = [],
    statuses: Partial<TuiStatus>[] = [];
  let exits = 0;
  const stateStore: ManagedTuiStateStore = {
    load: () => state,
    save: (next) => {
      state = next;
    },
    clear: () => {
      state = undefined;
    },
  };
  const detail = { conversation: CONVERSATION, messages: [], artifacts: [] };
  const client = {
    runs: {
      async *streamEvents(
        _id: string,
        { after: cursor, signal }: { after: number; signal: AbortSignal },
      ) {
        after.push(cursor);
        const next = streams[opened++];
        if (next instanceof Error) throw next;
        yield* next ?? [];
        await new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
      },
      get: async () => {
        const error = gets[got++];
        if (error !== undefined) throw error;
        return detail;
      },
      create: async () => {
        creates += 1;
        return {
          conversation: CONVERSATION,
          firstMessage: { id: "user-1", role: "user", text: "Go" },
        };
      },
      steer: async () => ({
        message: { id: "user-2", role: "user", text: "More" },
        duplicate: false,
      }),
      taskTree: async () => ({}),
      evidence: async () => ({}),
      controlStatus: async () => ({ runStatus: "active" }),
      resume: async () => ({}),
    },
    workspaceAdmin: { resolveApproval: async () => ({}) },
  } as unknown as ManagedTuiClient;
  const controller = createManagedTuiController({
    client,
    workspaceRoot: "/nowhere",
    baseUrl: HERE,
    stateStore,
    stream: { sleep: async () => undefined },
    ...rest,
  });
  const handlers = {
    onMessage: ({ text }: { text: string }) => messages.push(text),
    onStatus: (status: Partial<TuiStatus>) => statuses.push(status),
    onStreamDelta: () => undefined,
    onStreamEnd: () => undefined,
    onTool: () => undefined,
    onThinking: () => undefined,
    onApproval: () => undefined,
    onModelOptions: () => undefined,
    onExit: () => {
      exits += 1;
    },
  } as unknown as TuiEventHandlers;
  return {
    controller,
    messages,
    statuses,
    after,
    start: async () => {
      await controller.start(handlers);
      await settle();
    },
    resume: async () => {
      const result = await controller.controlManagedTask!("resume");
      await settle();
      return result;
    },
    saved: () => state,
    exits: () => exits,
    creates: () => creates,
    place: () => statuses.at(-1)?.managed?.place,
  };
}
const settle = async (): Promise<void> => {
  for (let index = 0; index < 60; index += 1) await Promise.resolve();
};

afterEach(() => {
  vi.useRealTimers();
});

describe("a managed conversation that cannot be reached", () => {
  it.each([
    [401, "rejected"],
    [403, "refused"],
    [404, "gone"],
  ] as const)(
    "asks only once after HTTP %i, stays open and says why (%s)",
    async (status, place) => {
      const chat = setUp([answer(status)]);
      await chat.start();
      expect(chat.after).toEqual([7]);
      expect(chat.exits()).toBe(0);
      expect(chat.place()).toBe(place);
      expect(chat.statuses.map(({ statusLabel }) => statusLabel)).not.toContain(
        "reconnecting managed task",
      );
      expect(chat.saved()).toMatchObject({
        conversationId: CONVERSATION.id,
        sequence: 7,
        environment: { target: HERE, state: place },
      });
      expect(chat.messages.join("\n")).not.toContain("secret-token");
    },
  );

  it("still connects again after a lost connection, and goes on at the last event", async () => {
    const chat = setUp([new Error("socket hang up"), answer(503), [frame(8)]]);
    await chat.start();
    expect(chat.after).toEqual([7, 7, 7]);
    expect(chat.place()).toBeUndefined();
    expect(chat.saved()).toMatchObject({ sequence: 8, environment: { state: "attached" } });
  });

  it("does not end the chat when nothing answers: /resume goes back at the same event", async () => {
    const lost = new Error("socket hang up");
    const chat = setUp([[frame(8)], lost, lost, lost, lost, [frame(9)]].slice(1) as never, {
      saved: { ...SAVED, sequence: 8 },
    });
    await chat.start();
    expect(chat.exits()).toBe(0);
    expect(chat.place()).toBe("unreachable");
    expect(await chat.resume()).toMatchObject({ ok: true });
    expect(chat.after.at(-1)).toBe(8);
    expect(chat.place()).toBeUndefined();
    expect(chat.saved()).toMatchObject({ sequence: 9, environment: { state: "attached" } });
  });

  it("wakes a machine that is asleep, and goes on at the same event", async () => {
    const wake = vi.fn(async () => undefined),
      lost = new Error("socket hang up");
    const chat = setUp([lost, lost, lost, lost, [frame(8)]], {
      environment: { look: async () => "asleep", wake },
    });
    await chat.start();
    expect(chat.place()).toBe("asleep");
    expect(chat.messages.at(-1)).toContain("/resume wakes it");
    const [first] = await Promise.all([chat.resume(), chat.resume()]);
    expect(first.ok).toBe(true);
    expect(wake).toHaveBeenCalledTimes(1);
    expect(chat.after.at(-1)).toBe(7);
  });

  it("makes a new machine only where the launch can, and else lets the next message begin anew", async () => {
    const recreate = vi.fn(async () => undefined);
    const can = setUp([answer(410), [frame(8)]], { environment: { recreate } });
    await can.start();
    expect((await can.resume()).ok).toBe(true);
    expect(recreate).toHaveBeenCalledWith(CONVERSATION.id);

    const cannot = setUp([answer(404)]);
    await cannot.start();
    expect(cannot.messages.at(-1)).toBe(
      "The managed daemon no longer has this conversation. Your next message starts a new one.",
    );
    expect((await cannot.resume()).ok).toBe(false);
    cannot.controller.submit("Go");
    await settle();
    expect(cannot.creates()).toBe(1);
  });

  it("sends nothing while a conversation waits, so no new one takes its place", async () => {
    const chat = setUp([answer(401)], { credential: { reference: "OMEGA_MANAGED_BEARER" } });
    await chat.start();
    chat.controller.submit("Go");
    await settle();
    expect(chat.creates()).toBe(0);
    expect(chat.messages.at(-1)).toMatch(
      /^Not sent\. The managed daemon does not accept OMEGA_MANAGED_BEARER any more/u,
    );
    expect(chat.saved()?.conversationId).toBe(CONVERSATION.id);
  });

  it("keeps the saved conversation when the start finds the sign-in refused", async () => {
    const chat = setUp([], { gets: [answer(401)] });
    await chat.start();
    expect(chat.place()).toBe("rejected");
    expect(chat.saved()).toMatchObject({ conversationId: CONVERSATION.id, sequence: 7 });
  });

  it("leaves a conversation of another daemon alone", async () => {
    const saved = {
      ...SAVED,
      environment: { target: "https://other.example", state: "attached" as const },
    };
    const chat = setUp([], { saved });
    await chat.start();
    expect(chat.after).toEqual([]);
    expect(chat.messages.join("\n")).toContain("https://other.example");
    expect(chat.saved()).toEqual(saved);
  });
});

describe("the sign-in of a managed conversation", () => {
  it("is renewed once after a 401, and the stream goes on at the same event", async () => {
    const renew = vi.fn(async () => ({}));
    const chat = setUp([answer(401), [frame(8)]], {
      credential: { reference: "OMEGA_MANAGED_BEARER", renew },
    });
    await chat.start();
    expect(renew).toHaveBeenCalledTimes(1);
    expect(chat.after).toEqual([7, 7]);
    expect(chat.place()).toBeUndefined();
  });

  it("is not renewed again and again when the new one is refused too, nor after a 403", async () => {
    const renew = vi.fn(async () => ({}));
    const twice = setUp([answer(401), answer(401)], {
      credential: { reference: "OMEGA_MANAGED_BEARER", renew },
    });
    await twice.start();
    expect([renew.mock.calls.length, twice.after.length, twice.place()]).toEqual([
      1,
      2,
      "rejected",
    ]);
    const other = setUp([answer(403)], {
      credential: { reference: "OMEGA_MANAGED_BEARER", renew },
    });
    await other.start();
    expect([renew.mock.calls.length, other.after.length, other.place()]).toEqual([1, 1, "refused"]);
  });

  it("is renewed a minute before its end, and not after the chat is closed", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-01-01T00:00:00.000Z") });
    const ends = (minutes: number): string =>
      new Date(Date.parse("2026-01-01T00:00:00.000Z") + minutes * 60_000).toISOString();
    const renew = vi.fn(async () => ({ expiresAt: ends(20) }));
    const chat = setUp([[]], {
      credential: { reference: "OMEGA_MANAGED_BEARER", expiresAt: ends(10), renew },
    });
    await chat.start();
    await vi.advanceTimersByTimeAsync(9 * 60_000 - 1);
    expect(renew).toHaveBeenCalledTimes(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(renew).toHaveBeenCalledTimes(1);
    expect(chat.saved()?.environment?.credential).toEqual({
      reference: "OMEGA_MANAGED_BEARER",
      expiresAt: ends(20),
    });
    chat.controller.stop();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(renew).toHaveBeenCalledTimes(1);
  });

  it("does not spin when each new one ends at once", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-01-01T00:00:00.000Z") });
    const renew = vi.fn(async () => ({ expiresAt: new Date(Date.now() + 30_000).toISOString() }));
    const chat = setUp([[]], {
      credential: {
        reference: "OMEGA_MANAGED_BEARER",
        expiresAt: "2026-01-01T00:00:10.000Z",
        renew,
      },
    });
    await chat.start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(renew.mock.calls.length).toBeLessThanOrEqual(5);
    chat.controller.stop();
  });
});

describe("the file with the saved conversation", () => {
  it("reads a file of an earlier version, and takes no credential for a name", () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-managed-way-back-"));
    try {
      const file = managedTuiStatePath(root),
        store = fileManagedTuiStateStore(root);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify(SAVED));
      expect(store.load()).toEqual(SAVED);
      const environment = { target: HERE, state: "asleep" as const };
      writeFileSync(
        file,
        JSON.stringify({
          ...SAVED,
          environment: { ...environment, credential: { reference: "omega_guest_abc123" } },
        }),
      );
      expect(store.load()).toEqual({ ...SAVED, environment });
      writeFileSync(
        file,
        JSON.stringify({ ...SAVED, environment: { target: 5, state: "nowhere" } }),
      );
      expect(store.load()).toEqual(SAVED);
      store.save({
        ...SAVED,
        environment: { ...environment, credential: { reference: "OMEGA_MANAGED_BEARER" } },
      });
      expect(JSON.parse(readFileSync(file, "utf8")).environment.credential).toEqual({
        reference: "OMEGA_MANAGED_BEARER",
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
