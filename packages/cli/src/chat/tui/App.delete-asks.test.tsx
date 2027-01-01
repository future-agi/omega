/** `/delete` asks with a yes and a no, and nothing goes without the yes. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { createMockTuiController } from "./mock-controller.js";
import type { TuiEventHandlers, TuiStatus } from "./types.js";

const { render, cleanup } = createTrackedInkRenderer();
afterEach(cleanup);

const STATUS: TuiStatus = {
  model: "stub-model",
  branch: "main",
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
const [DOWN, ENTER, ESC] = ["\u001b[B", "\r", "\u001b"];
const ASKS = "Delete this chat?";
/** The question has stood long enough, and a held key was let go. */
const READ_MS = 1_700;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function open() {
  const commands: string[] = [];
  const base = createMockTuiController({ schedule: () => {} });
  let handlers: TuiEventHandlers | undefined;
  const { lastFrame, stdin } = render(
    <ChatApp
      controller={{
        ...base,
        start: (given) => {
          handlers = given;
          return base.start(given);
        },
        dispatchSlash: (line) => void commands.push(line),
      }}
      initialStatus={STATUS}
      columns={110}
      rows={40}
    />,
  );
  const screen = (): string => lastFrame() ?? "";
  const press = async (...keys: string[]) => {
    for (const key of keys) {
      stdin.write(key);
      await pause(40);
    }
  };
  await vi.waitFor(() => expect(screen()).toContain("Ask anything"));
  const type = (line: string) => press(...line, ENTER);
  return {
    commands,
    screen,
    press,
    type,
    status: (next: Partial<TuiStatus>) => handlers?.onStatus(next),
  };
}

describe("/delete", () => {
  it("shows the question with the mark on keeping the chat; Enter keeps it", async () => {
    const { commands, screen, press, type } = await open();
    await type("/delete");
    await vi.waitFor(() => expect(screen()).toContain(ASKS));
    expect(screen().replace(/\s+/gu, " ")).toContain("This cannot be taken back.");
    expect(screen()).toContain("❯ No, keep it");
    await pause(READ_MS);
    await press(ENTER);
    await vi.waitFor(() => expect(screen()).not.toContain(ASKS));
    expect(screen()).toContain("Nothing was deleted.");
    expect(commands).toEqual([]);
  });

  it("Esc keeps it, and so do the Enter behind the command and an Enter that is held down", async () => {
    const { commands, screen, press, type } = await open();
    await type("/delete");
    await press(ENTER, ENTER, ENTER);
    await pause(200);
    expect(commands).toEqual([]);
    if (!screen().includes(ASKS)) await type("/delete");
    await vi.waitFor(() => expect(screen()).toContain(ASKS));
    await press(ESC);
    await vi.waitFor(() => expect(screen()).not.toContain(ASKS));
    expect(commands).toEqual([]);
  });

  it("Down and Enter delete it, once", async () => {
    const { commands, screen, press, type } = await open();
    await type("/delete");
    await vi.waitFor(() => expect(screen()).toContain(ASKS));
    await pause(READ_MS);
    await press(DOWN);
    expect(screen()).toContain("❯ Yes, delete the chat");
    await press(ENTER, ENTER);
    await vi.waitFor(() => expect(commands).toEqual(["/delete confirm"]));
    await pause(100);
    expect(commands).toHaveLength(1);
  });

  // One read of the terminal: typed words, a paste without marks, or a program that types.
  it.each(["fix the sum", "fix the sum\n", "name\tvalue\r", "just do it\r\n"])(
    "%j and the Enter behind it delete nothing, also with the mark on the yes",
    async (piece) => {
      const { commands, screen, press, type } = await open();
      await type("/delete");
      await vi.waitFor(() => expect(screen()).toContain(ASKS));
      await pause(READ_MS);
      await press(DOWN, piece);
      await press(ENTER);
      await pause(READ_MS);
      expect(commands).toEqual([]);
      expect(screen()).toContain("your message is kept, not sent");
      await press(ESC);
      await vi.waitFor(() => expect(screen()).toContain("Nothing was deleted."));
      expect(commands).toEqual([]);
    },
    15_000,
  );

  it.each([
    ["whole", ["\u001b[200~4 files are missing\u001b[201~"]],
    ["in pieces", ["\u001b[200~4 files ", "are missing", "\u001b[201~"]],
    ["with its Enter in the same read", ["\u001b[200~4 files are missing\u001b[201~\r"]],
    ["with lines", ["\u001b[200~4 files\nare missing\n\u001b[201~"]],
  ])(
    "a paste (%s) holds the Enter behind it, with the mark on the yes; one that comes later answers",
    async (_name, pieces) => {
      const { commands, screen, press, type } = await open();
      await type("/delete");
      await vi.waitFor(() => expect(screen()).toContain(ASKS));
      await pause(READ_MS);
      await press(DOWN);
      expect(screen()).toContain("❯ Yes, delete the chat");
      await press(...pieces);
      await pause(READ_MS);
      await press(ENTER, ENTER);
      expect(commands).toEqual([]);
      expect(screen()).toContain(ASKS);
      await pause(READ_MS);
      await press(ENTER);
      await vi.waitFor(() => expect(commands).toEqual(["/delete confirm"]));
    },
    15_000,
  );

  it("does not ask while Omega works, and the typed forms go on as they are", async () => {
    const { commands, screen, type, status } = await open();
    await type("/delete confirm");
    await type("/delete --json");
    await vi.waitFor(() => expect(commands).toEqual(["/delete confirm", "/delete --json"]));
    status({ busy: true, statusLabel: "thinking" });
    await pause(60);
    await type("/delete");
    await vi.waitFor(() => expect(screen()).toContain("Omega is still working."));
    expect(screen()).not.toContain(ASKS);
    expect(commands).toHaveLength(2);
  });
});
