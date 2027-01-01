/**
 * Multi-protocol terminal inline image rendering:
 *   - Kitty Unicode placeholders (detected & uploaded via pictures-here.ts)
 *   - iTerm2 OSC 1337 inline images (with tmux DCS passthrough)
 *   - Sixel bitmap graphics (6-pixel bands, RLE compressed, palette-quantized, with tmux passthrough)
 *   - ANSI truecolor & 256-color Unicode half-block (`▀`) fallback (works in every terminal, tmux, SSH, Terminal.app, VS Code)
 *
 * Pure module: zero external dependencies, zero I/O, never leaks raw non-SGR escapes in fallback mode.
 */

import { regExpReplace } from "../../own-fields.js";

const ESC = "\u001b";
const BEL = "\u0007";
const ST = `${ESC}\\`;
const UPPER_HALF_BLOCK = "▀";

export type TerminalImageProtocol = "kitty" | "iterm2" | "sixel" | "halfblock" | "none";

export interface ImageSize {
  readonly width: number;
  readonly height: number;
}

export interface CellGrid {
  readonly columns: number;
  readonly rows: number;
}

export type RgbTriple = readonly [red: number, green: number, blue: number];

/** Wrap a terminal graphics escape sequence for tmux DCS passthrough (every ESC doubled). */
export function wrapTmuxPassthrough(sequence: string): string {
  return `${ESC}Ptmux;${sequence.replaceAll(ESC, ESC + ESC)}${ST}`;
}

/** Optional explicit operator/test override via `OMEGA_IMAGE_PROTOCOL`. */
export function parseImageProtocolOverride(
  env: Readonly<Record<string, string | undefined>>,
): TerminalImageProtocol | undefined {
  const raw = env["OMEGA_IMAGE_PROTOCOL"]?.trim().toLowerCase();
  if (raw === undefined || raw === "") return undefined;
  if (raw === "kitty" || raw === "iterm2" || raw === "sixel" || raw === "halfblock") return raw;
  if (raw === "none" || raw === "off" || raw === "0" || raw === "false") return "none";
  return undefined;
}

export interface DetectProtocolOptions {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly depth: "truecolor" | "ansi256" | "ansi16" | "mono";
  readonly isTTY: boolean;
  readonly isPlain?: boolean;
  readonly platform?: NodeJS.Platform;
  /** Terminal name/version reported via XTVERSION when available. */
  readonly terminal?: string;
  readonly isInTmux?: boolean;
  readonly tmuxPassthrough?: boolean;
  readonly sixelCapable?: boolean;
}

/**
 * Determine the best inline image protocol for the active terminal environment.
 * Always falls back cleanly to `"halfblock"` on truecolor/256-color terminals without native
 * graphics (Terminal.app, VS Code, Alacritty, Warp, Zed, tmux without passthrough, unknown terms),
 * and `"none"` in plain/mono/non-TTY/dumb environments.
 */
export function detectTerminalImageProtocol(options: DetectProtocolOptions): TerminalImageProtocol {
  const { env, depth, isTTY, isPlain = false } = options;
  const has = (name: string): boolean => (env[name] ?? "") !== "";
  if (!isTTY || isPlain || depth === "mono" || depth === "ansi16" || has("NO_COLOR")) return "none";
  const term = env["TERM"] ?? "";
  if (term === "" || /^(?:dumb|linux|eterm)/iu.test(term)) return "none";

  const override = parseImageProtocolOverride(env);
  if (override !== undefined) return override;

  const inTmux = options.isInTmux ?? has("TMUX");
  if (inTmux && options.tmuxPassthrough !== true) return "halfblock";
  if (has("STY") || has("ZELLIJ")) return "halfblock";

  const program = env["TERM_PROGRAM"] ?? "";
  const terminal = options.terminal ?? "";

  if (
    /^xterm-(?:kitty|ghostty)$/iu.test(term) ||
    program === "ghostty" ||
    /^(?:kitty|ghostty)[ (]/iu.test(terminal)
  ) {
    return "kitty";
  }

  if (program === "iTerm.app" || /^iTerm2 /u.test(terminal)) {
    const version = (
      /^iTerm2 (\d+(?:\.\d+)*)/u.exec(terminal)?.[1] ??
      env["TERM_PROGRAM_VERSION"] ??
      ""
    )
      .split(".")
      .map(Number);
    if (
      (version[0] ?? 0) > 3 ||
      ((version[0] ?? 0) === 3 &&
        ((version[1] ?? 0) > 7 || ((version[1] ?? 0) === 7 && (version[2] ?? 0) >= 10)))
    ) {
      return "kitty";
    }
    return "iterm2";
  }

  if (program === "WezTerm" || /^WezTerm /iu.test(terminal)) {
    return "iterm2";
  }

  if (
    options.sixelCapable === true ||
    /sixel/iu.test(term) ||
    /^(?:foot|mlterm|contour)/iu.test(term) ||
    /^(?:foot|mlterm|contour)/iu.test(terminal)
  ) {
    return "sixel";
  }

  if (program === "mintty" || has("KONSOLE_VERSION")) {
    return "sixel";
  }

  return "halfblock";
}

/**
 * Aspect-ratio-preserving cell sizing for an image inside `room`, accounting for non-square terminal cells.
 * Guards against zero, negative, or non-finite inputs so layout can never produce NaN or crash Ink.
 */
export function fitImageCells(
  picture: ImageSize,
  room: CellGrid,
  cell: ImageSize,
  maxRows = 64,
): CellGrid {
  const safeRoomCols = Math.max(1, Number.isFinite(room.columns) ? Math.floor(room.columns) : 1);
  const safeRoomRows = Math.max(
    1,
    Math.min(maxRows, Number.isFinite(room.rows) ? Math.floor(room.rows) : 1),
  );
  const picW = Number.isFinite(picture.width) && picture.width > 0 ? picture.width : 1;
  const picH = Number.isFinite(picture.height) && picture.height > 0 ? picture.height : 1;
  const cellW = Number.isFinite(cell.width) && cell.width > 0 ? cell.width : 8;
  const cellH = Number.isFinite(cell.height) && cell.height > 0 ? cell.height : 17;

  const scale = Math.min(1, (safeRoomCols * cellW) / picW, (safeRoomRows * cellH) / picH);
  const columns = Math.max(1, Math.min(safeRoomCols, Math.round((picW * scale) / cellW)));
  const rows = Math.max(1, Math.min(safeRoomRows, Math.round((picH * scale) / cellH)));
  return { columns, rows };
}

/** Sanitize an image filename for OSC 1337 metadata (strip control/escape chars). */
function sanitizeIterm2Name(name: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: deliberate control-byte stripping
  return regExpReplace(name, /[\u0000-\u001f\u007f]/gu, "").slice(0, 128);
}

/**
 * Encode a PNG buffer using iTerm2 Inline Images Protocol (OSC 1337).
 * Wraps in tmux DCS passthrough when `isInTmux` is true.
 */
export function encodeIterm2Image(
  png: Uint8Array,
  options: {
    readonly columns: number;
    readonly rows: number;
    readonly name?: string;
    readonly isInTmux?: boolean;
  },
): string {
  if (png.byteLength === 0) return "";
  const cols = Math.max(1, Math.floor(options.columns));
  const rows = Math.max(1, Math.floor(options.rows));
  const params: string[] = [
    "inline=1",
    `size=${png.byteLength}`,
    `width=${cols}`,
    `height=${rows}`,
    "preserveAspectRatio=1",
  ];
  if (options.name !== undefined && options.name.trim() !== "") {
    const clean = sanitizeIterm2Name(options.name.trim());
    if (clean !== "") {
      params.unshift(`name=${Buffer.from(clean, "utf8").toString("base64")}`);
    }
  }
  const b64 = Buffer.from(png.buffer, png.byteOffset, png.byteLength).toString("base64");
  const seq = `${ESC}]1337;File=${params.join(";")}:${b64}${BEL}`;
  return options.isInTmux === true ? wrapTmuxPassthrough(seq) : seq;
}

/** Append Sixel run-length encoded characters (`!<count><ch>` for runs >= 4). */
function appendSixelRun(out: string[], ch: string, count: number): void {
  if (count <= 0) return;
  if (count >= 4) {
    out.push(`!${count}${ch}`);
  } else {
    out.push(ch.repeat(count));
  }
}

/**
 * Encode raw 24-bit RGB pixels into a DCS Sixel image (`ESC P q ... ESC \`).
 * Quantizes into a compact 6×6×6 RGB cube (emitting only used registers <= 216),
 * encodes 6-pixel vertical bands with RLE compression, and optionally wraps in tmux DCS passthrough.
 */
export function encodeSixelImage(
  rgb: Uint8Array,
  width: number,
  height: number,
  options: { readonly isInTmux?: boolean } = {},
): string {
  const w = Math.max(0, Math.floor(width));
  const h = Math.max(0, Math.floor(height));
  if (w === 0 || h === 0 || rgb.byteLength < w * h * 3) return "";

  // Map every pixel to a 6x6x6 cube index (0..215) and assign compact register IDs only for used colors.
  const cubeToReg = new Map<number, number>();
  const regRgb: [number, number, number][] = [];
  const indexed = new Uint8Array(w * h);

  for (let i = 0, p = 0; i < w * h; i += 1, p += 3) {
    const r6 = Math.min(5, Math.round((rgb[p]! * 5) / 255));
    const g6 = Math.min(5, Math.round((rgb[p + 1]! * 5) / 255));
    const b6 = Math.min(5, Math.round((rgb[p + 2]! * 5) / 255));
    const cube = r6 * 36 + g6 * 6 + b6;
    let reg = cubeToReg.get(cube);
    if (reg === undefined) {
      reg = regRgb.length;
      cubeToReg.set(cube, reg);
      regRgb.push([
        Math.round((r6 * 100) / 5),
        Math.round((g6 * 100) / 5),
        Math.round((b6 * 100) / 5),
      ]);
    }
    indexed[i] = reg;
  }

  const out: string[] = [`${ESC}Pq"1;1;${w};${h}`];
  for (let reg = 0; reg < regRgb.length; reg += 1) {
    const [rPct, gPct, bPct] = regRgb[reg]!;
    out.push(`#${reg};2;${rPct};${gPct};${bPct}`);
  }

  for (let bandY = 0; bandY < h; bandY += 6) {
    const bandHeight = Math.min(6, h - bandY);
    // Track which palette registers appear in this 6-row band.
    const bandRegs = new Set<number>();
    for (let dy = 0; dy < bandHeight; dy += 1) {
      const rowOffset = (bandY + dy) * w;
      for (let x = 0; x < w; x += 1) {
        bandRegs.add(indexed[rowOffset + x]!);
      }
    }

    let firstInBand = true;
    for (const reg of bandRegs) {
      if (!firstInBand) out.push("$");
      firstInBand = false;
      out.push(`#${reg}`);

      let runChar = "";
      let runLen = 0;
      for (let x = 0; x < w; x += 1) {
        let bits = 0;
        for (let dy = 0; dy < bandHeight; dy += 1) {
          if (indexed[(bandY + dy) * w + x] === reg) {
            bits |= 1 << dy;
          }
        }
        const ch = String.fromCharCode(0x3f + bits);
        if (ch === runChar) {
          runLen += 1;
        } else {
          appendSixelRun(out, runChar, runLen);
          runChar = ch;
          runLen = 1;
        }
      }
      appendSixelRun(out, runChar, runLen);
    }
    if (bandY + 6 < h) out.push("-");
  }

  out.push(ST);
  const seq = out.join("");
  return options.isInTmux === true ? wrapTmuxPassthrough(seq) : seq;
}

const CUBE_LEVELS = [0, 95, 135, 175, 215, 255] as const;

/** Nearest xterm-256 color index (comparing 6×6×6 cube vs 24-step grayscale ramp). */
export function rgbToAnsi256(r: number, g: number, b: number): number {
  const nearestCube = (v: number): number => {
    let best = 0;
    let bestDist = Infinity;
    for (let i = 0; i < CUBE_LEVELS.length; i += 1) {
      const d = Math.abs(v - CUBE_LEVELS[i]!);
      if (d < bestDist) {
        bestDist = d;
        best = i;
      }
    }
    return best;
  };
  const cr = nearestCube(r);
  const cg = nearestCube(g);
  const cb = nearestCube(b);
  const cubeIdx = 16 + 36 * cr + 6 * cg + cb;
  const cubeDist =
    (r - CUBE_LEVELS[cr]!) ** 2 + (g - CUBE_LEVELS[cg]!) ** 2 + (b - CUBE_LEVELS[cb]!) ** 2;

  const avg = Math.round((r + g + b) / 3);
  const grayStep = Math.max(0, Math.min(23, Math.round((avg - 8) / 10)));
  const grayLevel = 8 + grayStep * 10;
  const grayIdx = 232 + grayStep;
  const grayDist = (r - grayLevel) ** 2 + (g - grayLevel) ** 2 + (b - grayLevel) ** 2;

  return grayDist < cubeDist ? grayIdx : cubeIdx;
}

/** Box-average resample an RGB buffer to exact `toWidth × toHeight` pixels. */
export function resampleRgb(
  rgb: Uint8Array,
  fromWidth: number,
  fromHeight: number,
  toWidth: number,
  toHeight: number,
): Uint8Array {
  const fw = Math.max(1, Math.floor(fromWidth));
  const fh = Math.max(1, Math.floor(fromHeight));
  const tw = Math.max(1, Math.floor(toWidth));
  const th = Math.max(1, Math.floor(toHeight));
  if (fw === tw && fh === th && rgb.byteLength >= fw * fh * 3) {
    return rgb.subarray(0, fw * fh * 3);
  }
  const out = new Uint8Array(tw * th * 3);
  for (let ty = 0; ty < th; ty += 1) {
    const y0 = Math.floor((ty * fh) / th);
    const y1 = Math.max(y0 + 1, Math.floor(((ty + 1) * fh) / th));
    for (let tx = 0; tx < tw; tx += 1) {
      const x0 = Math.floor((tx * fw) / tw);
      const x1 = Math.max(x0 + 1, Math.floor(((tx + 1) * fw) / tw));
      let rSum = 0;
      let gSum = 0;
      let bSum = 0;
      let count = 0;
      for (let sy = y0; sy < Math.min(fh, y1); sy += 1) {
        for (let sx = x0; sx < Math.min(fw, x1); sx += 1) {
          const idx = (sy * fw + sx) * 3;
          if (idx + 2 < rgb.byteLength) {
            rSum += rgb[idx]!;
            gSum += rgb[idx + 1]!;
            bSum += rgb[idx + 2]!;
            count += 1;
          }
        }
      }
      const dst = (ty * tw + tx) * 3;
      if (count > 0) {
        out[dst] = Math.round(rSum / count);
        out[dst + 1] = Math.round(gSum / count);
        out[dst + 2] = Math.round(bSum / count);
      }
    }
  }
  return out;
}

/**
 * Render an RGB pixel grid into ANSI truecolor (or 256-color) Unicode half-block (`▀`) rows.
 * Each cell encodes 2 vertical pixels (top = foreground, bottom = background).
 * Coalesces consecutive identical SGR pairs and always resets (`ESC[0m`) at every row end.
 * Guaranteed exact width (`width` visual cells per row) and exact row count (`ceil(height / 2)`).
 */
export function renderHalfBlockRows(
  rgb: Uint8Array,
  width: number,
  height: number,
  options: {
    readonly depth?: "truecolor" | "ansi256";
    readonly ground?: RgbTriple;
  } = {},
): readonly string[] {
  const w = Math.max(0, Math.floor(width));
  const h = Math.max(0, Math.floor(height));
  if (w === 0 || h === 0 || rgb.byteLength < 3) return [];

  const depth = options.depth ?? "truecolor";
  const [gr, gg, gb] = options.ground ?? [17, 18, 23];
  const rowCount = Math.ceil(h / 2);
  const rows: string[] = [];

  const pixelAt = (x: number, y: number): RgbTriple => {
    if (y >= h) return [gr, gg, gb];
    const at = (y * w + x) * 3;
    if (at + 2 >= rgb.byteLength) return [gr, gg, gb];
    return [rgb[at]!, rgb[at + 1]!, rgb[at + 2]!];
  };

  for (let row = 0; row < rowCount; row += 1) {
    const topY = row * 2;
    const botY = topY + 1;
    let line = "";
    let prevStyle = "";
    for (let x = 0; x < w; x += 1) {
      const [tr, tg, tb] = pixelAt(x, topY);
      const [br, bg, bb] = pixelAt(x, botY);
      const style =
        depth === "truecolor"
          ? `${ESC}[38;2;${tr};${tg};${tb};48;2;${br};${bg};${bb}m`
          : `${ESC}[38;5;${rgbToAnsi256(tr, tg, tb)};48;5;${rgbToAnsi256(br, bg, bb)}m`;
      if (style !== prevStyle) {
        line += style;
        prevStyle = style;
      }
      line += UPPER_HALF_BLOCK;
    }
    line += `${ESC}[0m`;
    rows.push(line);
  }
  return rows;
}
