import { describe, expect, it } from "vitest";
import type { Rule } from "../rules.js";
import { savedRuleLine } from "../rules-said.js";
import {
  leftOutLine,
  leftOutOfFacts,
  leftOutOfTurn,
  savedInTurn,
  savedLine,
} from "./left-out-of-memory.js";

describe("what Omega leaves out of its memory", () => {
  it("is said in plain words, each kind once, and never with the names of the program", () => {
    expect(leftOutLine(["pii.email"])).toBe("Omega did not save the e-mail address.");
    expect(leftOutLine(["pii.phone-e164", "pii.email", "pii.credit-card", "pii.email"])).toBe(
      "Omega did not save the phone number, the e-mail address and the card number.",
    );
    expect(leftOutLine(["pii.email", "pii.new-kind", "constructor"])).toBe(
      "Omega did not save the e-mail address and other personal data.",
    );
    expect(leftOutLine([])).toBeUndefined();
  });

  it("counts all that a turn saved, and is silent when nothing was left out", () => {
    const saved = (kinds: readonly string[]) => ({
      memoryId: "m",
      fields: ["content"],
      kinds,
      optIn: "x",
    });
    expect(leftOutOfTurn(undefined)).toBeUndefined();
    expect(leftOutOfTurn([])).toBeUndefined();
    expect(leftOutOfTurn([saved(["pii.email"]), saved(["pii.email"])])).toBe(
      "Omega did not save the e-mail address.",
    );
  });

  it("knows a fact that the person asked for from what Omega saves by itself", () => {
    const fact = (masked: unknown) => ({
      name: "remember",
      ok: true,
      content: { id: "m", masked },
    });
    expect(leftOutOfFacts([fact({ kinds: ["pii.email"] })] as never)).toBe(
      "Omega did not save the e-mail address.",
    );
    for (const masked of [undefined, null, {}, { kinds: "pii.email" }])
      expect(leftOutOfFacts([fact(masked)] as never)).toBeUndefined();
    expect(
      leftOutOfFacts([{ name: "shell", ok: true, content: { masked: { kinds: ["x"] } } }] as never),
    ).toBeUndefined();
  });

  it("is said with the fact that the person asked to keep", () => {
    const saved = { ok: true as const, content: "Send it to [REDACTED:pii.email]" };
    expect(savedLine(saved)).toBe(
      "✓ Saved for this project: Send it to […]. The chats of this project use it; /forget removes it.",
    );
    expect(
      savedLine({ ...saved, masked: { fields: ["content"], kinds: ["pii.email"], optIn: "x" } }),
    ).toBe(
      "✓ Saved for this project: Send it to […]. The chats of this project use it; /forget removes it. Omega did not save the e-mail address.",
    );
  });

  it("says that a key was left out of a fact", () => {
    const content = { id: "m", secretsMasked: { count: 1, detectors: ["secret.github-token"] } };
    expect(savedInTurn([{ id: "1", name: "remember", ok: true, content }])).toBe(
      "What Omega saved holds no key and no password: it left them out.",
    );
    expect(
      savedInTurn([{ id: "1", name: "remember", ok: true, content: { id: "m" } }]),
    ).toBeUndefined();
  });

  it("says which rule was saved and how far it goes, and nothing about keys", () => {
    const words = "always ask me before you change anything in the folder src";
    const rule = { name: "r1", number: 1, words, project: "p", places: ["src"] } as unknown as Rule;
    const saved = (more: object) =>
      savedInTurn([
        {
          id: "1",
          name: "remember",
          ok: true,
          content: { id: "r1", rule: words, said: savedRuleLine(rule, true), ...more },
        },
      ]);
    const line = `✓ Rule for this project: ${words}.\nOmega asks before a change in src that it can see coming; a script or program that it runs can still change files there.\n/memory shows your rules and takes one away.`;
    expect(saved({ asksBeforeChangesIn: ["src"] })).toBe(line);
    expect(
      saved({ asksBeforeChangesIn: ["src"], secretsMasked: { count: 1, detectors: ["x"] } }),
    ).toBe(`${line}\nWhat Omega saved holds no key and no password: it left them out.`);
  });
});
