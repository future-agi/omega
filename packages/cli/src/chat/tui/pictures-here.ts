/**
 * Pictures in the terminal: whether this one draws them, how large one may be, and how it is handed over and given back.
 *
 * There is one way that stays right in a chat that scrolls: kitty's place signs. The terminal gets a picture once, under a number. In the text
 * stand private signs in the colour of that number, and the terminal draws the picture over them. For Ink they are ordinary text: it moves,
 * cuts and brings them back as any other row. Where a terminal does not know them, a picture is one row of words (picture-row.ts).
 *
 * A wrong yes shows rows of boxes, so a terminal has to be known by its own name and version. It is asked for them, and only where nothing says
 * that it is another one. Its answers come through the keyboard: the input guard takes them out (withoutAnswers in terminal-input.ts).
 */
import { randomInt } from "node:crypto";
import path from "node:path";
import { execFile } from "../../own-programs.js";
import {
  type Colour,
  decodePngRgb,
  type NotShown,
  type PictureHead,
  smallPicture,
} from "./small-picture.js";
import {
  encodeIterm2Image,
  encodeSixelImage,
  fitImageCells,
  renderHalfBlockRows,
  resampleRgb,
  type TerminalImageProtocol,
  wrapTmuxPassthrough,
} from "./terminal-images.js";
import { terminalGuard } from "./terminal-guard.js";
import {
  awaitAnswers,
  LAST_ANSWER,
  writeThroughQueue,
  writeTtyControlSequence,
} from "./terminal-input.js";

const ESC = "\u001b";
/** The end of a string for the terminal. */
const END = `${ESC}\\`;

// ── Does this terminal draw pictures? ─────────────────────────────────────────────────────────────

/** Points of the screen: of a picture, or of one cell. */
export interface Points {
  readonly width: number;
  readonly height: number;
}

/** A terminal that draws pictures. */
export interface PicturesHere {
  /** One cell. A usual one where the terminal does not say it: then a picture can be a little too wide or too high. */
  readonly cell: Points;
  /** What is meant for the terminal around tmux goes through it. */
  readonly isInTmux: boolean;
  /** Its name and version, as it says them. */
  readonly terminal: string;
  /** Active image protocol (defaults to Kitty Unicode placeholders for backwards compatibility). */
  readonly protocol?: Exclude<TerminalImageProtocol, "none">;
  /** Color depth used by ANSI half-block fallback rendering. */
  readonly depth?: "truecolor" | "ansi256";
}

/** Why it does not. `tmux` draws them once `allow-passthrough` is on: that is for `/doctor`, not for the chat. */
export type NoPicturesHere = "colours" | "terminal" | "tmux";

const USUAL_CELL: Points = { width: 8, height: 17 };

/** What makes sure that a terminal is another one, whatever else it says. Some print a question they do not know. */
const OTHER_PROGRAMS = new Set([
  "Apple_Terminal",
  "vscode",
  "Hyper",
  "WarpTerminal",
  "Tabby",
  "mintty",
  "zed",
]);
const OTHER_SIGNS = [
  "STY",
  "ZELLIJ",
  "VTE_VERSION",
  "KONSOLE_VERSION",
  "WT_SESSION",
  "ALACRITTY_WINDOW_ID",
  "TERMINAL_EMULATOR",
];

/**
 * Whether it is worth asking. `depth` is how colours are drawn here: the number of a picture is a colour, and one that is drawn as the nearest of
 * 256 names another picture. `isPlain`: a screen reader is at work, or the person wants no colours.
 */
export function mayDrawPictures(options: {
  readonly env: NodeJS.ProcessEnv;
  readonly depth: "truecolor" | "ansi256" | "ansi16";
  readonly isTTY: boolean;
  readonly isPlain?: boolean;
  readonly platform?: NodeJS.Platform;
}): boolean {
  const { env } = options;
  const has = (name: string): boolean => (env[name] ?? "") !== "";
  if (!options.isTTY || options.isPlain === true || options.depth !== "truecolor") return false;
  if ((options.platform ?? process.platform) === "win32" || has("NO_COLOR")) return false;
  const term = env["TERM"] ?? "";
  if (term === "" || /^(?:dumb|linux|eterm)/iu.test(term) || has("STY") || has("ZELLIJ"))
    return false;
  // Inside tmux the others are left over from the terminal that started it.
  if (has("TMUX") || /^xterm-(?:kitty|ghostty)$/u.test(term)) return true;
  return !OTHER_PROGRAMS.has(env["TERM_PROGRAM"] ?? "") && !OTHER_SIGNS.some(has);
}

/** From which version on a terminal draws place signs, by its own list of changes. */
const DRAW_THEM: readonly { readonly name: RegExp; readonly from: readonly number[] }[] = [
  { name: /^kitty[ (]/u, from: [0, 28] },
  { name: /^ghostty /iu, from: [1] },
  { name: /^iTerm2 /u, from: [3, 7, 10] },
];
/** Its builds of every night have the day as the third number. */
const ITERM_BUILD_FROM = 20_261_211;
/** These take in a question about pictures without printing it, and the newest of them learn place signs. */
const CAN_BE_ASKED = /^(?:WezTerm|kitty|ghostty|iTerm2)[ (]/iu;

/** Whether the terminal with this name and version draws place signs. `ask`: it can say so itself. */
export function drawsPictures(terminal: string): boolean | "ask" {
  const version = versionOf(terminal);
  const known = DRAW_THEM.find(({ name }) => name.test(terminal));
  if (known !== undefined) {
    const from =
      (version[2] ?? 0) >= 10_000_000 ? [...known.from.slice(0, 2), ITERM_BUILD_FROM] : known.from;
    if (isFrom(version, from)) return true;
  }
  return CAN_BE_ASKED.test(terminal) ? "ask" : false;
}

const versionOf = (terminal: string): readonly number[] =>
  (/^[^ (]*[ (]+(\d+(?:\.\d+)*)/u.exec(terminal)?.[1] ?? "").split(".").map(Number);
const isFrom = (version: readonly number[], from: readonly number[]): boolean => {
  const at = from.findIndex((part, index) => (version[index] ?? 0) !== part);
  return at < 0 || (version[at] ?? 0) > from[at]!;
};

/**
 * kitty up to 0.51.1, its newest one on 27 December 2026, can drop all pictures for one frame when a frame that is written as one (`?2026`) begins
 * before it has drawn the one before (its issue 11003, mended on 4 December). Counted while a chat scrolled: in 11 of 24 plays in 0.46.2, in 3 of 48
 * in 0.51.1, and in none of 24 without these marks.
 */
const dropsPicturesInFrames = ({ terminal, isInTmux }: PicturesHere): boolean =>
  !isInTmux && /^kitty[ (]/u.test(terminal) && !isFrom(versionOf(terminal), [0, 51, 2]);

/** Its name, the size of a cell, and an answer that every terminal gives, as the last one. */
export const NAME_QUESTION = `${ESC}[>0q${ESC}[16t${ESC}[5n`;
/** "Do you know place signs?", as kitty asks since its version 0.50. Only for a terminal that takes it in. */
export const SIGNS_QUESTION = `${ESC}_Gi=31,a=q,e=T,U=1${END}${ESC}[5n`;
/** An answer to it says again what the terminal knows. One that knows pictures and no place signs leaves `U=1` out. */
const KNOWS_SIGNS = /^\u001b_G(?=(?:[^;]*,)?e=T[,;])(?=(?:[^;]*,)?U=1[,;])[^;]*;OK/u;

/** Asks tmux about itself, with one line of its format language for each terminal that shows it. Nothing when it cannot say it. */
export type AskTmux = (args: readonly string[]) => Promise<string | undefined>;

/**
 * Whether the terminal of this chat draws pictures. For a chat that is open: the answers come through its keyboard, and nobody waits for them.
 * `told` is called once, however late the answer comes, and never when the terminal answers nothing at all.
 */
export function askForPictures(
  options: Parameters<typeof mayDrawPictures>[0] & {
    readonly write: (question: string) => void;
    readonly askTmux: AskTmux;
  },
  told: (here: PicturesHere | NoPicturesHere) => void,
): void {
  if (!mayDrawPictures(options)) {
    told(options.depth === "truecolor" && options.isPlain !== true ? "terminal" : "colours");
    return;
  }
  let terminal = "";
  let cell = USUAL_CELL;
  awaitAnswers((answer) => {
    terminal = /^\u001bP>\|([ -~]*)/u.exec(answer)?.[1]?.trim() ?? terminal;
    const size = /^\u001b\[6;(\d+);(\d+)t$/u.exec(answer);
    cell = cellOf(Number(size?.[2]), Number(size?.[1])) ?? cell;
    if (answer !== LAST_ANSWER) return;
    // Its own word counts, and not the variable TMUX: a window that was opened out of tmux has that too.
    if (terminal.startsWith("tmux "))
      return void askTmuxForPictures(options.env, options.askTmux).then(told);
    const draws = drawsPictures(terminal);
    if (draws !== "ask") return told(draws ? { cell, isInTmux: false, terminal } : "terminal");
    let knows = false;
    awaitAnswers((more) => {
      knows ||= KNOWS_SIGNS.test(more);
      if (more === LAST_ANSWER) told(knows ? { cell, isInTmux: false, terminal } : "terminal");
    });
    options.write(SIGNS_QUESTION);
  });
  options.write(NAME_QUESTION);
}

/** A size that a cell can have, or nothing. */
function cellOf(width: number, height: number): Points | undefined {
  const isSize = (size: number): boolean => Number.isInteger(size) && size >= 2 && size <= 512;
  return isSize(width) && isSize(height) ? { width, height } : undefined;
}

/** What tmux says about each terminal that shows this session: its name, whether colours come through whole, and one cell of it. */
const TMUX_LINE =
  "#{client_termtype}\t#{client_termfeatures}\t#{client_cell_width}\t#{client_cell_height}";

/** Inside tmux the terminal around it draws, and tmux knows its name. On another computer than this one it cannot be asked. All of them have to draw pictures: tmux sends the same to each. */
async function askTmuxForPictures(
  env: NodeJS.ProcessEnv,
  ask: AskTmux,
): Promise<PicturesHere | NoPicturesHere> {
  const pane = env["TMUX_PANE"] ?? "";
  if (!/^%\d+$/u.test(pane)) return "terminal";
  const session = (await ask(["display-message", "-p", "-t", pane, "#{session_id}"]))?.trim() ?? "";
  if (!/^\$\d+$/u.test(session)) return "terminal";
  const lines = (await ask(["list-clients", "-t", session, "-F", TMUX_LINE]))?.split("\n") ?? [];
  const clients = lines.filter((line) => line.trim() !== "").map((line) => line.split("\t"));
  const first = clients[0];
  if (first === undefined) return "terminal";
  const draw = clients.every(
    ([name = "", features = ""]) =>
      drawsPictures(name) === true && features.split(",").includes("RGB"),
  );
  if (!draw) return "terminal";
  const passes = await ask(["show-options", "-Apv", "-t", pane, "allow-passthrough"]);
  if (!/^(?:on|all)$/u.test(passes?.trim() ?? "")) return "tmux";
  const cell = cellOf(Number(first[2]), Number(first[3])) ?? USUAL_CELL;
  return { cell, isInTmux: true, terminal: first[0]! };
}

// ── How large ─────────────────────────────────────────────────────────────────────────────────────

/** Cells of the window. */
export interface Cells {
  readonly columns: number;
  readonly rows: number;
}

const MOST: Cells = { columns: 56, rows: 14 };
/** Two stand beside each other only where each gets so many columns. */
const BESIDE_COLUMNS = 40;
const BETWEEN = 2;

/**
 * The most cells for one of `count` pictures of an answer, by the size of the window; `inside` columns of it are for words. Nothing: only its row.
 * This is the one place that knows how large a picture may be.
 */
export function roomForPicture(window: Cells, inside: number, count = 1): Cells | undefined {
  if (window.rows <= 24 || window.columns < 60 || count < 1 || count > 2) return undefined;
  const rows =
    window.rows <= 26
      ? Math.max(3, Math.min(4, Math.floor(window.rows * 0.2)))
      : Math.min(MOST.rows, Math.floor(window.rows / 3));
  const each = count === 1 ? inside : Math.floor((inside - BETWEEN) / 2);
  if (count === 2 && each < BESIDE_COLUMNS) return undefined;
  return each < 1 ? undefined : { columns: Math.min(MOST.columns, each), rows };
}

/** The cells a picture takes in `room`: never larger than it is, and with its own proportions. */
export function cellsOf(picture: Points, room: Cells, cell: Points): Cells {
  // Every row needs a mark of its own.
  return fitImageCells(picture, room, cell, MOST_PLACE_ROWS);
}

// ── The signs that a picture is drawn over ────────────────────────────────────────────────────────

const PLACE = String.fromCodePoint(0x10_eeee);
/** The marks for the numbers 0 to 63, the first of kitty's rowcolumn-diacritics.txt. */
const MARKS = [
  0x0305, 0x030d, 0x030e, 0x0310, 0x0312, 0x033d, 0x033e, 0x033f, 0x0346, 0x034a, 0x034b, 0x034c,
  0x0350, 0x0351, 0x0352, 0x0357, 0x035b, 0x0363, 0x0364, 0x0365, 0x0366, 0x0367, 0x0368, 0x0369,
  0x036a, 0x036b, 0x036c, 0x036d, 0x036e, 0x036f, 0x0483, 0x0484, 0x0485, 0x0486, 0x0487, 0x0592,
  0x0593, 0x0594, 0x0595, 0x0597, 0x0598, 0x0599, 0x059c, 0x059d, 0x059e, 0x059f, 0x05a0, 0x05a1,
  0x05a8, 0x05a9, 0x05ab, 0x05ac, 0x05af, 0x05c4, 0x0610, 0x0611, 0x0612, 0x0613, 0x0614, 0x0615,
  0x0616, 0x0617, 0x0657, 0x0658,
];
const markOf = (number: number): string => String.fromCodePoint(MARKS[number]!);
/** More rows than this have no mark here. */
export const MOST_PLACE_ROWS = MARKS.length;

/**
 * Row `row` of a picture as text. The first sign says its row, its column and the upper part of the number; those behind it go on by themselves.
 */
export const placeRow = (row: number, columns: number): string => {
  const safeRow = Math.max(0, Math.min(MARKS.length - 1, Number.isFinite(row) ? Math.floor(row) : 0));
  const safeCols = Math.max(1, Number.isFinite(columns) ? Math.floor(columns) : 1);
  return PLACE + markOf(safeRow) + markOf(0) + markOf(0) + PLACE.repeat(safeCols - 1);
};

/** The colour that names a picture to the terminal. */
export const colourOf = (id: number): string => `#${id.toString(16).padStart(6, "0")}`;

// ── Handed over once, and given back ──────────────────────────────────────────────────────────────

/** What a terminal takes in one piece, and how much of it goes out before others have their turn. */
const PIECE = 4_096;
const PIECES_AT_ONCE = 8;

/** Where pictures go. `write` puts text behind everything that waits already and says when the terminal has it. */
export interface PictureOutput {
  write(text: string, done: () => void): void;
  /** The last that is said about pictures. It goes out also when the program ends right behind it. */
  finish(text: string): void;
  /** What gives everything back, after each change, for a chat that ends without a word (terminal-guard.ts). */
  keep(back: string): void;
}

export interface PictureHand {
  /** Hands a PNG over, to be drawn over `cells`. Settles with its number when the terminal has all of it, or with nothing when it was taken back before. */
  give(png: Uint8Array, cells: Cells): { readonly id: number; readonly there: Promise<boolean> };
  /** The same picture over other cells. Nothing is sent again but this order. */
  resize(id: number, cells: Cells): void;
  /** The terminal forgets it. Where its signs still stand, nothing is drawn. */
  takeBack(id: number): void;
  /** Everything back, now. */
  end(): void;
  /** So many has the terminal. */
  count(): number;
}

/** tmux passes on what is wrapped so. */
const throughTmux = wrapTmuxPassthrough;

export function createPictureHand(
  output: PictureOutput,
  isInTmux: boolean,
  firstId: number = randomInt(0x01_00_00, 0xf0_00_00),
): PictureHand {
  const order = (keys: string, data = ""): string => {
    const text = `${ESC}_G${keys}${data === "" ? "" : `;${data}`}${END}`;
    return isInTmux ? throughTmux(text) : text;
  };
  const send = (text: string): Promise<void> =>
    new Promise((done) => output.write(text, () => done()));
  // q=2: the terminal answers nothing, also not when it cannot read a picture. p=1: another size takes the place of the one before.
  const shape = (id: number, cells: Cells): string =>
    `q=2,i=${id},p=1,U=1,c=${cells.columns},r=${cells.rows}`;
  const forget = (id: number): string => order(`q=2,a=d,d=I,i=${id}`);
  /** Another program can have pictures in this window, one that ran before as well: the numbers begin anywhere. */
  let next = firstId;
  /** What the terminal has or gets. One that is on its way back stays here until the order for it is out. */
  const given = new Map<number, { cells: Cells; isWhole: boolean; isLeaving: boolean }>();
  let isEnded = false;
  /** One after the other: between two pieces of a picture the terminal takes no other order about pictures. */
  let turn: Promise<void> = Promise.resolve();
  /** The picture whose pieces go out just now, when not all of them have. */
  let open: number | undefined;

  const allBack = (): string =>
    // A string that broke off in the middle ends first, then a picture whose last pieces never came.
    given.size === 0
      ? ""
      : `${END}${order("q=2,m=0")}${[...given.keys()].map((id) => forget(id)).join("")}`;
  const keep = (): void => output.keep(allBack());

  const give = async (id: number, png: Uint8Array): Promise<boolean> => {
    const data = Buffer.from(png.buffer, png.byteOffset, png.byteLength).toString("base64");
    for (let at = 0; at < data.length; at += PIECE * PIECES_AT_ONCE) {
      const picture = given.get(id);
      if (picture === undefined || picture.isLeaving) return false;
      let text = "";
      for (
        let from = at;
        from < Math.min(data.length, at + PIECE * PIECES_AT_ONCE);
        from += PIECE
      ) {
        const keys = from === 0 ? `a=T,f=100,${shape(id, picture.cells)},` : "q=2,";
        const isLast = from + PIECE >= data.length;
        text += order(`${keys}m=${isLast ? 0 : 1}`, data.slice(from, from + PIECE));
        open = isLast ? undefined : id;
        picture.isWhole = isLast;
      }
      await send(text);
    }
    return given.get(id)?.isLeaving === false;
  };

  return {
    give(png, cells) {
      const id = next;
      next = next >= 0xff_ff_fe ? 1 : next + 1;
      if (isEnded || png.byteLength === 0) return { id, there: Promise.resolve(false) };
      given.set(id, { cells, isWhole: false, isLeaving: false });
      keep();
      const there = turn.then(() => give(id, png));
      turn = there.then(
        () => {},
        () => {},
      );
      return { id, there };
    },
    resize(id, cells) {
      const picture = given.get(id);
      if (picture === undefined) return;
      picture.cells = cells;
      turn = turn.then(async () => {
        // One that has not begun yet goes out in its new size anyway.
        if (given.has(id) && !picture.isLeaving && picture.isWhole)
          await send(order(`a=p,${shape(id, cells)}`));
      });
    },
    takeBack(id) {
      const picture = given.get(id);
      if (picture === undefined || picture.isLeaving) return;
      picture.isLeaving = true;
      turn = turn.then(async () => {
        // After the end everything is back already.
        if (!given.delete(id)) return;
        const isCut = open === id;
        open = undefined;
        await send((isCut ? order("q=2,m=0") : "") + forget(id));
        keep();
      });
    },
    end() {
      if (isEnded) return;
      isEnded = true;
      const back = allBack();
      given.clear();
      keep();
      if (back !== "") output.finish(back);
    },
    count: () => [...given.values()].filter(({ isLeaving }) => !isLeaving).length,
  };
}

// ── All pictures of a chat ────────────────────────────────────────────────────────────────────────

export type PictureState =
  /** Its rows are free and it is on its way. */
  | { readonly kind: "coming" }
  /** The terminal has it, under this number (plus optional pre-rendered SGR half-block rows or emitted sequence). */
  | { readonly kind: "there"; readonly id: number; readonly rows?: readonly string[]; readonly sequence?: string }
  | { readonly kind: "not"; readonly why: NotShown };

/** One place on the screen that shows a picture. */
export interface PicturePlace {
  state(): PictureState;
  /** The window has another size. */
  resize(cells: Cells): void;
  /** The place is gone from the screen. */
  leave(): void;
}

export interface Pictures {
  readonly here: PicturesHere;
  /**
   * Shows the picture that `head` was read from over `cells`. It is read, made small and handed over once, however many places show it. `changed`:
   * ask for its state again.
   */
  show(file: string, head: PictureHead, cells: Cells, changed: () => void): PicturePlace;
  /**
   * Why the picture with this stamp could not be shown when it was tried. Then it is a row of words, and no row is kept free for it. The disk is
   * not asked: this is called while the chat draws.
   */
  whyNot(file: string, stamp: string): NotShown | undefined;
  /** Whether a frame may be written as one now (`?2026`). Not while pictures stand in a chat whose terminal can drop them then. */
  mayHoldFrames(): boolean;
  end(): void;
}

/** So many that no place shows are kept, for somebody who scrolls back. */
const KEPT_UNSEEN = 4;
const MAX_FAILED_PICTURES = 256;
/** One whose disk did not answer is tried again after this (ms). */
const SLOW_COUNTS_MS = 30_000;

interface Shown {
  readonly stamp: string;
  readonly file: string;
  readonly places: Set<{ readonly changed: () => void }>;
  /** The most cells that its points are enough for. */
  readonly upTo: Cells;
  cells: Cells;
  id: number | undefined;
  state: PictureState;
}

export function createPictures(options: {
  readonly here: PicturesHere;
  readonly output: PictureOutput;
  /** What shines through a picture that is see-through: the colour it stands on. */
  readonly ground: () => Colour;
  /** For tests. */
  readonly make?: typeof smallPicture;
}): Pictures {
  const { here, ground, make = smallPicture } = options;
  const protocol = here.protocol ?? "kitty";
  const hand = createPictureHand(options.output, here.isInTmux);
  let nextInlineId = 1;
  /** The ones used last stand at the end. */
  const shown = new Set<Shown>();
  const failed = new Map<string, { stamp: string; why: NotShown; until: number }>();
  let isEnded = false;
  /** One is read after the other: ten in one answer do not take the computer for themselves. */
  let reading: Promise<void> = Promise.resolve();

  const tell = (one: Shown): void => {
    for (const { changed } of [...one.places]) changed();
  };
  const forget = (one: Shown): void => {
    shown.delete(one);
    if (protocol === "kitty" && one.id !== undefined) hand.takeBack(one.id);
  };
  const letGo = (): void => {
    const unseen = [...shown].filter(({ places }) => places.size === 0);
    for (const one of unseen.slice(0, Math.max(0, unseen.length - KEPT_UNSEEN))) forget(one);
  };
  const bring = async (one: Shown, head: PictureHead): Promise<void> => {
    if (isEnded || !shown.has(one)) return;
    const isHalfBlock = protocol === "halfblock";
    const cells = protocol === "kitty" ? cellsOf(head, one.upTo, here.cell) : one.cells;
    const points = isHalfBlock
      ? { width: Math.max(1, cells.columns), height: Math.max(2, cells.rows * 2) }
      : {
          width: Math.max(1, cells.columns * here.cell.width),
          height: Math.max(1, cells.rows * here.cell.height),
        };
    const needRgb = protocol === "halfblock" || protocol === "sixel";
    const currentGround = ground();
    const small = await make(one.file, points, {
      ground: currentGround,
      stamp: one.stamp,
      ...(needRgb ? { includeRgb: true } : {}),
    }).catch(() => "broken" as const);
    if (isEnded || !shown.has(one)) return;
    if (typeof small === "string") {
      one.state = { kind: "not", why: small };
      const until =
        small === "slow" ? performance.now() + SLOW_COUNTS_MS : Number.POSITIVE_INFINITY;
      failed.delete(one.file);
      failed.set(one.file, { stamp: one.stamp, why: small, until });
      while (failed.size > MAX_FAILED_PICTURES) {
        const oldest = failed.keys().next().value;
        if (oldest === undefined) break;
        failed.delete(oldest);
      }
      shown.delete(one); // nobody is shown it again; the places that have it keep its state
    } else if (protocol === "kitty") {
      const { id, there } = hand.give(small.png, one.cells);
      one.id = id;
      if (!(await there) || isEnded || !shown.has(one)) return;
      one.state = { kind: "there", id };
    } else if (protocol === "iterm2") {
      const seq = encodeIterm2Image(small.png, {
        columns: one.cells.columns,
        rows: one.cells.rows,
        name: path.basename(one.file),
        isInTmux: here.isInTmux,
      });
      if (seq === "") {
        one.state = { kind: "not", why: "broken" };
      } else {
        await new Promise<void>((done) => options.output.write(seq, done));
        if (isEnded || !shown.has(one)) return;
        const id = one.id ?? nextInlineId++;
        one.id = id;
        const rows = Array.from({ length: Math.max(1, one.cells.rows) }, () => " ");
        one.state = { kind: "there", id, rows, sequence: seq };
      }
    } else {
      const decoded =
        small.rgb !== undefined
          ? { width: small.width, height: small.height, rgb: small.rgb }
          : await decodePngRgb(small.png, points, currentGround);
      if (isEnded || !shown.has(one)) return;
      if (decoded === undefined) {
        one.state = { kind: "not", why: "broken" };
      } else if (protocol === "sixel") {
        const seq = encodeSixelImage(decoded.rgb, decoded.width, decoded.height, {
          isInTmux: here.isInTmux,
        });
        if (seq === "") {
          one.state = { kind: "not", why: "broken" };
        } else {
          await new Promise<void>((done) => options.output.write(seq, done));
          if (isEnded || !shown.has(one)) return;
          const id = one.id ?? nextInlineId++;
          one.id = id;
          const rows = Array.from({ length: Math.max(1, one.cells.rows) }, () => " ");
          one.state = { kind: "there", id, rows, sequence: seq };
        }
      } else {
        const targetW = Math.max(1, one.cells.columns);
        const targetH = Math.max(2, one.cells.rows * 2);
        const gridRgb = resampleRgb(decoded.rgb, decoded.width, decoded.height, targetW, targetH);
        const rows = renderHalfBlockRows(gridRgb, targetW, targetH, {
          depth: here.depth ?? "truecolor",
          ground: currentGround,
        });
        const id = one.id ?? nextInlineId++;
        one.id = id;
        one.state = { kind: "there", id, rows };
      }
    }
    tell(one);
  };

  return {
    here,
    show(file, head, cells, changed) {
      const { stamp } = head;
      const all = [...shown].filter((other) => other.file === file && other.stamp === stamp);
      const one =
        all.find(({ cells: its }) => its.columns === cells.columns && its.rows === cells.rows) ??
        // One that nobody sees takes the new size: the window was made larger again, or somebody scrolled back.
        all.find(
          ({ places, upTo }) =>
            places.size === 0 && cells.columns <= upTo.columns && cells.rows <= upTo.rows,
        );
      const place: Shown = one ?? {
        stamp,
        file,
        places: new Set(),
        // As many points as its largest place in a chat has, so that another size of the window needs no new ones.
        upTo: {
          columns: Math.max(MOST.columns, cells.columns),
          rows: Math.max(MOST.rows, cells.rows),
        },
        cells,
        id: undefined,
        state: { kind: "coming" },
      };
      if (one === undefined) reading = reading.then(() => bring(place, head)).catch(() => {});
      const resize = (next: Cells): void => {
        if (next.columns === place.cells.columns && next.rows === place.cells.rows) return;
        place.cells = next;
        if (protocol === "kitty") {
          if (place.id !== undefined) hand.resize(place.id, next);
        } else {
          reading = reading.then(() => bring(place, head)).catch(() => {});
        }
      };
      resize(cells);
      shown.delete(place);
      shown.add(place);
      const here = { changed };
      place.places.add(here);
      letGo();
      return {
        state: () => place.state,
        resize,
        leave() {
          place.places.delete(here);
          letGo();
        },
      };
    },
    whyNot(file, stamp) {
      const known = failed.get(file);
      return known?.stamp === stamp && performance.now() < known.until ? known.why : undefined;
    },
    mayHoldFrames: () =>
      protocol !== "kitty" ||
      !dropsPicturesInFrames(here) ||
      ![...shown].some(({ id, places }) => id !== undefined && places.size > 0),
    end() {
      isEnded = true;
      shown.clear();
      failed.clear();
      hand.end();
    },
  };
}

/** The terminal of this chat, for {@link createPictures}. */
export const terminalForPictures = (
  stdout: NodeJS.WriteStream = process.stdout,
): PictureOutput => ({
  write: (text, done) => writeThroughQueue(stdout, text, done),
  finish: (text) => writeTtyControlSequence(stdout, text),
  keep: (back) => terminalGuard().pictures(back),
});

/** The tmux that this chat runs in, for {@link askForPictures}. */
export const askTmuxHere: AskTmux = (args) =>
  new Promise((resolve) => {
    execFile("tmux", [...args], { timeout: 1_000 }, (error, said) =>
      resolve(error === null ? String(said) : undefined),
    );
  });
