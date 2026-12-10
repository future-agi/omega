import { describe, expect, it } from "vitest";
import { createCachedAccessToken, type MintedAccessToken } from "./native-provider-support.js";

function minter(answers: readonly (MintedAccessToken | Error)[]): { mint: () => Promise<MintedAccessToken>; calls: () => number } {
  let calls = 0;
  return {
    mint: async () => {
      const answer = answers[calls];
      calls += 1;
      if (answer === undefined) throw new Error("no scripted token left");
      if (answer instanceof Error) throw answer;
      return answer;
    },
    calls: () => calls
  };
}

describe("createCachedAccessToken", () => {
  it("runs one exchange for calls that need a token at the same time", async () => {
    const script = minter([{ token: "t1", expiresInSeconds: 3600 }]);
    const cache = createCachedAccessToken(script.mint);
    expect(await Promise.all([cache.get(), cache.get(), cache.get()])).toEqual(["t1", "t1", "t1"]);
    expect(script.calls()).toBe(1);
  });

  it("keeps a token until five minutes before it expires", async () => {
    let clock = 0;
    const script = minter([{ token: "t1", expiresInSeconds: 3600 }, { token: "t2", expiresInSeconds: 3600 }]);
    const cache = createCachedAccessToken(script.mint, () => clock);
    expect(await cache.get()).toBe("t1");
    clock = 3600_000 - 5 * 60_000 - 1;
    expect(await cache.get()).toBe("t1");
    clock = 3600_000 - 5 * 60_000;
    expect(await cache.get()).toBe("t2");
  });

  it("mints again after invalidate, after a failed exchange, and for a token with no lifetime", async () => {
    const script = minter([
      { token: "t1", expiresInSeconds: 3600 },
      new Error("exchange failed"),
      { token: "t2", expiresInSeconds: 0 },
      { token: "t3", expiresInSeconds: 3600 }
    ]);
    const cache = createCachedAccessToken(script.mint);
    expect(await cache.get()).toBe("t1");
    cache.invalidate();
    await expect(cache.get()).rejects.toThrow("exchange failed");
    expect(await cache.get()).toBe("t2");
    expect(await cache.get()).toBe("t3");
    expect(script.calls()).toBe(4);
  });

  it("lets a caller that aborts stop waiting while the shared exchange goes on for the others", async () => {
    let release: (minted: MintedAccessToken) => void = () => undefined;
    const signals: (AbortSignal | undefined)[] = [];
    // Like fetch: the exchange fails when the signal it was given fires.
    const mint = (signal?: AbortSignal) =>
      new Promise<MintedAccessToken>((resolve, reject) => {
        signals.push(signal);
        release = resolve;
        signal?.addEventListener("abort", () => reject(signal.reason));
      });
    const cache = createCachedAccessToken(mint);
    const first = new AbortController();

    const aborted = cache.get(first.signal);
    const waiting = cache.get();
    first.abort();
    await expect(aborted).rejects.toMatchObject({ name: "AbortError" });
    release({ token: "t1", expiresInSeconds: 3600 });

    expect(await waiting).toBe("t1");
    expect(signals).toEqual([undefined]);
    expect(await cache.get(first.signal)).toBe("t1");
  });

  it("starts no exchange for a caller whose signal has already fired", async () => {
    const script = minter([{ token: "t1", expiresInSeconds: 3600 }]);
    const cache = createCachedAccessToken(script.mint);
    const done = new AbortController();
    done.abort();
    await expect(cache.get(done.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(script.calls()).toBe(0);
  });
});
