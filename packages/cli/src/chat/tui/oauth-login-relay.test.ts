import { describe, expect, it } from "vitest";
import { TERMS_DECLINED_LINE, createOAuthLoginGate, createOAuthLoginRelay, createTuiOAuthLoginIo, type SubscriptionTermsRequest } from "./oauth-login-relay.js";

describe("createOAuthLoginRelay", () => {
  it("forwards each non-empty write, trailing whitespace trimmed, and never throws", () => {
    const lines: string[] = [];
    const io = createOAuthLoginRelay((line) => lines.push(line));
    expect(io.stdout.write("paste this URL:\n  https://example.test/authorize?x=1\n")).toBe(true);
    expect(io.stdout.write("\n  \n")).toBe(true);
    expect(lines).toEqual(["paste this URL:\n  https://example.test/authorize?x=1"]);
    const throwing = createOAuthLoginRelay(() => { throw new Error("render failed"); });
    expect(() => throwing.stdout.write("x")).not.toThrow();
  });
});

describe("createOAuthLoginGate", () => {
  it("admits one browser login at a time and frees the slot on end()", () => {
    const gate = createOAuthLoginGate();
    expect(gate.begin("anthropic")).toBeUndefined();
    expect(gate.begin("openai")).toContain("anthropic browser login is already waiting");
    gate.end();
    expect(gate.begin("openai")).toBeUndefined();
  });
});

describe("createTuiOAuthLoginIo (X03: the terms are asked on the TUI's card, never refused for want of a terminal)", () => {
  const NOTICE = "the notice, unwrapped";
  const QUESTION = "\n  ⚠ the notice, unwrapped\n    Type 'yes' to acknowledge and continue: ";

  it("is interactive (isTty) and answers the terms question from the card: yes on acknowledge, then onProceed once", async () => {
    const asked: SubscriptionTermsRequest[] = [];
    const events: string[] = [];
    const login = createTuiOAuthLoginIo({
      vendor: "openai",
      emit: (line) => events.push(`line:${line}`),
      hooks: {
        confirmTerms: async (request) => { asked.push(request); events.push("card"); return true; },
        onProceed: () => events.push("proceed"),
      },
    });
    expect(login.io.isTty).toBe(true);
    expect(await login.io.prompt(QUESTION, { notice: NOTICE })).toBe("yes");
    expect(asked).toEqual([{ vendor: "openai", notice: NOTICE }]);
    login.proceed();
    login.io.stdout.write("Opening your browser to authorize.\n");
    expect(events).toEqual(["card", "proceed", "line:Opening your browser to authorize."]);
    expect(login.declined()).toBe(false);
  });

  it("going back on the card answers no, marks it declined, says nothing more and never proceeds", async () => {
    const lines: string[] = [];
    let proceeded = 0;
    const login = createTuiOAuthLoginIo({
      vendor: "openai",
      emit: (line) => lines.push(line),
      hooks: { confirmTerms: async () => false, onProceed: () => { proceeded += 1; } },
    });
    expect(await login.io.prompt(QUESTION, { notice: NOTICE })).toBe("no");
    login.io.stdout.write("    Not acknowledged; nothing changed.\n");
    expect(login.declined()).toBe(true);
    expect(lines).toEqual([]);
    expect(proceeded).toBe(0);
    expect(TERMS_DECLINED_LINE).toBe("Subscription terms not acknowledged; nothing changed.");
  });

  it("with no card to ask on (no hooks) or a card that fails, the terms are declined, fail-closed", async () => {
    const bare = createTuiOAuthLoginIo({ vendor: "openai", emit: () => {} });
    expect(await bare.io.prompt(QUESTION, { notice: NOTICE })).toBe("no");
    expect(bare.declined()).toBe(true);
    const failing = createTuiOAuthLoginIo({ vendor: "openai", emit: () => {}, hooks: { confirmTerms: async () => { throw new Error("unmounted"); } } });
    expect(await failing.io.prompt(QUESTION, { notice: NOTICE })).toBe("no");
    expect(failing.declined()).toBe(true);
  });

  it("answers only the terms question: any other question gets an empty answer and shows no card", async () => {
    let asked = 0;
    const login = createTuiOAuthLoginIo({ vendor: "openai", emit: () => {}, hooks: { confirmTerms: async () => { asked += 1; return true; } } });
    expect(await login.io.prompt("Paste your openai API key (input hidden): ", { masked: true })).toBe("");
    expect(asked).toBe(0);
    expect(login.declined()).toBe(false);
  });

  it("proceed() for terms acknowledged earlier fires onProceed once, and a throwing onProceed is contained", () => {
    let proceeded = 0;
    const login = createTuiOAuthLoginIo({ vendor: "openai", emit: () => {}, hooks: { onProceed: () => { proceeded += 1; throw new Error("render failed"); } } });
    expect(() => { login.proceed(); login.proceed(); }).not.toThrow();
    expect(proceeded).toBe(1);
  });
});
