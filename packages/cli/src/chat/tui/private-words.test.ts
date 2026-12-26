import { describe, expect, it } from "vitest";
import type { ChatSessionSummary } from "../session-controls.js";
import { lastChatName, lastChatRow } from "./last-chat.js";
import { withoutPrivateWords } from "./private-words.js";
import { deriveTaskHeading } from "./terminal-title.js";

describe("the name of a chat on a screen that others see", () => {
  it.each([
    ["write to anna.berg@example.com about the invoice", "write to about the invoice"],
    ["call +49 170 1234567 and ask", "call and ask"],
    ["call (415) 555-0134 now", "call now"],
    ["why was 4111 1111 1111 1111 refused?", "why was refused?"],
    ["pay to DE89 3704 0044 0532 0130 00 today", "pay to today"],
    ["the password is correct horse battery. Fix the login", "the password . Fix the login"],
    ["My PIN: 4711 does not work", "My PIN"],
    ["das Passwort ist sommer24", "das Passwort"],
    ["密码是 abc123", "密码"],
    ["see mailto:anna.berg@example.com", "see mailto:"],
    ["set the token to abc", "set the token"],
    ["the password is Sommer.2024! please log in", "the password ! please log in"],
    ["my password is a.b!c?d and it fails", "my password"],
    ["password hunter2 does not work", "password does not work"],
    ["password is: hunter2", "password"],
    ["the password's hunter2", "the password's"],
    ["pw: hunter2 try again", "pw"],
    ["user anna pass hunter2", "user anna pass"],
    ["PIN 4711 is wrong", "PIN is wrong"],
    ["code 123456 expired", "code expired"],
    ["otp 482913 is not taken", "otp is not taken"],
    ["login anna:hunter2 fails", "login fails"],
    ["password: P@ss.word1", "password"],
    ["iban de89 3704 0044 0532 0130 00 is wrong", "iban is wrong"],
  ])("leaves the private part of %j out", (message, left) => {
    expect(withoutPrivateWords(message)).toBe(left);
  });

  it.each([
    "fix the password field",
    "why does the token expire?",
    "is the pin code page tested?",
    "what changed on 2026-12-26?",
    "compare 26.12.2026 and today",
    "update to 1.14.2",
    "listen on 127.0.0.1:8080",
    "read src/chat/tui/App.tsx:1234",
    "what is 1234567?",
    "explain @types/node",
    "error code 404 on save",
    "the password's length",
    "192.168.178.23 does not answer",
    "version 10.0.19045.3803 crashes",
    "is64 bits this here",
    "a pass over the list",
    "pass 2 arguments to it",
    "user: anna sees nothing",
    "clone git+ssh://git@example.com/shop.git",
    "OMEGA_TOKEN=x is not set",
  ])("keeps %j as it is", (message) => {
    expect(withoutPrivateWords(message)).toBe(message);
  });

  it("holds for the title of the window and for the last chat alike, at most 40 signs", () => {
    const chat = (more: Partial<ChatSessionSummary>): ChatSessionSummary => ({
      id: "a",
      turns: 1,
      current: false,
      createdAt: "2026-12-01T00:00:00.000Z",
      ...more,
    });
    const message =
      "please mail anna@example.com that the password is hunter2 and the server moved";
    expect(deriveTaskHeading(message)).toBe("mail that the password");
    expect(lastChatName([chat({ firstMessage: message })], new Set())).toBe(
      "mail that the password",
    );
    expect(
      lastChatName([chat({ firstMessage: message, title: "Move the server" })], new Set()),
    ).toBe("Move the server");
    expect(
      Array.from(lastChatName([chat({ firstMessage: "word ".repeat(60) })], new Set())!).length,
    ).toBeLessThanOrEqual(40);
    // Nothing is left to name it by: the way back is said all the same.
    const nameless = lastChatName([chat({ firstMessage: "anna@example.com" })], new Set());
    expect(nameless).toBe("");
    expect(lastChatRow(nameless!, 80)).toBe("Last chat: /resume");
    expect(lastChatName([], new Set())).toBeUndefined();
  });

  it("is quick for a very long line", () => {
    const start = performance.now();
    for (const text of [
      "1 ".repeat(60_000),
      "a".repeat(120_000),
      "a@".repeat(60_000),
      "password ".repeat(15_000),
      "password is ".repeat(12_000),
      "code 1".repeat(20_000),
      "user a:".repeat(20_000),
      "AB12 ".repeat(24_000),
    ])
      withoutPrivateWords(text.slice(0, 2_000));
    expect(performance.now() - start).toBeLessThan(500);
  });
});
