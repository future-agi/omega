// A key the server answers 401 for leaves this tab's slot (sessionStorage), when it is still the key the slot holds: a reload
// then asks for a key rather than send the refused one again. A key another sign-in stored meanwhile stays. Deterministic.
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioClientError, type StudioInfo } from "@omega/studio-protocol/client";
import { StudioConnection } from "./connection.js";
import { forgetTokenIf, storeToken, TOKEN_STORAGE_KEY, type StorageLike } from "./token.js";

const memory = (): StorageLike & { items: Map<string, string> } => {
  const items = new Map<string, string>();
  return { items, getItem: (key) => items.get(key) ?? null, setItem: (key, value) => { items.set(key, value); }, removeItem: (key) => { items.delete(key); } };
};
/** Wired as main.tsx wires the page's connection to this tab's slot. */
function wired(storage: StorageLike, key: string): StudioConnection {
  return new StudioConnection("http://127.0.0.1:4191", key, (next) => storeToken(storage, next), () => undefined, (refused) => forgetTokenIf(storage, refused));
}
afterEach(() => { vi.restoreAllMocks(); });

describe("a key the server refuses", () => {
  it("is removed from this tab's slot on a 401", async () => {
    const storage = memory();
    storage.items.set(TOKEN_STORAGE_KEY, "sk-ada-0001");
    const connection = wired(storage, "sk-ada-0001");
    vi.spyOn(connection.api, "info").mockRejectedValue(new StudioClientError(401, "unauthorized", "no valid identity"));
    await connection.probe();
    expect(connection.gate.kind).toBe("rejected");
    expect(storage.items.has(TOKEN_STORAGE_KEY)).toBe(false);
  });

  it("leaves a different key the slot holds by then, and a key refused with 403 or no answer", async () => {
    const storage = memory();
    storage.items.set(TOKEN_STORAGE_KEY, "sk-bob-0002");
    const connection = wired(storage, "sk-ada-0001");
    vi.spyOn(connection.api, "info").mockRejectedValue(new StudioClientError(401, "unauthorized", "no valid identity"));
    await connection.probe();
    expect(storage.items.get(TOKEN_STORAGE_KEY)).toBe("sk-bob-0002");

    const kept = memory();
    kept.items.set(TOKEN_STORAGE_KEY, "sk-ada-0001");
    const forbidden = wired(kept, "sk-ada-0001");
    vi.spyOn(forbidden.api, "info").mockRejectedValue(new StudioClientError(403, "forbidden", "no access"));
    await forbidden.probe();
    const away = wired(kept, "sk-ada-0001");
    vi.spyOn(away.api, "info").mockRejectedValue(new TypeError("Failed to fetch"));
    await away.probe();
    expect(kept.items.get(TOKEN_STORAGE_KEY)).toBe("sk-ada-0001");
  });

  it("a key accepted stays in the slot", async () => {
    const storage = memory();
    const connection = wired(storage, "sk-ada-0001");
    storage.items.set(TOKEN_STORAGE_KEY, "sk-ada-0001");
    vi.spyOn(connection.api, "info").mockResolvedValue({ protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega serve", version: "1" } } as unknown as StudioInfo);
    await connection.probe();
    expect(storage.items.get(TOKEN_STORAGE_KEY)).toBe("sk-ada-0001");
  });
});
