// @vitest-environment jsdom
// A sign-out drops the "was in <project>" notes of the account that signed out, and the notes kept before notes were kept per account;
// another account's notes stay, and a plain change of account drops nothing. Deterministic storage checks; not browser evidence.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ANONYMOUS_CALLER, activeAccount, onAccountChange, setActiveAccount } from "./account.js";

const ADA = "http://studio.test|user:ada";
const BOB = "http://studio.test|user:bob";
const ANONYMOUS = `http://studio.test|${ANONYMOUS_CALLER}`;
const scoped = (account: string) => `omega.studio.runs-was-in@${encodeURIComponent(account)}`;
const note = JSON.stringify({ run_a: "Checkout QA" });

beforeEach(() => {
  window.localStorage.clear();
  for (const key of [scoped(ADA), `${scoped(ADA)}:support`, scoped(BOB), `${scoped(BOB)}:support`, "omega.studio.runs-was-in", "omega.studio.runs-was-in:support"]) {
    window.localStorage.setItem(key, note);
  }
  window.localStorage.setItem("omega.studio.other", "kept");
  setActiveAccount(ADA);
});
afterEach(() => setActiveAccount(`|${ANONYMOUS_CALLER}`));

describe("a sign-out", () => {
  it("drops the signed-out account's was-in notes and the unscoped ones, and keeps another account's", () => {
    setActiveAccount(ANONYMOUS, true);
    expect(window.localStorage.getItem(scoped(ADA))).toBeNull();
    expect(window.localStorage.getItem(`${scoped(ADA)}:support`)).toBeNull();
    expect(window.localStorage.getItem("omega.studio.runs-was-in")).toBeNull();
    expect(window.localStorage.getItem("omega.studio.runs-was-in:support")).toBeNull();
    expect(window.localStorage.getItem(scoped(BOB))).toBe(note);
    expect(window.localStorage.getItem(`${scoped(BOB)}:support`)).toBe(note);
    expect(window.localStorage.getItem("omega.studio.other")).toBe("kept");
  });

  it("tells listeners the account that signed out", () => {
    const heard: [boolean, string][] = [];
    const stop = onAccountChange((signedOut, previous) => { heard.push([signedOut, previous]); });
    setActiveAccount(ANONYMOUS, true);
    stop();
    expect(heard).toEqual([[true, encodeURIComponent(ADA)]]);
    expect(activeAccount()).toBe(encodeURIComponent(ANONYMOUS));
  });
});

describe("a plain change of account", () => {
  it("drops no notes", () => {
    setActiveAccount(BOB);
    for (const key of [scoped(ADA), `${scoped(ADA)}:support`, scoped(BOB), `${scoped(BOB)}:support`, "omega.studio.runs-was-in", "omega.studio.runs-was-in:support"]) {
      expect(window.localStorage.getItem(key)).toBe(note);
    }
  });
});
