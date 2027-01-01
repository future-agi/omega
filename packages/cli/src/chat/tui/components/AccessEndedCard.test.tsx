import { render } from "ink-testing-library";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AccessChoice } from "../../ended-access.js";
import { QUESTION_NEW_MS } from "../consent-gesture.js";
import { marginOf } from "../page.js";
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
      {...(ways.some(({ kind }) => kind === "choose-model") ? { title: "" } : {})}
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

describe("the card after a plan was used up", () => {
  const ways: readonly AccessChoice[] = [
    { kind: "wait", label: "Go on by itself at 14:30", until: 1, marked: true, byItself: true },
    choices[1]!,
    { kind: "not-now", label: "Stop here" },
  ];
  const planCard = (happensAlone: boolean) => {
    const [onChoose, onTouched] = [vi.fn(), vi.fn()];
    const props = { theme: defaultTuiTheme, choices: ways, waits: 1, onChoose, onTouched, onStrayInput: () => {}, draft: () => "" };
    const screen = render(<AccessEndedCard {...props} happensAlone={happensAlone} />);
    const frame = () => (screen.lastFrame() ?? "").replace(/\s+/gu, " ");
    return { onChoose, onTouched, frame, screen };
  };

  it("opens on waiting, says that it happens untouched too, and one Enter chooses it", async () => {
    const { onChoose, onTouched, frame, screen } = planCard(true);
    expect(frame()).toContain("❯ Go on by itself at 14:30");
    expect(frame()).toContain("Happens also if you do nothing.");
    await pause(READABLE_MS);
    expect(onChoose).not.toHaveBeenCalled();
    expect(onTouched).not.toHaveBeenCalled();
    screen.stdin.write("\r");
    await vi.waitFor(() => expect(onChoose).toHaveBeenCalledExactlyOnceWith(ways[0]));
  });

  it("tells the chat when a key is pressed, and promises nothing where it would not happen", async () => {
    const { onTouched, screen } = planCard(true);
    await pause(READABLE_MS);
    screen.stdin.write("\u001b[B");
    await vi.waitFor(() => expect(onTouched).toHaveBeenCalled());
    expect(planCard(false).frame()).not.toContain("Happens also");
  });
});

describe("the card after a sign-in ended", () => {
  it("stands on a surface in the column of the words, and gives up its empty rows before a word", () => {
    const drawn = (rows: number): readonly string[] =>
      (
        render(
          <AccessEndedCard
            theme={defaultTuiTheme}
            choices={[{ kind: "connect", label: "Connect another account" }, choices[2]!]}
            waits={0}
            onChoose={() => {}}
            onStrayInput={() => {}}
            draft={() => ""}
            columns={100}
            rows={rows}
          />,
        ).lastFrame() ?? ""
      ).split("\n");
    const said = (row: string): string => row.trim().replace(/^[▄▀]+$/u, "edge");
    const words = ["How do you want to go on?", "❯ Connect another account", "Not now"];
    expect(drawn(34).map(said)).toEqual(["edge", words[0], "", words[1], words[2], "", "Enter chooses · Esc back", "edge"]);
    expect(drawn(20).map(said)).toEqual(["edge", ...words, "Enter chooses · Esc back", "edge"]);
    expect(drawn(6).map(said)).toEqual([...words, "Enter chooses · Esc back"]);
    const at = (word: string): number => drawn(34).find((row) => row.includes(word))!.indexOf(word);
    expect(at("How do")).toBe(marginOf(100));
    expect([at("Connect"), at("Not now"), at("Enter")]).toEqual([at("How do"), at("How do"), at("How do")]);
  });

  it("opens on not now, names who pays, and a number with Enter chooses", async () => {
    const { onChoose, frame, press } = card();
    expect(frame()).toContain("Sign in to Claude again, and send your message");
    expect(frame()).toContain(`${PAID}, and send your message`);
    expect(frame()).toContain("❯ Not now (your message goes back to the input)");
    expect(frame()).toContain("Enter chooses · Esc back");
    await pause(READABLE_MS);
    await press("1");
    await pause(ALONE_MS);
    expect(frame()).toContain("❯ Sign in to Claude again");
    await press("2"); // another number changes the choice
    await pause(ALONE_MS);
    expect(frame()).toContain(`❯ ${PAID}`);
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
    expect(frame()).toContain("❯ Go on with b, and send your message");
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

  it("asks about an ended model without a title, and marks a model that may cost more only when the person does", async () => {
    const ways = (insteadOfEnded: "no dearer" | "may be dearer"): readonly AccessChoice[] => [
      { kind: "go-on", label: "Go on with b", vendor: "x", model: "b", insteadOfEnded },
      { kind: "choose-model", label: "Choose another model" },
    ];
    const same = card(1, ways("no dearer"));
    expect(same.frame()).toContain("❯ Go on with b Choose another model Enter chooses");
    const { onChoose, typed, frame, press } = card(1, ways("may be dearer"));
    expect(frame()).toContain("Go on with b ❯ Choose another model");
    await pause(READABLE_MS);
    for (const key of "wait") await press(key);
    await pause(1_200);
    await press("\r"); // meant for the message
    await pause(ALONE_MS);
    expect(onChoose).not.toHaveBeenCalled();
    expect(typed.join("")).toBe("wait");
    await press("\u001b");
    await vi.waitFor(() =>
      expect(onChoose).toHaveBeenCalledExactlyOnceWith({ kind: "not-now", label: "Not now" }),
    );
  });

  it.each([
    { kind: "sign-in", label: "Enter another Google key", account: false },
    { kind: "connect", label: "Connect another account or service" },
  ] as const)("opens on '$label': one Enter goes there, but not one behind a message", async (way) => {
    const ways: readonly AccessChoice[] = [way, { kind: "not-now", label: "Not now" }];
    const read = card(1, ways);
    expect(read.frame()).toContain(`❯ ${way.label}, and send your message Not now`);
    await pause(READABLE_MS);
    await read.press("\r");
    await vi.waitFor(() => expect(read.onChoose).toHaveBeenCalledExactlyOnceWith(way));
    const written = card(1, ways);
    await pause(READABLE_MS);
    for (const key of "wait") await written.press(key);
    await pause(1_200);
    await written.press("\r");
    await pause(ALONE_MS);
    expect(written.onChoose).not.toHaveBeenCalled();
  }, 20_000);

  const OF_ANTHROPIC = ["sk", "ant", "api03", `${"aB3dE5gH7jK9".repeat(7)}9f2c`].join("-");
  const OF_GROQ = `gsk_${"aB3dE5gH7jK9".repeat(5).slice(0, 48)}9f2c`;
  it.each([
    ["pasted", [`\u001b[200~${OF_ANTHROPIC}\u001b[201~`]],
    ["typed", [...OF_ANTHROPIC]],
    ["of another company", [`\u001b[200~${OF_GROQ}\u001b[201~`]],
  ])("goes on with a key that is %s where another one can be entered, also when Enter is held", async (_how, pieces) => {
    const ways: readonly AccessChoice[] = [
      { kind: "sign-in", label: "Enter another key here", account: false },
      { kind: "not-now", label: "Not now" },
    ];
    const { onChoose, typed, frame, press } = card(1, ways);
    await pause(READABLE_MS);
    for (const piece of pieces) await press(piece);
    await pause(1_200);
    for (let at = 0; at < 3 && onChoose.mock.calls.length === 0; at += 1) {
      await press("\r");
      await pause(1_200);
    }
    // "Not now": the message box asks about the key then, as about every key. Nothing of it stands on the card.
    expect(onChoose).toHaveBeenCalledExactlyOnceWith(ways[1]);
    expect(typed.join("")).toContain("aB3dE5gH");
    expect(frame()).not.toContain("aB3dE5gH");
  }, 30_000);

  it("says how to choose when words stand below its own mark", async () => {
    const ways: readonly AccessChoice[] = [
      { kind: "sign-in", label: "Enter another key here", account: false },
      { kind: "not-now", label: "Not now" },
    ];
    const { onChoose, frame, press } = card(1, ways);
    await pause(READABLE_MS);
    for (const key of "wait") await press(key);
    await pause(1_200);
    for (let at = 0; at < 6; at += 1) await press("\r");
    await pause(ALONE_MS);
    expect(onChoose).not.toHaveBeenCalled();
    expect(frame()).toContain("Up or Down, then Enter · Esc back");
    expect(frame()).not.toContain("Enter chooses");
  }, 20_000);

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
    expect(frame()).toContain("❯ Wait and try again Go on with OpenAI");
    expect(frame()).toMatch(/Esc back · after \d+ s it waits by itself/u);
    await pause(waitsMs + 100);
    expect(onChoose).toHaveBeenCalledExactlyOnceWith(busy[0]);
    const touched = card(1, busy, undefined, waitsMs);
    await pause(READABLE_MS);
    await touched.press("\u001b[B");
    await pause(500);
    expect(touched.onChoose).not.toHaveBeenCalled();
    expect(touched.frame()).toContain(`❯ ${PAID}`);
    expect(touched.frame()).not.toContain("by itself");
    const again = card(
      1,
      [{ kind: "again", label: "Wait and try again" }, ...busy.slice(1)],
      undefined,
      waitsMs,
    );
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
      [2, "Not now (your messages go back to the input)"],
      [0, "Not now Enter chooses"],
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

  it("shows nothing of a key that is pasted behind words, whoever made it, and gives all of it to the message box", async () => {
    const without = `${"aB3dE5gH7jK9".repeat(2)}9f2c5b4a`;
    for (const key of [["sk", "ant", "api03", "made0up1".repeat(6)].join("-"), without]) {
      const { typed, frame, press } = card();
      await pause(READABLE_MS);
      for (const one of "why is") await press(one);
      await press(key);
      expect(frame()).toContain("Enter: kept for your message");
      expect(frame()).toContain("why ••••••");
      expect(frame()).not.toContain(key.slice(8, 20));
      await press("\r");
      expect(typed.join("")).toBe(`why is${key}`);
    }
  });

  it("chooses nothing by a message that begins with a number, and gives all of it to the message box", async () => {
    const { onChoose, typed, frame, press } = card();
    await pause(READABLE_MS);
    for (const key of "2 plus 2 is what?") await press(key);
    expect(frame()).toContain("Enter: kept for your message");
    await press("\r");
    expect(onChoose).not.toHaveBeenCalled();
    expect(typed.join("")).toBe("2 plus 2 is what?");
    expect(frame()).toContain("❯ Not now");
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
