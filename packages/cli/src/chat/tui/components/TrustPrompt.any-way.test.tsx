/**
 * The question about the folder, answered in any way: keys in any order and at any pace, with and without words that stand there
 * already. An Enter trusts the folder on an empty message line with Yes marked, or behind an arrow, and in no other way.
 */
import { render } from "ink-testing-library";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildTrustCeremony } from "../../directory-trust.js";
import { noAnswerBefore } from "../prompt-ready.test-helper.js";
import { defaultTuiTheme } from "../theme.js";
import { TrustPrompt, type TrustPromptChoice } from "./TrustPrompt.js";

const ESC = "\u001b";
const ENTER = "\r";
const ARROWS: readonly string[] = [`${ESC}[A`, `${ESC}[B`];
const BACKSPACE = "\u007f";
const paste = (text: string): string => `${ESC}[200~${text}${ESC}[201~`;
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
  for (let step = 0; step < 14 && choices.length === 0; step += 1) {
    const action = step > 11 ? ENTER : pick(ACTIONS);
    if (ARROWS.includes(action)) last = "arrow";
    else if (action !== ENTER) last = "sign";
    if (/[x修]/u.test(action)) letters += 1;
    if (action === BACKSPACE) letters = Number.NEGATIVE_INFINITY;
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
  const fault =
    choices.length > 1
      ? "answered twice"
      : !trusts
        ? undefined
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
