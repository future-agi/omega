import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { safeTuiText } from "./error-safety.js";
import { wrapped } from "./step-words.js";
import {
  PAGED_OUTPUT_BYTES,
  openOutputRows,
  openToolOutputFile,
  toolOutputHolds,
} from "./tool-output-artifacts.js";
import {
  liveLines,
  wholeOutput,
  withoutOldFrames,
  type WholeOutputOptions,
} from "./whole-output.js";

let folder: string;
beforeEach(() => {
  folder = mkdtempSync(path.join(os.tmpdir(), "omega-whole-output-"));
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

const HELD = "a value this chat holds";
const mask = (text: string): string => safeTuiText(text.replaceAll(HELD, "[held]"));
const options = (more: Partial<WholeOutputOptions> = {}): WholeOutputOptions => ({
  mask,
  cardChars: 16_384,
  failed: false,
  room: () => 1_000_000_000,
  open: (first) => openToolOutputFile(path.join(folder, "tool-output"), "chat", "call", first),
  ...more,
});
const keep = async (stdout: string, more: Partial<WholeOutputOptions> = {}, stderr = "") => {
  const whole = wholeOutput({ stdout, stderr }, options(more))!;
  await whole.saved;
  const { outputPath } = whole;
  return {
    ...whole,
    text: outputPath === undefined ? whole.output : readFileSync(outputPath, "utf8"),
  };
};
const rows = (count: number, row = (n: number) => `row ${n} of the build`): string =>
  Array.from({ length: count }, (_, n) => row(n + 1)).join("\n");

describe("the whole output of a command", () => {
  it("keeps every line of a short one on the card, also when they look alike", async () => {
    const text = rows(300);
    expect(await keep(`${text}\n`)).toMatchObject({
      output: text,
      facts: {
        lines: 300,
        end: ["row 298 of the build", "row 299 of the build", "row 300 of the build"],
      },
    });
  });

  it("has what went to the second stream behind the first", async () => {
    expect((await keep("one\n", {}, "two\n")).text).toBe("one\ntwo");
    expect(wholeOutput({ stdout: "\n", stderr: "" }, options())).toBeUndefined();
  });

  it("keeps every line of a long one in its file, and little of it in the memory", async () => {
    const text = rows(200_000);
    const { output, facts, text: saved, outputPath } = await keep(text);
    expect(saved === text).toBe(true);
    expect(output.length).toBeLessThan(65_000);
    expect(facts).toMatchObject({
      lines: 200_000,
      end: expect.arrayContaining(["row 200000 of the build"]),
    });
    expect(statSync(outputPath!).mode & 0o777).toBe(process.platform === "win32" ? 0o666 : 0o600);
  });

  it("shows the last state of a row that was written over", () => {
    expect(withoutOldFrames("a\r\nget 10%\rget 50%\rget 100%\nb\r")).toBe("a\nget 100%\nb");
  });

  it("says why a command failed, wherever that stands in a long output", async () => {
    const failed = `${rows(9_000)}\nTypeError: no total\n    at a.js:3\n${rows(90_000)}`;
    expect((await keep(failed, { failed: true })).facts).toEqual({
      lines: 99_002,
      why: "TypeError: no total",
      end: ["TypeError: no total", "    at a.js:3", "row 1 of the build"],
    });
    expect((await keep(rows(99_000), { failed: true })).facts.end.at(-1)).toBe(
      "row 99000 of the build",
    );
  });

  it("says where the sandbox dropped the middle, and how many lines came", () => {
    const gap =
      "[omega sandbox: 7340032 bytes of stdout omitted here; kept the first 9 and the last 9 of 7340050 bytes (maxOutputBytes 18)]";
    const stdout = `${rows(9_000)}\n${gap}\n${rows(9_000)}\n`;
    const whole = wholeOutput({ stdout, stderr: "", lines: 700_000 }, options())!;
    expect(whole.facts).toMatchObject({ lines: 700_000, kept: 18_001 });
    return whole.saved.then(() => {
      const text = readFileSync(whole.outputPath!, "utf8");
      expect(text).toContain(
        "\n… 7 MB that were printed here are not kept, only what is before and behind them.\n",
      );
      expect(text).not.toContain("omega sandbox");
    });
  });

  it("says so when the files of the chat are full", async () => {
    let left = 200_000;
    const { text } = await keep(rows(200_000), { room: () => (left -= 65_536) });
    expect(text).toMatch(
      /\n… The rest is not kept: the outputs of this chat take too much room\.\n$/u,
    );
  });

  it("keeps nothing when it cannot hide the keys", () => {
    const refuses = (): string => {
      throw new Error("the keys are not known");
    };
    expect(() =>
      wholeOutput({ stdout: rows(9), stderr: "" }, options({ mask: refuses })),
    ).toThrow();
  });
});

const value = "a1B2c3D4e5F6g7H8i9J0k1L2m3N4";
const body = Array.from({ length: 24 }, (_, n) => `${value}${value}${String(n).padStart(8, "x")}`);
const kind = "RSA PRIVATE KEY";
const secrets: readonly (readonly [string, readonly string[], readonly string[]])[] = [
  ["a known kind", [`using sk_live_${value} now`], [value]],
  ["a name beside it", [`password=Tr0ub4dor&3xQ`], ["Tr0ub4dor&3xQ"]],
  ["a name one line above", ["client_secret:", `  '${value}'`], [value]],
  ["an address", ["postgres://bob:hunter2hunter@db.example/shop"], ["hunter2hunter"]],
  ["a value of this chat", [`it printed ${HELD}`], [HELD]],
  [
    "a private key of many lines",
    [`-----BEGIN ${kind}-----`, ...body, `-----END ${kind}-----`],
    body,
  ],
];

describe("keys in a long output", () => {
  it.each(secrets)(
    "%s is hidden at every place, and no other line is lost",
    async (_name, lines, hidden) => {
      // The distance is no part of the length of a piece: over a long output the key stands at ever other places of it.
      const noise = rows(37);
      const block = `${noise}\n${lines.join("\n")}`;
      const whole = await keep(Array.from({ length: 1_200 }, () => block).join("\n"));
      for (const one of hidden) expect(whole.text.includes(one)).toBe(false);
      const kept = whole.text.split("\n");
      expect(kept).toHaveLength(1_200 * (37 + lines.length));
      expect(kept.filter((line) => line === "row 37 of the build")).toHaveLength(1_200);
      for (const one of hidden) expect(whole.output.includes(one)).toBe(false);
    },
  );

  it("a private key that never ends hides what is behind it, as in a short output", async () => {
    const whole = await keep(
      `${rows(9)}\n-----BEGIN ${kind}-----\n${rows(30_000, () => body[0]!)}`,
    );
    expect(whole.text.includes(value)).toBe(false);
    expect(whole.text).toContain("row 9 of the build\n");
    expect(whole.text.split("\n")).toHaveLength(30_010);
  });

  it("a line without an end is cut where no key stands", async () => {
    const part = `{"id":12,"name":"a chair","token":"${value}"},`;
    const whole = await keep(part.repeat(20_000));
    expect(whole.text.includes(value)).toBe(false);
    expect(whole.text.match(/a chair/gu)).toHaveLength(20_000);
    expect(whole.text.split("\n")).toHaveLength(1);
  });

  it("the lines that stand beside a step are masked too", async () => {
    const text = `${rows(9_000)}\nError: token=${value}\n${rows(9_000)}\npassword: ${value}`;
    const { facts } = await keep(text, { failed: true });
    expect(facts.why).toMatch(/^Error: token=/u);
    expect(JSON.stringify(facts)).not.toContain(value);
    expect(JSON.stringify((await keep(text)).facts)).not.toContain(value);
  });
});

describe("what a command prints while it runs", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());
  const listen = () => {
    const shown: (readonly string[])[] = [];
    const lines = liveLines(mask, (now) => shown.push(now));
    const now = (): readonly string[] => {
      vi.advanceTimersByTime(500);
      return shown.at(-1) ?? [];
    };
    return { ...lines, now, shown };
  };

  it("is its newest whole lines, the state of a row that is written over included", () => {
    const { hear, now, end, shown } = listen();
    hear("stdout", "one\ntw");
    expect(now()).toEqual(["one"]);
    hear("stderr", "warn: old\n");
    hear("stdout", "o\n10%\r55%\r60");
    expect(now()).toEqual(["one", "warn: old", "two", "55%"]);
    hear("stdout", `\n${rows(40)}\n`);
    expect(now()).toHaveLength(20);
    expect(now().at(-1)).toBe("row 40 of the build");
    hear("stdout", "late\n");
    end();
    hear("stdout", "later\n");
    expect(now().at(-1)).toBe("row 40 of the build");
    expect(shown.length).toBeLessThan(6);
  });

  it("is a line without an end once the command is quiet, but for a long word at its end", () => {
    const { hear, now, heard } = listen();
    hear("stdout", "one\nProceed? [y/N] ");
    expect(now()).toEqual(["one"]);
    now();
    expect(now()).toEqual(["one", "Proceed? [y/N]"]);
    hear("stdout", `y\ntoken sk_live_${value.slice(0, 10)}`);
    for (let n = 0; n < 4; n += 1) now();
    expect(now()).toEqual(["one", "Proceed? [y/N] y", "token …"]);
    expect(heard()).toBe("one\nProceed? [y/N] y\ntoken …");
    hear("stdout", `F6\n${rows(9_000)}\n`);
    expect(heard()).toMatch(/^… The lines before these are not kept\.\nrow \d+ of the build\n/u);
    expect(heard()).toMatch(/\nrow 9000 of the build$/u);
  });

  it("is looked at twice in a second, however much comes", () => {
    const { hear, now, shown } = listen();
    for (let n = 0; n < 5_000; n += 1) hear("stdout", `${rows(20)}\n`);
    now();
    expect(shown.length).toBeLessThanOrEqual(2);
    expect(shown.at(-1)).toHaveLength(20);
  });

  it.each(secrets)("%s is hidden, however the pieces come", (_name, lines, hidden) => {
    for (const size of [1, 7, 64]) {
      const { hear, now, shown } = listen();
      const text = `${rows(3)}\n${lines.join("\n")}\nend\n`;
      for (let at = 0; at < text.length; at += size) {
        hear("stdout", text.slice(at, at + size));
        now();
      }
      expect(shown.at(-1)!.at(-1)).toBe("end");
      for (const one of hidden) expect(JSON.stringify(shown).includes(one)).toBe(false);
    }
  });

  it.each([
    ["a known kind", (key: string) => `, sk_live_${key}, `],
    ["a name beside it", (key: string) => `,"password":"${key}",`],
    ["an address", (key: string) => ` postgres://bob:${key}@db.example/shop `],
  ])("%s in a very long line, wherever two pieces meet in it", (_name, form) => {
    for (let place = 65_500; place < 65_540; place += 3) {
      const { hear, now, shown } = listen();
      const text =
        `one\n{"a":"${"x, ".repeat(30_000)}`.slice(0, place) + form(value) + "y, ".repeat(9_000);
      for (let at = 0; at < text.length; at += 65_536) {
        hear("stdout", text.slice(at, at + 65_536));
        for (let n = 0; n < 4; n += 1) now();
      }
      hear("stdout", '"}\ntwo\n');
      expect(now()).toEqual(["one", "…", "two"]);
      for (let from = 0; from < value.length - 8; from += 4)
        expect(JSON.stringify(shown)).not.toContain(value.slice(from, from + 8));
    }
  });

  it("each stream is masked by itself, and both stand in the order they came", () => {
    const { hear, now, heard } = listen();
    hear("stdout", "client_secret:\n");
    hear("stderr", "warning: old\n");
    hear("stdout", `  '${value}'\n`);
    hear("stderr", `-----BEGIN ${kind}-----\n${body[0]}\n`);
    hear("stdout", "between\n");
    hear("stderr", `${body[1]}\n-----END ${kind}-----\nend\n`);
    const lines = now();
    expect(lines[0]).toBe("client_secret:");
    expect(lines[1]).toBe("warning: old");
    expect(lines.indexOf("between")).toBe(5);
    expect(lines.at(-1)).toBe("end");
    expect(lines).toHaveLength(9);
    expect(lines.join("\n") + heard()).not.toContain(value);
  });

  it("a private key that began long ago hides its lines", () => {
    const { hear, now, shown } = listen();
    hear("stdout", `start\n-----BEGIN ${kind}-----\n`);
    for (let n = 0; n < 3_000; n += 1) hear("stdout", `${body[0]!}\n`);
    now();
    hear("stdout", `-----END ${kind}-----\nend\n`);
    expect(now().at(-1)).toBe("end");
    expect(JSON.stringify(shown)).not.toContain(value);
  });
});

describe("a long output on the screen", () => {
  const view = async (text: string, width: number) =>
    openOutputRows((await keep(text)).outputPath!, width, wrapped)!;

  it("has the same rows as the whole text, at every place and width", async () => {
    const text = rows(20_000, (n) =>
      n % 97 === 0
        ? `wide ${"数".repeat(n % 130)} ${n}`
        : n % 31 === 0
          ? ""
          : `row ${n} ${"x".repeat(n % 200)}.`,
    );
    expect(text.length).toBeGreaterThan(PAGED_OUTPUT_BYTES);
    for (const width of [40, 118]) {
      const all = wrapped(text, width);
      const long = await view(text, width);
      expect(long.count).toBe(all.length);
      expect(long.lines).toBe(20_000);
      for (const from of [0, 1, 511, 512, 9_999, all.length - 7, all.length + 5])
        expect(long.page(from, 30)).toEqual(all.slice(from, from + 30));
      expect(long.find("ROW 15000 ")).toBe(all.findIndex((row) => row.startsWith("row 15000 ")));
      expect(long.find("no such words")).toBeUndefined();
    }
  });

  it("is searched to its end, also where two blocks of the file meet", async () => {
    const text = rows(150_000);
    const { outputPath } = await keep(text);
    expect(await toolOutputHolds(outputPath!, "Row 150000 of")).toBe(true);
    expect(await toolOutputHolds(outputPath!, text.slice(1024 * 1024 - 9, 1024 * 1024 + 9))).toBe(
      true,
    );
    expect(await toolOutputHolds(outputPath!, "row 150001")).toBe(false);
    expect(await toolOutputHolds("/etc/passwd", "root")).toBe(false);
  });
});
