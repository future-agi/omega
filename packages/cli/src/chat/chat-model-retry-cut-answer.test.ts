/** An answer cut after some text: what replaces it, what stays, and what the chat says about it. */
import { describe, expect, it, vi } from "vitest";
import {
  MORE,
  PART,
  type Reply,
  times,
  VENDOR_NAMES,
  type VendorName,
  WHOLE,
  world,
} from "./chat-model-retry.test-helper.js";

describe("an answer cut after some text", { timeout: 60_000 }, () => {
  const NOTICE =
    "Connection dropped mid-reply; the partial reply was withdrawn and is being sent again.";
  const CARD = [
    "Message failed: the connection dropped before the answer was complete.",
    'The part shown above is kept. Type "continue" to go on from there, or /retry to ask again.',
  ].join("\n");
  /** Anthropic runs its web tools inside the answer, so a cut one is asked for again only while they are off. */
  const cut = (vendor: VendorName, replies: readonly Reply[]) => {
    vi.stubEnv("OMEGA_ANTHROPIC_SERVER_TOOLS", "off");
    return world(vendor, replies);
  };
  it("anthropic, full screen: with its own web tools on it is sent once and the part stays", async () => {
    const chat = world("anthropic", ["drop after text", "whole"]);
    const { out } = await chat.fullScreen([]);
    expect(chat.sent()).toBe(1);
    expect(out).toContain(`${PART}\n${CARD}`);
  });
  for (const vendor of VENDOR_NAMES) {
    it(`${vendor}, full screen: one new answer takes its place`, async () => {
      const chat = cut(vendor, ["drop after text", "whole"]);
      const { out } = await chat.fullScreen([]);
      expect(chat.sent()).toBe(2);
      expect(out).toContain(NOTICE);
      expect(times(out, WHOLE)).toBe(1);
      expect(out).not.toContain(PART);
    });
    it(`${vendor}, full screen: with --max-retries 0 it is sent once and the part stays`, async () => {
      const chat = cut(vendor, ["drop after text", "whole"]);
      const { out } = await chat.fullScreen(["--max-retries", "0"]);
      expect(chat.sent()).toBe(1);
      expect(out).toContain(`${PART}\n${CARD}`);
    });
    it(`${vendor}, full screen: an answer that went silent is replaced, not followed`, async () => {
      const chat = cut(vendor, ["stall after text", "whole"]);
      const { out } = await chat.fullScreen([]);
      expect(chat.sent()).toBe(2);
      expect(times(out, WHOLE)).toBe(1);
      expect(out).not.toContain(PART);
    });
    for (const replies of [
      ["drop after more text", "drop after text"],
      ["drop after text", "drop after more text"],
    ] as const)
      it(`${vendor}, full screen: ${replies.join(", then ")} is sent twice and the longer part stays`, async () => {
        const chat = cut(vendor, [...replies, "whole"]);
        const { out } = await chat.fullScreen([]);
        expect(chat.sent()).toBe(2);
        expect(out).toContain(`${PART}${MORE}\n${CARD}`);
        expect(times(out, PART)).toBe(1);
      });
    it(`${vendor}, full screen: the part comes back when the new request is refused`, async () => {
      const chat = cut(vendor, ["drop after text", 500]);
      const { out } = await chat.fullScreen(["--max-retries", "1"]);
      expect(chat.sent()).toBe(2);
      expect(times(out, PART)).toBe(1);
      expect(out).toContain("Message failed");
    });
    it(`${vendor}, line mode: says that the connection dropped and how to go on`, async () => {
      const oneShot = await world(vendor, ["drop after text"]).line([]);
      expect(oneShot.code).toBe(1);
      // Stdout ends as 1.9.0 ended it: a script may look for this text.
      expect(oneShot.out).toMatch(
        /\n {2}✗ The message failed: .+\n {2}Fix: .+, then run this command again\.\n {2}The message is saved in session (\S+)\. After the fix, `omega chat --session \1 .+` reopens it\.\n/u,
      );
      expect(oneShot.out).not.toContain("The connection dropped");
      expect(oneShot.err).toContain("The connection dropped before the answer was complete.");
      expect(oneShot.err).toMatch(
        /Next: To go on from the part that arrived, run `omega chat --session \S+ .*"continue"`/u,
      );
      const session = await world(vendor, ["drop after text"]).line([], ["hello\n", "/exit\n"]);
      expect(session.out).toContain("Use /retry --json to preview the last request.");
      expect(session.out).not.toContain("The connection dropped");
      const said = session.err.replace(/\s+/gu, " ");
      expect(said).toContain("The connection dropped before the answer was complete.");
      expect(said).toContain('Type "continue" to go on from there, or /retry to ask again.');
      const { out } = await world(vendor, ["drop after text"]).line(["--json"]);
      expect(out).toContain('"kind":"connection-dropped"');
    });
  }
  it("full screen: a cut before any text says so too, and how to ask again", async () => {
    const chat = world("openrouter", ["end after start"]);
    const { out } = await chat.fullScreen(["--max-retries", "0"]);
    expect(chat.sent()).toBe(1);
    expect(out).toContain(`${CARD.split("\n")[0]}\nUse /retry to ask again.`);
  });
  // The stall guard counts its own resend, so these say what stays, not how often the request was sent.
  for (const replies of [
    ["stall after more text", "stall after text"],
    ["stall after more text", "drop after text"],
    ["drop after more text", "stall after text"],
  ] as const)
    it(`full screen: ${replies.join(", then ")} leaves the longer part, once`, async () => {
      const { out } = await cut("openrouter", replies).fullScreen([]);
      expect(out).toContain(`${PART}${MORE}\nMessage failed: `);
      expect(times(out, PART)).toBe(1);
      expect(out).toContain("The part shown above is kept.");
    });
  it("the next message of a session goes out with the part that was kept", async () => {
    const chat = world("openrouter", ["drop after text", "whole"]);
    await chat.line([], ["hello\n", "continue\n", "/exit\n"], true);
    expect(chat.sent()).toBe(2);
    expect(chat.lastBody()).toContain(PART);
  });
});

describe("a script asks again for an answer that broke off part-way", { timeout: 60_000 }, () => {
  it("a script: an answer that went silent after some text does not use up one of the default tries", async () => {
    const stall = "stall after text";
    for (const vendor of ["openrouter", "anthropic"] as const) {
      for (const replies of [
        [503, 503, stall, 503, "whole"],
        [stall, 503, 503, 503, "whole"],
        [503, 503, 503, stall, "whole"],
        ["drop after thinking", 503, 503, stall, "whole"],
      ] as const) {
        const chat = world(vendor, replies);
        const { out } = await chat.line([]);
        expect(chat.sent(), `${vendor}: ${replies.join(", then ")}`).toBe(5);
        expect(out).toContain(WHOLE);
        const counted = world(vendor, replies);
        await counted.line(["--max-retries", "3"]);
        expect(counted.sent()).toBe(4);
      }
    }
  });
  it("an answer that goes silent twice in a row ends the message, as a silence of minutes each time", async () => {
    const stall = "stall after text";
    for (const vendor of ["openrouter", "anthropic"] as const) {
      const silent = world(vendor, [stall]);
      const { err } = await silent.line([]);
      expect(silent.sent(), vendor).toBe(2);
      expect(err).toContain("The provider stopped answering twice");
      const counted = world(vendor, [stall]);
      await counted.line(["--max-retries", "3"]);
      expect(counted.sent(), `${vendor}, a number`).toBe(4);
      for (const between of [503, 429, "drop after text"] as const) {
        const chat = world(vendor, [stall, between, stall, "whole"]);
        expect((await chat.line([])).out, `${vendor}: ${between} in between`).toContain(WHOLE);
        expect(chat.sent()).toBe(4);
      }
    }
  });
});
