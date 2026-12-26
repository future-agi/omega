/** The busy line while a provider holds a request, and the default limits that words prolong. */
import { createRetryingModelProvider, type ModelProvider, type ModelRequest } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clientModelTotalTimeoutMs } from "../model-total-timeout.js";
import { heldRequestWait, noteHeldRequests } from "./held-request.js";
import { isTransientChatError } from "./retry-policy.js";

const request = { agent: { id: "chat" }, messages: [], tools: [] } as unknown as ModelRequest;

/** A provider whose events come when the test says so. */
function told() {
  let next: (event: object) => void = () => undefined;
  const provider = {
    id: "queue",
    supports: ["text"],
    generate: async () => ({ content: "" }),
    stream: async function* () {
      for (;;) yield await new Promise<object>((come) => (next = come));
    },
  } as unknown as ModelProvider;
  return { provider, come: (event: object) => next(event) };
}
const EMPTY = { kind: "model.stream.raw", raw: { choices: [{ delta: { content: "" } }] } };

describe("a request that its provider holds", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  });
  const open: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const stop of open.splice(0)) await stop();
    vi.useRealTimers();
  });

  /** Reads until the test ends; `isShown` says whether a person waits for this one. */
  const asking = (isShown = true) => {
    const { provider, come } = told();
    const noted = noteHeldRequests(createRetryingModelProvider(provider), () => isShown);
    const events = noted.stream!(request)[Symbol.asyncIterator]();
    void events.next();
    open.push(async () => {
      come(EMPTY);
      await vi.advanceTimersByTimeAsync(0);
      await events.return?.();
      expect(heldRequestWait()).toBeUndefined();
    });
    return {
      after: async (ms: number, event?: object) => {
        await vi.advanceTimersByTimeAsync(ms);
        if (event !== undefined) {
          come(event);
          await vi.advanceTimersByTimeAsync(0);
          void events.next();
          await vi.advanceTimersByTimeAsync(0);
        }
        return heldRequestWait();
      },
    };
  };

  it("is told after 30 seconds, with its time, until a word comes", async () => {
    const { after } = asking();
    expect(await after(15_000, EMPTY)).toBeUndefined();
    expect(await after(20_000, EMPTY)).toBe("no word from the provider for 35s");
    expect(await after(35_000, EMPTY)).toBe("no word from the provider for 1m 10s");
    expect(await after(1_000, { kind: "model.stream.delta", content: "Hello" })).toBeUndefined();
    expect(await after(30_000, EMPTY)).toBeUndefined();
  });

  it("is not told of a provider that sends nothing, or one sign at the beginning", async () => {
    const { after } = asking();
    expect(await after(2_000, EMPTY)).toBeUndefined();
    expect(await after(38_000)).toBeUndefined();
  });

  it("is not told when the signs of life have ended", async () => {
    const { after } = asking();
    expect(await after(30_000, EMPTY)).toBeDefined();
    expect(await after(61_000)).toBeUndefined();
  });

  it("is not told of a request that nobody waits for", async () => {
    const { after } = asking(false);
    expect(await after(30_000, EMPTY)).toBeUndefined();
  });
});

describe("the limit for a whole answer", () => {
  const nobodys = (globalThis as Record<symbol, unknown>)[
    Symbol.for("omega.model-call.limits-nobody-set")
  ] as Set<number>;
  beforeEach(() => nobodys.clear());

  it("is one that words prolong when nobody set it, and only then", () => {
    expect(clientModelTotalTimeoutMs(undefined, { OMEGA_MODEL_TOTAL_TIMEOUT_MS: "600000" })).toBe(
      600_000,
    );
    expect(clientModelTotalTimeoutMs(600_000, {})).toBe(600_000);
    expect([...nobodys]).toEqual([]);
    expect(clientModelTotalTimeoutMs(undefined, {})).toBe(600_000);
    expect(clientModelTotalTimeoutMs(undefined, {}, 900_000)).toBe(900_000);
    expect([...nobodys]).toEqual([600_000, 900_000]);
  });

  it("does not make the chat ask again when only signs of life had come", () => {
    const timeout = (what: string): Error =>
      new DOMException(`The operation was aborted due to timeout: ${what}`, "TimeoutError");
    expect(isTransientChatError(timeout("the model call ran for 5 ms"))).toBe(true);
    expect(
      isTransientChatError(
        timeout("the model call ran for 5 ms, and the provider only held the request open"),
      ),
    ).toBe(false);
  });
});
