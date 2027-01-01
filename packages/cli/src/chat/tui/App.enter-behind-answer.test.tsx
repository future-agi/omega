/** The Enter that many people press behind a digit belongs to the answer that the digit gave, and not to the next card. */
import { setTimeout as pause } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { promptTakesEnter } from "./prompt-ready.test-helper.js";
import type {
  ChatTuiController,
  TuiApprovalRequest,
  TuiEventHandlers,
  TuiStatus,
} from "./types.js";

const { render, cleanup } = createTrackedInkRenderer();
afterEach(cleanup);

const STATUS: TuiStatus = {
  model: "workspace",
  sandbox: true,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  costPriced: false,
  bgTasks: 0,
  busy: false,
  statusLabel: "ready",
};
const [ENTER, UP, DOWN] = ["\r", "\u001b[A", "\u001b[B"];
/** A change of a file: its yes is marked from the start. */
const change = (id: string): TuiApprovalRequest => ({
  id,
  command: `edit ${id}.js`,
  risk: "high",
  factor: "file_edit",
  kind: "file_edit",
  detail: "@@ -1,1 +1,1 @@\n-return [...arr];\n+return [...new Set(arr)];",
  allowedDecisions: ["deny", "once"],
  workspaceContained: true,
  fromLocalGate: true,
});

async function twoChanges() {
  let handlers: TuiEventHandlers | undefined;
  const decided: string[] = [];
  const controller = {
    start(next: TuiEventHandlers) {
      handlers = next;
      next.onStatus({ busy: false, statusLabel: "ready" });
    },
    submit: vi.fn(),
    interrupt: vi.fn(),
    stop: vi.fn(),
    resolveApproval: async (id: string, decision: string) => void decided.push(`${id} ${decision}`),
  } as unknown as ChatTuiController;
  const { lastFrame, stdin } = render(
    <ChatApp controller={controller} initialStatus={STATUS} columns={110} rows={40} />,
  );
  const frame = (): string => lastFrame() ?? "";
  await vi.waitFor(() => expect(frame()).toContain("Ask anything"));
  handlers!.onApproval(change("one"));
  handlers!.onApproval(change("two"));
  await vi.waitFor(() => expect(frame()).toContain("one.js"));
  await promptTakesEnter();
  /** Presses a key that answers alone, and waits until the next card is there. */
  const first = async (key: string): Promise<number> => {
    const at = performance.now();
    stdin.write(key);
    await vi.waitFor(() => expect(decided).toEqual(["one once"]), { timeout: 3_000 });
    await vi.waitFor(() => expect(frame()).toContain("two.js"));
    return at;
  };
  const until = (at: number, ms: number): Promise<void> =>
    pause(Math.max(0, at + ms - performance.now()));
  return { decided, frame, stdin, first, until };
}

it.each([1_200, 1_500, 2_000])(
  "1, and an Enter %i ms later, answer one card",
  async (ms) => {
    const { decided, frame, stdin, first, until } = await twoChanges();
    await until(await first("1"), ms);
    stdin.write(ENTER);
    await pause(1_200);
    expect(decided).toEqual(["one once"]);
    expect(frame()).toContain("two.js");
    // One more Enter is meant.
    stdin.write(ENTER);
    await vi.waitFor(() => expect(decided).toEqual(["one once", "two once"]));
  },
  20_000,
);

it("who marks something first, or presses the digit again, is heard at once", async () => {
  for (const keys of [[UP, ENTER], [DOWN, UP, ENTER], ["1"]]) {
    const { decided, stdin, first, until } = await twoChanges();
    await until(await first("1"), 1_700);
    for (const key of keys) {
      stdin.write(key);
      await pause(60);
    }
    await vi.waitFor(() => expect(decided).toHaveLength(2), { timeout: 1_500 });
    cleanup();
  }
}, 30_000);

it("an Enter counts at once when the card has been there for a while, or an Enter answered the one before", async () => {
  const late = await twoChanges();
  await late.until(await late.first("1"), 3_200);
  late.stdin.write(ENTER);
  await vi.waitFor(() => expect(late.decided).toEqual(["one once", "two once"]), { timeout: 500 });
  cleanup();
  const entered = await twoChanges();
  await entered.until(await entered.first(ENTER), 1_300);
  entered.stdin.write(ENTER);
  await vi.waitFor(() => expect(entered.decided).toEqual(["one once", "two once"]), {
    timeout: 1_500,
  });
}, 30_000);
