import { afterEach, describe, expect, it, vi } from "vitest";
import { OmegaClient } from "./client.js";
import { createSdkUuid } from "./identifiers.js";

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

/** A page that is not a secure context: Web Crypto without randomUUID. */
function stubCryptoWithoutRandomUuid(fill: number): void {
  vi.stubGlobal("crypto", {
    getRandomValues(bytes: Uint8Array) {
      bytes.fill(fill);
      return bytes;
    }
  });
}

function recordingClient(): { omega: OmegaClient; keys: () => (string | undefined)[] } {
  const headers: Record<string, string>[] = [];
  const fetch = (async (_url: string | URL, init?: RequestInit) => {
    headers.push((init?.headers ?? {}) as Record<string, string>);
    return Response.json({ schedule: { id: "sched_1" }, conversation: { id: "conv_1" } }, { status: 201 });
  }) as typeof globalThis.fetch;
  return {
    omega: new OmegaClient({ apiKey: "k", baseUrl: "https://api.omega.test", fetch }),
    keys: () => headers.map((h) => h["idempotency-key"])
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("SDK identifier generation", () => {
  it("makes a version 4 UUID with no wall-clock or Math.random fallback", () => {
    expect(createSdkUuid()).toMatch(UUID_V4);
  });

  it("uses getRandomValues when randomUUID is unavailable", () => {
    stubCryptoWithoutRandomUuid(7);
    expect(createSdkUuid()).toBe("07070707-0707-4707-8707-070707070707");
  });

  it("refuses to make an identifier without Web Crypto", () => {
    vi.stubGlobal("crypto", undefined);
    expect(() => createSdkUuid()).toThrow(/Web Crypto is required/u);
  });

  it("keeps 100k concurrently generated identifiers unique", async () => {
    const ids = await Promise.all(Array.from({ length: 100_000 }, () => Promise.resolve().then(createSdkUuid)));
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.every((id) => UUID_V4.test(id))).toBe(true);
  });

  it("sends a bare UUID as the generated Idempotency-Key, as before, on the transport and schedules paths", async () => {
    const { omega, keys } = recordingClient();
    await omega.runs.create({ input: "hello" } as never);
    await omega.schedules.create({ prompt: "weekly deck", cadence: "weekly", kind: "deck" } as never);
    expect(keys()).toHaveLength(2);
    for (const key of keys()) expect(key).toMatch(UUID_V4);
    expect(new Set(keys()).size).toBe(2);
  });

  it("in a page without randomUUID, the generated Idempotency-Key comes from getRandomValues", async () => {
    stubCryptoWithoutRandomUuid(9);
    const { omega, keys } = recordingClient();
    await omega.runs.create({ input: "hello" } as never);
    await omega.schedules.create({ prompt: "weekly deck", cadence: "weekly", kind: "deck" } as never);
    expect(keys()).toEqual(["09090909-0909-4909-8909-090909090909", "09090909-0909-4909-8909-090909090909"]);
  });
});
