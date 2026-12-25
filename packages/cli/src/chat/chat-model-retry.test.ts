/** A script asks again for an answer that broke off part-way. The stand-ins are described in chat-model-retry.test-helper.ts. */
import { type ModelProvider, type ModelRequest, ModelStreamInterruptedError } from "@omega/core";
import { describe, expect, it } from "vitest";
import { sendOnceAfterText, withLineModelRetry } from "./chat-model-retry.js";
import {
  LINE_SURFACES,
  MORE,
  PART,
  times,
  VENDOR_NAMES,
  WHOLE,
  world,
} from "./chat-model-retry.test-helper.js";

const CUT_AFTER_TEXT = ["end after text", "drop after text", "stall after text"] as const;

describe("a script asks again for an answer that broke off part-way", { timeout: 60_000 }, () => {
  // Bedrock is asked once after text, in a script too: "what a Bedrock chat sends again" (tui/bedrock-chat.test.ts).
  for (const vendor of VENDOR_NAMES.filter((name) => name !== "bedrock"))
    for (const [surface, ask] of Object.entries(LINE_SURFACES))
      for (const cut of CUT_AFTER_TEXT) {
        it(`${vendor}, ${surface}: ${cut} is sent again up to --max-retries times`, async () => {
          for (const retries of [0, 1, 2]) {
            const chat = world(vendor, [cut]);
            const { code } = await ask(chat, ["--max-retries", String(retries)]);
            expect(chat.sent(), `--max-retries ${retries}`).toBe(retries + 1);
            expect(code).toBe(1);
          }
          const chat = world(vendor, [cut, cut, cut, "whole"]);
          const { code, out, err } = await ask(chat, []);
          // Without a number, an answer that goes silent twice in a row ends the message.
          if (cut === "stall after text") {
            expect([chat.sent(), code, out.includes(WHOLE)]).toEqual([2, 1, false]);
            expect(chat.waits.map(Math.round)).toEqual([500]);
            return;
          }
          expect(chat.sent()).toBe(4);
          expect(code).toBe(0);
          expect(out).toContain(WHOLE);
          expect(times(out, PART)).toBe(surface === "--json" ? 0 : 3);
          expect(times(err, "the answer was cut off")).toBe(surface === "--json" ? 0 : 3);
          expect(chat.waits.map(Math.round)).toEqual([500, 1_000, 2_000]);
        });

        it(`${vendor}, ${surface}: ${cut} shares one count and its waits with refused requests`, async () => {
          for (const replies of [
            [503, cut, 500],
            [cut, 503],
            ["end after headers", ...(cut === "stall after text" ? [cut] : [cut, cut]), 429],
          ] as const) {
            const chat = world(vendor, replies);
            expect((await ask(chat, [])).code).toBe(1);
            // An answer that went silent comes on top of the default count, and so does one with nothing in it.
            const empty = replies[0] === "end after headers" ? 1 : 0;
            const silent = cut === "stall after text" ? 1 : 0;
            expect(chat.sent(), replies.join(", then ")).toBe(4 + empty + silent);
            const waits = chat.waits.slice(empty, empty + 3);
            expect(waits.map(Math.round), replies.join(", then ")).toEqual([500, 1_000, 2_000]);
          }
        });
      }

  for (const vendor of VENDOR_NAMES.filter((name) => name !== "bedrock"))
    for (const [surface, ask] of Object.entries(LINE_SURFACES)) {
      const cut = "drop after thinking";
      it(`${vendor}, ${surface}: ${cut}, before any text, is sent again up to --max-retries times`, async () => {
        for (const retries of [0, 1, 2, 3]) {
          const chat = world(vendor, [cut]);
          const { code } = await ask(chat, ["--max-retries", String(retries)]);
          expect(chat.sent(), `--max-retries ${retries}`).toBe(retries + 1);
          expect(code).toBe(1);
        }
        for (const replies of [
          [cut, "whole"],
          [cut, cut, "whole"],
          [cut, cut, cut, "whole"],
          [cut, 503, cut, "whole"],
          [503, cut, 429, "whole"],
          [cut, "drop after text", cut, "whole"],
        ] as const) {
          const chat = world(vendor, replies);
          const { code, out } = await ask(chat, []);
          expect(chat.sent(), replies.join(", then ")).toBe(replies.length);
          expect(code).toBe(0);
          expect(out).toContain(WHOLE);
        }
      });
    }

  it("a request that went silent does not use up one of the default tries, only one of a number", async () => {
    const replies = ["stall after headers", 503, 503, 503, "whole"] as const;
    for (const isTty of [false, true]) {
      const chat = world("openrouter", replies);
      const { out } = await chat.line([], ["one\n"], isTty, isTty);
      expect(chat.sent()).toBe(5);
      expect(out).toContain(WHOLE);
      const counted = world("openrouter", replies);
      await counted.line(["--max-retries", "3"], ["one\n"], isTty, isTty);
      expect(counted.sent()).toBe(4);
    }
  });

  it("a rate limit after a cut answer is waited out as long as the vendor asks, up to a minute", async () => {
    const limited = (wait: string) => ({ status: 429, message: "slow down", wait });
    for (const vendor of ["anthropic", "openrouter"] as const) {
      const chat = world(vendor, ["drop after thinking", limited("4"), "whole"]);
      expect((await chat.line([])).code).toBe(0);
      expect(chat.sent()).toBe(3);
      expect(chat.waits.at(-1)).toBeGreaterThanOrEqual(4_000);
      const tooLong = world(vendor, ["drop after thinking", limited("3600"), "whole"]);
      expect((await tooLong.line([])).code).toBe(1);
      expect(tooLong.sent()).toBe(2);
    }
  });

  it("piped input: each question is asked again on its own", async () => {
    const cut = "drop after text";
    const chat = world("openrouter", [cut, "whole", cut, "whole"]);
    const { code, out } = await chat.line([], ["one\n", "two\n"]);
    expect(code).toBe(0);
    expect(chat.sent()).toBe(4);
    expect(times(out, WHOLE)).toBe(2);
    expect(chat.lastBody()).not.toContain(PART);
  });

  describe("a cut answer from a provider that", () => {
    /** How often a script asks a provider whose every answer breaks off part-way with `error`. */
    async function asked(id: string, error: object = {}, metadata?: ModelRequest["metadata"]) {
      let sends = 0;
      const provider: ModelProvider = {
        id,
        supports: ["text"],
        route: { providerId: id, endpointId: "chat", modelId: "m" },
        generate: async () => ({ content: WHOLE }),
        async *stream() {
          sends += 1;
          yield { kind: "model.stream.delta", content: PART };
          const cut = new ModelStreamInterruptedError(id, "chat.completions", "finish_reason");
          throw Object.assign(cut, error);
        },
      };
      sendOnceAfterText(provider);
      const asking = withLineModelRetry(provider, 3, { script: true, sleep: async () => {} });
      const request = { messages: [], ...(metadata && { metadata }) } as unknown as ModelRequest;
      const read = async () => {
        for await (const _ of asking.stream!(request));
      };
      await expect(read()).rejects.toThrow("the answer is incomplete");
      return sends;
    }
    it("says nothing against it is asked again, up to --max-retries times", async () => {
      expect(await asked("openrouter")).toBe(4);
    });
    it("is the gateway is not asked again: it may have charged for the part", async () => {
      expect(await asked("gateway")).toBe(1);
    });
    it("says the request must not be repeated is not asked again", async () => {
      expect(await asked("openrouter", { replaySafe: false })).toBe(1);
    });
    it("was asked for something that may be done only once is not asked again", async () => {
      expect(await asked("openrouter", {}, { idempotent: false })).toBe(1);
      expect(await asked("openrouter", {}, { idempotent: true })).toBe(4);
    });
  });
  it("a line chat at a terminal keeps the part and does not ask again", async () => {
    const chat = world("openrouter", ["drop after text", "whole"]);
    const { out } = await chat.line([], ["one\n"], true);
    expect(chat.sent()).toBe(1);
    expect(out).toContain(PART);
    expect(out).toContain("The connection dropped before the answer was complete.");
  });

  for (const [ends, stdoutIsTty, stdinIsTty, sent] of [
    ["typed at a terminal, its output in a pipe or a file", false, true, 2],
    ["piped input, shown at a terminal", true, false, 2],
    ["typed and shown at a terminal", true, true, 1],
  ] as const)
    it(`a line chat ${ends}: a cut answer is ${sent === 2 ? "asked for again" : "kept as it is"}`, async () => {
      for (const vendor of ["openrouter", "anthropic"] as const) {
        const chat = world(vendor, ["drop after text", "whole"]);
        const typed = ["one\n"];
        const { out } = await chat.line(["--max-retries", "1"], typed, stdoutIsTty, stdinIsTty);
        expect(chat.sent(), vendor).toBe(sent);
        expect(out.includes(WHOLE), vendor).toBe(sent === 2);
      }
    });

  it("the --json record holds only the whole answer, and --events withdraws the part", async () => {
    const replies = ["drop after more text", "whole"] as const;
    const { out: record } = await world("anthropic", replies).line(["--json"]);
    expect(JSON.parse(record)).toMatchObject({ content: WHOLE });
    expect(record).not.toContain(PART);

    const { out } = await world("anthropic", replies).line(["--json", "--events"]);
    const rows = out
      .trim()
      .split("\n")
      .map((row) => JSON.parse(row) as { type: string });
    const types = rows.map((row) => row.type);
    expect(types.filter((type) => type === "model.retracted")).toHaveLength(1);
    expect(types.filter((type) => type === "run.retry")).toHaveLength(1);
    // Both requests are paid, so both are counted.
    expect(rows.at(-2)).toMatchObject({ type: "turn.completed", usage: { inputTokens: 10 } });
    expect(rows.at(-1)).toMatchObject({ type: "run.finished", output: WHOLE });
  });

  it("when every answer breaks off, the longest part is kept", async () => {
    const chat = world("openrouter", ["drop after more text", "drop after text", "whole"]);
    const { code } = await chat.line(["--max-retries", "1"], ["hello\n", "continue\n"]);
    expect(code).toBe(0); // "continue" was answered
    expect(chat.sent()).toBe(3);
    expect(chat.lastBody()).toContain(PART + MORE);
  });
});
