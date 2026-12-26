import { expect, it } from "vitest";
import { OutputMaskStream } from "./output-mask-stream.js";

// Made up, and in parts: a scan of the repository looks for whole ones.
const KEY = ["Zq3vT8bLm2Xr7", "Kp1Wn5Yc9Hd4Gf6Js0A"].join("");
const FIRST = "first-run-0123456789";

/** A stream whose saved keys were read once. `asked` gets, for each later piece, whether it shows something new. */
function readStream(): {
  readonly push: (text: string) => string;
  readonly asked: boolean[];
  save(key: string): void;
} {
  const asked: boolean[] = [];
  let version = 0;
  let saved: string[] = [];
  const stream = new OutputMaskStream({
    always: [],
    triggers: [],
    candidateRuns: true,
    gated: () => saved,
    gatedVersion: (isNew) => {
      if (isNew !== undefined) asked.push(isNew);
      return version;
    },
    placeholder: "[redacted]",
  });
  expect(stream.push(`${FIRST}\n`)).toBe(`${FIRST}\n`);
  asked.length = 0;
  return {
    asked,
    push: (text) => stream.push(text),
    save: (key) => {
      saved = [...saved, key];
      version += 1;
    },
  };
}

it("ordinary text, and what was shown before, shows nothing new", () => {
  const { push, asked } = readStream();
  for (const text of [
    "a",
    "hello there\n",
    `${FIRST}\n`,
    "\u001b[38;5;245m12:30\u001b[0m\n",
    "a-long-word-of-letters\n",
  ])
    push(text);
  expect(asked).toEqual([false, false, false, false, false]);
  asked.length = 0;
  for (let frame = 0; frame < 3; frame += 1) push(`${FIRST} ~/work/project-2/source ${frame}\n`);
  expect(asked).toEqual([true, false, false]);
});

/** A stream that knows of another window's key only when it asks, and it asks only for what looks like a new key. */
function lateStream(...keys: readonly string[]): (pieces: readonly string[]) => string {
  return (pieces) => {
    let saved: string[] = [];
    let known = 0;
    let version = 0;
    const stream = new OutputMaskStream({
      always: [],
      triggers: [],
      candidateRuns: true,
      gated: () => saved,
      gatedVersion: (isNew = true) => {
        if (isNew) known = version;
        return known;
      },
      placeholder: "[redacted]",
    });
    stream.push(`${FIRST}\n`);
    saved = [...keys];
    version = 1;
    return pieces.map((piece) => stream.push(piece)).join("") + stream.flush();
  };
}

/** The longest piece of `key` that stands in `text`. */
function longestShown(text: string, key: string): number {
  for (let length = key.length; length > 0; length -= 1) {
    for (let start = 0; start + length <= key.length; start += 1) {
      if (text.includes(key.slice(start, start + length))) return length;
    }
  }
  return 0;
}

it("shows at most the first 15 characters of a key that comes in pieces, wherever it is cut", () => {
  const written = lateStream(KEY);
  for (let cut = 1; cut < KEY.length; cut += 1) {
    const text = written(["token ", KEY.slice(0, cut), KEY.slice(cut), " end\n"]);
    expect(longestShown(text, KEY), `cut at ${cut}: ${text}`).toBeLessThan(16);
    expect(text, `cut at ${cut}`).toMatch(/^token \S*\[redacted\] end\n$/u);
    for (let second = cut + 1; second < KEY.length; second += 5) {
      const three = [KEY.slice(0, cut), KEY.slice(cut, second), `${KEY.slice(second)}\n`];
      expect(longestShown(written(three), KEY), `cut at ${cut} and ${second}`).toBeLessThan(16);
    }
  }
  const letters = written([...`token ${KEY} end\n`]);
  expect(longestShown(letters, KEY), letters).toBeLessThan(16);
  expect(letters).toMatch(/^token \S{15}\[redacted\] end\n$/u);
});

it("finds the rest of a key also in its percent form, and leaves a longer ordinary run as it is", () => {
  const key = ["Zq3v+T8bL/m2Xr7", "Kp1Wn5Yc9Hd4Gf6Js0A=="].join("");
  const inAddress = encodeURIComponent(key);
  const text = lateStream(key, inAddress)([...`https://example.com/?k=${inAddress}&x=1\n`]);
  expect(longestShown(text, inAddress), text).toBeLessThan(20);
  expect(text.endsWith("&x=1\n")).toBe(true);
  const ordinary = `${KEY.slice(0, 20)}-something-else-2024`;
  expect(lateStream(KEY)([...`run ${ordinary} end\n`])).toBe(`run ${ordinary} end\n`);
});

it("a key is new when it is first shown, whole or in pieces", () => {
  const { push, asked } = readStream();
  push(`${KEY}\n`);
  expect(asked).toEqual([true]);
  for (let cut = 1; cut < KEY.length; cut += 1) {
    const stream = readStream();
    stream.push(KEY.slice(0, cut));
    stream.push(`${KEY.slice(cut)}\n`);
    expect(stream.asked, `cut at ${cut}`).toContain(true);
    expect(stream.asked.at(-1), `cut at ${cut}`).toBe(true);
  }
});

it("a key saved since the last write is masked where it is first shown", () => {
  const stream = readStream();
  stream.push("ordinary text\n");
  stream.save(KEY);
  expect(stream.push(`token ${KEY} end\n`)).toBe("token [redacted] end\n");
});
