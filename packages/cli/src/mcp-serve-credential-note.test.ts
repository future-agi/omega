import { describe, expect, it } from "vitest";
import { credentialSourceNote, withCredentialSourceHint } from "./mcp-serve-credential-note.js";

describe("mcp serve credential source", () => {
  it("names a stored subscription login and the env key it outranks", () => {
    // The ChatGPT login is the one stored subscription login a route uses (a Claude token is skipped, F-L04-03).
    const note = credentialSourceNote({ vendor: "openai", stored: "oauth", envKeyName: "OPENAI_API_KEY", envKeySet: true });
    expect(note).toContain("stored openai subscription login");
    expect(note).toContain("outranks OPENAI_API_KEY");
    expect(note).toContain("omega auth logout --openai");
  });
  it("names the env key when nothing is stored", () => {
    expect(credentialSourceNote({ vendor: "openai", stored: undefined, envKeyName: "OPENAI_API_KEY", envKeySet: true })).toContain("OPENAI_API_KEY");
  });
  it("adds the hint to an auth failure only", () => {
    const hint = "credential: stored openai subscription login";
    expect(withCredentialSourceHint("401 OAuth access token has been revoked", hint)).toContain(hint);
    expect(withCredentialSourceHint("500 boom", hint)).toBe("500 boom");
  });
});
