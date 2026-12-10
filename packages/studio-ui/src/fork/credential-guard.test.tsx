// A value that reads like a credential, or any value of a field named like a secret, is never shown in words: the
// State changed line says "now changed", and a saved point's title skips that input field.
import { describe, expect, it } from "vitest";
import { inputWords, savedPointTitle } from "../threads/saved-point-title.js";
import { credentialValue, secretName, secretValue } from "./fork-name.js";
import { newValueWords } from "./StateChanged.js";

const CREDENTIALS = [
  "sk-live-AbC9xY2zQ8wV7uT6sR5pQ4", "sk_live_51HxYzAbCdEf", "pk_test_abcDEF123", "Bearer abc.def", "Bearer eyJhbGciOiJIUzI1NiJ9.e30.x",
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9", "ghp_16C7e42F292c6912E7710c838347Ae178B4a", "xoxb-1234-5678-abcdef",
  "AKIAIOSFODNN7EXAMPLE", "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822c", "QmFzZTY0VXJsU2FmZVRva2VuMTIzNDU2Nzg5"
];
const WORDS = ["right", "Where is parcel B-77?", "Refunds are issued within 14 days.", "llamas", "skim the docs"];

describe("the credential guard", () => {
  it("knows a credential's shape and a secret's name", () => {
    for (const value of CREDENTIALS) expect(credentialValue(value), value).toBe(true);
    for (const value of WORDS) expect(credentialValue(value), value).toBe(false);
    for (const name of ["api_key", "apiKey", "key", "openai_key", "token", "auth.token", "secret", "client_secret", "password", "db_password", "Authorization"]) {
      expect(secretName(name), name).toBe(true);
    }
    for (const name of ["topic", "depth", "content", "monkey", "keyword", "note"]) expect(secretName(name), name).toBe(false);
    expect(secretValue("note", "sk-live-AbC9xY2zQ8wV7uT6sR5pQ4")).toBe(true);
    expect(secretValue("password", "hunter2")).toBe(true);
    expect(secretValue("topic", "llamas")).toBe(false);
  });

  it("says a credential-shaped or secret-named new value only changed", () => {
    for (const value of CREDENTIALS) expect(newValueWords(value, "note")).toBe("now changed");
    expect(newValueWords("hunter2", "password")).toBe("now changed");
    expect(newValueWords(42, "api_key")).toBe("now changed");
    expect(newValueWords("llamas", "topic")).toBe("now “llamas”");
    expect(newValueWords("llamas")).toBe("now “llamas”");
    expect(newValueWords(undefined, "token")).toBe("removed");
  });

  it("leaves a credential or a secret-named field out of a saved point's title", () => {
    expect(inputWords({ api_key: "sk-live-AbC9xY2zQ8wV7uT6sR5pQ4", topic: "llamas", depth: 3 })).toBe("topic = llamas, depth = 3");
    expect(inputWords({ password: "hunter2", note: "Bearer abc.def", topic: "llamas" })).toBe("topic = llamas");
    expect(inputWords("sk-live-AbC9xY2zQ8wV7uT6sR5pQ4")).toBeUndefined();
    expect(inputWords({ token: "x" })).toBeUndefined();
    const title = savedPointTitle({ where: { superstep: 1, phase: "after_superstep", completedNodeIds: ["research"] } as never,
      state: { input: { api_key: "sk-live-AbC9xY2zQ8wV7uT6sR5pQ4", topic: "llamas" } }, previous: undefined });
    expect(title).toContain("topic = llamas");
    expect(title).not.toContain("sk-live");
    expect(title).not.toContain("api_key");
  });

  it("names an input field the engine would call internal when the run was given it", () => {
    // Run input does not carry the engine's own fields: a field the user gave is named as given.
    expect(inputWords({ stateBarrier: "open", topic: "llamas" })).toBe("stateBarrier = open, topic = llamas");
  });
});
