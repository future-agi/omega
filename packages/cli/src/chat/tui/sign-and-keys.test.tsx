/** The sign while Omega works, the one row that names Esc, the one counter of the command list, and a cursor that rests with `/motion off`. */
import { Box } from "ink";
import { cleanup, render } from "ink-testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatApp, type ChatAppProps } from "./App.js";
import { createMockTuiController } from "./mock-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

vi.mock("../reusable-login.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reusable-login.js")>()),
  detectReusableLogins: () => [],
  detectReusableLoginEntries: () => [],
}));

const STATUS = {
  model: "stub-model",
  workspacePath: "/work/shop",
  mode: "default",
  sandbox: true,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  costPriced: false,
  bgTasks: 0,
  busy: false,
  statusLabel: "ready",
} satisfies TuiStatus;

afterEach(cleanup);
const rest = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
/** Any sign of the block that Menlo does not have. */
const BRAILLE = /[\u2800-\u28ff]/u;

async function open(columns: number, props: Partial<ChatAppProps> = {}) {
  let handlers: TuiEventHandlers | undefined;
  const controller = {
    ...createMockTuiController({ schedule: () => {} }),
    start: (given: TuiEventHandlers) => {
      handlers = given;
      given.onStatus({ statusLabel: "ready", busy: false });
    },
  } as unknown as ChatTuiController;
  const view = render(
    <Box width={columns}>
      <ChatApp
        controller={controller}
        initialStatus={STATUS}
        columns={columns}
        rows={30}
        env={{ HOME: "/nowhere/sign", OMEGA_HOME: "/nowhere/sign/.omega" }}
        {...props}
      />
    </Box>,
  );
  await vi.waitFor(() => expect(handlers).toBeDefined());
  // eslint-disable-next-line no-control-regex
  const plain = (frame: string): string => frame.replace(/\u001b\[[0-9;?]*[a-zA-Z]/gu, "");
  return {
    screen: () => plain(view.lastFrame() ?? ""),
    frames: () => view.frames.map(plain),
    press: (keys: string) => view.stdin.write(keys),
    tell: (status: Partial<TuiStatus>) => handlers?.onStatus(status),
    step: () => handlers?.onTool({ id: "c1", name: "shell", state: "running", detail: "npm test" }),
  };
}

describe("while Omega works", () => {
  it.each([
    ["closed steps", 80, false],
    ["open steps", 80, true],
    ["closed steps in a narrow window", 40, false],
    ["open steps in a narrow window", 40, true],
  ] as const)(
    "with %s its sign is one that Menlo can draw, and one row names Esc",
    async (_name, columns, stepsOpen) => {
      const chat = await open(columns, { stepsOpen });
      chat.tell({ busy: true, statusLabel: "thinking" });
      chat.step();
      await vi.waitFor(() => expect(chat.screen()).toMatch(/\besc\b/iu), { timeout: 4_000 });
      await rest(500); // some turns of the sign
      const working = chat.frames().slice(-8);
      expect(working.filter((frame) => BRAILLE.test(frame))).toEqual([]);
      expect(
        chat
          .screen()
          .split("\n")
          .filter((row) => /\besc\b/iu.test(row)),
      ).toHaveLength(1);
    },
  );
});

describe("the list of commands", () => {
  it.each([80, 100])("says once where one is in it, at %i columns", async (columns) => {
    const chat = await open(columns);
    chat.press("/");
    await vi.waitFor(() => expect(chat.screen()).toMatch(/1 to \d+ of \d+/u), { timeout: 4_000 });
    for (let at = 0; at < 12; at += 1) {
      chat.press("\u001b[B");
      await rest(10);
    }
    await vi.waitFor(() => expect(chat.screen()).not.toMatch(/ 1 to \d+ of/u));
    expect(chat.screen().match(/\d+ to \d+ of \d+/gu)).toHaveLength(1);
    expect(chat.screen()).not.toMatch(/\d+ more/u);
  });
});

describe("the cursor in a message", () => {
  /** How many different pictures there are while nobody types: two when the cursor comes and goes. */
  const pictures = async (motion: string): Promise<number> => {
    const chat = await open(80);
    // Omega draws the cursor itself, where the terminal does not show its own.
    for (const [line, receipt] of [
      ["/ime off", "IME cursor off"],
      [`/motion ${motion}`, `motion → ${motion}`],
    ] as const) {
      chat.press(line);
      await rest(100);
      chat.press("\r");
      await vi.waitFor(() => expect(chat.screen()).toContain(receipt), { timeout: 4_000 });
    }
    chat.press("half a sentence");
    await vi.waitFor(() => expect(chat.screen()).toContain("half a sentence"));
    await rest(150);
    const from = chat.frames().length - 1;
    await rest(1_300);
    return new Set(chat.frames().slice(from)).size;
  };
  it("blinks with motion, and stands still after /motion off", async () => {
    expect(await pictures("full")).toBe(2);
    cleanup();
    expect(await pictures("off")).toBe(1);
  }, 20_000);
});
