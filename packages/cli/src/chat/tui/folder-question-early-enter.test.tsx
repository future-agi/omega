/** One Enter is enough at the question about a folder, also one that came before a yes counted. A key that is held down answers nothing. */
import { render } from "ink-testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildTrustCeremony } from "../directory-trust.js";
import { TRUST_MEANS, TrustPrompt } from "./components/TrustPrompt.js";
import { NO_KEY_YET } from "./folder-question-keys.js";
import { hasEarlyEnter, withEarlyEnter } from "./folder-question-start.js";
import { TRUST_TOO_EARLY, type FolderBegun } from "./folder-question-words.js";
import { noAnswerBefore } from "./prompt-ready.test-helper.js";
import { QUESTION_NEW_MS } from "./question-times.js";
import { defaultTuiTheme } from "./theme.js";

const ENTER = "\r";
const settle = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const open: (() => void)[] = [];
afterEach(() => {
  for (const close of open.splice(0)) close();
});

/** The first screen has stood for `stood` ms, and one Enter came `after` ms behind it, 0.1 s after "Yes" was marked. */
function begunWith(stood: number, after: number, more: Partial<FolderBegun> = {}): FolderBegun {
  const since = Date.now() - stood;
  return {
    since,
    hasStood: true,
    enterAt: since + after,
    enterRun: "early",
    keys: NO_KEY_YET,
    says: TRUST_TOO_EARLY,
    stood: {
      words: [...TRUST_MEANS.asks, ""].join("\n"),
      size: "80x24",
      since: since + after - 100,
      isRead: Date.now() - (since + after - 100) >= 600,
    },
    ...more,
  };
}

/** The whole question, as the chat draws it in the place of the first one. */
function chat(begun: FolderBegun) {
  noAnswerBefore();
  const onDecide = vi.fn();
  const view = render(
    <TrustPrompt
      theme={defaultTuiTheme}
      ceremony={buildTrustCeremony({ workspaceRoot: "/work/shop", homeDir: "/home/dev" })}
      inventory={{ directory: "/work/shop", total: 0, groups: [], providers: [] }}
      columns={80}
      rows={24}
      reach="asks"
      opensOn="trusted"
      keepsAnswer
      keysWereTaken
      begun={withEarlyEnter(begun)}
      onDecide={onDecide}
    />,
  );
  open.push(view.unmount);
  return { onDecide, stdin: view.stdin, frame: () => view.lastFrame() ?? "" };
}
const YES = [[{ kind: "decide", decision: "trusted", remember: true }]];

describe("an Enter that came before a yes counted", () => {
  it("is enough: the yes is given once the words could be read and the key stayed alone", async () => {
    const { onDecide, frame } = chat(begunWith(2_600, 400));
    await settle(200);
    expect(onDecide).not.toHaveBeenCalled();
    expect(frame()).toContain("Yes, as soon as Omega has started · Esc back");
    await vi.waitFor(() => expect(onDecide.mock.calls).toEqual(YES), { timeout: 3_000 });
  });

  it("waits as long as a held key can take to come again, also when the chat is there at once", async () => {
    const { onDecide } = chat(begunWith(900, 400)); // 0.5 s after the key
    await settle(1_300);
    expect(onDecide).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(onDecide.mock.calls).toEqual(YES), { timeout: 3_000 });
  });

  it.each([
    [250, 33],
    [500, 33],
    [500, 500],
    [1_000, 90],
    [1_800, 90],
  ])("held down it gives nothing: again after %i ms, then every %i ms", async (delay, rhythm) => {
    const { onDecide, stdin } = chat(begunWith(500, 400)); // 0.1 s after the key
    await settle(delay - 100);
    for (const until = Date.now() + 1_500; Date.now() < until; ) {
      stdin.write(ENTER);
      await settle(rhythm);
      expect(onDecide).not.toHaveBeenCalled();
    }
    await settle(800);
    expect(onDecide).not.toHaveBeenCalled();
  });

  it.each([
    ["Esc", "\u001b", [[{ kind: "later" }]]],
    ["Down", "\u001b[B", []],
    ["a letter", "x", []],
  ])("another key takes it back: %s", async (_what, key, calls) => {
    const { onDecide, stdin } = chat(begunWith(2_600, 400));
    await settle(150);
    stdin.write(key);
    await settle(1_200);
    expect(onDecide.mock.calls).toEqual(calls);
  });

  it("gives no yes where the whole question says something else than the first screen", async () => {
    const begun = begunWith(2_600, 400);
    const { onDecide } = chat({
      ...begun,
      stood: { ...begun.stood!, words: TRUST_MEANS.held.join("\n") },
    });
    await settle(1_500);
    expect(onDecide).not.toHaveBeenCalled();
  });

  it("counts only when it was the one key, and not right behind the question", () => {
    expect(hasEarlyEnter(begunWith(2_000, QUESTION_NEW_MS))).toBe(true);
    const soon = begunWith(2_000, 400);
    const others: readonly FolderBegun[] = [
      // Nothing was marked yet: the folder was still read, or the window got another size since.
      { ...soon, stood: { ...soon.stood!, since: soon.enterAt! + 1 } },
      begunWith(2_000, 400, { stood: undefined }),
      begunWith(2_000, QUESTION_NEW_MS - 50),
      begunWith(2_000, 400, { enterRun: "held" }),
      begunWith(2_000, 400, { enterRun: "maybe" }),
      begunWith(2_000, 400, { enterAt: undefined }), // another key came behind it
      begunWith(2_000, 400, { choice: { kind: "later" } }),
      begunWith(2_000, 400, { keys: { ...NO_KEY_YET, isOwnGone: true } }),
      begunWith(2_000, 400, { keys: { ...NO_KEY_YET, typed: "y" } }),
    ];
    for (const begun of others) {
      expect(hasEarlyEnter(begun)).toBe(false);
      expect(withEarlyEnter(begun)).toBe(begun);
    }
  });
});
