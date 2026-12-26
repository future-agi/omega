import { describe, expect, it, vi } from "vitest";
import { browserConsequentialConfirmer } from "./browser-approval-posture.js";
import { requestChatConfirmation } from "./approval-gate.js";
import type { ChatCommandIo } from "../chat-command.js";
import type { ChatConfirmRequest } from "./types.js";

describe("browserConsequentialConfirmer", () => {
  const request = { tool: "browser_click", reason: 'submit control; name matches "pay"', origin: "https://shop.example" };

  it("asks the person through the confirmation channel, at high risk, naming the tool, the origin and the reason", async () => {
    const asked: ChatConfirmRequest[] = [];
    const confirmer = browserConsequentialConfirmer(() => async (card) => { asked.push(card); return true; });
    await expect(confirmer(request)).resolves.toBe(true);
    expect(asked).toEqual([{
      command: 'browser_click on https://shop.example: submit control; name matches "pay"',
      risk: "high",
      factor: "browser_consequential",
      yes: {
        title: "go on with this click on shop.example",
        isSaid: true,
        because: "it sends a form and its name says “pay”"
      },
      grants: []
    }]);
  });

  it("leaves the origin out when the page has none", async () => {
    const asked: ChatConfirmRequest[] = [];
    const confirmer = browserConsequentialConfirmer(() => async (card) => { asked.push(card); return true; });
    await confirmer({ tool: "browser_press_key", reason: "form with a password field" });
    expect(asked[0]!.command).toBe("browser_press_key: form with a password field");
  });

  it("is a refusal when the person declines, or when the answer is anything but true", async () => {
    for (const answer of [false, undefined, "yes", 1, null]) {
      const confirmer = browserConsequentialConfirmer(() => async () => answer as unknown as boolean);
      await expect(confirmer(request)).resolves.toBe(false);
    }
  });

  it("fails closed with no way to ask: no confirmation channel, or one that throws", async () => {
    await expect(browserConsequentialConfirmer(() => undefined)(request)).resolves.toBe(false);
    const broken = browserConsequentialConfirmer(() => async () => { throw new Error("no tty"); });
    await expect(broken(request)).resolves.toBe(false);
  });

  it("reads the channel when it asks, so a surface that attaches its confirmation later is used", async () => {
    let channel: ((card: ChatConfirmRequest) => Promise<boolean>) | undefined;
    const confirmer = browserConsequentialConfirmer(() => channel);
    await expect(confirmer(request)).resolves.toBe(false);
    const attached = vi.fn(async () => true);
    channel = attached;
    await expect(confirmer(request)).resolves.toBe(true);
    expect(attached).toHaveBeenCalledOnce();
  });
});

describe("the line-mode chat's confirmer (requestChatConfirmation on the prompt io, as chat-command wires it)", () => {
  const request = { tool: "browser_click", reason: 'submit control; name matches "pay"', origin: "https://shop.example" };
  const lineModeConfirmer = (io: ChatCommandIo, isTty: boolean) =>
    browserConsequentialConfirmer(() => (card) => requestChatConfirmation(io, isTty, card));
  const io = (answer: string | undefined, written: string[]): ChatCommandIo => ({
    stdout: { write: (chunk: string) => { written.push(chunk); return true; } } as unknown as NodeJS.WriteStream,
    ...(answer !== undefined ? { readControlLine: async () => answer } : {})
  }) as unknown as ChatCommandIo;

  it("is refused unattended: no TTY and no confirm handler", async () => {
    const written: string[] = [];
    await expect(lineModeConfirmer(io("o", written), false)(request)).resolves.toBe(false);
    expect(written).toEqual([]);
  });

  it("on a TTY it shows the card naming the tool and reason, and a line answer decides", async () => {
    const written: string[] = [];
    await expect(lineModeConfirmer(io("o", written), true)(request)).resolves.toBe(true);
    const card = written.join("");
    expect(card).toContain("browser_click");
    expect(card).toContain("pay");
    expect(card).toContain("Choice: [o] once / [d] deny (default: deny)");
    for (const answer of ["", "d", "n", "maybe", "y", "yes", "s", "session"]) {
      const denied: string[] = [];
      await expect(lineModeConfirmer(io(answer, denied), true)(request), JSON.stringify(answer)).resolves.toBe(false);
      expect(denied.join("").includes("Denied: no valid choice entered. The action did not run.")).toBe(!["d", "n"].includes(answer));
    }
  });
});
