import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { crc32, deflateSync } from "node:zlib";
import { disableKeyboardEnhance, enableKeyboardEnhance } from "./terminal-input.js";
import {
  askForPictures,
  showTerminalPicture,
  showToolPicture,
  terminalNameReply,
  terminalPictureRows,
} from "./terminal-pictures.js";

const ESC = "\u001b";
const NAME_QUERY = `${ESC}[>0q`;
const KITTY = { TERM: "xterm-kitty", KITTY_WINDOW_ID: "1" };

function chunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), body.length + 4);
  return out;
}

/** A PNG of one colour. `idat` replaces its pixels, for a file of a given length. */
function png(width: number, height: number, idat?: Buffer): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk(
      "IDAT",
      idat ?? deflateSync(Buffer.alloc(Math.min(height, 200) * (Math.min(width, 200) * 3 + 1))),
    ),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function terminal(columns = 100, rows = 40, isTTY = true) {
  const written: string[] = [];
  return {
    isTTY,
    columns,
    rows,
    write: (text: string) => {
      written.push(text);
      return true;
    },
    written,
    text: () => written.join(""),
  };
}
type Terminal = ReturnType<typeof terminal>;

let current: Terminal | undefined;
/** Start a chat in `out`: the terminal is asked for its name, and answers `name` when it was. */
function start(
  out: Terminal,
  name: string | undefined,
  env: NodeJS.ProcessEnv = KITTY,
  platform: NodeJS.Platform = "linux",
): Terminal {
  current = out;
  enableKeyboardEnhance(out);
  askForPictures(out, env, platform);
  if (name !== undefined && terminalNameReply.expected()) terminalNameReply.answered(name);
  out.written.length = 0;
  return out;
}

beforeEach(() => {
  askForPictures(terminal(80, 24, false), {}, "linux");
});
afterEach(() => {
  if (current !== undefined) disableKeyboardEnhance(current);
  current = undefined;
});

describe("which terminals get pictures", () => {
  function question(
    env: NodeJS.ProcessEnv,
    platform: NodeJS.Platform = "linux",
    isTTY = true,
  ): string {
    const out = terminal(100, 40, isTTY);
    askForPictures(out, env, platform);
    return out.text();
  }

  it.each([
    ["kitty", KITTY],
    ["kitty by TERM alone", { TERM: "xterm-kitty" }],
    ["Ghostty", { TERM: "xterm-256color", TERM_PROGRAM: "ghostty" }],
    ["Ghostty by TERM alone", { TERM: "xterm-ghostty" }],
  ])("asks %s for its name", (_name, env) => {
    expect(question(env)).toBe(NAME_QUERY);
  });

  it.each([
    ["xterm", { TERM: "xterm-256color" }],
    ["Terminal.app", { TERM: "xterm-256color", TERM_PROGRAM: "Apple_Terminal" }],
    ["iTerm2", { TERM: "xterm-256color", TERM_PROGRAM: "iTerm.app", LC_TERMINAL: "iTerm2" }],
    ["WezTerm", { TERM: "xterm-256color", TERM_PROGRAM: "WezTerm" }],
    ["VS Code", { TERM: "xterm-256color", TERM_PROGRAM: "vscode" }],
    ["tmux inside kitty", { ...KITTY, TERM: "tmux-256color", TMUX: "/tmp/tmux-1/default,1,0" }],
    ["screen inside kitty", { ...KITTY, TERM: "screen", STY: "1.pts-0" }],
    ["kitty over SSH", { ...KITTY, SSH_CONNECTION: "10.0.0.1 1 10.0.0.2 22" }],
    ["kitty over SSH, only the tty known", { ...KITTY, SSH_TTY: "/dev/pts/1" }],
    ["kitty with NO_COLOR", { ...KITTY, NO_COLOR: "1" }],
    ["a dumb terminal started from kitty", { ...KITTY, TERM: "dumb" }],
    ["kitty with pictures off", { ...KITTY, OMEGA_TUI_IMAGES: "off" }],
    ["kitty with pictures set to 0", { ...KITTY, OMEGA_TUI_IMAGES: "0" }],
  ])("writes nothing to %s", (_name, env) => {
    expect(question(env)).toBe("");
    expect(terminalNameReply.expected()).toBe(false);
  });

  it("writes nothing on Windows or into a pipe", () => {
    expect(question(KITTY, "win32")).toBe("");
    expect(question(KITTY, "linux", false)).toBe("");
  });

  it.each([
    ["kitty(0.43.1)", true],
    ["kitty(0.28.0)", true],
    ["kitty(1.0.0)", true],
    ["ghostty 1.4.0", true],
    ["kitty(0.27.1)", false],
    ["Konsole 24.02.0", false],
    ["WezTerm 20240203-110809-5046fc22", false],
    ["tmux 3.4", false],
    ["", false],
  ])("a terminal that answers %j draws pictures: %s", (name, draws) => {
    start(terminal(), name);
    expect(showTerminalPicture(png(320, 160)) !== undefined).toBe(draws);
  });

  it("sends no picture while the terminal has not answered", () => {
    const out = start(terminal(), undefined);
    expect(showTerminalPicture(png(320, 160))).toBeUndefined();
    expect(out.text()).toBe("");
  });

  it("sends no picture while another program has the terminal", () => {
    const out = start(terminal(), "kitty(0.43.1)");
    disableKeyboardEnhance(out);
    out.written.length = 0;
    expect(showTerminalPicture(png(320, 160))).toBeUndefined();
    expect(out.text()).toBe("");
  });
});

describe("sending a picture", () => {
  it("sends the PNG once, as a picture for placeholder cells that asks for no answer", () => {
    const out = start(terminal(), "kitty(0.43.1)");
    const bytes = png(320, 160);
    const picture = showTerminalPicture(bytes)!;
    expect(picture).toMatchObject({ columns: 40, rows: 10 });
    const sent = [...out.text().matchAll(/\u001b_G([^;]*);([^\u001b]*)\u001b\\/gu)];
    expect(sent).toHaveLength(1);
    expect(sent[0]![1]).toBe(`a=T,U=1,q=2,f=100,i=${picture.id},c=40,r=10,m=0`);
    expect(Buffer.from(sent[0]![2]!, "base64").equals(bytes)).toBe(true);
    expect(out.text()).toBe(sent[0]![0]);
  });

  it("cuts a large picture into pieces of 4096 characters in one write, with the settings in the first alone", () => {
    const out = start(terminal(), "kitty(0.43.1)");
    const bytes = png(320, 160, Buffer.alloc(9_000, 7));
    const picture = showTerminalPicture(bytes)!;
    expect(out.written).toHaveLength(1);
    const sent = [...out.text().matchAll(/\u001b_G([^;]*);([^\u001b]*)\u001b\\/gu)];
    expect(sent.map((piece) => piece[1])).toEqual([
      `a=T,U=1,q=2,f=100,i=${picture.id},c=40,r=10,m=1`,
      "m=1",
      "m=0",
    ]);
    expect(sent.every((piece) => piece[2]!.length <= 4096)).toBe(true);
    expect(Buffer.from(sent.map((piece) => piece[2]).join(""), "base64").equals(bytes)).toBe(true);
  });

  it("gives every picture a number of its own that fits a 24-bit colour", () => {
    start(terminal(), "ghostty 1.4.0");
    const ids = [1, 2, 3].map(() => showTerminalPicture(png(80, 80))!.id);
    expect(new Set(ids).size).toBe(3);
    expect(ids.every((id) => id > 0 && id <= 0xff_ffff)).toBe(true);
  });

  it.each([
    ["wide", 640, 320, 100, 40, 64, 16],
    ["tall", 100, 900, 100, 40, 4, 16],
    ["smaller than the room", 160, 80, 100, 40, 20, 5],
    ["a single cell", 2, 2, 100, 40, 1, 1],
    ["80 by 24", 640, 320, 80, 24, 48, 12],
    ["narrow", 640, 320, 40, 40, 34, 9],
  ])("keeps the proportions: %s", (_name, width, height, columns, rows, wantColumns, wantRows) => {
    start(terminal(columns, rows), "kitty(0.43.1)");
    expect(showTerminalPicture(png(width, height))).toMatchObject({
      columns: wantColumns,
      rows: wantRows,
    });
  });

  it("keeps the text in a window too low for a picture", () => {
    const out = start(terminal(80, 15), "kitty(0.43.1)");
    expect(showTerminalPicture(png(640, 320))).toBeUndefined();
    expect(out.text()).toBe("");
  });

  it.each([
    ["JPEG", Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46])],
    ["GIF", Buffer.from("GIF89a\u0001\u0000\u0001\u0000", "latin1")],
    ["WebP", Buffer.from("RIFF\u0000\u0000\u0000\u0000WEBPVP8 ", "latin1")],
    ["no picture at all", Buffer.from("hello")],
    ["an empty file", Buffer.alloc(0)],
    ["a PNG cut short", png(320, 160).subarray(0, -20)],
    [
      "a PNG with a damaged byte",
      (() => {
        const bytes = png(320, 160);
        bytes[60]! ^= 0xff;
        return bytes;
      })(),
    ],
    ["a PNG without its end", png(320, 160).subarray(0, -12)],
    ["a PNG of no width", png(0, 160)],
    ["a PNG with a side too long", png(10_001, 10)],
    ["a PNG with too many pixels", png(5_000, 5_000)],
    ["a PNG of too many bytes", png(320, 160, Buffer.alloc(4_500_000))],
  ])("keeps the text for %s", (_name, bytes) => {
    const out = start(terminal(), "kitty(0.43.1)");
    expect(showTerminalPicture(bytes)).toBeUndefined();
    expect(out.text()).toBe("");
  });

  it("takes the first picture among what a tool returned", () => {
    start(terminal(), "kitty(0.43.1)");
    expect(showToolPicture(undefined)).toEqual({});
    expect(showToolPicture([{ type: "file", data: png(80, 80).toString("base64") }])).toEqual({});
    expect(
      showToolPicture([{ type: "image" }, { type: "image", data: png(80, 80).toString("base64") }])
        .picture,
    ).toMatchObject({ columns: 10, rows: 5 });
  });
});

describe("the cells of a picture", () => {
  it("are one row of text for each row, every cell naming its place", () => {
    const rows = terminalPictureRows({ id: 0x123456, columns: 3, rows: 2 });
    const cell = (row: number, column: number) =>
      `\u{10EEEE}${String.fromCodePoint(row, column, 0x305)}`;
    const color = `${ESC}[38;2;${0x12};${0x34};${0x56}m`;
    expect(rows).toEqual([
      `${color}${cell(0x305, 0x305)}${cell(0x305, 0x30d)}${cell(0x305, 0x30e)}${ESC}[39m`,
      `${color}${cell(0x30d, 0x305)}${cell(0x30d, 0x30d)}${cell(0x30d, 0x30e)}${ESC}[39m`,
    ]);
  });

  it("have a mark for every column of the widest picture", () => {
    const [row] = terminalPictureRows({ id: 1, columns: 64, rows: 1 });
    const marks = [...row!.matchAll(/\u{10EEEE}(.)(.)(.)/gu)].map((match) => match[2]);
    expect(new Set(marks).size).toBe(64);
  });
});
