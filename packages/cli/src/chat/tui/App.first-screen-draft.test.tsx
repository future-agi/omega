/** What was typed on the first screen of the chat stays when the app takes over, whatever an earlier chat left unsent. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { memoryComposerDraftStore } from "./composer-draft-store.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

vi.mock("../reusable-login.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reusable-login.js")>()),
  detectReusableLogins: () => [],
}));

const { render, cleanup } = createTrackedInkRenderer();
afterEach(() => cleanup());

const STATUS = {
  model: "sim",
  branch: "main",
  sandbox: true,
  busy: false,
  statusLabel: "ready",
} as TuiStatus;
const UP = "\x1b[A";
const PASTE = "[pasted 30 lines — sent in full]";
const HINT = "Your unsent line from before is kept: ↑ brings it back.";

/** The app, started with `typed` from the first screen, and `saved` as the unsent draft of its session. */
async function open(
  typed: string | undefined,
  saved?: string,
  session = "session",
  held?: string,
  cursor?: number,
) {
  let handlers: TuiEventHandlers | undefined;
  let failed = false;
  const sent: string[] = [];
  const controller: ChatTuiController = {
    start(next) {
      handlers = next;
      next.onStatus({ statusLabel: "ready", busy: false });
    },
    stop() {},
    submit: (text) => void sent.push(text),
    interrupt() {},
    resolveApproval() {},
    currentSessionId: () => session,
    hasStartupFailure: () => failed,
  };
  const pastes = `${held}${saved}`.includes(PASTE)
    ? [{ placeholder: PASTE, payload: "the whole paste" }]
    : [];
  const drafts = memoryComposerDraftStore(
    new Map(
      saved === undefined
        ? []
        : [[session, { text: saved, pastes, ...(held !== undefined ? { held } : {}) }]],
    ),
  );
  const props =
    typed === undefined
      ? {}
      : { initialDraft: typed, ...(cursor !== undefined ? { initialCursor: cursor } : {}) };
  const view = render(
    <ChatApp
      controller={controller}
      initialStatus={STATUS}
      columns={110}
      composerDraftStore={drafts}
      {...props}
    />,
  );
  const frame = (): string => view.lastFrame() ?? "";
  await vi.waitFor(() => expect(frame()).toContain("│ ›"));
  const box = (): string => {
    const row =
      frame()
        .split("\n")
        .filter((line) => line.includes("│ ›"))
        .at(-1) ?? "";
    return (/│ ›(.*)│/u.exec(row)?.[1] ?? "").replace("▍", "").trim();
  };
  const press = async (...keys: readonly string[]): Promise<void> => {
    for (const key of keys) {
      view.stdin.write(key);
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
  };
  return {
    box,
    drafts,
    frame,
    press,
    sent,
    sessionIs: (id: string) => handlers!.onSessionId!(id),
    startFails: () => {
      failed = true;
      handlers!.onMessage({ id: "card", role: "system", text: "No provider is connected." });
    },
  };
}

describe("the message box when the app replaces the first screen", () => {
  it("keeps what was typed, although an empty draft was saved before", async () => {
    const { box, frame } = await open("my first question", "");
    expect(box()).toBe("my first question");
    expect(frame()).not.toContain(HINT);
  });

  it("holds the new text alone where an earlier line was never sent, and ↑ brings that line back", async () => {
    const { box, frame, press } = await open("my first question", "an older line");
    expect(box()).toBe("my first question");
    await vi.waitFor(() => expect(frame()).toContain(HINT));
    await press(UP);
    expect(box()).toBe("an older line");
  });

  it("gives the earlier line back with what was pasted into it", async () => {
    const { box, press, sent } = await open("新しい質問 🙂", `read this: ${PASTE}`);
    expect(box()).toBe("新しい質問 🙂");
    await press(UP);
    expect(box()).toBe(`read this: ${PASTE}`);
    await press("\r");
    expect(sent).toEqual(["read this: the whole paste"]);
  });

  it("gives back a line with a part that was set aside, and the paste in that part", async () => {
    const { box, press, sent } = await open(
      "typed now",
      "and this",
      "session",
      `read this: ${PASTE}`,
    );
    expect(box()).toBe("typed now");
    await press(UP, "\r");
    expect(sent).toEqual(["read this: the whole paste\nand this"]);
  });

  it.each([
    ["where it stood", 2, "achellob"],
    ["at the start", 0, "helloacb"],
    ["at the end, when nobody says where it stood", undefined, "acbhello"],
  ])("has its cursor %s, so the next letters go there", async (_where, cursor, text) => {
    const { box, press } = await open("acb", undefined, "session", undefined, cursor);
    await press("hello");
    expect(box()).toBe(text);
  });

  it("puts the cursor behind a text that the chat writes itself", async () => {
    const { box, press } = await open("acb", "an older line", "session", undefined, 1);
    await press("\x15", UP, "!"); // Ctrl-U cuts what stands before the cursor
    expect(box()).toBe("an older line!");
  });

  it("shows the earlier line in the box when nothing was typed", async () => {
    const { box, frame } = await open(undefined, "an older line");
    expect(box()).toBe("an older line");
    expect(frame()).not.toContain(HINT);
  });
});

describe("a draft before the chat has its id", () => {
  const STARTING = "tui-session";

  it("is saved under the id once there is one, and never under the name all windows start with", async () => {
    const { box, drafts, press, sessionIs } = await open("half a", undefined, STARTING);
    await press(" line");
    expect(box()).toBe("half a line");
    expect(drafts.load(STARTING)).toBeUndefined();
    sessionIs("chat_1");
    await press("!");
    expect(drafts.load(STARTING)).toBeUndefined();
    expect(drafts.load("chat_1")?.text).toBe("half a line!");
  });

  it("that an earlier version left there moves to the id, and is not lost before that", async () => {
    const { box, drafts, sessionIs } = await open(
      undefined,
      "left by an earlier version",
      STARTING,
    );
    expect(box()).toBe("left by an earlier version");
    expect(drafts.load(STARTING)?.text).toBe("left by an earlier version");
    sessionIs("chat_1");
    expect(drafts.load(STARTING)).toBeUndefined();
    expect(drafts.load("chat_1")?.text).toBe("left by an earlier version");
  });

  it("that an earlier version left there is in the history once something else was typed", async () => {
    const { box, drafts, press } = await open("typed now", "left by an earlier version", STARTING);
    expect(box()).toBe("typed now");
    await vi.waitFor(() => expect(drafts.load(STARTING)).toBeUndefined());
    await press(UP);
    expect(box()).toBe("left by an earlier version");
  });

  it("of a chat that cannot start is there for the next start", async () => {
    const { drafts, press, startFails } = await open("typed before", undefined, STARTING);
    expect(drafts.load(STARTING)).toBeUndefined();
    startFails();
    await vi.waitFor(() => expect(drafts.load(STARTING)?.text).toBe("typed before"));
    await press(" and after");
    expect(drafts.load(STARTING)?.text).toBe("typed before and after");
  });

  it.each([
    ["of a known form", `sk-ant-api03-${"aB3dE6gH9jK2mN5p".repeat(3)}`],
    ["of no known form", "q7Zx2LmP9vKt4RwB8nYc3HdF6sJg1TqA"],
  ])("of a chat that cannot start is not kept while it holds a key %s", async (_name, key) => {
    const { drafts, press, startFails } = await open("the key is", undefined, STARTING);
    startFails();
    await vi.waitFor(() => expect(drafts.load(STARTING)?.text).toBe("the key is"));
    await press(` ${key}`);
    expect(drafts.load(STARTING)).toBeUndefined();
    await press("\x15", "I have none"); // Ctrl-U empties the box
    expect(drafts.load(STARTING)?.text).toBe("I have none");
  });
});
