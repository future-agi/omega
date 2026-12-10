import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  InMemoryMemoryStore,
  createBitemporalEnvelope,
  readBitemporalEnvelope,
  withBitemporalEnvelope,
  type JsonObject
} from "@omega/core";
import { ASSISTANT_REMEMBER_ORIGIN, createChatMemoryTools, type ChatMemoryToolsDeps } from "./memory-tools.js";

// Structural extensions let the unchanged BASE collect these tests before the options exist.
type EventTimeDeps = ChatMemoryToolsDeps & {
  readonly autoEventTime?: boolean;
  readonly rememberMetadata?: JsonObject;
};
const NOW = "2026-03-03T12:34:56.000Z";
const FACT = "Yesterday I moved to Cedar Hall.";

function remember(memory: ChatMemoryToolsDeps["memory"], extra: Partial<EventTimeDeps> = {}) {
  const deps: EventTimeDeps = {
    memory, workspaceId: "event-time-workspace", agentId: "event-time-agent", sessionId: "event-time-session", ...extra
  };
  return createChatMemoryTools(deps).find((tool) => tool.name === "remember")!;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("remember event-time envelopes", () => {
  it("B2-C1: a dated fact gets an envelope by default", async () => {
    const memory = new InMemoryMemoryStore();
    const put = vi.spyOn(memory, "put");
    expect(await remember(memory).execute({ fact: FACT }, {} as never)).toMatchObject({ ok: true });
    const [stored] = await memory.list("workspace");
    const expected = createBitemporalEnvelope({
      validFrom: "2026-03-02T00:00:00.000Z", recordedAt: NOW, coverage: "asserted"
    });
    expect(readBitemporalEnvelope(put.mock.calls[0]![0].metadata)).toEqual(expected);
    expect(readBitemporalEnvelope(stored!.metadata)).toEqual(expected);
    expect(readBitemporalEnvelope(JSON.parse(JSON.stringify(stored!.metadata)) as JsonObject)).toEqual(expected);
    expect(stored!.content).toBe(FACT);
    expect(stored!.metadata).toMatchObject({ origin: ASSISTANT_REMEMBER_ORIGIN, sessionId: "event-time-session" });
  });

  it("B2-C2: switch off gives no envelope", async () => {
    const memory = new InMemoryMemoryStore();
    const put = vi.spyOn(memory, "put");
    await remember(memory, { autoEventTime: false }).execute({ fact: FACT }, {} as never);
    // Complete pre-B2 payload, including metadata key order, not just absence of an envelope.
    const expected = {
      scope: "workspace", agentId: "event-time-agent", workspaceId: "event-time-workspace", content: FACT,
      tags: ["user-fact", "conversation"], importance: 0.9,
      metadata: { origin: ASSISTANT_REMEMBER_ORIGIN, sessionId: "event-time-session" }
    };
    expect(put).toHaveBeenCalledTimes(1);
    expect(put.mock.calls[0]![0]).toEqual(expected);
    expect(JSON.stringify(put.mock.calls[0]![0])).toBe(JSON.stringify(expected));
    const [stored] = await memory.list("workspace");
    expect(stored!.metadata).toEqual({ origin: ASSISTANT_REMEMBER_ORIGIN, sessionId: "event-time-session" });
    expect(readBitemporalEnvelope(stored!.metadata)).toBeUndefined();
  });

  it("B2-C3: a caller envelope is kept", async () => {
    const memory = new InMemoryMemoryStore();
    const envelope = createBitemporalEnvelope({
      validFrom: "2025-01-01T00:00:00.000Z", recordedAt: "2025-01-02T00:00:00.000Z", coverage: "observed"
    });
    const metadata = Object.freeze(withBitemporalEnvelope({ source: "caller", origin: "not-the-origin" }, envelope));
    await remember(memory, { rememberMetadata: metadata }).execute({ fact: FACT }, {} as never);
    const [stored] = await memory.list("workspace");
    expect(readBitemporalEnvelope(stored!.metadata)).toEqual(envelope);
    expect(stored!.metadata).toMatchObject({ source: "caller", origin: ASSISTANT_REMEMBER_ORIGIN });
    expect(metadata.origin).toBe("not-the-origin");
    expect(metadata.omegaTemporal).toEqual(envelope);
  });

  it("B2-C4: an undated fact gets no envelope", async () => {
    const memory = new InMemoryMemoryStore();
    await remember(memory).execute({ fact: "I prefer Cedar Hall." }, {} as never);
    const [stored] = await memory.list("workspace");
    expect(stored!.metadata).not.toHaveProperty("omegaTemporal");
  });

  it("B2-C5: ambiguous, coarse and future phrases get no envelope", async () => {
    for (const fact of ["Yesterday I moved; two days ago I packed.", "Last year I moved.", "Tomorrow I move."]) {
      const memory = new InMemoryMemoryStore();
      await remember(memory).execute({ fact }, {} as never);
      const [stored] = await memory.list("workspace");
      expect(stored!.metadata).not.toHaveProperty("omegaTemporal");
    }
  });

  it("B2-C6: each remember write uses its own recording instant", async () => {
    const memory = new InMemoryMemoryStore();
    const put = vi.spyOn(memory, "put");
    const tool = remember(memory);
    await tool.execute({ fact: FACT }, {} as never);
    vi.setSystemTime("2026-03-05T09:00:00.000Z");
    await tool.execute({ fact: "Yesterday I visited Rowan Hall." }, {} as never);
    expect(readBitemporalEnvelope(put.mock.calls[0]![0].metadata)?.recordedAt).toBe(NOW);
    expect(readBitemporalEnvelope(put.mock.calls[1]![0].metadata)).toMatchObject({
      validFrom: "2026-03-04T00:00:00.000Z", recordedAt: "2026-03-05T09:00:00.000Z"
    });
  });

  it("B2-C7: a proxy-only off switch cannot disable default proposal", async () => {
    const memory = new InMemoryMemoryStore();
    const getFlag = vi.fn(() => false);
    const deps = new Proxy<EventTimeDeps>({ memory, workspaceId: "event-time-workspace", agentId: "event-time-agent" }, {
      get(target, key, receiver) {
        return key === "autoEventTime" ? getFlag() : Reflect.get(target, key, receiver);
      }
    });
    const tool = createChatMemoryTools(deps).find((entry) => entry.name === "remember")!;
    await tool.execute({ fact: FACT }, {} as never);
    const [stored] = await memory.list("workspace");
    expect(readBitemporalEnvelope(stored!.metadata)?.coverage).toBe("asserted");
    expect(getFlag).not.toHaveBeenCalled();
  });
});

// RED2 is against r1 + its supplied proposer, not the pre-B2 snapshot (which never inferred dates).
describe("RED2 B2 remember safety", () => {
  it("RED2 B2-L1 remember abstains on the day before yesterday", async () => {
    const memory = new InMemoryMemoryStore();
    const put = vi.spyOn(memory, "put");
    const fact = "The day before yesterday I moved to Cedar Hall.";
    await remember(memory).execute({ fact }, {} as never);
    expect(put).toHaveBeenCalledTimes(1);
    expect(put.mock.calls[0]![0].metadata).not.toHaveProperty("omegaTemporal");
    const [stored] = await memory.list("workspace");
    expect(stored!.metadata).not.toHaveProperty("omegaTemporal");
    expect(stored!.content).toBe(fact);
  });

  for (const shape of ["non-enumerable-own", "caller-prototype"] as const) {
    for (const autoEventTime of [true, false]) {
      for (const valueKind of ["envelope", "null"] as const) {
        it(`RED2 B2-L3 remember ${shape} ${valueKind} autoEventTime=${autoEventTime}`, async () => {
          const envelope = createBitemporalEnvelope({ validFrom: "2025-01-01T00:00:00.000Z", recordedAt: NOW });
          const value = valueKind === "null" ? null : withBitemporalEnvelope({}, envelope).omegaTemporal!;
          const holder = Object.freeze(Object.defineProperty({}, "omegaTemporal", { value, enumerable: false }));
          const metadata = (shape === "non-enumerable-own" ? holder : Object.freeze(Object.create(holder))) as JsonObject;
          const descriptor = Object.getOwnPropertyDescriptor(metadata, "omegaTemporal");
          const prototype = Object.getPrototypeOf(metadata);
          const memory = new InMemoryMemoryStore();
          const put = vi.spyOn(memory, "put");
          await remember(memory, { rememberMetadata: metadata, autoEventTime }).execute({ fact: FACT }, {} as never);
          const outgoing = put.mock.calls[0]![0].metadata!;
          expect(Object.hasOwn(outgoing, "omegaTemporal")).toBe(true);
          expect(outgoing.omegaTemporal).toEqual(value);
          const [stored] = await memory.list("workspace");
          expect(stored!.metadata).toHaveProperty("omegaTemporal", value);
          expect(JSON.parse(JSON.stringify(stored!.metadata))).toHaveProperty("omegaTemporal", value);
          expect(Object.getOwnPropertyDescriptor(metadata, "omegaTemporal")).toEqual(descriptor);
          expect(Object.getPrototypeOf(metadata)).toBe(prototype);
        });
      }
    }
  }

  it("B2-CAP: a fact longer than the cap with a day word is stored with no envelope", async () => {
    const memory = new InMemoryMemoryStore();
    const long = `${FACT} ${"filler words ".repeat(400)}`;
    expect(long.length).toBeGreaterThan(4096);
    expect(await remember(memory).execute({ fact: long }, {} as never)).toMatchObject({ ok: true });
    const [stored] = await memory.list("workspace");
    expect(stored?.content).toBe(long);
    expect(readBitemporalEnvelope((stored?.metadata ?? {}) as never)).toBeUndefined();
  });

});
