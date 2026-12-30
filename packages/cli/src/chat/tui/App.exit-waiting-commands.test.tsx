import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { asksToLeave, readTuiExitEpilogue, waitingInputNotSent } from "./exit-epilogue.js";
import { resolveTuiSlash, TUI_NATIVE_COMMANDS } from "./slash.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { createTuiTurnQueue, type TuiTurnQueue } from "./turn-queue.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

const { render, cleanup } = createTrackedInkRenderer();
afterEach(cleanup);

const STATUS: TuiStatus = {
  model: "fixture",
  sandbox: true,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  costPriced: false,
  bgTasks: 0,
  busy: true,
  statusLabel: "writing",
};

/** A chat whose answer still runs, with `fill` already waiting; returns what it prints when it ends. */
async function exitTextWith(fill: (queue: TuiTurnQueue) => void): Promise<string> {
  const turnQueue = createTuiTurnQueue();
  fill(turnQueue);
  let handlers: TuiEventHandlers | undefined;
  const controller = {
    turnQueue,
    start(next: TuiEventHandlers) {
      handlers = next;
    },
    submit() {},
    interrupt() {},
    resolveApproval() {},
    stop() {},
  } as unknown as ChatTuiController;
  render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
  await vi.waitFor(() => expect(handlers).toBeDefined());
  return readTuiExitEpilogue(controller);
}

describe("commands that still wait when the chat ends", () => {
  it("are counted without their text, and stay out of the saved session", async () => {
    const waiting = createTuiTurnQueue();
    const fill = (queue: TuiTurnQueue): void => {
      queue.add("a message", "a message");
      queue.add("/mcp key docs value-in-command", undefined, { run: "slash" });
      queue.add("!deploy --token value-in-shell", undefined, { run: "shell" });
    };
    const text = await exitTextWith(fill);
    expect(text).toContain(
      "2 waiting commands were not run. Send them again if you still want them.\n",
    );
    for (const hidden of ["/mcp", "deploy", "value-in"]) expect(text).not.toContain(hidden);
    fill(waiting);
    expect(waiting.persistedState().items.map((item) => item.input)).toEqual(["a message"]);
  });

  it("are named in the singular when one waits", async () => {
    const text = await exitTextWith((queue) => queue.add("/status", undefined, { run: "slash" }));
    expect(text).toContain("1 waiting command was not run.");
  });

  it("are not mentioned when only messages wait, which are saved", async () => {
    const text = await exitTextWith((queue) => queue.add("a message"));
    expect(text).not.toContain("waiting");
  });

  it("leave out a permission choice and a waiting /exit", async () => {
    const text = await exitTextWith((queue) => {
      queue.add("/mode plan", undefined, { run: "slash", choice: true });
      queue.add("/exit", undefined, { run: "slash" });
    });
    expect(text).not.toContain("waiting");
  });

  it("are counted with the messages when the first screen ends before there is a session", () => {
    const line = (...texts: string[]): string => waitingInputNotSent(texts).join("");
    expect(line()).toBe("");
    expect(line("/exit")).toBe("");
    expect(line("/status")).toContain("1 waiting command was not run. Send it again");
    expect(line("hello")).toContain("1 waiting message was not sent. Send it again");
    expect(line("one", "two")).toContain("2 waiting messages were not sent. Send them again");
    expect(line("one", "!deploy --token value-in-shell")).toBe(
      "2 waiting messages and commands were not sent. Send them again if you still want them.\n",
    );
  });
});

describe("what asks to leave", () => {
  it("is each name of /exit, and the two words alone", () => {
    const { name, aliases = [] } = TUI_NATIVE_COMMANDS.find((command) => command.name === "/exit")!;
    for (const line of [name, ...aliases, "/EXIT", "/exit now", "/exit --json"]) {
      expect(resolveTuiSlash(line).kind, line).toBe("exit");
      expect(asksToLeave(line), line).toBe(true);
    }
    for (const line of ["exit", "Quit"]) expect(asksToLeave(line), line).toBe(true);
  });

  it("is the same rule on the start-up screen and in the live chat", () => {
    for (const line of ["/exit", "/q --json", "/Quit  --JSON", "/exit --json now", "/quit now", "/q please", "/exit\t--json"])
      expect(resolveTuiSlash(line).kind === "exit", line).toBe(asksToLeave(line));
  });

  it("is no other line", () => {
    for (const line of ["/exit-notes", "/quota", ":Q", "exit the loop", "how do I quit?", ""])
      expect(asksToLeave(line), line).toBe(false);
  });
});
