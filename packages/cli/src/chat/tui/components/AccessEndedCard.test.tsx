import { render } from "ink-testing-library";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AccessChoice } from "../../ended-access.js";
import { QUESTION_NEW_MS } from "../consent-gesture.js";
import { noAnswerBefore } from "../prompt-ready.test-helper.js";
import { defaultTuiTheme } from "../theme.js";
import { KEY_ALONE_MS, TYPING_PAUSE_MS } from "../typing-pause.js";
import { AccessEndedCard } from "./AccessEndedCard.js";

const PAID = "Go on with OpenAI (gpt-5.5), each request charged to the key in OPENAI_API_KEY";
const choices: readonly AccessChoice[] = [
  { kind: "sign-in", label: "Sign in to Claude again", account: true },
  { kind: "go-on", label: PAID, vendor: "openai", model: "gpt-5.5" },
  { kind: "not-now", label: "Not now" },
];
/** The card has stood long enough for a yes. */
const READABLE_MS = QUESTION_NEW_MS + TYPING_PAUSE_MS + 50;
/** A key counts once nothing followed it for this long. */
const ALONE_MS = KEY_ALONE_MS + 50;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function card(waits = 1, ways = choices, onStrayErase = () => {}, waitsAfterMs?: number) {
  const onChoose = vi.fn();
  const typed: string[] = [];
  const screen = render(
    <AccessEndedCard
      theme={defaultTuiTheme}
      choices={ways}
      waits={waits}
      onChoose={onChoose}
      onStrayInput={(text) => typed.push(text)}
      onStrayErase={onStrayErase}
      draft={() => typed.join("")}
      {...(waitsAfterMs === undefined ? {} : { waitsAfterMs })}
    />,
  );
  const frame = () => (screen.lastFrame() ?? "").replace(/\s+/gu, " ");
  const press = async (keys: string) => {
    screen.stdin.write(keys);
    await pause(25);
  };
  return { onChoose, typed, frame, press };
}

beforeEach(() => noAnswerBefore()); // the card of the test before was answered with one of these keys

describe("the card after a sign-in ended", () => {
  it("opens on not now, names who pays, and a number with Enter chooses", async () => {
    const { onChoose, frame, press } = card();
    expect(frame()).toContain("1 Sign in to Claude again, and send your message");
    expect(frame()).toContain(`2 ${PAID}, and send your message`);
    expect(frame()).toContain("❯ 3 Not now (your message goes back to the input)");
    expect(frame()).toContain("↑/↓ or a number, then ⏎");
    await pause(READABLE_MS);
    await press("1");
    await pause(ALONE_MS);
    expect(frame()).toContain("❯ 1 Sign in to Claude again");
    await press("2"); // another number changes the choice
    await pause(ALONE_MS);
    expect(frame()).toContain(`❯ 2 ${PAID}`);
    expect(onChoose).not.toHaveBeenCalled();
    await press("\r");
    expect(onChoose).toHaveBeenCalledExactlyOnceWith(choices[1]);
    await press("1");
    await press("\r");
    expect(onChoose).toHaveBeenCalledTimes(1);
  });

  it("gives text that still stands on the card to the message box when Esc closes it", async () => {
    const { onChoose, typed, press } = card();
    await pause(READABLE_MS);
    for (const key of "wait") await press(key);
    await press("\u001b");
    await vi.waitFor(() => expect(onChoose).toHaveBeenCalledExactlyOnceWith(choices[2]));
    expect(typed.join("")).toBe("wait");
  });

  it("opens on another model of the same provider, so one key goes on", async () => {
    const instead: readonly AccessChoice[] = [
      { kind: "go-on", label: "Go on with b", vendor: "x", model: "b", insteadOfDefault: true },
      { kind: "go-on", label: "Go on with c", vendor: "x", model: "c", insteadOfDefault: true },
      { kind: "not-now", label: "Not now" },
    ];
    const { onChoose, frame, press } = card(1, instead);
    expect(frame()).toContain("❯ 1 Go on with b, and send your message");
    await pause(READABLE_MS);
    await press("\r");
    expect(onChoose).toHaveBeenCalledExactlyOnceWith(instead[0]);
    const early = card(1, instead);
    await early.press("\r"); // in its first moment the key can belong to what was typed
    expect(early.onChoose).not.toHaveBeenCalled();
    const left = card(1, instead);
    await pause(READABLE_MS);
    await left.press("\u001b");
    await vi.waitFor(() => expect(left.onChoose).toHaveBeenCalledExactlyOnceWith(instead[2]));
  });

  it("does not take the Enter behind a message for the other model it marked, and Backspace goes to that message", async () => {
    const instead: readonly AccessChoice[] = [
      { kind: "go-on", label: "Go on with b", vendor: "x", model: "b", insteadOfDefault: true },
      { kind: "not-now", label: "Not now" },
    ];
    const onStrayErase = vi.fn();
    const { onChoose, typed, frame, press } = card(1, instead, onStrayErase);
    for (const key of "wait") await press(key);
    await press("\u007f");
    expect(onStrayErase).toHaveBeenCalledOnce();
    await pause(1_200);
    await press("\r");
    await pause(ALONE_MS);
    expect(onChoose).not.toHaveBeenCalled();
    expect(typed.join("")).toBe("wait");
    expect(frame()).toContain("your message is kept, not sent");
    await press("1");
    await pause(ALONE_MS);
    await press("\r");
    expect(onChoose).toHaveBeenCalledExactlyOnceWith(instead[0]);
  });

  it("opens on waiting for a busy provider, and waits by itself only when nobody touches it", async () => {
    const waitsMs = READABLE_MS + 400;
    const busy: readonly AccessChoice[] = [
      { kind: "again", label: "Wait and try again", byItself: true },
      { kind: "go-on", label: PAID, vendor: "openai", model: "gpt-5.5", forNow: true },
      { kind: "not-now", label: "Not now" },
    ];
    const { onChoose, frame } = card(1, busy, undefined, waitsMs);
    expect(frame()).toContain("❯ 1 Wait and try again 2 Go on with OpenAI");
    expect(frame()).toMatch(/esc not now · after \d+ s it waits by itself/u);
    await pause(waitsMs + 100);
    expect(onChoose).toHaveBeenCalledExactlyOnceWith(busy[0]);
    const touched = card(1, busy, undefined, waitsMs);
    await pause(READABLE_MS);
    await touched.press("\u001b[B");
    await pause(500);
    expect(touched.onChoose).not.toHaveBeenCalled();
    expect(touched.frame()).toContain(`❯ 2 ${PAID}`);
    expect(touched.frame()).not.toContain("by itself");
    const again = card(1, [{ kind: "again", label: "Wait and try again" }, ...busy.slice(1)], undefined, waitsMs);
    await pause(waitsMs + 100);
    expect(again.onChoose).not.toHaveBeenCalled();
    const behind = card(1, busy); // an Enter behind a message was meant for the message
    for (const key of "wait") await behind.press(key);
    await pause(1_200);
    await behind.press("\r");
    await pause(ALONE_MS);
    expect(behind.onChoose).not.toHaveBeenCalled();
    expect(behind.typed.join("")).toBe("wait");
  }, 30_000);

  it("speaks of every message that waits, and of none when none does", () => {
    for (const [waits, words] of [
      [2, "3 Not now (your messages go back to the input)"],
      [0, "3 Not now ↑/↓"],
    ] as const)
      expect(card(waits).frame()).toContain(words);
  });

  it("signs in again with 1 and Enter", async () => {
    const { onChoose, press } = card();
    await pause(READABLE_MS);
    await press("1");
    await press("\r");
    expect(onChoose).toHaveBeenCalledExactlyOnceWith(choices[0]);
  });

  it("chooses nothing by a message that begins with a number, and gives all of it to the message box", async () => {
    const { onChoose, typed, frame, press } = card();
    await pause(READABLE_MS);
    for (const key of "2 plus 2 is what?") await press(key);
    expect(frame()).toContain("Enter: kept for your message");
    await press("\r");
    expect(onChoose).not.toHaveBeenCalled();
    expect(typed.join("")).toBe("2 plus 2 is what?");
    expect(frame()).toContain("❯ 3 Not now");
    await pause(ALONE_MS);
    await press("\r");
    expect(onChoose).not.toHaveBeenCalledWith(choices[1]);
  });

  it("takes no answer from keys that were on their way when it came", async () => {
    const { onChoose, press } = card();
    await press("2");
    await press("\r");
    await press("\u001b");
    expect(onChoose).not.toHaveBeenCalled();
  });

  it("gives typed text to the message box: a sentence with a number and Enter chooses nothing", async () => {
    const { onChoose, typed, press } = card();
    await pause(READABLE_MS);
    for (const key of ["a", "d", "d", " ", "2", " ", "m", "o", "r", "e", "\r"]) await press(key);
    expect(onChoose).not.toHaveBeenCalled();
    expect(typed.join("")).toBe("add 2 more");
  });

  it("means not now with Esc", async () => {
    const { onChoose, press } = card();
    await pause(READABLE_MS);
    await press("\u001b");
    await vi.waitFor(() => expect(onChoose).toHaveBeenCalledExactlyOnceWith(choices[2]));
  });
});
