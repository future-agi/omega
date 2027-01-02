import { describe, expect, it } from "vitest";
import { BEHIND_IS_DEAF_MS, FindDoor, WORD_IS_OVER_MS, type FindAnswer } from "./find-door.js";

const CTRL_F = "\u0006";

function doorTo(answer: FindAnswer, isHere = true) {
  let time = 1_000;
  let asked = 0;
  const door = new FindDoor(
    {
      isHere: () => isHere,
      open: () => {
        asked += 1;
        return answer;
      },
    },
    () => time,
  );
  /** The keys that reach what stands there. */
  const reach = (...events: readonly string[]): readonly string[] =>
    events.filter((event) => !door.takes(event, false));
  return {
    door,
    reach,
    asked: () => asked,
    wait: (ms: number) => {
      time += ms;
    },
  };
}

describe("what is typed after Ctrl+F", () => {
  it("is given to the search when that is drawn, without the Enter behind it", () => {
    const { door, reach } = doorTo("opens");
    expect(reach("a", CTRL_F, "di", "sx", "\u007f", "count\r", "\r", "\u001b[A")).toEqual(["a"]);
    expect(door.takes(" code\nof today", true)).toBe(true);
    expect(door.opened()).toBe("discount code of today");
    expect(reach("y", "\r")).toEqual(["y", "\r"]);
  });

  it.each(["y", "n", "1", "2", "a", "always"])(
    "goes nowhere where the search cannot open: %s",
    (word) => {
      const { door, reach } = doorTo("waits");
      expect(reach(CTRL_F, word, "\r")).toEqual([]);
      expect(reach("1", "\r")).toEqual(["1", "\r"]); // a real answer counts with its first press
      expect(reach(CTRL_F, `${word}\r`)).toEqual([]);
      expect(reach(word)).toEqual([word]);
      expect(reach(CTRL_F)).toEqual([]);
      expect(door.takes(word, true)).toBe(true);
      expect(reach("\u001b")).toEqual([]);
      expect(reach("\u001b")).toEqual(["\u001b"]);
    },
  );

  it("is over when nothing was typed for a while, and with an arrow", () => {
    const { reach, wait } = doorTo("waits");
    expect(reach(CTRL_F, "d")).toEqual([]);
    wait(WORD_IS_OVER_MS - 1);
    expect(reach("i")).toEqual([]);
    wait(WORD_IS_OVER_MS);
    expect(reach("1")).toEqual(["1"]);
    expect(reach(CTRL_F, "d", "\u001b[B", "1")).toEqual(["\u001b[B", "1"]);
    const wheel = "\u001b[<64;20;10M";
    expect(reach(CTRL_F, "d", wheel, "1", "\r")).toEqual([wheel]);
  });

  it("does not reach what waited behind the search for a moment after it was closed", () => {
    const { door, reach, wait } = doorTo("opens");
    reach(CTRL_F);
    door.opened();
    door.closed(true);
    expect(reach("\u001b", "\r")).toEqual([]);
    wait(BEHIND_IS_DEAF_MS);
    expect(reach("\r")).toEqual(["\r"]);
    door.closed(false);
    expect(reach("\u001b")).toEqual(["\u001b"]);
  });

  it("goes nowhere either when Ctrl+F is pressed again right after the search was closed", () => {
    const { door, reach, wait, asked } = doorTo("waits");
    door.closed(true);
    expect(reach("\u001b", CTRL_F, "y")).toEqual([]);
    expect(asked()).toBe(1);
    wait(BEHIND_IS_DEAF_MS);
    expect(reach("es", "\r")).toEqual([]);
    expect(reach("\r")).toEqual(["\r"]);
  });

  it("is an ordinary key where the chat does not scroll itself, or the key has another meaning", () => {
    const elsewhere = doorTo("opens", false);
    expect(elsewhere.reach(CTRL_F, "a")).toEqual([CTRL_F, "a"]);
    expect(elsewhere.asked()).toBe(0);
    expect(doorTo("not here").reach(CTRL_F, "a")).toEqual([CTRL_F, "a"]);
  });

  it("knows the key as terminals with the Kitty protocol send it", () => {
    for (const key of ["\u001b[102;5u", "\u001b[102;5:1u", "\u001b[102;69u", "\u001b[102;133u"])
      expect(doorTo("waits").reach(key, "y", "\u001b[13u")).toEqual([]);
    expect(doorTo("waits").reach("\u001b[102;3u", "y")).toEqual(["\u001b[102;3u", "y"]);
  });

  it("gives the keys back when the search was never drawn", () => {
    const { reach, wait } = doorTo("opens");
    expect(reach(CTRL_F, "a")).toEqual([]);
    wait(5_000);
    expect(reach("a")).toEqual(["a"]);
  });

  it("keeps FindBar and TranscriptPager statically imported in App.tsx so the first Ctrl+F drops zero keystrokes", async () => {
    const { readFileSync } = await import("node:fs");
    const { fileURLToPath } = await import("node:url");
    const appSource = readFileSync(fileURLToPath(new URL("./App.tsx", import.meta.url)), "utf8");
    expect(appSource).toMatch(/import\s+\{[^}]*\bFindBar\b[^}]*\}\s+from\s+"\.\/components\/FindBar\.js"/u);
    expect(appSource).toMatch(/import\s+\{[^}]*\bTranscriptPager\b[^}]*\}\s+from\s+"\.\/components\/TranscriptPager\.js"/u);
    expect(appSource).not.toMatch(/laterScreen\([^)]*FindBar/u);
    expect(appSource).not.toMatch(/laterScreen\([^)]*TranscriptPager/u);
  });
});
