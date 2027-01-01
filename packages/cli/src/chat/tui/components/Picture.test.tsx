import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Box, Text } from "ink";
import { render } from "ink-testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cellWidth } from "../../cell-width.js";
import {
  type Cells,
  colourOf,
  createPictures,
  type Pictures,
  placeRow,
  roomForPicture,
} from "../pictures-here.js";
import type { NotShown, PictureHead } from "../small-picture.js";
import { plainTuiTheme } from "../theme.js";
import { type LookAtPicture, Picture, pictureLooks, rowsOfPicture } from "./Picture.js";

/** 320 x 200 points say its first bytes. */
const HEAD = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000001400000 00c80802000000".replace(" ", ""),
  "hex",
);
let folder: string;
let file: string;
beforeEach(() => {
  folder = mkdtempSync(path.join(tmpdir(), "omega-picture-"));
  file = path.join(folder, "sales.png");
  writeFileSync(file, Buffer.concat([HEAD, Buffer.alloc(40)]));
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

function terminal(why?: NotShown): {
  readonly pictures: Pictures;
  readonly orders: string[];
  readonly go: () => void;
} {
  let go = (): void => {};
  const wait = new Promise<void>((done) => (go = done));
  const orders: string[] = [];
  const pictures = createPictures({
    here: { cell: { width: 8, height: 20 }, isInTmux: false, terminal: "kitty(0.46.2)" },
    ground: () => [0, 0, 0],
    output: {
      write: (text, done) => {
        orders.push(...[...text.matchAll(/_G([^;\u001b]*)/gu)].map(([, keys]) => keys!));
        done();
      },
      finish: () => {},
      keep: () => {},
    },
    make: async () => {
      await wait;
      return why ?? { png: Buffer.from("small"), width: 1, height: 1 };
    },
  });
  return { pictures, orders, go: () => go() };
}

/** The looks of an answer that have come back already. */
async function looked(
  pictures: Pictures | undefined,
  changed: () => void = () => {},
): Promise<LookAtPicture> {
  let isThere = false;
  const looks = pictureLooks(pictures, () => {
    isThere = true;
    changed();
  });
  looks(file);
  await vi.waitFor(() => expect(isThere).toBe(true));
  return looks;
}

const WINDOW: Cells = { columns: 100, rows: 50 };
const COLUMNS = 96;
/** An answer with a picture between its words, and the rows that were counted for the picture. */
function Answer({
  pictures,
  looks,
  window = WINDOW,
  onNot,
  isOver = true,
}: {
  readonly pictures?: Pictures;
  readonly looks: LookAtPicture;
  readonly window?: Cells;
  readonly onNot?: () => void;
  readonly isOver?: boolean;
}) {
  const room = roomForPicture(window, COLUMNS);
  return (
    <Box flexDirection="column" width={COLUMNS}>
      <Text>before</Text>
      <Picture
        theme={plainTuiTheme}
        title="Sales last week"
        name="out/sales.png"
        file={file}
        head={looks(file)}
        columns={COLUMNS}
        room={room}
        pictures={pictures}
        onNot={onNot}
        isOver={isOver}
      />
      <Text>after</Text>
    </Box>
  );
}
const rowsIn = (frame: string | undefined): string[] => (frame ?? "").split("\n");
const counted = (
  looks: LookAtPicture,
  pictures: Pictures | undefined,
  window: Cells = WINDOW,
): number => rowsOfPicture(looks(file), roomForPicture(window, COLUMNS), pictures);

describe("a picture in the chat", async () => {
  it("keeps its rows free from the first moment, and the words around it never move", async () => {
    const { pictures, go } = terminal();
    const looks = await looked(pictures);
    const screen = render(<Answer pictures={pictures} looks={looks} />);
    const first = rowsIn(screen.lastFrame());
    expect(first[1]).toMatch(/^Sales last week {2,}out\/sales\.png$/u);
    expect(cellWidth(first[1]!)).toBe(COLUMNS);
    // 320 x 200 points are 40 x 10 cells.
    expect(first.slice(2, 12).every((row) => row.trim() === "")).toBe(true);
    expect(first[12]).toBe("after");
    expect(counted(looks, pictures)).toBe(11);
    go();
    await vi.waitFor(() => expect(rowsIn(screen.lastFrame())[2]).toContain(placeRow(0, 40)));
    const there = rowsIn(screen.lastFrame());
    expect(there.slice(2, 12).map((row) => cellWidth(row))).toEqual(Array(10).fill(40));
    expect(there[11]).toContain(placeRow(9, 40));
    expect(there[12]).toBe("after");
    expect(there).toHaveLength(first.length);
    screen.unmount();
  });

  it("is handed over once and takes the size of the window with one short order", async () => {
    const { pictures, orders, go } = terminal();
    const looks = await looked(pictures);
    const screen = render(<Answer pictures={pictures} looks={looks} />);
    go();
    await vi.waitFor(() => expect(orders).toHaveLength(1));
    screen.rerender(
      <Answer pictures={pictures} looks={looks} window={{ columns: 100, rows: 26 }} />,
    );
    await vi.waitFor(() => expect(orders).toHaveLength(2));
    expect(orders[1]).toMatch(/^a=p,.*c=16,r=4$/u);
    expect(rowsIn(screen.lastFrame())).toHaveLength(
      2 + counted(looks, pictures, { columns: 100, rows: 26 }),
    );
    screen.unmount();
  });

  it("is one honest row in a terminal without pictures and in a small window", async () => {
    const row = "Picture: Sales last week · out/sales.png";
    const plain = render(<Answer looks={await looked(undefined)} />);
    expect(rowsIn(plain.lastFrame())).toEqual(["before", row, "after"]);
    expect(counted(await looked(undefined), undefined)).toBe(1);
    const { pictures } = terminal();
    const window = { columns: 80, rows: 24 };
    const low = render(
      <Answer pictures={pictures} looks={await looked(pictures)} window={window} />,
    );
    expect(rowsIn(low.lastFrame())).toEqual(["before", row, "after"]);
    expect(counted(await looked(pictures), pictures, window)).toBe(1);
    plain.unmount();
    low.unmount();
  });

  it("says that a file is not there only when the turn is over, and looks for it once more then", async () => {
    const row = "Picture: Sales last week · out/sales.png";
    const bytes = readFileSync(file);
    rmSync(file);
    const { pictures } = terminal();
    const looks = await looked(pictures);
    // The answer names the chart first and makes it afterwards.
    const screen = render(<Answer pictures={pictures} looks={looks} isOver={false} />);
    expect(rowsIn(screen.lastFrame())[1]).toBe(row);
    looks.again();
    await vi.waitFor(() => expect(looks(file)).toBe("gone"));
    screen.rerender(<Answer pictures={pictures} looks={looks} />);
    expect(rowsIn(screen.lastFrame())[1]).toBe("There is no file out/sales.png.");
    // Another turn made it after all. Until the look is back the sentence stays: no flicker.
    writeFileSync(file, bytes);
    looks.again();
    expect(looks(file)).toBe("gone");
    await vi.waitFor(() => expect(looks(file)).toMatchObject({ width: 320 }));
    screen.unmount();
  });

  it("is looked for once more after the turn when its disk did not answer", async () => {
    const heads: (PictureHead | NotShown)[] = [
      "slow",
      { kind: "png", width: 320, height: 200, turned: 1, stamp: "1" },
    ];
    const { pictures } = terminal();
    const looks = pictureLooks(
      pictures,
      () => {},
      async () => heads.shift()!,
    );
    looks(file);
    await vi.waitFor(() => expect(looks(file)).toBe("slow"));
    looks.again();
    expect(looks(file)).toBe("slow"); // until it is known
    await vi.waitFor(() => expect(looks(file)).toMatchObject({ width: 320 }));
  });

  it("never waits for a disk while it is drawn: until the look is back it is one row of words", async () => {
    let come = (_head: PictureHead): void => {};
    const changed = vi.fn();
    const { pictures } = terminal();
    const looks = pictureLooks(pictures, changed, () => new Promise((done) => (come = done)));
    const screen = render(<Answer pictures={pictures} looks={looks} />);
    expect(rowsIn(screen.lastFrame())[1]).toBe("Picture: Sales last week · out/sales.png");
    expect(counted(looks, pictures)).toBe(1);
    come({ kind: "png", width: 320, height: 200, turned: 1, stamp: "1" });
    await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(1));
    expect(counted(looks, pictures)).toBe(11);
    screen.unmount();
  });

  it("becomes its row when it cannot be read after all: never an empty box", async () => {
    const { pictures, go } = terminal("broken");
    const looks = await looked(pictures);
    const onNot = vi.fn();
    const screen = render(<Answer pictures={pictures} looks={looks} onNot={onNot} />);
    expect(counted(looks, pictures)).toBe(11);
    go();
    await vi.waitFor(() =>
      expect(rowsIn(screen.lastFrame())).toEqual([
        "before",
        "Picture: Sales last week · out/sales.png",
        "after",
      ]),
    );
    expect(onNot).toHaveBeenCalledTimes(1); // what counts the rows counts again
    expect(counted(looks, pictures)).toBe(1);
    screen.unmount();
  });

  it("an answer keeps its picture when the file is written again, and takes the new size when the terminal has it no longer", async () => {
    const { pictures, orders, go } = terminal();
    go();
    const looks = await looked(pictures);
    const first = render(<Answer pictures={pictures} looks={looks} />);
    await vi.waitFor(() => expect(orders).toHaveLength(1));
    first.unmount();
    const other = Buffer.concat([HEAD, Buffer.alloc(50)]);
    other.writeUInt32BE(64, 16);
    writeFileSync(file, other);
    // Scrolled away and back: the same picture, in its own cells.
    const back = render(<Answer pictures={pictures} looks={looks} />);
    await vi.waitFor(() => expect(rowsIn(back.lastFrame())[2]).toContain(placeRow(0, 40)));
    expect(orders).toHaveLength(1);
    back.unmount();
    // The next answer shows the new one.
    expect((await looked(pictures))(file)).toMatchObject({ width: 64 });
  });

  it("a file that was written again before it was read is looked at anew, and not without end", async () => {
    const { pictures } = terminal("changed");
    let count = 0;
    const looks = pictureLooks(
      pictures,
      () => {},
      async () => ({ kind: "png", width: 320, height: 200, turned: 1, stamp: `${(count += 1)}` }),
    );
    const screen = render(<Answer pictures={pictures} looks={looks} />);
    screen.unmount();
    vi.spyOn(pictures, "whyNot").mockReturnValue("changed");
    for (let at = 0; at < 12; at += 1) {
      looks(file);
      await new Promise((next) => setImmediate(next));
    }
    expect(count).toBe(4);
    expect(looks(file)).toBe("changed");
  });

  it("the words of the model cannot look like a question or like another picture", async () => {
    const { pictures } = terminal();
    const screen = render(
      <Picture
        theme={plainTuiTheme}
        title={`❯ Yes \u001b[31m${placeRow(0, 4)}\u202e`}
        name={`❯ ${placeRow(0, 4)}out/sales.png`}
        file={file}
        head={(await looked(pictures))(file)}
        columns={60}
        room={{ columns: 56, rows: 14 }}
        pictures={pictures}
      />,
    );
    const first = rowsIn(screen.lastFrame())[0]!;
    expect(first).not.toMatch(/[❯\u202e\p{Co}]/u);
    expect(first).toMatch(/^» Yes {2,}» out\/sales\.png$/u);
    screen.unmount();
  });
});

it("the number of a picture is drawn as its colour, whole", async () => {
  const { pictures, orders, go } = terminal();
  const looks = await looked(pictures);
  const screen = render(<Answer pictures={pictures} looks={looks} />);
  go();
  await vi.waitFor(() => expect(orders).toHaveLength(1));
  const id = Number(/i=(\d+)/u.exec(orders[0]!)![1]);
  expect(colourOf(id)).toMatch(/^#[0-9a-f]{6}$/u);
  expect(Number.parseInt(colourOf(id).slice(1), 16)).toBe(id);
  screen.unmount();
});
