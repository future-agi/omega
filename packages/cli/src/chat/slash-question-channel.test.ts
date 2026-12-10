import { describe, expect, it } from "vitest";
import {
  createSlashQuestionChannel,
  isSlashQuestionCancelled,
  slashQuestionHint,
  tuiSlashQuestionOf,
} from "./slash-question-channel.js";
import { runChatSetupWizard } from "./setup-wizard.js";

function channelOverBuffer(buffer: string[]) {
  return createSlashQuestionChannel({
    readPrompt: () => {
      const text = buffer.join("");
      buffer.length = 0;
      return text;
    },
  });
}

describe("createSlashQuestionChannel", () => {
  it("publishes the text written since the last question as the prompt", async () => {
    const buffer: string[] = [];
    const channel = channelOverBuffer(buffer);
    const seen: (string | undefined)[] = [];
    channel.onChange((question) => seen.push(question?.prompt));

    buffer.push("  stage 1/5\n", "    Provider [echo] › ");
    const first = channel.ask();
    expect(seen[0]).toBe("  stage 1/5\n    Provider [echo] › ");
    expect(channel.pending()).toBeDefined();

    channel.answer("vertex");
    expect(await first).toBe("vertex");
    // Closing publishes `undefined`, which is what tells the surface to release the composer.
    expect(seen[1]).toBeUndefined();
    expect(channel.pending()).toBeUndefined();

    // The buffer was drained, so the SECOND question carries only the second prompt.
    buffer.push("    Model [echo] › ");
    const second = channel.ask();
    expect(seen[2]).toBe("    Model [echo] › ");
    channel.answer("");
    expect(await second).toBe("");
  });

  it("refuses a second concurrent question rather than losing one", async () => {
    const channel = channelOverBuffer([]);
    const first = channel.ask();
    await expect(channel.ask()).rejects.toThrow(/already open/u);
    channel.answer("x");
    expect(await first).toBe("x");
  });

  it("cancel rejects the open question AND every later one", async () => {
    const channel = channelOverBuffer([]);
    const first = channel.ask();
    expect(channel.cancel()).toBe(true);
    await expect(first).rejects.toSatisfy(isSlashQuestionCancelled);
    // The latch is what stops a 20-question wizard from opening 19 more prompts as it unwinds.
    await expect(channel.ask()).rejects.toSatisfy(isSlashQuestionCancelled);
  });

  it("reset re-arms the channel for the next command", async () => {
    const channel = channelOverBuffer([]);
    void channel.ask().catch(() => undefined);
    channel.cancel();
    channel.reset();
    const next = channel.ask();
    expect(channel.pending()).toBeDefined();
    channel.answer("ok");
    expect(await next).toBe("ok");
  });

  it("reset settles an open question instead of orphaning its promise", async () => {
    const channel = channelOverBuffer([]);
    const stranded = channel.ask();
    channel.reset();
    await expect(stranded).rejects.toSatisfy(isSlashQuestionCancelled);
    // And the channel is usable immediately: reset re-arms, it does not latch.
    const next = channel.ask();
    channel.answer("ok");
    expect(await next).toBe("ok");
  });

  it("rejects a retired question's answer and cancellation without touching its successor", async () => {
    const channel = channelOverBuffer([]);
    const first = channel.ask();
    const retired = channel.pending()!.id;
    expect(channel.cancel(retired)).toBe(true);
    await expect(first).rejects.toSatisfy(isSlashQuestionCancelled);
    channel.reset();
    const second = channel.ask();
    const current = channel.pending()!.id;
    expect(channel.answer("stale", retired)).toBe(false);
    expect(channel.cancel(retired)).toBe(false);
    expect(channel.pending()?.id).toBe(current);
    expect(channel.answer("fresh", current)).toBe(true);
    await expect(second).resolves.toBe("fresh");
  });

  it("cancel and answer report false when nothing is open", () => {
    const channel = channelOverBuffer([]);
    expect(channel.cancel()).toBe(false);
    expect(channel.answer("x")).toBe(false);
  });
});

describe("tuiSlashQuestionOf", () => {
  it("narrows an attached channel and rejects anything else", () => {
    const channel = channelOverBuffer([]);
    const { pending, answer, cancel, onChange } = channel;
    const surface = { pending, answer, cancel, onChange };
    expect(tuiSlashQuestionOf({ slashQuestions: surface })).toBe(surface);
    expect(tuiSlashQuestionOf({})).toBeUndefined();
    expect(tuiSlashQuestionOf(undefined)).toBeUndefined();
    expect(tuiSlashQuestionOf({ slashQuestions: { ask: () => undefined } })).toBeUndefined();
  });
});

describe("the wizard over the channel", () => {
  // End to end through the REAL wizard: one prompt at a time, and a cancel that writes nothing.
  const wizardInput = (answerSource: AsyncIterator<string>, write: (value: string) => void) => ({
    write,
    answerSource,
    workspaceRoot: "/nonexistent-workspace-for-this-test",
    projectId: "proj",
    config: {},
    backend: "echo",
    model: "echo",
    maxRetries: 3,
    plain: false,
    learningEnabled: false,
    preactionDeny: false,
    tokenBudget: undefined,
    costBudgetUsd: undefined,
    hasMcpServers: false,
  });

  function sourceOverChannel(channel: ReturnType<typeof channelOverBuffer>): AsyncIterator<string> {
    // The same shape `setup-surface.ts` builds: a cancellation ENDS the stream instead of throwing.
    return (async function* () {
      while (true) {
        let line: string;
        try {
          line = await channel.ask();
        } catch (error) {
          if (isSlashQuestionCancelled(error)) { return; }
          throw error;
        }
        yield line;
      }
    })()[Symbol.asyncIterator]() as AsyncIterator<string>;
  }

  it("asks one question at a time and never opens two at once", async () => {
    const buffer: string[] = [];
    const channel = channelOverBuffer(buffer);
    const opened: string[] = [];
    let concurrent = 0;
    let maxConcurrent = 0;
    channel.onChange((question) => {
      if (question !== undefined) {
        opened.push(question.prompt);
        concurrent += 1;
        maxConcurrent = Math.max(maxConcurrent, concurrent);
        // Answer asynchronously, the way a keystroke would.
        queueMicrotask(() => { concurrent -= 1; channel.answer(""); });
      }
    });
    const result = await runChatSetupWizard(wizardInput(sourceOverChannel(channel), (v) => buffer.push(v)));
    expect(maxConcurrent).toBe(1);
    expect(opened.length).toBeGreaterThan(5);
    // The first question carries the wizard's header AND its first prompt — nothing else.
    expect(opened[0]).toContain("stage 1/5");
    expect(opened[0]).toContain("Provider/backend");
    expect(opened[0]).not.toContain("stage 2/5");
    // Every answer was empty ⇒ defaults ⇒ the final "Write this config" default is no.
    expect(result.wrote).toBe(false);
  }, 20000);

  it("cancelling mid-flow writes nothing and returns the wizard's own decline receipt", async () => {
    const buffer: string[] = [];
    const channel = channelOverBuffer(buffer);
    let answered = 0;
    channel.onChange((question) => {
      if (question === undefined) { return; }
      queueMicrotask(() => {
        answered += 1;
        if (answered >= 2) { channel.cancel(); return; }
        channel.answer("echo");
      });
    });
    const result = await runChatSetupWizard(wizardInput(sourceOverChannel(channel), (v) => buffer.push(v)));
    expect(result.wrote).toBe(false);
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("declined");
  }, 20000);
});

describe("slashQuestionHint", () => {
  it("names both resolving keys and the write guarantee", () => {
    expect(slashQuestionHint()).toContain("⏎");
    expect(slashQuestionHint()).toContain("esc");
    expect(slashQuestionHint()).toContain("nothing is written");
  });
});
