import { afterEach, describe, expect, it, vi } from "vitest";
import { buildTrustCeremony } from "../../directory-trust.js";
import { createTrackedInkRenderer } from "../ink-test-renderer.test-helper.js";
import { ownPromptTime } from "../prompt-ready.test-helper.js";
import { defaultTuiTheme } from "../theme.js";
import { ApprovalOverlay } from "./ApprovalOverlay.js";
import { TrustPrompt } from "./TrustPrompt.js";

/** A card stands in for the message box, and the text typed at it is kept. Backspace edits that text there too. */
const { render, cleanup } = createTrackedInkRenderer();
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 30));
const BACK = "\u007f";
const UP = "\u001b[A";
const DOWN = "\u001b[B";
const ENTER = "\r";

interface Kept {
  readonly onStrayInput: (text: string) => void;
  readonly onStrayErase: () => void;
}
const CARDS = [
  {
    name: "an approval",
    card: (kept: Kept, granted: () => void) => (
      <ApprovalOverlay
        theme={defaultTuiTheme}
        request={{ id: "card", command: "touch built.txt", risk: "high" }}
        columns={100}
        rows={40}
        onDecide={(decision) => void (decision !== "deny" && granted())}
        {...kept}
      />
    ),
    choose: DOWN,
  },
  {
    name: "the trust card",
    card: (kept: Kept, granted: () => void) => (
      <TrustPrompt
        theme={defaultTuiTheme}
        ceremony={buildTrustCeremony({ workspaceRoot: "/work/repo", homeDir: "/home/dev" })}
        columns={100}
        onDecide={() => granted()}
        {...kept}
      />
    ),
    choose: UP,
  },
] as const;

describe.each(CARDS)("text kept at $name", ({ card, choose }) => {
  async function open(before = "") {
    ownPromptTime();
    let text = before;
    const granted = vi.fn();
    const view = render(
      card(
        {
          onStrayInput: (more) => (text += more),
          onStrayErase: () => (text = Array.from(text).slice(0, -1).join("")),
        },
        granted,
      ),
    );
    await settle();
    vi.advanceTimersByTime(5_000);
    return {
      granted,
      text: () => text,
      press: async (...keys: string[]) => {
        for (const key of keys) {
          view.stdin.write(key);
          await settle();
        }
      },
    };
  }

  it.each([
    ["one", ["abcd", BACK], "abc"],
    ["one of Ctrl-H", ["abcd", "\b"], "abc"],
    ["three in one read", ["abcd", BACK.repeat(3)], "a"],
    ["three of Ctrl-H in one read", ["abcd", "\b".repeat(3)], "a"],
    ["more than there is text", ["abcd", BACK.repeat(9), "e"], "e"],
    ["with the text before and after them", [`abcd${BACK}${BACK}xy`], "abxy"],
    ["then the text that replaces it, in one read", ["abcd", `${BACK}${BACK}xy`], "abxy"],
    ["behind a character of two units", [`a😀${BACK}b`], "ab"],
  ])("Backspace, %s", async (_name, keys, left) => {
    const { press, text, granted } = await open();
    await press(...keys);
    expect(text()).toBe(left);
    expect(granted).not.toHaveBeenCalled();
  });

  it("Backspaces in a paste are not keys", async () => {
    const { press, text } = await open("abcd");
    await press(`\u001b[200~x${BACK}${BACK}y\u001b[201~`);
    expect(text()).toBe("abcdxy");
    await press(BACK.repeat(2));
    expect(text()).toBe("abcd");
  });

  it("Backspace with Alt is another key", async () => {
    const { press, text, granted } = await open("abcd");
    await press(`\u001b${BACK}`);
    expect(text()).toBe("abcd");
    expect(granted).not.toHaveBeenCalled();
  });

  it.each(["1", " ", "p", "v", ENTER])(
    "a key in the same read as a Backspace (%j) is no answer",
    async (key) => {
      const { press, granted } = await open("abcd");
      await press(choose, `${BACK}${key}`);
      vi.advanceTimersByTime(2_000);
      await press(ENTER);
      expect(granted).not.toHaveBeenCalled();
    },
  );
});

describe("text kept at an approval that opened over something else", () => {
  async function open(over: { readonly preempted?: boolean; readonly coversPager?: boolean }) {
    let text = "abcd";
    const granted = vi.fn();
    const view = render(
      <ApprovalOverlay
        theme={defaultTuiTheme}
        request={{ id: "card", command: "touch built.txt", risk: "high" }}
        columns={100}
        rows={40}
        onDecide={(decision) => void (decision !== "deny" && granted())}
        onStrayInput={(more) => void (text += more)}
        onStrayErase={() => void (text = text.slice(0, -1))}
        {...over}
      />,
    );
    await settle();
    return {
      granted,
      text: () => text,
      frame: () => view.lastFrame() ?? "",
      press: async (key: string) => {
        view.stdin.write(key);
        await settle();
      },
    };
  }

  it("Backspace before the card has the keys changes nothing, and edits the text after", async () => {
    const { press, text } = await open({ preempted: true });
    await press(BACK);
    await press(BACK.repeat(2));
    expect(text()).toBe("abcd");
    await press(DOWN); // the card takes the keys
    await press(BACK.repeat(2));
    expect(text()).toBe("ab");
  });

  it("text typed before the card has the keys can be corrected at once", async () => {
    const { press, text } = await open({ preempted: true });
    await press("efg");
    await press(BACK.repeat(2));
    expect(text()).toBe("abcde");
  });

  it("Backspace takes back a choice that waits for its second Enter", async () => {
    ownPromptTime();
    const { press, frame, granted } = await open({});
    vi.advanceTimersByTime(5_000);
    for (let step = 0; step < 3; step += 1) await press(DOWN);
    vi.advanceTimersByTime(2_000);
    await press(ENTER);
    expect(frame()).toContain("press enter once more");
    await press(BACK);
    expect(frame()).not.toContain("press enter once more");
    await press(ENTER);
    expect(granted).not.toHaveBeenCalled();
  });

  it("over the pager Backspace is a pager key", async () => {
    const { press, text } = await open({ preempted: true, coversPager: true });
    await press(BACK);
    await press(BACK.repeat(2));
    expect(text()).toBe("abcd");
    await press(DOWN); // the card takes the keys, the pager is still under it
    await press(BACK);
    await press(BACK.repeat(2));
    await press(`${BACK}x`);
    expect(text()).toBe("abcd");
  });
});
