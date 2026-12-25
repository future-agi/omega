/**
 * Pictures in the full-screen chat, for the terminals that draw them as text.
 *
 * Kitty and Ghostty can show a picture inside ordinary character cells (Kitty graphics, "Unicode placeholders"):
 * the picture is sent once under a number, and wherever a cell holds the placeholder character in the colour of
 * that number, the terminal draws that part of the picture. So the rows of a picture are rows of text to Ink. They
 * are laid out, clipped, scrolled and painted again like any other row, and can never cover something else.
 *
 * Only a terminal that names itself as one of these gets pictures ({@link askForPictures}); every other terminal
 * keeps the text it always had. A picture always comes with its line of text (the tool card's header, or the file
 * name), so a terminal that fails to draw it still says what it is.
 *
 * Only pictures the chat already holds are shown: what a tool returned, and what the person attached. No file is
 * opened for a path that a model wrote.
 */
import { crc32 } from "node:zlib";
import { sanitizeExternalTerminalText } from "../terminal-text-sanitizer.js";
import {
  isKeyboardEnhanceActive,
  writeTtyControlSequence,
  type TtyControlStream,
} from "./terminal-input.js";

/** A picture the terminal has: the number it was sent under and the cells it takes. */
export interface TerminalPicture {
  readonly id: number;
  readonly columns: number;
  readonly rows: number;
}

interface PictureOutput extends TtyControlStream {
  readonly columns?: number;
  readonly rows?: number;
}

const ESC = "\u001b";
/** XTVERSION: the terminal answers with its name and version. */
const NAME_QUERY = `${ESC}[>0q`;
/** More columns or rows would push the conversation off the screen. */
const MAX_COLUMNS = 64;
const MAX_ROWS = 16;
/** Columns kept free for the border and the indent of a tool card. */
const CARD_COLUMNS = 6;
/** Rows kept free for the card around the picture and the message box below it. */
const CHROME_ROWS = 12;
/** A window that leaves fewer rows than this gets the text alone. */
const MIN_ROWS = 4;
/** A cell is about 8 by 16 pixels; a small picture is not drawn larger than it is. */
const CELL_WIDTH = 8;
const CELL_HEIGHT = 16;
const MAX_BYTES = 4_500_000;
/** The terminal unpacks a picture to 4 bytes a pixel, so a small file can still be a very large picture. */
const MAX_PIXELS = 20_000_000;
const MAX_SIDE = 10_000;

/** The terminal that was asked for its name, until it answers. */
let asked: PictureOutput | undefined;
/** The terminal that draws pictures, once it has said so. */
let output: PictureOutput | undefined;
/** Random, so a picture of an earlier chat that is still in the scrollback is not replaced. */
let lastId = 0;

/**
 * Whether this terminal may be one that draws pictures. Windows, a dumb terminal, tmux, screen, SSH, `NO_COLOR` (the number of a
 * picture is a colour) and `OMEGA_TUI_IMAGES=off` keep the text.
 */
function mayDrawPictures(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): boolean {
  if (platform === "win32" || env.TERM === "dumb" || (env.NO_COLOR ?? "").length > 0) return false;
  if (/^(?:off|0|false|no)$/iu.test((env.OMEGA_TUI_IMAGES ?? "").trim())) return false;
  if (
    [env.TMUX, env.STY, env.SSH_CONNECTION, env.SSH_TTY].some((value) => (value ?? "").length > 0)
  )
    return false;
  return (
    (env.KITTY_WINDOW_ID ?? "").length > 0 ||
    /^xterm-(?:kitty|ghostty)$/iu.test(env.TERM ?? "") ||
    /^(?:kitty|ghostty)$/iu.test(env.TERM_PROGRAM ?? "")
  );
}

/**
 * Ask the terminal for its name when it may be one that draws pictures. The environment alone is not enough: a
 * terminal started from Kitty inherits Kitty's variables. The answer comes back through the chat's input guard.
 */
export function askForPictures(
  terminal: PictureOutput,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): void {
  output = undefined;
  asked = terminal.isTTY === true && mayDrawPictures(env, platform) ? terminal : undefined;
  if (asked !== undefined) writeTtyControlSequence(asked, NAME_QUERY);
}

/** What the input guard needs to take the terminal's answer out of the keys. */
export const terminalNameReply = {
  expected: (): boolean => asked !== undefined,
  /** `name` as the terminal sends it: `kitty(0.43.1)`, `ghostty 1.4.0`. Kitty knows placeholders since 0.28. */
  answered: (name: string): void => {
    const kitty = /^kitty\((\d+)\.(\d+)/u.exec(name);
    const draws =
      kitty !== null ? Number(kitty[1]) > 0 || Number(kitty[2]) >= 28 : /^ghostty \d/u.test(name);
    output = draws ? asked : undefined;
    asked = undefined;
  },
};

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Width and height of a complete PNG, undefined for anything else: a cut or damaged one would leave empty rows. */
function pngSize(bytes: Buffer): { readonly width: number; readonly height: number } | undefined {
  if (!bytes.subarray(0, 8).equals(PNG_SIGNATURE) || bytes.toString("latin1", 12, 16) !== "IHDR")
    return undefined;
  let hasPixels = false;
  for (let at = 8; at + 12 <= bytes.length; ) {
    const dataEnd = at + 8 + bytes.readUInt32BE(at);
    if (
      dataEnd + 4 > bytes.length ||
      crc32(bytes.subarray(at + 4, dataEnd)) !== bytes.readUInt32BE(dataEnd)
    )
      return undefined;
    const type = bytes.toString("latin1", at + 4, at + 8);
    if (type === "IDAT") hasPixels = true;
    if (type === "IEND")
      return hasPixels
        ? { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) }
        : undefined;
    at = dataEnd + 4;
  }
  return undefined;
}

/** The cells a picture takes: its own proportions, no larger than it is and than the window has room for. */
function cellsFor(
  size: { readonly width: number; readonly height: number },
  terminal: PictureOutput,
): Omit<TerminalPicture, "id"> | undefined {
  const maxColumns = Math.min(MAX_COLUMNS, (terminal.columns ?? 80) - CARD_COLUMNS);
  const maxRows = Math.min(MAX_ROWS, (terminal.rows ?? 24) - CHROME_ROWS);
  if (maxColumns < 1 || maxRows < MIN_ROWS) return undefined;
  const wide = size.width / CELL_WIDTH;
  const high = size.height / CELL_HEIGHT;
  const scale = Math.min(1, maxColumns / wide, maxRows / high);
  return {
    columns: Math.max(1, Math.round(wide * scale)),
    rows: Math.max(1, Math.round(high * scale)),
  };
}

/**
 * Send a picture to the terminal and return the cells that show it, or undefined when the text has to do: another
 * terminal, no complete PNG (the only packed format the protocol takes), one that is too large, a window that is too
 * small, or a moment when another program has the terminal.
 */
export function showTerminalPicture(bytes: Buffer): TerminalPicture | undefined {
  if (output === undefined || !isKeyboardEnhanceActive() || bytes.length > MAX_BYTES)
    return undefined;
  const size = pngSize(bytes);
  if (
    size === undefined ||
    size.width < 1 ||
    size.height < 1 ||
    size.width > MAX_SIDE ||
    size.height > MAX_SIDE
  )
    return undefined;
  if (size.width * size.height > MAX_PIXELS) return undefined;
  const cells = cellsFor(size, output);
  if (cells === undefined) return undefined;
  lastId = lastId === 0 ? 1 + Math.floor(Math.random() * 0xff_0000) : (lastId % 0xff_ffff) + 1;
  const data = bytes.toString("base64");
  let sent = "";
  for (let at = 0; at < data.length; at += 4096) {
    const first =
      at === 0 ? `a=T,U=1,q=2,f=100,i=${lastId},c=${cells.columns},r=${cells.rows},` : "";
    sent += `${ESC}_G${first}m=${at + 4096 < data.length ? 1 : 0};${data.slice(at, at + 4096)}${ESC}\\`;
  }
  output.write(sent);
  return { id: lastId, ...cells };
}

/** {@link showTerminalPicture} for the first picture a tool returned. */
export function showToolPicture(
  media: readonly { readonly type: string; readonly data?: string }[] | undefined,
): { readonly picture?: TerminalPicture } {
  const data =
    output === undefined
      ? undefined
      : media?.find((part) => part.type === "image" && part.data !== undefined)?.data;
  const picture = data === undefined ? undefined : showTerminalPicture(Buffer.from(data, "base64"));
  return picture === undefined ? {} : { picture };
}

/** {@link showTerminalPicture} for the files the person attached, each below a line with its name. */
export function showAttachedPictures(
  files: readonly { readonly name: string; readonly bytes: Buffer }[],
  show: (message: {
    readonly id: string;
    readonly role: "system";
    readonly text: string;
    readonly picture: TerminalPicture;
  }) => void,
): void {
  for (const file of files) {
    const picture = showTerminalPicture(file.bytes);
    if (picture === undefined) continue;
    const text = `[image: ${sanitizeExternalTerminalText(file.name)}]`;
    show({ id: `img-shown-${picture.id}`, role: "system", text, picture });
  }
}

const PLACEHOLDER = "\u{10EEEE}";
/** The marks that number rows and columns, in the order of the protocol (kitty's rowcolumn-diacritics.txt). */
const MARKS = [
  0x305, 0x30d, 0x30e, 0x310, 0x312, 0x33d, 0x33e, 0x33f, 0x346, 0x34a, 0x34b, 0x34c, 0x350, 0x351,
  0x352, 0x357, 0x35b, 0x363, 0x364, 0x365, 0x366, 0x367, 0x368, 0x369, 0x36a, 0x36b, 0x36c, 0x36d,
  0x36e, 0x36f, 0x483, 0x484, 0x485, 0x486, 0x487, 0x592, 0x593, 0x594, 0x595, 0x597, 0x598, 0x599,
  0x59c, 0x59d, 0x59e, 0x59f, 0x5a0, 0x5a1, 0x5a8, 0x5a9, 0x5ab, 0x5ac, 0x5af, 0x5c4, 0x610, 0x611,
  0x612, 0x613, 0x614, 0x615, 0x616, 0x617, 0x657, 0x658,
].map((code) => String.fromCodePoint(code));

/**
 * The rows of a picture as text. The colour is the picture's number, so it is written here and not through the theme;
 * every cell names its row, its column and the rest of the number, so a part of a row still shows the right part.
 */
export function terminalPictureRows(picture: TerminalPicture): readonly string[] {
  const color = `${ESC}[38;2;${(picture.id >> 16) & 255};${(picture.id >> 8) & 255};${picture.id & 255}m`;
  return Array.from(
    { length: picture.rows },
    (_row, y) =>
      `${color}${MARKS.slice(0, picture.columns)
        .map((mark) => `${PLACEHOLDER}${MARKS[y]}${mark}${MARKS[0]}`)
        .join("")}${ESC}[39m`,
  );
}
