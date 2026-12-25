/** The `/diff` list and the pager's quote key in the App: what opens them, who has the keys, and where they go. */
import { render } from "ink-testing-library";
import { describe, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import type { ChangedFile, ChangedFiles } from "./changed-files.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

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
const CARD = { id: "ap-1", command: "touch made.txt", risk: "high" } as const;
const ESC = "\u001b";
const DOWN = "\u001b[B";
const CTRL_T = "\u0014";
const settle = (ms = 60): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const file = (name: string): ChangedFile => ({
  path: name,
  additions: 2,
  deletions: 1,
  isNew: false,
  isBinary: false,
  diff: `diff --git a/${name} b/${name}\n@@ -1 +1,2 @@\n-old\n+text of ${name}\n+more`,
});

function open(showDiff?: ChatTuiController["showDiff"]) {
  let handlers: TuiEventHandlers | undefined;
  const submit = vi.fn();
  const resolveApproval = vi.fn();
  const copied: string[] = [];
  const controller: ChatTuiController = {
    start(next) {
      handlers = next;
      next.onStatus({ busy: false, statusLabel: "ready" });
    },
    stop() {},
    submit,
    interrupt() {},
    resolveApproval,
    ...(showDiff === undefined ? {} : { showDiff }),
  };
  const app = render(
    <ChatApp
      controller={controller}
      initialStatus={STATUS}
      columns={100}
      rows={40}
      copyToClipboard={(text) => {
        copied.push(text);
        return "clipboard";
      }}
    />,
  );
  const sees = (text: string): Promise<void> =>
    vi.waitFor(() => expect(app.lastFrame() ?? "").toContain(text));
  const type = async (line: string): Promise<void> => {
    await sees("type a task");
    app.stdin.write(line);
    await sees(line);
    await settle();
    app.stdin.write("\r");
  };
  return { ...app, sees, type, submit, resolveApproval, copied, handlers: () => handlers! };
}

const changed = (more: Partial<ChangedFiles> = {}): ChangedFiles => ({
  files: [file("one.ts"), file("two.ts")],
  open: () => Promise.reject(new Error("not expected")),
  ...more,
});

/** What the controller does: the files come later. */
const gives =
  (files: (argv: readonly string[]) => ChangedFiles): NonNullable<ChatTuiController["showDiff"]> =>
  async (argv, onChanged) => {
    await settle();
    onChanged?.(files(argv));
  };

describe("ChatApp: /diff", () => {
  it("opens the list, keeps its keys out of the message, and gives the prompt back", async () => {
    const showDiff = vi.fn(gives(() => changed()));
    const app = open(showDiff);
    await app.type("/diff");
    await app.sees("changed files · 2");
    expect(showDiff.mock.calls[0]![0]).toEqual([]);
    expect(app.lastFrame()).toContain("▸ +2 -1  one.ts");
    await settle();
    app.stdin.write("j");
    await app.sees("▸ +2 -1  two.ts");
    app.stdin.write("\r");
    await app.sees("+text of two.ts");
    app.stdin.write(ESC);
    await app.sees("changed files · 2");
    await settle();
    app.stdin.write("q");
    await app.sees("type a task");
    expect(app.lastFrame()).not.toContain("changed files ·");
    expect(app.submit).not.toHaveBeenCalled();
    app.unmount();
  });

  it("opens the file of /diff <path>", async () => {
    const app = open(gives((argv) => changed({ path: argv.join(" ") })));
    await app.type("/diff two.ts");
    await app.sees("+text of two.ts");
    app.unmount();
  });

  it("opens no list without changes, nor for a tool of a model that is named diff", async () => {
    const app = open(() => {});
    await app.type("/diff");
    await settle();
    await app.sees("type a task");
    app.handlers().onTool({
      id: "model-diff",
      name: "diff",
      state: "ok",
      output: file("one.ts").diff,
    });
    await settle();
    expect(app.lastFrame()).not.toContain("changed files ·");
    expect(app.lastFrame()).toContain("type a task");
    app.unmount();
  });

  it("gives way to an approval, which takes no key that was meant for the list", async () => {
    const app = open(gives(() => changed()));
    await app.type("/diff");
    await app.sees("changed files · 2");
    app.handlers().onStatus({ busy: true, statusLabel: "working" });
    app.handlers().onApproval({ ...CARD, requestedAt: new Date().toISOString() });
    await app.sees(CARD.command);
    await settle();
    app.stdin.write("j");
    await app.sees("that key was for the list of changed files under this card");
    app.stdin.write("q");
    await app.sees("q closed the list of changed files under this card");
    expect(app.resolveApproval).not.toHaveBeenCalled();
    // The first Enter hands the keys to the card, the second one answers it. The list is gone behind it.
    for (let press = 0; press < 2; press += 1) {
      await settle();
      app.stdin.write("\r");
    }
    await vi.waitFor(() => expect(app.resolveApproval).toHaveBeenCalledWith("ap-1", "deny"));
    app.handlers().onStatus({ busy: false, statusLabel: "ready" });
    await app.sees("type a task");
    expect(app.lastFrame()).not.toContain("changed files ·");
    app.unmount();
  });

  it("↓⏎ meant for the list does not approve the command of a card that came up over it", async () => {
    const app = open(gives(() => changed()));
    await app.type("/diff");
    await app.sees("changed files · 2");
    app.handlers().onApproval({ ...CARD, requestedAt: new Date().toISOString() });
    await app.sees(CARD.command);
    await settle();
    app.stdin.write(DOWN);
    await app.sees("that key was not used");
    await settle();
    app.stdin.write("\r");
    await vi.waitFor(() => expect(app.resolveApproval).toHaveBeenCalledWith("ap-1", "deny"));
    app.unmount();
  });
});

describe("ChatApp: quote an answer", () => {
  it("copies the answer on the screen from the pager and says so there", async () => {
    const app = open();
    await app.sees("type a task");
    app.handlers().onMessage({ id: "u1", role: "user", text: "question" });
    app.handlers().onMessage({ id: "a1", role: "assistant", text: "first line\n\nlast line\n" });
    await app.sees("last line");
    app.stdin.write(CTRL_T);
    await app.sees("▸─ 2 · assistant");
    await settle();
    app.stdin.write("c");
    await app.sees("✓ copied answer 2 to the clipboard as a quote");
    expect(app.copied).toEqual(["> first line\n>\n> last line"]);
    app.unmount();
  });
});
