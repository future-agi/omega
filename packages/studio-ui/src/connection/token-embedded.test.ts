// Framed by a host (omega-embed/1), Studio keeps the key in memory only (J07 A06): it never reads or writes the tab's
// key slot, and a key an earlier standalone visit left in this tab is removed without being used, so a reload of the
// framed page needs the host to hand the key over again. Standalone, the tab keeps the key so a reload still works.
import { describe, expect, it } from "vitest";
import { intakeToken, keyStorage, storeToken, TOKEN_STORAGE_KEY, type StorageLike } from "./token.js";

const KEY = "A".repeat(20) + "_-" + "b".repeat(21);
const LEFT = "Z".repeat(43);
const memory = (): StorageLike & { items: Map<string, string> } => {
  const items = new Map<string, string>();
  return { items, getItem: (key) => items.get(key) ?? null, setItem: (key, value) => { items.set(key, value); }, removeItem: (key) => { items.delete(key); } };
};
const at = (hash: string) => ({ location: { hash, pathname: "/", search: "?embed=1" }, history: { replaceState: () => undefined } });

describe("where the page keeps its key", () => {
  it("framed: no storage at all, and a key left in this tab is removed, never used", () => {
    const tab = memory();
    tab.items.set(TOKEN_STORAGE_KEY, LEFT);
    const storage = keyStorage(true, tab);
    expect(storage).toBeUndefined();
    expect(tab.items.has(TOKEN_STORAGE_KEY)).toBe(false);
    const { location, history } = at("");
    expect(intakeToken(location, history, storage).token).toBeUndefined();
    storeToken(storage, KEY);
    expect(tab.items.size).toBe(0);
  });

  it("framed: a storage the browser refuses is not an error", () => {
    const refusing: StorageLike = {
      getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("denied"); }, removeItem: () => { throw new Error("denied"); }
    };
    expect(keyStorage(true, refusing)).toBeUndefined();
    expect(keyStorage(true, undefined)).toBeUndefined();
  });

  it("standalone: the tab's storage, so a reload in the same tab still works", () => {
    const tab = memory();
    const storage = keyStorage(false, tab);
    expect(storage).toBe(tab);
    const { location, history } = at(`#t=${KEY}`);
    expect(intakeToken(location, history, storage)).toEqual({ token: KEY, fromLink: true });
    expect(tab.items.get(TOKEN_STORAGE_KEY)).toBe(KEY);
  });
});
