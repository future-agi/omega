/**
 * The question about the folder, answered in any way: keys in any order and at any pace, with and without words that stand there
 * already. An Enter trusts the folder on an empty message line with Yes marked, or behind an arrow, and in no other way: never behind a key
 * that leads away from Yes, with no key back. And no sign gets lost: behind words that stand there, every sign goes out with them, in its place.
 * The rules themselves are tried in folder-question-keys.test.ts, far more often; here they go through the card.
 */
import { render } from "ink-testing-library";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildTrustCeremony } from "../../directory-trust.js";
import { noAnswerBefore } from "../prompt-ready.test-helper.js";
import { defaultTuiTheme } from "../theme.js";
import { crashesInkKeyParser } from "../terminal-input-guard.js";
import { TrustPrompt, type TrustPromptChoice } from "./TrustPrompt.js";

const ESC = "\u001b";
const ENTER = "\r";
const ARROWS: readonly string[] = [`${ESC}[A`, `${ESC}[B`];
const BACKSPACE = "\u007f";
const paste = (text: string): string => `${ESC}[200~${text}${ESC}[201~`;
/** The late end of a paste: it is no sign for the message and no key, and it takes the mark away. */
const LINE_END = paste("\r");
/** What a hand can do there. Enter comes often: it is the key that can trust. */
const ACTIONS: readonly string[] = [
  ENTER,
  ENTER,
  ENTER,
  ENTER,
  ENTER,
  ...ARROWS,
  "1",
  "1",
  "2",
  " ",
  "p",
  "x",
  "修",
  "yes",
  "ok",
  "no way, fix it",
  BACKSPACE,
  paste("is this "),
  paste("1"),
  paste("yes"),
  LINE_END,
];
const PAUSES = [20, 90, 320, 650, 760, 1_100, 1_500];
/** So many ways in every run. `TRUST_WAYS` tries more, and `TRUST_FROM` others. */
const WAYS = Number(process.env.TRUST_WAYS ?? 400);
const FROM = Number(process.env.TRUST_FROM ?? 1);
const CEREMONY = buildTrustCeremony({ workspaceRoot: "/work/shop", homeDir: "/home/dev" });

/** React works in turns of its own, which no test clock moves. */
const realTurn = setImmediate;
const turns = async (): Promise<void> => {
  for (let turn = 0; turn < 3; turn += 1) await new Promise<void>((resolve) => realTurn(resolve));
};
const pass = async (ms: number): Promise<void> => {
  await turns();
  await vi.advanceTimersByTimeAsync(ms);
  await turns();
};

/** Numbers that look random and are the same in every run. */
function diceOf(seed: number): (most: number) => number {
  let state = seed * 7_919;
  return (most) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7fffffff;
    return (state >>> 9) % most;
  };
}

beforeEach(
  () =>
    void vi.useFakeTimers({
      toFake: [
        "Date",
        "performance",
        "setTimeout",
        "clearTimeout",
        "setInterval",
        "clearInterval",
        "setImmediate",
        "clearImmediate",
      ],
    }),
);
afterEach(() => void vi.useRealTimers());

/** One way to the end: undefined, or what went wrong with every key that led to it. */
async function goes(
  seed: number,
): Promise<{ readonly fault?: string; readonly choice?: TrustPromptChoice }> {
  const dice = diceOf(seed);
  const pick = <T,>(some: readonly T[]): T => some[dice(some.length)]!;
  noAnswerBefore();
  const box = { text: pick(["", "", "fix it", "is this "]) };
  const waiting = pick([undefined, undefined, "fix the login page"]);
  const keysWereTaken = pick([true, true, false]);
  const choices: TrustPromptChoice[] = [];
  const view = render(
    <TrustPrompt
      theme={defaultTuiTheme}
      ceremony={CEREMONY}
      columns={100}
      opensOn={pick(["trusted", "trusted", "reduced"] as const)}
      keysWereTaken={keysWereTaken}
      onDecide={(choice) => void choices.push(choice)}
      onSent={() => undefined}
      waiting={waiting}
      onStrayInput={(text) => {
        box.text += text;
      }}
      onStrayErase={() => {
        box.text = Array.from(box.text).slice(0, -1).join("");
      }}
      draft={() => box.text}
    />,
  );
  const start = pick([30, 600, 1_300, 2_000]);
  await pass(start);
  const way = [
    `box ${JSON.stringify(box.text)}, waits ${waiting ?? "nothing"}, first box ${keysWereTaken}, ${start} ms`,
  ];
  /** The last thing that was no Enter: an arrow, a sign, or nothing at all. */
  let last: "arrow" | "sign" | undefined;
  let letters = 0;
  /** A key led away from Yes or was for the words, and none that leads back came behind it. */
  let away = false;
  /** Words that stood there from the beginning, and every sign behind them. Not where Backspace was pressed. */
  let message: string | undefined = box.text === "" ? undefined : box.text;
  for (let step = 0; step < 14 && choices.length === 0; step += 1) {
    const action = step > 11 ? ENTER : pick(ACTIONS);
    if (ARROWS.includes(action)) last = "arrow";
    else if (action !== ENTER) last = "sign";
    if (/[x修]|^ok$/u.test(action)) letters += 1;
    if (action === BACKSPACE) letters = Number.NEGATIVE_INFINITY;
    const isWords =
      action === BACKSPACE ||
      /[x修]|^ok$|^no way|200~/u.test(action) ||
      (/^(?:1|yes)$/u.test(action) && box.text.trim() !== "");
    if (action === "2" || action === ARROWS[1] || isWords) away = true;
    else if (action === "1" || action === ARROWS[0] || action === "yes") away = false;
    if (action === BACKSPACE) message = undefined;
    else if (message !== undefined && action !== ENTER && ![LINE_END, ...ARROWS].includes(action))
      message += action.replaceAll(/\u001b\[20[01]~/gu, "");
    // A word is typed sign by sign; a paste, an arrow and a key come whole.
    for (const part of action.startsWith(ESC) ? [action] : action) {
      view.stdin.write(part);
      if (action.length > 1 && !action.startsWith(ESC)) await pass(50);
    }
    const pause = pick(PAUSES);
    way.push(`${JSON.stringify(action)} ${pause}`);
    await pass(pause);
  }
  view.unmount();
  const [choice] = choices;
  const trusts = choice?.kind === "decide" && choice.decision === "trusted";
  const isSent = choice?.kind === "later" && choice.wrote === true;
  const fault =
    choices.length > 1
      ? "answered twice"
      : isSent && message !== undefined && box.text !== message
        ? `sent is not what was typed, ${JSON.stringify(message)}`
        : !trusts
          ? undefined
          : away
            ? "trusted behind a key that led away from Yes"
            : box.text.trim() !== "" && last !== "arrow"
              ? "trusted, and words stood in the line"
              : letters > 0 && last !== "arrow"
                ? "trusted, and words were lost"
                : waiting !== undefined && last === undefined
                  ? "trusted by the Enter for a message that waits"
                  : undefined;
  return {
    ...(fault === undefined
      ? {}
      : { fault: `${seed}: ${fault}: ${way.join(" · ")} -> box ${JSON.stringify(box.text)}` }),
    ...(choice === undefined ? {} : { choice }),
  };
}

const signs = (from: number, to: number): readonly string[] =>
  Array.from({ length: to - from + 1 }, (_, code) => String.fromCharCode(from + code));
const numbers = (to: number): readonly number[] => Array.from({ length: to }, (_, at) => at + 1);
/** What terminals send for every key there is, plain and with Shift, Alt and Ctrl, and what is no key: the mouse, the focus, a paste mark. */
const EVERY_KEY: readonly string[] = [
  ...signs(0, 127),
  ...signs(32, 127).map((sign) => `${ESC}${sign}`),
  ...["A", "B", "C", "D", "E", "F", "G", "H", "P", "Q", "R", "S", "Z"].flatMap((end) => [
    `${ESC}[${end}`,
    `${ESC}O${end}`,
  ]),
  ...["A", "B", "C", "D", "F", "H"].flatMap((end) =>
    numbers(8)
      .slice(1)
      .map((held) => `${ESC}[1;${held}${end}`),
  ),
  ...numbers(34).flatMap((key) => [`${ESC}[${key}~`, `${ESC}[${key};5~`]),
  ...numbers(127).flatMap((code) => [`${ESC}[${code}u`, `${ESC}[${code};5u`]),
  ...[
    "[<0;9;9M",
    "[<0;9;9m",
    "[<64;9;9M",
    "[I",
    "[O",
    "[200~",
    "[201~",
    "[M !!",
    "]11;rgb:0/0/0\u0007",
  ].map((rest) => `${ESC}${rest}`),
  LINE_END,
  paste("\n"),
];
const BYTES: readonly string[] = [
  ...signs(0, 127),
  ESC,
  ESC,
  ESC,
  "[",
  "[",
  "O",
  ";",
  "~",
  "<",
  "u",
  "é",
  "修",
  "\u200b",
  "\u0085",
];
/** An Enter, the plain Up and Down, the number 1 and a yes in words, also behind Ctrl+U in the same read: these may lead to a yes. */
const maySayYes = (input: string): boolean =>
  /[\r\n]|\u001b(?:\[|O)[AB]|^\d*1$|\[(?:13|49|89|121)(?:;1)?u/u.test(input) ||
  /^y(?:es)?$/iu.test(input.replace(/[\u0000-\u001a\u001c-\u001f\u007f]/gu, ""));

it(
  "whatever comes in, only Up, Down and a number leave a mark, and none of them while words stand",
  async () => {
    const dice = diceOf(FROM + 77);
    const raw = Array.from({ length: WAYS }, () =>
      Array.from({ length: 1 + dice(8) }, () => BYTES[dice(BYTES.length)]!).join(""),
    );
    const faults: string[] = [];
    let yeses = 0;
    for (const input of [...EVERY_KEY, ...raw]) {
      if (crashesInkKeyParser(input)) continue; // the chat's own guard drops these
      for (const before of ["nothing", "Up", "words"]) {
        noAnswerBefore();
        const box = { text: before === "words" ? "fix it" : "" };
        const choices: TrustPromptChoice[] = [];
        const view = render(
          <TrustPrompt
            theme={defaultTuiTheme}
            ceremony={CEREMONY}
            columns={100}
            opensOn="trusted"
            keysWereTaken
            onDecide={(choice) => void choices.push(choice)}
            onSent={() => undefined}
            onStrayInput={(text) => {
              box.text += text;
            }}
            onStrayErase={() => {
              box.text = Array.from(box.text).slice(0, -1).join("");
            }}
            draft={() => box.text}
          />,
        );
        await pass(2_000);
        if (before === "Up") {
          view.stdin.write(ARROWS[0]!);
          await pass(400);
        }
        view.stdin.write(input);
        await pass(900);
        for (let enter = 0; enter < 3 && choices.length === 0; enter += 1) {
          view.stdin.write(ENTER);
          await pass(1_100);
        }
        view.unmount();
        const [choice] = choices;
        if (choice?.kind !== "decide" || choice.decision !== "trusted") continue;
        yeses += 1;
        if (before === "words" || !maySayYes(input))
          faults.push(`${JSON.stringify(input)} behind ${before}`);
      }
    }
    expect(faults.slice(0, 12)).toEqual([]);
    expect(yeses).toBeGreaterThan(8);
  },
  240_000 + WAYS * 600,
);

it(
  "an Enter trusts the folder on an empty line with Yes marked, or behind an arrow, and in no other way",
  async () => {
    const faults: string[] = [];
    const seen = { trusted: 0, not: 0, sent: 0 };
    for (let seed = FROM; seed < FROM + WAYS; seed += 1) {
      const { fault, choice } = await goes(seed);
      if (fault !== undefined) faults.push(fault);
      if (choice?.kind === "later" && choice.wrote === true) seen.sent += 1;
      else if (choice?.kind === "decide" && choice.decision === "trusted") seen.trusted += 1;
      else seen.not += 1;
    }
    expect(faults.slice(0, 5)).toEqual([]);
    // The ways end in every answer, so the rule is looked at from all sides.
    for (const times of Object.values(seen))
      expect(times, JSON.stringify(seen)).toBeGreaterThan(WAYS / 50);
  },
  120_000 + WAYS * 200,
);
