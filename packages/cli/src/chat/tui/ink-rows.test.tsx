import { PassThrough, Writable } from "node:stream";
import { useRef, useState } from "react";
import { Box, type DOMElement, render, Text, Transform } from "ink";
import { describe, expect, it } from "vitest";
import { behind, prepareRows } from "./ink-rows.js";
import { createStar, STAR_CELLS } from "./start-star.js";

const { columns, rows: high } = STAR_CELLS.small;
const DARK = Array<string>(high).fill(" ".repeat(columns));

/** What a person sees after every frame, with and without the rows prepared; and how often Ink had to lay a row of the picture out. */
async function frames(
  isPrepared: boolean,
): Promise<{ readonly seen: string; readonly found: number }> {
  let seen = "",
    found = 0;
  const stdout = Object.assign(
    new Writable({
      write: (chunk, _, done) => {
        seen += String(chunk);
        done();
      },
    }),
    { columns: 100, rows: 40, isTTY: true },
  );
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode() {},
    ref() {},
    unref() {},
  });
  let step: (seconds: number, words: string) => void = () => {};
  const star = createStar({
    size: "small",
    ground: [28, 28, 28],
    isLight: false,
    signs: "sixths",
    colours: "all",
  });
  function Picture() {
    const place = useRef<DOMElement>(null),
      shown = useRef<readonly string[]>(DARK);
    const [{ rows, words }, set] = useState<{ rows: readonly string[]; words: string }>({
      rows: DARK,
      words: "asleep",
    });
    step = (seconds, next) => {
      const now = star.at(seconds);
      let root: (DOMElement & { rowCache?: { rows?: Map<string, string> } }) | undefined =
        place.current ?? undefined;
      while (root !== undefined && root.nodeName !== "ink-root") root = root.parentNode;
      const known = root?.rowCache?.rows,
        before = known?.size ?? 0;
      if (isPrepared) prepareRows(place.current, columns, shown.current, now);
      found += (known?.size ?? 0) - before;
      shown.current = now;
      set({ rows: now, words: next });
    };
    return (
      <Box>
        <Box ref={place} width={columns} height={high} marginRight={3}>
          <Transform transform={(_, index) => rows[index] ?? ""}>
            <Text wrap="truncate-end">{DARK.join("\n")}</Text>
          </Transform>
        </Box>
        <Box flexDirection="column" marginTop={3}>
          <Text bold color="#ffffff">
            {words}
          </Text>
          <Text>in shop, main</Text>
        </Box>
      </Box>
    );
  }
  const ui = render(<Picture />, {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    patchConsole: false,
    debug: true,
  }); // debug: every frame is written whole
  const drawn = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 60));
  await drawn();
  for (const [seconds, words] of [
    [0.8, "asleep"],
    [1.4, "asleep"],
    [2, "awake"],
    [2.4, "awake"],
    [2.8, "awake"],
    [99, "awake"],
  ] as const) {
    step(seconds, words);
    await drawn();
  }
  ui.unmount();
  return { seen, found };
}

/** The cells a terminal would show for the rows Ink wrote: sign, ink and paper, without the order of the codes. */
function cellsOf(text: string): readonly string[] {
  return text.split("\n").map((row) => {
    let ink = "39",
      paper = "49",
      bold = "22",
      cells = "";
    for (const [, code, sign] of row.matchAll(/\u001b\[([\d;?]*[A-Za-z])|([^\u001b])/gu)) {
      if (sign !== undefined) cells += `${sign}|${ink}|${paper}|${bold} `;
      else if (code!.endsWith("m")) {
        if (/^3[89]/u.test(code!)) ink = code!;
        else if (/^4[89]/u.test(code!)) paper = code!;
        else bold = code!;
      } else cells += `<${code}>`;
    }
    return cells.trimEnd();
  });
}

describe("finished rows of a picture that moves", () => {
  it("are found by Ink, and show exactly what Ink would have laid out itself", async () => {
    const plain = await frames(false),
      prepared = await frames(true);
    expect(prepared.found).toBeGreaterThan(5 * high);
    expect(cellsOf(prepared.seen)).toEqual(cellsOf(plain.seen));
  });

  it("finds what stands behind the picture in a row", () => {
    expect(behind("\u001b[38;2;1;2;3m▀\u{1fb00}\u001b[39m \u001b[1mOmega\u001b[22m", 3)).toBe(
      "\u001b[1mOmega\u001b[22m",
    );
    expect(behind("\u001b[38;2;1;2;3m▀▀▀\u001b[39m\u001b[49m   in shop", 3)).toBe("   in shop");
    expect(behind("   in shop", 3)).toBe("in shop");
    expect(behind("", 3)).toBe("");
  });

  it("leaves a terminal without Ink's memory of rows as it is", () => {
    expect(() => prepareRows(null, 3, ["   "], ["abc"])).not.toThrow();
  });
});
