import { render } from "ink-testing-library";
import { describe, expect, it, vi } from "vitest";
import type { AccessChoice } from "../../ended-access.js";
import { CONSENT_SHORTCUT_ARM_MS } from "../consent-gesture.js";
import { defaultTuiTheme } from "../theme.js";
import { AccessEndedCard } from "./AccessEndedCard.js";

const PAID = "Go on with OpenAI (gpt-5.5), each request charged to the key in OPENAI_API_KEY";
const choices: readonly AccessChoice[] = [
  { kind: "sign-in", label: "Sign in to Claude again", account: true },
  { kind: "go-on", label: PAID, vendor: "openai", model: "gpt-5.5" },
  { kind: "not-now", label: "Not now" },
];
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function card() {
  const onChoose = vi.fn();
  const typed: string[] = [];
  const screen = render(
    <AccessEndedCard
      theme={defaultTuiTheme}
      choices={choices}
      waits={true}
      onChoose={onChoose}
      onStrayInput={(text) => typed.push(text)}
    />,
  );
  const frame = () => (screen.lastFrame() ?? "").replace(/\s+/gu, " ");
  const press = async (keys: string) => {
    screen.stdin.write(keys);
    await pause(25);
  };
  return { onChoose, typed, frame, press };
}

describe("the card after a sign-in ended", () => {
  it("opens on not now, names who pays, and a number with Enter chooses", async () => {
    const { onChoose, frame, press } = card();
    expect(frame()).toContain("1 Sign in to Claude again, and send your message");
    expect(frame()).toContain(`2 ${PAID}, and send your message`);
    expect(frame()).toContain("❯ 3 Not now (your message goes back to the input)");
    expect(frame()).toContain("↑/↓ or a number, then ⏎");
    await pause(CONSENT_SHORTCUT_ARM_MS + 50);
    await press("1");
    expect(frame()).toContain("❯ 1 Sign in to Claude again");
    await press("2"); // another number changes the choice
    expect(frame()).toContain(`❯ 2 ${PAID}`);
    expect(onChoose).not.toHaveBeenCalled();
    await press("\r");
    expect(onChoose).toHaveBeenCalledExactlyOnceWith(choices[1]);
    await press("1");
    await press("\r");
    expect(onChoose).toHaveBeenCalledTimes(1);
  });

  it("signs in again with 1 and Enter", async () => {
    const { onChoose, press } = card();
    await pause(CONSENT_SHORTCUT_ARM_MS + 50);
    await press("1");
    await press("\r");
    expect(onChoose).toHaveBeenCalledExactlyOnceWith(choices[0]);
  });

  it("chooses nothing by a message that begins with a number, and gives all of it to the message box", async () => {
    const { onChoose, typed, frame, press } = card();
    await pause(CONSENT_SHORTCUT_ARM_MS + 50);
    for (const key of [..."2 plus 2 is what?", "\r"]) await press(key);
    expect(onChoose).not.toHaveBeenCalled();
    expect(typed.join("")).toBe("2 plus 2 is what?");
    expect(frame()).toContain("❯ 3 Not now");
    await press("\u001b[A"); // hands the keys back, and moves nothing
    await press("\r");
    expect(onChoose).toHaveBeenCalledExactlyOnceWith(choices[2]);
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
    await pause(CONSENT_SHORTCUT_ARM_MS + 50);
    for (const key of ["a", "d", "d", " ", "2", " ", "m", "o", "r", "e", "\r"]) await press(key);
    expect(onChoose).not.toHaveBeenCalled();
    expect(typed.join("")).toBe("add 2 more");
    await press("\u001b[A"); // hands the keys back, and moves nothing
    await press("\r");
    expect(onChoose).toHaveBeenCalledExactlyOnceWith(choices[2]);
  });

  it("means not now with Esc", async () => {
    const { onChoose, press } = card();
    await pause(CONSENT_SHORTCUT_ARM_MS + 50);
    await press("\u001b");
    await vi.waitFor(() => expect(onChoose).toHaveBeenCalledExactlyOnceWith(choices[2]));
  });
});
