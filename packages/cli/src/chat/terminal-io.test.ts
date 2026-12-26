import { AsyncLocalStorage } from "node:async_hooks";
import { setImmediate } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import {
  createChatInputCoordinator,
  createControlPromptSerializer,
  indentSubsequentLines,
  installInterruptTrigger,
  isRichChatMode,
  withControlPrompt,
  type ControlPromptSession,
  type SigintProcessLike
} from "./terminal-io.js";

async function* lines(values: readonly string[]): AsyncIterable<string> {
  for (const value of values) {
    yield value;
  }
}

describe("chat terminal IO helpers", () => {
  it("reads control lines from the active raw iterator before falling back to injected control input", async () => {
    const coordinator = createChatInputCoordinator({
      readControlLine: async () => "fallback"
    });
    coordinator.setActiveIterator(lines(["  yes\n"])[Symbol.asyncIterator]());

    await expect(withControlPrompt(coordinator.promptIo, {}, (session) => session.readLine(() => {}))).resolves.toBe("  yes");
    await expect(withControlPrompt(coordinator.promptIo, {}, (session) => session.readLine(() => {}))).resolves.toBeUndefined();

    const fallback = createChatInputCoordinator({
      readControlLine: async () => "fallback"
    });
    await expect(withControlPrompt(fallback.promptIo, {}, (session) => session.readLine(() => {}))).resolves.toBe("fallback");
  });

  it("exposes the active raw iterator as an async iterable for multiline assembly", async () => {
    const coordinator = createChatInputCoordinator({});
    coordinator.setActiveIterator(lines(["first", "second"])[Symbol.asyncIterator]());

    const seen: string[] = [];
    for await (const line of coordinator.activeLineIterable()) {
      seen.push(line);
    }

    expect(seen).toEqual(["first", "second"]);
  });

  it("installs a one-turn SIGINT handler only for interactive sessions", () => {
    let handler: (() => void) | undefined;
    const calls: string[] = [];
    const proc: SigintProcessLike = {
      once(event, nextHandler) {
        calls.push(`once:${event}`);
        handler = nextHandler;
      },
      removeListener(event, nextHandler) {
        calls.push(`remove:${event}:${nextHandler === handler}`);
      }
    };
    let interrupted = false;
    const teardown = installInterruptTrigger({ isTty: true }, () => {
      interrupted = true;
    }, proc);

    handler?.();
    teardown();

    expect(interrupted).toBe(true);
    expect(calls).toEqual(["once:SIGINT", "remove:SIGINT:true"]);

    installInterruptTrigger({ isTty: false }, () => {
      throw new Error("non-interactive sessions should not install SIGINT handlers");
    }, proc)();
    expect(calls).toEqual(["once:SIGINT", "remove:SIGINT:true"]);
  });

  it("resolves rich mode and indentation deterministically", () => {
    expect(isRichChatMode({ isTty: true }, false)).toBe(true);
    expect(isRichChatMode({ isTty: true }, true)).toBe(false);
    expect(isRichChatMode({ isTty: false }, false)).toBe(false);
    expect(indentSubsequentLines("a\nb\nc", "  ")).toBe("a\n  b\n  c");
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => { resolve = settle; });
  return { promise, resolve };
}

function manualInput(stamp?: (result: IteratorYieldResult<string>) => void) {
  let requested = deferred<void>();
  let answer: ((value: IteratorResult<string>) => void) | undefined;
  return {
    next() {
      const read = deferred<IteratorResult<string>>();
      expect(answer).toBeUndefined();
      answer = read.resolve;
      requested.resolve();
      return read.promise;
    },
    requested: () => requested.promise,
    deliver(value?: string) {
      const respond = answer;
      expect(respond).toBeDefined();
      answer = undefined;
      requested = deferred<void>();
      if (value === undefined) respond?.({ done: true, value });
      else {
        const result = { done: false, value } as const;
        stamp?.(result);
        respond?.(result);
      }
    }
  };
}

describe("control prompt ownership", () => {
  it("holds the slot over a multi-question session and preserves the queued submitter's context", async () => {
    const coordinator = createChatInputCoordinator({});
    const input = manualInput();
    coordinator.setActiveIterator(input);
    const output: (string | undefined)[] = [];
    const context = new AsyncLocalStorage<string>();
    const between = deferred<void>();
    const nextQuestion = deferred<void>();
    const interview = withControlPrompt(coordinator.promptIo, {}, async (session) => {
      const one = await session.readLine((origin) => output.push(origin));
      between.resolve();
      await nextQuestion.promise;
      const two = await session.readLine((origin) => output.push(origin));
      return [one, two];
    });
    await input.requested();
    const composer = coordinator.activeLineIterable()[Symbol.asyncIterator]().next();
    const lane = context.run("lane context", () => withControlPrompt(coordinator.promptIo, { origin: "lane A" }, (session) =>
      session.readLine((origin) => output.push(origin, context.getStore()))));
    expect(output).toEqual(["foreground"]);
    input.deliver("");
    await between.promise;
    expect(output).toEqual(["foreground"]);
    nextQuestion.resolve();
    await input.requested();
    expect(output).toEqual(["foreground", "foreground"]);
    input.deliver("next");
    await expect(interview).resolves.toEqual(["", "next"]);
    await input.requested();
    expect(output).toEqual(["foreground", "foreground", "lane A", "lane context"]);
    input.deliver("lane answer");
    await expect(lane).resolves.toBe("lane answer");
    await input.requested();
    input.deliver("next chat turn");
    await expect(composer).resolves.toEqual({ done: false, value: "next chat turn" });
    coordinator.close();
  });

  it("retires a cancelled read and a queued cancellation cannot render or consume input", async () => {
    const coordinator = createChatInputCoordinator({});
    const input = manualInput();
    coordinator.setActiveIterator(input);
    const first = new AbortController();
    const queued = new AbortController();
    const visible: string[] = [];
    const question = (origin: string, signal?: AbortSignal) => withControlPrompt(coordinator.promptIo, { origin, signal },
      (session) => session.readLine((label) => visible.push(label)));
    const old = question("old", first.signal);
    await input.requested();
    const skipped = question("queued", queued.signal);
    const fresh = question("fresh");
    queued.abort();
    first.abort();
    await expect(old).resolves.toBeUndefined();
    await expect(skipped).resolves.toBeUndefined();
    expect(visible).toEqual(["old"]);
    input.deliver("late yes");
    await input.requested();
    expect(visible).toEqual(["old", "fresh"]);
    input.deliver("fresh no");
    await expect(fresh).resolves.toBe("fresh no");
    coordinator.close();
  });

  it("after a card that its signal closed the next one rests, and is never drawn when it ends meanwhile", async () => {
    const queue = createControlPromptSerializer(60);
    const drawn: string[] = [];
    const ends = [new AbortController(), new AbortController()];
    const card = (name: string, end?: AbortController) =>
      queue.run(end?.signal, async (signal) => {
        drawn.push(name);
        if (end !== undefined)
          await new Promise((resolve) => signal.addEventListener("abort", resolve));
        return name;
      });
    const first = card("first", ends[0]);
    const second = card("second", ends[1]);
    const third = card("third");
    ends[0]!.abort();
    expect(await first).toBeUndefined();
    await new Promise((resolve) => setTimeout(resolve, 20));
    ends[1]!.abort();
    expect(await second).toBeUndefined();
    expect(drawn).toEqual(["first"]);
    // An answered card is followed at once.
    const fourth = card("fourth");
    expect(await third).toBe("third");
    expect(await fourth).toBe("fourth");
    expect(drawn).toEqual(["first", "third", "fourth"]);
  });

  it("settles both live and queued prompts closed on EOF without showing the queued card", async () => {
    const coordinator = createChatInputCoordinator({});
    const input = manualInput();
    coordinator.setActiveIterator(input);
    const visible: string[] = [];
    const ask = (origin: string) => withControlPrompt(coordinator.promptIo, { origin }, (session) =>
      session.readLine((label) => visible.push(label)));
    const live = ask("live");
    await input.requested();
    const queued = ask("queued");
    input.deliver();
    await expect(live).resolves.toBeUndefined();
    await expect(queued).resolves.toBeUndefined();
    expect(visible).toEqual(["live"]);
    await expect(coordinator.activeLineIterable()[Symbol.asyncIterator]().next()).resolves.toMatchObject({ done: true });
  });

  it("stamps a physical submission before a new card can claim it and leaves buffered turns to the composer", async () => {
    const coordinator = createChatInputCoordinator({});
    const input = manualInput(coordinator.stampPhysicalSubmission);
    const queued = ["scheduled task"];
    coordinator.setActiveIterator(input, () => queued.shift());
    const composer = coordinator.activeLineIterable()[Symbol.asyncIterator]();
    await expect(composer.next()).resolves.toMatchObject({ value: "scheduled task" });
    const idle = composer.next();
    await input.requested();
    const visible = deferred<void>();
    const confirmation = withControlPrompt(coordinator.promptIo, {}, (session) => session.readLine(() => visible.resolve()));
    input.deliver("typed before the card appeared");
    await visible.promise;
    await input.requested();
    input.deliver("fresh answer");
    await expect(confirmation).resolves.toBe("fresh answer");
    await expect(idle).resolves.toMatchObject({ value: "typed before the card appeared" });
    coordinator.close();
  });

  it("promotes a fresh physical composer submission and rejects concurrent and expired handle reads", async () => {
    const coordinator = createChatInputCoordinator({});
    const input = manualInput(coordinator.stampPhysicalSubmission);
    coordinator.setActiveIterator(input);
    const composer = coordinator.activeLineIterable()[Symbol.asyncIterator]().next();
    await input.requested();
    const shown = deferred<void>();
    let handle: ControlPromptSession | undefined;
    const prompt = withControlPrompt(coordinator.promptIo, {}, async (session) => {
      handle = session;
      const answer = session.readLine(() => shown.resolve());
      await expect(session.readLine(() => { throw new Error("second question rendered"); })).resolves.toBeUndefined();
      return answer;
    });
    await shown.promise;
    input.deliver("for the card");
    await expect(prompt).resolves.toBe("for the card");
    await expect(handle?.readLine(() => { throw new Error("retired question rendered"); })).resolves.toBeUndefined();
    await input.requested();
    input.deliver("for the composer");
    await expect(composer).resolves.toMatchObject({ value: "for the composer" });
    coordinator.close();
  });

  it("quarantines an abandoned standalone source read before rendering a successor", async () => {
    const input = manualInput();
    const io = { stdin: { [Symbol.asyncIterator]: () => input } };
    const signal = new AbortController();
    const visible: string[] = [];
    const ask = (origin: string, cancel?: AbortSignal) => withControlPrompt({ ...io }, {
      origin, signal: cancel, allowLineSourceFallback: true
    }, (session) => session.readLine((label) => visible.push(label)));
    const live = ask("first", signal.signal);
    await input.requested();
    const queued = ask("second");
    signal.abort();
    await expect(live).resolves.toBeUndefined();
    expect(visible).toEqual(["first"]);
    input.deliver("retired yes");
    await input.requested();
    expect(visible).toEqual(["first", "second"]);
    input.deliver("fresh no");
    await expect(queued).resolves.toBe("fresh no");
  });

  it("shares fallback admission across IO copies and gates an injected addressed confirm on the same surface", async () => {
    const visible: string[] = [];
    const one = deferred<string>();
    const two = deferred<string>();
    const answers = [one, two];
    const io = { readControlLine: () => answers.shift()!.promise };
    const first = withControlPrompt(io, {}, (session) => session.readLine(() => visible.push("first")));
    const second = withControlPrompt({ ...io }, {}, (session) => session.readLine(() => visible.push("second")));
    await setImmediate();
    expect(visible).toEqual(["first"]);
    one.resolve("one");
    await expect(first).resolves.toBe("one");
    two.resolve("two");
    await expect(second).resolves.toBe("two");
    expect(visible).toEqual(["first", "second"]);

    const addressed = deferred<boolean>();
    const coordinator = createChatInputCoordinator({ confirm: () => { visible.push("addressed"); return addressed.promise; } });
    const line = manualInput();
    coordinator.setActiveIterator(line);
    const text = withControlPrompt(coordinator.promptIo, {}, (session) => session.readLine(() => visible.push("text")));
    await line.requested();
    const card = coordinator.promptIo.confirm!({ command: "fixture", risk: "high" });
    await setImmediate();
    expect(visible.slice(2)).toEqual(["text"]);
    line.deliver("only for text");
    await expect(text).resolves.toBe("only for text");
    addressed.resolve(true);
    await expect(card).resolves.toBe(true);
    expect(visible.slice(2)).toEqual(["text", "addressed"]);
    coordinator.close();
  });
});
