/**
 * Shared fixtures for TUI story tests. These are harness-only — they import public
 * product helpers and never edit tui product source.
 */
import { setTimeout as delay } from "node:timers/promises";
import { expect, vi } from "vitest";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "../types.js";
import type { ComposerKey } from "../components/Composer.js";

export const STORY_STATUS: TuiStatus = {
  model: "echo",
  branch: "main",
  sandbox: true,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  costPriced: false,
  bgTasks: 0,
  busy: false,
  statusLabel: "ready"
};

export function composerKey(partial: Partial<ComposerKey> = {}): ComposerKey {
  return {
    return: false,
    shift: false,
    backspace: false,
    delete: false,
    upArrow: false,
    downArrow: false,
    leftArrow: false,
    rightArrow: false,
    ctrl: false,
    meta: false,
    tab: false,
    escape: false,
    ...partial
  };
}

export const settleInkInput = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/**
 * Type a slash line and submit it the way a person does: wait until the composer
 * shows the text, Esc-dismiss the slash menu, then Enter.
 */
export async function submitSlashLine(
  stdin: { write: (s: string) => void },
  lastFrame: () => string | undefined,
  line: string
): Promise<void> {
  stdin.write(line);
  await vi.waitFor(() => expect(lastFrame() ?? "").toContain(line));
  await settleInkInput();
  // Esc closes the slash panel the line opened (every panel's footer ends "· esc" / "· esc dismiss").
  // With no panel on screen nothing owns the key, and an idle Esc clears the draft like any other
  // (flow-slash-discovery), so it is pressed only over a panel. The panel paints a frame after the text.
  await delay(60);
  if (/(?:· esc(?: dismiss)?|Esc back)\s*$/mu.test(lastFrame() ?? "")) {
    stdin.write(String.fromCharCode(27));
  }
  await vi.waitFor(() => expect(lastFrame() ?? "").not.toMatch(/esc dismiss|Enter (?:chooses|sends)/iu));
  await settleInkInput();
  stdin.write("\r");
}

export function createScriptedController(
  extras: Partial<ChatTuiController> = {}
): ChatTuiController & {
  readonly submitted: ReturnType<typeof vi.fn>;
  readonly fire: (fn: (h: TuiEventHandlers) => void) => void;
} {
  let handlers: TuiEventHandlers | undefined;
  const submitted = vi.fn((text: string) => {
    extras.submit?.(text);
  });
  const controller: ChatTuiController & {
    readonly submitted: ReturnType<typeof vi.fn>;
    readonly fire: (fn: (h: TuiEventHandlers) => void) => void;
  } = {
    submitted,
    fire(fn) {
      if (handlers !== undefined) fn(handlers);
    },
    start(h) {
      handlers = h;
      h.onStatus({ statusLabel: "ready", busy: false });
    },
    stop() {
      handlers = undefined;
    },
    submit: submitted,
    interrupt() {
      handlers?.onStatus({ statusLabel: "interrupted", busy: false });
    },
    resolveApproval() {
      handlers?.onStatus({ statusLabel: "ready", busy: false });
    },
    ...extras
  };
  return controller;
}
