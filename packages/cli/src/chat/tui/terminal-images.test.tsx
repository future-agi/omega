import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { render } from "ink-testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cellWidth } from "../cell-width.js";
import { lookForFilesIn } from "./answer-files.js";
import { MessageLine } from "./components/MessageLine.js";
import { ChatPictures, Picture, pictureLooks } from "./components/Picture.js";
import { extractToolImagePaths, extractUserImagePaths } from "./inline-media.js";
import { cellsOf, createPictures, placeRow, roomForPicture } from "./pictures-here.js";
import {
  detectTerminalImageProtocol,
  encodeIterm2Image,
  encodeSixelImage,
  fitImageCells,
  renderHalfBlockRows,
  rgbToAnsi256,
  wrapTmuxPassthrough,
} from "./terminal-images.js";
import { defaultTuiTheme } from "./theme.js";

const ESC = "\u001b";
const BEL = "\u0007";
const ST = `${ESC}\\`;

/** Build a real valid RGB PNG with distinct colored quadrants for visual & protocol tests. */
function makeQuadrantPng(width: number, height: number): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const chunk = (type: string, data: Buffer): Buffer => {
    const out = Buffer.alloc(data.length + 12);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, "latin1");
    data.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, data.length + 8)), data.length + 8);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2; // RGB
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowAt = y * (width * 3 + 1);
    raw[rowAt] = 0;
    for (let x = 0; x < width; x += 1) {
      const top = y < height / 2;
      const left = x < width / 2;
      const [r, g, b] =
        top && left
          ? [235, 64, 52]
          : top && !left
            ? [46, 204, 113]
            : !top && left
              ? [52, 152, 219]
              : [241, 196, 15];
      const p = rowAt + 1 + x * 3;
      raw[p] = r;
      raw[p + 1] = g;
      raw[p + 2] = b;
    }
  }
  return Buffer.concat([
    sig,
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: strip SGR sequences to measure cell width
const STRIP_ANSI = /\u001b\[[0-9;]*m/gu;

let dir: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-term-img-")));
  mkdirSync(path.join(dir, "out"));
  writeFileSync(path.join(dir, "out", "chart.png"), makeQuadrantPng(64, 40));
  writeFileSync(
    path.join(dir, "out", "damaged.png"),
    Buffer.from("89504e470d0a1a0a0000000d4948445200000040000000280802000000deadbeef", "hex"),
  );
  writeFileSync(path.join(dir, "my screenshot (1).png"), makeQuadrantPng(48, 32));
  lookForFilesIn({
    folders: () => [dir],
    home: "/home/nobody",
    env: { TERM: "xterm-256color" },
    hasMouse: () => true,
  });
});

afterEach(() => {
  lookForFilesIn(undefined);
  rmSync(dir, { recursive: true, force: true });
});

describe("multi-protocol terminal inline image rendering", () => {
  it("detects Kitty, Ghostty, iTerm2, Sixel, tmux/Terminal.app half-block fallback, and plain/none cleanly", () => {
    expect(
      detectTerminalImageProtocol({
        env: { TERM: "xterm-kitty" },
        depth: "truecolor",
        isTTY: true,
      }),
    ).toBe("kitty");
    expect(
      detectTerminalImageProtocol({
        env: { TERM: "xterm-ghostty" },
        depth: "truecolor",
        isTTY: true,
      }),
    ).toBe("kitty");
    expect(
      detectTerminalImageProtocol({
        env: { TERM: "xterm-256color", TERM_PROGRAM: "iTerm.app", TERM_PROGRAM_VERSION: "3.7.10" },
        depth: "truecolor",
        isTTY: true,
      }),
    ).toBe("kitty");
    expect(
      detectTerminalImageProtocol({
        env: { TERM: "xterm-256color", TERM_PROGRAM: "iTerm.app", TERM_PROGRAM_VERSION: "3.6.12" },
        depth: "truecolor",
        isTTY: true,
      }),
    ).toBe("iterm2");
    expect(
      detectTerminalImageProtocol({
        env: { TERM: "xterm-256color", TERM_PROGRAM: "WezTerm" },
        depth: "truecolor",
        isTTY: true,
      }),
    ).toBe("iterm2");
    expect(
      detectTerminalImageProtocol({ env: { TERM: "foot" }, depth: "truecolor", isTTY: true }),
    ).toBe("sixel");
    expect(
      detectTerminalImageProtocol({
        env: { TERM: "xterm-256color", TERM_PROGRAM: "Apple_Terminal" },
        depth: "ansi256",
        isTTY: true,
      }),
    ).toBe("halfblock");
    expect(
      detectTerminalImageProtocol({
        env: { TERM: "tmux-256color", TMUX: "/tmp/tmux-1000/default,1,0" },
        depth: "truecolor",
        isTTY: true,
        tmuxPassthrough: false,
      }),
    ).toBe("halfblock");
    expect(
      detectTerminalImageProtocol({
        env: { TERM: "xterm-256color", TERM_PROGRAM: "vscode" },
        depth: "truecolor",
        isTTY: true,
      }),
    ).toBe("halfblock");
    expect(
      detectTerminalImageProtocol({
        env: { TERM: "xterm-kitty", OMEGA_IMAGE_PROTOCOL: "sixel" },
        depth: "truecolor",
        isTTY: true,
      }),
    ).toBe("sixel");
    expect(
      detectTerminalImageProtocol({
        env: { TERM: "xterm-kitty", OMEGA_IMAGE_PROTOCOL: "off" },
        depth: "truecolor",
        isTTY: true,
      }),
    ).toBe("none");
    expect(
      detectTerminalImageProtocol({
        env: { TERM: "xterm-kitty", NO_COLOR: "1" },
        depth: "truecolor",
        isTTY: true,
      }),
    ).toBe("none");
  });

  it("guards aspect-ratio cell fitting and Kitty placeRow against zero/negative/NaN inputs", () => {
    expect(
      fitImageCells({ width: 0, height: 0 }, { columns: 40, rows: 10 }, { width: 8, height: 17 }),
    ).toEqual({
      columns: 1,
      rows: 1,
    });
    expect(
      cellsOf(
        { width: Number.NaN, height: -5 },
        { columns: 40, rows: 10 },
        { width: 0, height: 0 },
      ),
    ).toEqual({ columns: 1, rows: 1 });
    expect(() => placeRow(-3, 0)).not.toThrow();
    expect(() => placeRow(999, 5)).not.toThrow();
    expect(cellWidth(placeRow(0, 12))).toBe(12);
    // 640x320 image in 8x16 cells (1:2 cell ratio) fits 40x10 cleanly preserving 2:1 visual ratio.
    expect(
      fitImageCells(
        { width: 640, height: 320 },
        { columns: 40, rows: 10 },
        { width: 8, height: 16 },
      ),
    ).toEqual({
      columns: 40,
      rows: 10,
    });
  });

  it("encodes valid iTerm2 OSC 1337, Sixel RLE, and tmux DCS passthrough sequences", () => {
    const png = makeQuadrantPng(16, 12);
    const iterm = encodeIterm2Image(png, { columns: 20, rows: 6, name: "chart\u001b[31m.png" });
    expect(iterm.startsWith(`${ESC}]1337;File=`)).toBe(true);
    expect(iterm.endsWith(BEL)).toBe(true);
    expect(iterm).toContain("inline=1;");
    expect(iterm).toContain("width=20;height=6;preserveAspectRatio=1");
    // Sanitized name must not contain raw escape sequences
    const nameB64 = /name=([^;]+);/u.exec(iterm)?.[1] ?? "";
    expect(Buffer.from(nameB64, "base64").toString("utf8")).toBe("chart[31m.png");

    const itermTmux = encodeIterm2Image(png, { columns: 20, rows: 6, isInTmux: true });
    expect(itermTmux.startsWith(`${ESC}Ptmux;${ESC}${ESC}]1337;`)).toBe(true);
    expect(itermTmux.endsWith(`${BEL}${ST}`)).toBe(true);

    // 16x12 solid+quadrant RGB buffer for Sixel
    const rgb = new Uint8Array(16 * 12 * 3);
    for (let y = 0; y < 12; y += 1) {
      for (let x = 0; x < 16; x += 1) {
        const at = (y * 16 + x) * 3;
        rgb[at] = x < 8 ? 255 : 0;
        rgb[at + 1] = y < 6 ? 0 : 255;
        rgb[at + 2] = 128;
      }
    }
    const sixel = encodeSixelImage(rgb, 16, 12);
    expect(sixel.startsWith(`${ESC}Pq"1;1;16;12`)).toBe(true);
    expect(sixel.endsWith(ST)).toBe(true);
    expect(sixel).toContain("#0;2;");
    expect(sixel).toContain("!"); // RLE active on repeated 8-pixel runs
    expect(sixel).toContain("-"); // 2 sixel bands for 12px height

    const sixelTmux = encodeSixelImage(rgb, 16, 12, { isInTmux: true });
    expect(sixelTmux.startsWith(`${ESC}Ptmux;${ESC}${ESC}Pq`)).toBe(true);
    expect(sixelTmux.endsWith(`${ESC}${ESC}\\${ST}`)).toBe(true);
    expect(wrapTmuxPassthrough(`${ESC}_Ga=T${ST}`)).toBe(
      `${ESC}Ptmux;${ESC}${ESC}_Ga=T${ESC}${ESC}\\${ST}`,
    );
  });

  it("renders ANSI truecolor and 256-color half-block rows with exact cell width and zero escape leaks", () => {
    const rgb = new Uint8Array(8 * 5 * 3);
    for (let i = 0; i < rgb.length; i += 3) {
      rgb[i] = 220;
      rgb[i + 1] = 80;
      rgb[i + 2] = 40;
    }
    const tcRows = renderHalfBlockRows(rgb, 8, 5, { depth: "truecolor", ground: [17, 18, 23] });
    expect(tcRows).toHaveLength(3); // ceil(5 / 2)
    for (const row of tcRows) {
      expect(row.endsWith(`${ESC}[0m`)).toBe(true);
      expect(row).toContain(`${ESC}[38;2;220;80;40;48;2;`);
      expect(row).not.toContain(`${ESC}_G`);
      expect(row).not.toContain(`${ESC}]1337;`);
      expect(row).not.toContain(`${ESC}Pq`);
      const visible = row.replace(STRIP_ANSI, "");
      expect(cellWidth(visible)).toBe(8);
      expect(visible).toBe("▀".repeat(8));
    }
    // Last row bottom half uses theme ground RGB
    expect(tcRows[2]).toContain("48;2;17;18;23m");

    const c256Rows = renderHalfBlockRows(rgb, 8, 4, { depth: "ansi256" });
    expect(c256Rows).toHaveLength(2);
    expect(c256Rows[0]).toContain(`${ESC}[38;5;${rgbToAnsi256(220, 80, 40)};48;5;`);
    expect(c256Rows[0]!.replace(STRIP_ANSI, "")).toBe("▀".repeat(8));
  });

  it("renders inline half-block, iTerm2, and Sixel images inside <Picture> and isolates damaged PNGs", async () => {
    for (const protocol of ["halfblock", "iterm2", "sixel"] as const) {
      const emitted: string[] = [];
      const pictures = createPictures({
        here: {
          cell: { width: 8, height: 16 },
          isInTmux: false,
          terminal: `test-${protocol}`,
          protocol,
        },
        ground: () => [17, 18, 23],
        output: {
          write: (t, done) => {
            emitted.push(t);
            done();
          },
          finish: () => {},
          keep: () => {},
        },
      });
      let rev = 0;
      let rerenderSelf = (): void => {};
      const looks = pictureLooks(pictures, () => {
        rev += 1;
        rerenderSelf();
      });
      const renderTree = () => (
        <ChatPictures.Provider
          value={{ pictures, looks, window: { columns: 100, rows: 40 }, revision: rev }}
        >
          <Picture
            theme={defaultTuiTheme}
            title="Quarterly Chart"
            name="out/chart.png"
            file={path.join(dir, "out", "chart.png")}
            head={looks(path.join(dir, "out", "chart.png"))}
            columns={60}
            room={roomForPicture({ columns: 100, rows: 40 }, 60)}
            pictures={pictures}
            isOver
            showMeta
          />
          <Picture
            theme={defaultTuiTheme}
            title="Damaged"
            name="out/damaged.png"
            file={path.join(dir, "out", "damaged.png")}
            head={looks(path.join(dir, "out", "damaged.png"))}
            columns={60}
            room={roomForPicture({ columns: 100, rows: 40 }, 60)}
            pictures={pictures}
            isOver
            showMeta
          />
        </ChatPictures.Provider>
      );
      const screen = render(renderTree());
      rerenderSelf = () => screen.rerender(renderTree());
      await vi.waitFor(() => {
        const frame = screen.lastFrame() ?? "";
        if (protocol === "halfblock") {
          expect(frame).toContain("▀");
          expect(emitted).toEqual([]);
        } else if (protocol === "iterm2") {
          expect(emitted.some((chunk) => chunk.includes(`${ESC}]1337;File=`))).toBe(true);
        } else {
          expect(emitted.some((chunk) => chunk.includes(`${ESC}Pq"1;1;`))).toBe(true);
        }
        // Damaged sibling PNG falls back cleanly to 1-line text row without breaking the good image
        expect(frame).toContain("Picture: Damaged · out/damaged.png");
      });
      pictures.end();
      screen.unmount();
    }
  });

  it("extracts quoted paths with spaces, pasted clipboard PNGs, and plain-text tool image outputs", async () => {
    expect(
      extractUserImagePaths('check @"my screenshot (1).png" please').map((r) => r.display),
    ).toEqual(["my screenshot (1).png"]);
    expect(
      extractToolImagePaths({
        name: "shell",
        state: "ok",
        output: "Rendered chart successfully.\nSaved screenshot to out/chart.png (64x40)",
      }).map((r) => r.display),
    ).toEqual(["out/chart.png"]);

    // Verify pasted clipboard screenshot inside OS tmpdir resolves and renders in MessageLine
    const pasteDir = mkdtempSync(path.join(tmpdir(), "omega-paste-999-"));
    const pasteFile = path.join(pasteDir, "picture-1.png");
    writeFileSync(pasteFile, makeQuadrantPng(32, 20));
    try {
      const pictures = createPictures({
        here: {
          cell: { width: 8, height: 16 },
          isInTmux: false,
          terminal: "Apple_Terminal",
          protocol: "halfblock",
        },
        ground: () => [17, 18, 23],
        output: { write: (_t, done) => done(), finish: () => {}, keep: () => {} },
      });
      let rev = 0;
      let rerenderSelf = (): void => {};
      const looks = pictureLooks(pictures, () => {
        rev += 1;
        rerenderSelf();
      });
      const renderTree = () => (
        <ChatPictures.Provider
          value={{ pictures, looks, window: { columns: 100, rows: 40 }, revision: rev }}
        >
          <MessageLine
            theme={defaultTuiTheme}
            columns={80}
            message={{ id: "u-paste", role: "user", text: `explain @${JSON.stringify(pasteFile)}` }}
          />
        </ChatPictures.Provider>
      );
      const screen = render(renderTree());
      rerenderSelf = () => screen.rerender(renderTree());
      await vi.waitFor(() => {
        const frame = screen.lastFrame() ?? "";
        expect(frame).toContain("picture-1.png");
        expect(frame).toContain("▀");
      });
      pictures.end();
      screen.unmount();
    } finally {
      rmSync(pasteDir, { recursive: true, force: true });
    }
  });

  it("renders half-block ANSI truecolor cleanly inside a real tmux PTY with zero raw graphics escape leaks", () => {
    // Verify tmux is available on the Linux test runner before executing the live PTY check.
    let hasTmux = false;
    try {
      execFileSync("tmux", ["-V"], { stdio: "ignore" });
      hasTmux = true;
    } catch {
      hasTmux = false;
    }
    if (!hasTmux) return;

    const rgb = new Uint8Array(16 * 8 * 3);
    for (let y = 0; y < 8; y += 1) {
      for (let x = 0; x < 16; x += 1) {
        const at = (y * 16 + x) * 3;
        rgb[at] = x < 8 ? 235 : 46;
        rgb[at + 1] = y < 4 ? 64 : 204;
        rgb[at + 2] = 180;
      }
    }
    const rows = renderHalfBlockRows(rgb, 16, 8, { depth: "truecolor" });
    const payloadFile = path.join(dir, "tmux-frame.txt");
    writeFileSync(
      payloadFile,
      ["Quarterly Chart  out/chart.png", ...rows].join("\n") + "\n",
      "utf8",
    );

    const session = `omega-img-test-${process.pid}-${Date.now()}`;
    try {
      execFileSync("tmux", [
        "new-session",
        "-d",
        "-s",
        session,
        "-x",
        "80",
        "-y",
        "24",
        `cat ${JSON.stringify(payloadFile)}; sleep 2`,
      ]);
      // Give the subshell a moment to flush stdout into the tmux pane
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
      const captured = execFileSync("tmux", ["capture-pane", "-t", session, "-p", "-e"], {
        encoding: "utf8",
      });
      expect(captured).toContain("Quarterly Chart");
      expect(captured.replace(STRIP_ANSI, "")).toContain("▀".repeat(16));
      expect(captured).toContain("38;2;235;64;180");
      expect(captured).not.toContain("_Ga=T");
      expect(captured).not.toContain("1337;File=");
      expect(captured).not.toContain('Pq"1;1;');
    } finally {
      try {
        execFileSync("tmux", ["kill-session", "-t", session], { stdio: "ignore" });
      } catch {
        // session already exited
      }
    }
  });

  it("falls back to a clean 1-line Picture caption on compact 80x24 viewports while preserving full 14-row half-block charts at 140x42", () => {
    const compactRoom = roomForPicture({ columns: 80, rows: 24 }, 72);
    expect(compactRoom).toBeUndefined();

    const file = path.join(dir, "compact-chart.png");
    const png = makeQuadrantPng(16, 12);
    writeFileSync(file, png);
    const pictures = createPictures({
      here: {
        cell: { width: 8, height: 17 },
        isInTmux: false,
        terminal: "tmux-256color",
        protocol: "halfblock",
        depth: "truecolor",
      },
      ground: () => [17, 18, 23],
      output: { write: (_t, done) => done(), finish: () => {}, keep: () => {} },
    });
    const head = { kind: "png" as const, width: 800, height: 400, turned: 1, stamp: "compact-1" };
    const screen = render(
      <Picture
        theme={defaultTuiTheme}
        title="Revenue Chart"
        name="compact-chart.png"
        file={file}
        head={head}
        columns={72}
        room={compactRoom}
        pictures={pictures}
      />,
    );
    const frame = (screen.lastFrame() ?? "").replace(STRIP_ANSI, "");
    expect(frame.trim()).toBe("Picture: Revenue Chart · compact-chart.png");
    expect(frame).not.toContain("▀");
    screen.unmount();
    pictures.end();

    const wideRoom = roomForPicture({ columns: 140, rows: 42 }, 116);
    expect(wideRoom).toEqual({ columns: 56, rows: 14 });
    const chartCellsWide = cellsOf({ width: 800, height: 400 }, wideRoom!, {
      width: 8,
      height: 17,
    });
    expect(chartCellsWide.rows).toBeGreaterThanOrEqual(12);
    expect(chartCellsWide.rows).toBeLessThanOrEqual(14);
    expect(chartCellsWide.columns).toBeGreaterThan(0);
  });
});
