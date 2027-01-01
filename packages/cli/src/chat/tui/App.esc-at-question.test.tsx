/** An Esc at a card of the chat is No, whatever was read together with it, and answers nothing else. */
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
const [ESC, DOWN, UP] = ["\u001b", "\u001b[B", "\u001b[A"];
const asked = (id: string, more: Partial<TuiApprovalRequest> = {}): TuiApprovalRequest => ({
  id,
  command: `rm -rf ${id}`,
  risk: "high",
  detail: "Delete generated output.",
  kind: "command",
  allowedDecisions: ["once", "session", "always", "deny"],
  ...more,
});

async function twoCards(more: Partial<TuiApprovalRequest>) {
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
  await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Ask anything"));
  handlers!.onApproval(asked("one", more));
  handlers!.onApproval(asked("two", more));
  await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/rm -rf one|src\/a\.ts/u));
  await promptTakesEnter();
  return { decided, stdin };
}

/** Its yes is marked from the start, so an Enter behind a lost Esc would be enough. */
const EDIT: Partial<TuiApprovalRequest> = {
  kind: "file_edit",
  factor: "file_edit",
  command: "edit src/a.ts",
  detail: "@@ -1,1 +1,1 @@\n-return [...arr];\n+return [...new Set(arr)];",
  workspaceContained: true,
  fromLocalGate: true,
};
const COURSES = {
  "Down, Enter": [`${ESC}${DOWN}\r`],
  "Up, Enter": [`${ESC}${UP}\r`],
  "Down, Down, Enter": [`${ESC}${DOWN}${DOWN}\r`],
  "Tab, Enter": [`${ESC}\t\r`],
  "End, Enter": [`${ESC}${ESC}[F\r`],
  "PageDown, Enter": [`${ESC}${ESC}[6~\r`],
  "1, Enter": [`${ESC}1\r`],
  "a turn of the wheel": [`${ESC}${ESC}[<64;5;7M`],
  "a turn of the wheel, cut": [`${ESC}${ESC}[<64;5`, ";7M"],
  "Down, Enter, with Num Lock on": [`${ESC}[27;129u${DOWN}\r`],
  "Tab, Enter, with Caps Lock on": [`${ESC}[27;65u\t\r`],
  y: [`${ESC}y`],
  "Down, Enter, in three reads": [ESC, DOWN, "\r"],
  "Down, Enter, cut in the arrow": [`${ESC}${ESC}[`, "B\r"],
} as const;

it.each(
  Object.entries({ command: {}, edit: EDIT }).flatMap(([kind, more]) =>
    Object.entries(COURSES).map(([name, reads]) => [kind, name, more, reads] as const),
  ),
)(
  "%s: Esc and %s behind it say No once",
  async (_kind, _name, more, reads) => {
    const { decided, stdin } = await twoCards(more);
    for (const read of reads) stdin.write(read);
    await vi.waitFor(() => expect(decided).toEqual(["one deny"]));
    await new Promise((resolve) => setTimeout(resolve, 900));
    expect(decided).toEqual(["one deny"]);
  },
  20_000,
);
