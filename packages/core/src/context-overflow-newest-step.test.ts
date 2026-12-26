/** A step that is too long for the model's window by itself: one long file, or many results at once. */
import { describe, expect, it } from "vitest";

import { ContextOverflowGuard, type ContextOverflowRequest } from "./context-overflow-guard.js";
import { noteToolMessage } from "./context-dropped-digest.js";
import { ModelProviderHttpError } from "./model-provider-http-error.js";
import type { ModelLimits } from "./model-registry/capabilities.js";
import type { Message } from "./types.js";

const LIMITS: ModelLimits = { contextTokens: { value: 16_000, source: "catalog" } }; // the budget is 12,000
const LEFT_OUT =
  /\n\[(\d+) characters are left out here, the whole is too long for the model's context window(.*)\]\n/;

/** A run whose system prompt and tools take about 4,000 tokens. */
class Run {
  readonly transcript: Message[] = [
    { role: "system", content: "s".repeat(16_000) },
    { role: "user", content: "Write to every customer." },
  ];
  private calls = 0;

  /** One step with a call for each result. */
  step(
    name: string,
    results: readonly (string | Message["content"])[],
    readOnly = false,
  ): Message[] {
    const ids = results.map(() => `c${(this.calls += 1)}`);
    this.transcript.push({
      role: "assistant",
      content: "",
      toolCalls: ids.map((id) => ({ id, name, arguments: { to: id } })),
    });
    return results.map((content, index) => {
      const message: Message = { role: "tool", name, toolCallId: ids[index]!, content };
      noteToolMessage(message, { id: ids[index]!, name, ok: true, content: "" }, readOnly);
      this.transcript.push(message);
      return message;
    });
  }

  request(limits: ModelLimits | undefined): ContextOverflowRequest {
    return {
      providerId: "route",
      limits,
      messages: [...this.transcript],
      tools: [],
      run: { transcript: this.transcript, start: 2 },
    };
  }
}

const receipt = (n: number, length: number): string => `begin ${n} ${"r".repeat(length)} end ${n}`;
const results = (messages: readonly Message[]): string[] =>
  messages.filter(({ role }) => role === "tool").map(({ content }) => String(content));

describe("a step that is too long for the window by itself", () => {
  it("goes to the model with the beginning and the end of each of its results", () => {
    const run = new Run();
    for (let n = 0; n < 10; n += 1) run.step("send_mail", [receipt(n, 2_000)]);
    run.step(
      "send_mail",
      [0, 1, 2, 3, 4, 5].map((n) => receipt(n, 8_000)),
    );
    const fit = new ContextOverflowGuard().fit(run.request(LIMITS));
    expect(fit.trim?.fits).toBe(true);
    expect(fit.trim?.estimatedTokensAfter).toBeLessThanOrEqual(12_000);
    const newest = results(fit.messages).slice(-6);
    for (const [n, text] of newest.entries()) {
      expect(text.startsWith(`begin ${n} `)).toBe(true);
      expect(text.endsWith(` end ${n}`)).toBe(true);
      const [said, left, advice] = LEFT_OUT.exec(text)!;
      expect(text.length - said.length + Number(left)).toBe(receipt(n, 8_000).length);
      expect(advice).toBe(". The call ran: do not run it again to see them.");
    }
  });

  it("is one long file on the first step, of which the model can ask for a part", () => {
    const run = new Run();
    run.step("file_read", [receipt(1, 200_000)], true);
    const fit = new ContextOverflowGuard().fit(run.request(LIMITS));
    expect(fit.trim).toMatchObject({ receipted: 1, dropped: 0, fits: true });
    expect(LEFT_OUT.exec(results(fit.messages)[0]!)?.[2]).toBe(
      ": read it in smaller parts before you go on or say that all is done.",
    );
    // It may be read again, a mail that was sent may not.
    expect(fit.removedToolCallIds).toEqual(["c1"]);
  });

  it("gives up the longest only, and is sent the same way from then on", () => {
    const run = new Run();
    const [short, long] = run.step("send_mail", [receipt(1, 3_000), receipt(2, 60_000)]);
    const guard = new ContextOverflowGuard();
    const first = results(guard.fit(run.request(LIMITS)).messages);
    expect(first[0]).toBe(short!.content);
    expect(first[1]).toMatch(LEFT_OUT);
    run.step("send_mail", ["Queued."]);
    const second = guard.fit(run.request(LIMITS));
    expect(results(second.messages).slice(0, 2)).toEqual(first);
    expect(second.trim).toBeUndefined();
    // The run's own transcript keeps the whole of it.
    expect(run.transcript).toContain(long);
  });

  it("cuts what a call did before what was read", () => {
    const run = new Run();
    const [list] = run.step("file_read", [receipt(1, 12_000)], true);
    run.transcript.pop();
    run.transcript.pop();
    run.transcript.push({
      role: "assistant",
      content: "",
      toolCalls: ["c1", "c2"].map((id) => ({ id, name: "any", arguments: {} })),
    });
    const mail: Message = {
      role: "tool",
      name: "send_mail",
      toolCallId: "c2",
      content: receipt(2, 60_000),
    };
    run.transcript.push(list!, mail);
    const fit = new ContextOverflowGuard().fit(run.request(LIMITS));
    const [read, sent] = results(fit.messages);
    expect(read).toBe(list!.content);
    expect(sent).toMatch(LEFT_OUT);
    expect(fit.trim?.fits).toBe(true);
    expect(fit.removedToolCallIds).toEqual([]);
  });

  it("stays as it is while it fits, and when it holds a picture", () => {
    const run = new Run();
    run.step("send_mail", [receipt(1, 20_000)]);
    const request = run.request(LIMITS);
    expect(new ContextOverflowGuard().fit(request).messages).toBe(request.messages);
    const seen = new Run();
    seen.step("look", [
      [
        { type: "text", text: "p".repeat(90_000) },
        { type: "image", mimeType: "image/png", data: "" },
      ],
    ]);
    const picture = seen.request(LIMITS);
    expect(results(new ContextOverflowGuard().fit(picture).messages)).toEqual(
      results(picture.messages),
    );
  });

  it("is sent once more after the provider has said how much it reads", () => {
    const run = new Run();
    run.step(
      "send_mail",
      [0, 1, 2, 3, 4, 5].map((n) => receipt(n, 8_000)),
    );
    const guard = new ContextOverflowGuard();
    const request = run.request(undefined);
    expect(guard.fit(request).messages).toBe(request.messages);
    const refusal =
      "This model's maximum context length is 16000 tokens. However, your messages resulted in 18730 tokens. Please reduce the length of the messages.";
    const again = guard.refitAfterRejection(new ModelProviderHttpError(refusal, 400), request);
    expect(again?.trim).toMatchObject({ receipted: 6, fits: true });
    expect(results(again!.messages)).toHaveLength(6);
  });

  it("never splits a character", () => {
    for (const length of [30_000, 30_001]) {
      const run = new Run();
      run.step("file_read", [`${"a".repeat(length % 2)}${"\u{1F600}".repeat(length)}`], true);
      const [text] = results(new ContextOverflowGuard().fit(run.request(LIMITS)).messages);
      expect(text).toMatch(LEFT_OUT);
      expect(
        /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text!),
      ).toBe(false);
    }
  });
});
