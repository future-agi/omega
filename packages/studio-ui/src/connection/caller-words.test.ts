import { describe, expect, it } from "vitest";
import { STUDIO_CALLER_NAME_MAX } from "@omega/studio-protocol";
import type { StudioCaller } from "@omega/studio-protocol/client";
import { CALLER_NAME_CAP, chipWords, keyLabel, shortenedByServer, signedInWords } from "./caller-words.js";

// Behind omega serve a project auth hook returns principals of kind "user" only, so a principal known only by its id may be a
// person or a key: the words name it by its id, say it has no display name, and never claim a person.
describe("caller words", () => {
  const idOnly = { name: "u_9f3a1c27", kind: "user", unnamed: true } as StudioCaller;

  it("an id-only principal reads as its bare id in the chip and in the sign-in line, with no display name and no jargon", () => {
    expect(chipWords(idOnly)).toBe("u_9f3a1c27");
    expect(signedInWords(idOnly)).toBe("Signed in as u_9f3a1c27 (no display name)");
    expect(signedInWords(idOnly)).not.toMatch(/\bcaller\b/);
    expect(chipWords(idOnly)).not.toMatch(/\buser\b/);
    expect(signedInWords(idOnly)).not.toMatch(/\buser\b/);
  });

  it("an id-only principal whose id is an email address reads as ID <id>, the email saying who it is without \"(no display name)\"", () => {
    const email = { name: "ada@example.com", kind: "user", unnamed: true } as StudioCaller;
    expect(chipWords(email)).toBe("ID ada@example.com");
    expect(signedInWords(email)).toBe("Signed in as ID ada@example.com");
    expect(`${chipWords(email)} ${signedInWords(email)}`).not.toContain("(no display name)");
    expect(`${chipWords(email)} ${signedInWords(email)}`).not.toMatch(/\buser\b/);
  });

  it("a user with a display name reads as the name, unchanged", () => {
    const ada = { name: "Ada", kind: "user" } as StudioCaller;
    expect(chipWords(ada)).toBe("Ada");
    expect(signedInWords(ada)).toBe("Signed in as Ada");
  });

  it("a name is called shortened only at the server's cap and ending in its marker", () => {
    expect(CALLER_NAME_CAP).toBe(STUDIO_CALLER_NAME_MAX);
    const user = (name: string) => ({ name, kind: "user" }) as StudioCaller;
    expect(shortenedByServer(user(`${"a".repeat(63)}…`))).toBe(true);
    expect(shortenedByServer(user("a".repeat(64)))).toBe(false);
    expect(shortenedByServer(user("Ada…"))).toBe(false);
  });

  it("keys keep their key labels", () => {
    const token = { name: "Deployment token", kind: "key" } as StudioCaller;
    const ci = { name: "CI", kind: "key" } as StudioCaller;
    expect(keyLabel(token)).toBe("Server token");
    expect(chipWords(token)).toBe("Server token");
    expect(signedInWords(token)).toBe("Signed in with the server token");
    expect(chipWords(ci)).toBe("API key: CI");
    expect(signedInWords(ci)).toBe("Signed in with API key: CI");
  });
});
