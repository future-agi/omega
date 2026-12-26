import { afterEach, describe, expect, it, vi } from "vitest";
import { soundsLikeYes } from "../../answer-words.js";
import { buildTrustCeremony } from "../../directory-trust.js";
import { QUESTION_NEW_MS, SAME_KEY_AGAIN_MS } from "../consent-gesture.js";
import { createTrackedInkRenderer } from "../ink-test-renderer.test-helper.js";
import { noAnswerBefore } from "../prompt-ready.test-helper.js";
import { defaultTuiTheme } from "../theme.js";
import type { TuiApprovalRequest } from "../types.js";
import { KEY_ALONE_MS, TYPING_PAUSE_MS } from "../typing-pause.js";
import { ApprovalOverlay } from "./ApprovalOverlay.js";
import { approvalOpeningIndex, keyArrivedNotice } from "./approval-keys.js";
import { TrustPrompt } from "./TrustPrompt.js";
import { YesNoQuestion } from "./YesNoQuestion.js";

/** A yes counts only as a key or word meant for this card, pressed after it could be read, with nothing else in the line. */
vi.setConfig({ testTimeout: 20_000 });
const { render, cleanup } = createTrackedInkRenderer();
afterEach(() => {
  cleanup();
  noAnswerBefore();
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const READABLE_MS = QUESTION_NEW_MS + TYPING_PAUSE_MS + 100;
/** Longer than the mark that a 2 has moved stands before an Enter takes it. */
const MARK_STANDS_MS = 1_100;
/** The yes on this card that covers more than this one time. */
const WIDER = "Yes, for exactly this until I close Omega";
const REQUEST: TuiApprovalRequest = {
  id: "req-1",
  command: "npm publish",
  risk: "high",
  factor: "external_effect",
};

async function card(options: { readonly draft?: string; readonly after?: number } = {}) {
  const onDecide = vi.fn();
  const onWish = vi.fn();
  let kept = options.draft ?? "";
  const element = (request: TuiApprovalRequest) => (
    <ApprovalOverlay
      theme={defaultTuiTheme}
      request={request}
      columns={90}
      rows={40}
      onDecide={onDecide}
      onWish={onWish}
      onInterrupt={() => onDecide("deny", "interrupted")}
      onStrayInput={(text) => {
        kept += text;
      }}
      draft={() => kept}
    />
  );
  const view = render(element(REQUEST));
  await sleep(options.after ?? READABLE_MS);
  return {
    onDecide,
    onWish,
    kept: () => kept,
    frame: () => (view.lastFrame() ?? "").replace(/\s+/gu, " "),
    press: (keys: string) => view.stdin.write(keys),
    /** One key after the other, so far apart. */
    type: async (text: string, apart: number) => {
      for (const key of text) {
        view.stdin.write(key);
        await sleep(apart);
      }
    },
    next: () =>
      view.rerender(element({ ...REQUEST, id: "req-2", command: "npm publish --tag next" })),
  };
}

describe("a sentence is no yes", () => {
  it.each(["use pnpm instead", "undo it", "1 more", "2 files", "é tu", "& no", '"no"'])(
    "%j typed slowly after Enter on a no",
    async (text) => {
      const { onDecide, press, type } = await card();
      press("\r"); // the card had marked no
      await sleep(TYPING_PAUSE_MS + 50);
      await type(text, 350);
      await sleep(KEY_ALONE_MS + 100);
      expect(onDecide.mock.calls.filter(([decision]) => decision !== "deny")).toEqual([]);
    },
  );

  it("Enter on the marked no is a no at once, and a 1 behind it changes nothing", async () => {
    const { onDecide, press, frame } = await card();
    expect(frame()).toContain("❯ No");
    press("\r");
    await sleep(TYPING_PAUSE_MS + 50);
    expect(onDecide.mock.calls).toEqual([["deny"]]);
    press("1");
    await sleep(KEY_ALONE_MS + 150);
    expect(onDecide.mock.calls).toEqual([["deny"]]);
  });

  it.each([
    ["only then deplo", "y"],
    ["take a lo", "ok"],
    ["go to step", "1"],
  ])("%j, and then %j with Enter, can be the end of a message: it goes there when more follows", async (draft, end) => {
    const { onDecide, press, kept, frame, type } = await card({ draft });
    press(end);
    await sleep(100);
    press("\r");
    await sleep(KEY_ALONE_MS + 100);
    expect(onDecide).not.toHaveBeenCalled();
    expect(frame()).toContain("Enter again: yes, this one time");
    await type(" first", 60);
    await sleep(KEY_ALONE_MS + 100);
    press("\r");
    await sleep(KEY_ALONE_MS + 100);
    expect(onDecide).not.toHaveBeenCalled();
    expect(kept()).toBe(`${draft}${end} first`);
  });
});

describe("a digit or a short answer with Enter while a message waits in the box", () => {
  it.each([
    ["1", "yes, this one time", "once"],
    ["y", "yes, this one time", "once"],
    ["n", "no", "deny"],
  ])("%j: the first Enter asks, the second one answers, and the message stays as it was", async (key, does, decision) => {
    const { onDecide, press, kept, frame } = await card({ draft: "also look at the " });
    press(key);
    await sleep(100);
    press("\r");
    await vi.waitFor(() => expect(frame()).toContain(`Enter again: ${does}`));
    // Nothing else on the question says something about Enter.
    expect(frame().match(/Enter|⏎/gu)).toHaveLength(1);
    await sleep(QUESTION_NEW_MS + TYPING_PAUSE_MS);
    expect(onDecide).not.toHaveBeenCalled();
    press("\r");
    await vi.waitFor(() => expect(onDecide).toHaveBeenCalledTimes(1));
    expect(onDecide.mock.calls[0]![0]).toBe(decision);
    expect(kept()).toBe("also look at the ");
  });

  it.each([
    ["Up", "\u001b[A", "once"],
    ["Down", "\u001b[B", "session"],
  ])("a row chosen by an arrow is meant for the card: %s from No and one Enter answer, and the message stays", async (_name, arrow, decision) => {
    const { onDecide, press, kept } = await card({ draft: "also look at the " });
    press(arrow);
    await sleep(120 + TYPING_PAUSE_MS);
    press("\r");
    await vi.waitFor(() => expect(onDecide.mock.calls).toEqual([[decision]]));
    expect(kept()).toBe("also look at the ");
  });

  it("asks at a yes/no question too", async () => {
    const onAnswer = vi.fn();
    const onStrayInput = vi.fn();
    const view = render(
      <YesNoQuestion
        theme={defaultTuiTheme}
        title="Delete"
        question="Delete it?"
        yes="delete"
        no="keep it"
        columns={90}
        onAnswer={onAnswer}
        onStrayInput={onStrayInput}
        draft={() => "also look at the "}
      />,
    );
    await sleep(READABLE_MS);
    view.stdin.write("1");
    await sleep(100);
    view.stdin.write("\r");
    await vi.waitFor(() => expect(view.lastFrame()).toContain("Enter again: delete"));
    await sleep(QUESTION_NEW_MS + TYPING_PAUSE_MS);
    expect(onAnswer).not.toHaveBeenCalled();
    view.stdin.write("\r");
    await vi.waitFor(() => expect(onAnswer.mock.calls).toEqual([[true]]));
    expect(onStrayInput).not.toHaveBeenCalled();
  });
});

describe("a word that means: run nothing", () => {
  const send = async (view: ReturnType<typeof render>, word: string): Promise<void> => {
    await sleep(READABLE_MS + 300);
    for (const sign of word) {
      view.stdin.write(sign);
      await sleep(5);
    }
    await sleep(100);
    view.stdin.write("\r");
  };

  it.each(["stop", "cancel", "nope", "no??"])("%j is a no at a yes/no question", async (word) => {
    const onAnswer = vi.fn();
    const onStrayInput = vi.fn();
    const view = render(
      <YesNoQuestion
        theme={defaultTuiTheme}
        title="Delete"
        question="Delete it?"
        yes="delete"
        no="keep it"
        columns={90}
        onAnswer={onAnswer}
        onStrayInput={onStrayInput}
        draft={() => ""}
      />,
    );
    await send(view, word);
    await vi.waitFor(() => expect(onAnswer.mock.calls).toEqual([[false]]));
    expect(onStrayInput).not.toHaveBeenCalled();
  });

  it.each([
    ["stop", { kind: "later" }],
    ["don't", { kind: "later" }],
    ["no??", { kind: "decide", decision: "reduced" }],
  ])("%j at the trust question trusts nothing", async (word, decision) => {
    const onDecide = vi.fn();
    const view = render(
      <TrustPrompt
        theme={defaultTuiTheme}
        opensOn="trusted"
        keepsAnswer
        onDecide={onDecide}
        onStrayInput={() => {}}
        ceremony={buildTrustCeremony({ workspaceRoot: "/work/repo", homeDir: "/home/dev" })}
        columns={90}
        rows={40}
      />,
    );
    await send(view, word);
    await vi.waitFor(() => expect(onDecide).toHaveBeenCalledTimes(1));
    expect(onDecide.mock.calls[0]![0]).toMatchObject(decision);
  });
});

describe("a yes in other words than the card knows", () => {
  it.each([
    "yes, please",
    "sure",
    "allow",
    "approve",
    "go ahead",
    "ok do it",
    "Yes, go ahead!",
    "yup",
  ])("%j runs nothing and refuses nothing: the card asks for a key", async (text) => {
    expect(soundsLikeYes(text)).toBe(true);
    const { onDecide, onWish, press, type, frame, kept } = await card();
    await type(text, 5);
    press("\r");
    await sleep(TYPING_PAUSE_MS + 50);
    expect(onDecide).not.toHaveBeenCalled();
    expect(onWish).not.toHaveBeenCalled();
    expect(frame()).toContain("Press 1 to allow, Esc for no");
    expect(kept()).toBe(text);
    press("1");
    await sleep(KEY_ALONE_MS + 100);
    expect(onDecide.mock.calls).toEqual([["once"]]);
  });

  it.each([
    "yes",
    "no",
    "yes but only the first",
    "use pnpm",
    "allow only npm",
    "do not run it",
    "stop",
    "",
  ])("%j is something else", (text) => {
    expect(soundsLikeYes(text)).toBe(false);
  });
});

describe("a key that still waited when the card ended", () => {
  it("does not count after Ctrl-C", async () => {
    const { onDecide, press } = await card();
    press("1");
    await sleep(100);
    press("\u0003");
    await sleep(KEY_ALONE_MS + 100);
    expect(onDecide.mock.calls).toEqual([["deny", "interrupted"]]);
  });

  it("does not count when the time of an unattended card is over", async () => {
    const onDecide = vi.fn();
    const view = render(
      <ApprovalOverlay
        theme={defaultTuiTheme}
        request={REQUEST}
        timeoutMs={READABLE_MS + 200}
        onDecide={onDecide}
      />,
    );
    await sleep(READABLE_MS);
    view.stdin.write("1");
    await sleep(KEY_ALONE_MS + 1_300);
    expect(onDecide.mock.calls).toEqual([["deny", "timed_out"]]);
  });

  it("does not count at the question before signing out", async () => {
    const onAnswer = vi.fn();
    const view = render(
      <YesNoQuestion
        theme={defaultTuiTheme}
        title="Confirm sign-out"
        question="Delete it?"
        yes="sign out"
        no="stay signed in"
        columns={90}
        onAnswer={onAnswer}
        onStrayInput={() => {}}
        draft={() => ""}
      />,
    );
    await sleep(READABLE_MS);
    view.stdin.write("1");
    await sleep(100);
    view.stdin.write("\u0003");
    await sleep(KEY_ALONE_MS + 100);
    expect(onAnswer.mock.calls).toEqual([[false]]);
  });

  it("does not trust a folder after Ctrl-C", async () => {
    const onDecide = vi.fn();
    const view = render(
      <TrustPrompt
        theme={defaultTuiTheme}
        opensOn="reduced"
        keepsAnswer
        onDecide={onDecide}
        onStrayInput={() => {}}
        ceremony={buildTrustCeremony({ workspaceRoot: "/work/repo", homeDir: "/home/dev" })}
        columns={90}
        rows={40}
      />,
    );
    await sleep(READABLE_MS + 300);
    view.stdin.write("1");
    await sleep(100);
    view.stdin.write("\u0003");
    await sleep(KEY_ALONE_MS + 100);
    expect(onDecide).not.toHaveBeenCalled();
    expect(view.lastFrame()).toContain("Ctrl+C again leaves");
  });
});

describe("several cards one after the other", () => {
  it("the key that answered one answers the next one only after a while, and never locks it", async () => {
    const { onDecide, press, next, frame } = await card();
    press("1");
    await sleep(KEY_ALONE_MS + 100);
    expect(onDecide).toHaveBeenCalledTimes(1);
    next();
    await sleep(QUESTION_NEW_MS + 150);
    press("1");
    await sleep(100);
    expect(frame()).toContain("too early, this had only just opened: press 1 again");
    await sleep(SAME_KEY_AGAIN_MS + KEY_ALONE_MS);
    expect(onDecide).toHaveBeenCalledTimes(1);
    press("1");
    await sleep(KEY_ALONE_MS + 100);
    expect(onDecide).toHaveBeenCalledTimes(2);
  });

  it("another key counts as soon as the card can be read", async () => {
    const { onDecide, press, next, frame } = await card();
    press("1");
    await sleep(KEY_ALONE_MS + 100);
    next();
    await sleep(QUESTION_NEW_MS + 100);
    press("2");
    await sleep(KEY_ALONE_MS + 100);
    expect(frame()).toContain(`❯ ${WIDER}`);
    expect(onDecide.mock.calls).toEqual([["once"]]);
    await sleep(MARK_STANDS_MS);
    press("\r");
    await vi.waitFor(() => expect(onDecide.mock.calls).toEqual([["once"], ["session"]]));
  });
});

describe("the folder question", () => {
  it.each(["1 more thing", " 1 more thing", "& then go"])(
    "%j typed slowly trusts nothing",
    async (text) => {
      const onDecide = vi.fn();
      let kept = "";
      const view = render(
        <TrustPrompt
          theme={defaultTuiTheme}
          opensOn="reduced"
          keepsAnswer
          onDecide={onDecide}
          columns={90}
          rows={40}
          ceremony={buildTrustCeremony({ workspaceRoot: "/work/repo", homeDir: "/home/dev" })}
          onStrayInput={(typed) => {
            kept += typed;
          }}
          draft={() => kept}
        />,
      );
      await sleep(READABLE_MS + 300);
      for (const key of text) {
        view.stdin.write(key);
        await sleep(350);
      }
      await sleep(KEY_ALONE_MS + 100);
      expect(onDecide).not.toHaveBeenCalled();
    },
    15_000,
  );
});

describe("the card shows at once that a key has arrived", () => {
  it("1 marks its answer in the next frame and says how to take it back", async () => {
    const { onDecide, press, frame } = await card();
    press("1");
    await sleep(40);
    expect(frame()).toContain("❯ Yes No");
    expect(frame()).toContain("1: once");
    expect(frame()).toContain("any other key takes it back");
    expect(onDecide).not.toHaveBeenCalled();
    await sleep(KEY_ALONE_MS + 60);
    expect(onDecide.mock.calls).toEqual([["once"]]);
  });

  it("2 marks the yes for longer in the next frame, and it is no answer that would have to be taken back", async () => {
    const { onDecide, press, frame } = await card();
    press("2");
    await sleep(40);
    expect(frame()).toContain(`❯ ${WIDER}`);
    expect(frame()).not.toContain("counts in a moment");
    await sleep(KEY_ALONE_MS + 60);
    expect(frame()).toContain("Enter: yes, for exactly this until I close Omega");
    await sleep(MARK_STANDS_MS);
    expect(onDecide).not.toHaveBeenCalled();
  });

  it.each([
    ["Up", "\u001b[A", "❯ No Yes, for exactly this"],
    ["Down", "\u001b[B", "❯ Yes, also after I close Omega"],
  ])("%s behind a 2 that still waits goes on from the mark that is on the screen", async (_name, arrow, marked) => {
    const { onDecide, press, frame } = await card();
    press("2");
    await sleep(200);
    expect(frame()).toContain(`❯ ${WIDER}`);
    press(arrow);
    await sleep(40);
    expect(frame()).toContain(marked);
    await sleep(KEY_ALONE_MS + 100);
    expect(frame()).toContain(marked); // the 2 is gone and marks nothing later
    expect(onDecide).not.toHaveBeenCalled();
  });

  it.each([
    ["an arrow", "\u001b[B"],
    ["Backspace", "\u007f"],
    ["a letter", "x"],
  ])("%s takes it back", async (_what, other) => {
    const { onDecide, press, frame } = await card();
    press("1");
    await sleep(200);
    press(other);
    await sleep(KEY_ALONE_MS + 100);
    expect(onDecide).not.toHaveBeenCalled();
    expect(frame()).not.toContain("any other key takes it back");
  });

  it("in 40 columns too, in one row", () => {
    for (const does of ["once", "session", "always", "no"])
      expect(keyArrivedNotice("1", does, 40).length).toBeLessThanOrEqual(38);
  });

  it("another number takes its place", async () => {
    const { onDecide, press, frame } = await card();
    press("1");
    await sleep(200);
    press("2");
    await sleep(40);
    expect(frame()).toContain(`❯ ${WIDER}`);
    expect(frame()).not.toContain("1: once");
    await sleep(KEY_ALONE_MS + MARK_STANDS_MS);
    expect(onDecide).not.toHaveBeenCalled(); // neither the 1 nor the 2
    press("\r");
    await vi.waitFor(() => expect(onDecide.mock.calls).toEqual([["session"]]));
  });

  it("the folder question too", async () => {
    const onDecide = vi.fn();
    const view = render(
      <TrustPrompt
        theme={defaultTuiTheme}
        opensOn="reduced"
        keepsAnswer
        onDecide={onDecide}
        columns={90}
        rows={40}
        ceremony={buildTrustCeremony({ workspaceRoot: "/work/repo", homeDir: "/home/dev" })}
      />,
    );
    await sleep(READABLE_MS + 300);
    view.stdin.write("1");
    await sleep(40);
    const frame = (view.lastFrame() ?? "").replace(/\s+/gu, " ");
    expect(frame).toContain("❯ Yes Not now");
    await sleep(KEY_ALONE_MS + 60);
    expect(onDecide).not.toHaveBeenCalled(); // it only moves the mark
    view.stdin.write("\r");
    await sleep(KEY_ALONE_MS);
    expect(onDecide).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ decision: "trusted", remember: true }),
    );
  });
});

describe("a card for what cannot be taken back", () => {
  const asks = {
    risk: "moderate",
    factor: "file_edit",
    kind: "file_edit",
    workspaceContained: true,
    fromLocalGate: true,
  } as const;
  it("opens on no, whatever its risk says, so Enter alone is no yes", () => {
    expect(approvalOpeningIndex(["deny", "once"], asks)).toBe(1);
    for (const risk of ["low", "moderate"])
      for (const factor of ["external_effect", "unconfined_shell", "far_act"])
        expect(
          approvalOpeningIndex(["deny", "once"], { risk, factor, fromLocalGate: true }),
          `${risk} ${factor}`,
        ).toBe(0);
    const yes = { always: "this deletes a namespace" };
    expect(approvalOpeningIndex(["deny", "once"], { ...asks, yes })).toBe(0);
    expect(approvalOpeningIndex(["deny", "once", "session"], { ...asks, risk: "low", yes })).toBe(
      0,
    );
    expect(
      approvalOpeningIndex(["deny", "once", "session"], {
        ...asks,
        yes: { again: "allow edits in shop" },
      }),
    ).toBe(1);
  });
});
