import { createHash } from "node:crypto";
import { basename, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import xterm from "@xterm/headless";
import {
  inspectExactPtyCapture,
  iterateExactPtyCapture,
} from "./pty-capture-parser.mjs";
import { screenContentFingerprint } from "./screen-content-fingerprint.mjs";

export const XTERM_SCREEN_PROTOCOL = "omega-pty-xterm-screen/v1";

const XtermTerminal = xterm.Terminal;
const DEFAULT_COLUMNS = 100;
const DEFAULT_ROWS = 40;
const DEFAULT_SCROLLBACK = 50_000;

function positiveInteger(value, fallback, maximum = Number.MAX_SAFE_INTEGER) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0
    ? Math.min(parsed, maximum)
    : fallback;
}

function writeTerminal(terminal, text) {
  if (text.length === 0) return Promise.resolve();
  return new Promise((resolvePromise) => terminal.write(text, resolvePromise));
}

function bufferRows(buffer, start, count) {
  const rows = [];
  for (let index = start; index < start + count; index += 1) {
    const line = buffer.getLine(index);
    rows.push({
      text: line?.translateToString(true) ?? "",
      wrapped: line?.isWrapped === true,
    });
  }
  return rows;
}

function styleSummary(buffer, columns, rows) {
  const summary = {
    populatedCells: 0,
    styledCells: 0,
    wideCells: 0,
    combinedCells: 0,
    inverseCells: 0,
  };
  for (let row = 0; row < rows; row += 1) {
    const line = buffer.getLine(buffer.viewportY + row);
    if (line === undefined) continue;
    for (let column = 0; column < columns; column += 1) {
      const cell = line.getCell(column);
      if (cell === undefined) continue;
      const chars = cell.getChars();
      if (chars.length > 0) summary.populatedCells += 1;
      if (cell.getWidth() > 1) summary.wideCells += 1;
      if (chars.length > 1) summary.combinedCells += 1;
      if (cell.isInverse()) summary.inverseCells += 1;
      if (
        cell.isBold() ||
        cell.isDim() ||
        cell.isItalic() ||
        cell.isUnderline() ||
        cell.isBlink() ||
        cell.isInvisible() ||
        cell.isStrikethrough() ||
        cell.isOverline() ||
        cell.isInverse() ||
        cell.isFgDefault() === false ||
        cell.isBgDefault() === false
      ) {
        summary.styledCells += 1;
      }
    }
  }
  return summary;
}

function cellSummary(cell) {
  if (cell === undefined) return undefined;
  return {
    chars: cell.getChars(),
    width: cell.getWidth(),
    bold: Boolean(cell.isBold()),
    dim: Boolean(cell.isDim()),
    italic: Boolean(cell.isItalic()),
    underline: Boolean(cell.isUnderline()),
    blink: Boolean(cell.isBlink()),
    inverse: Boolean(cell.isInverse()),
    invisible: Boolean(cell.isInvisible()),
    strikethrough: Boolean(cell.isStrikethrough()),
    overline: Boolean(cell.isOverline()),
    foregroundDefault: Boolean(cell.isFgDefault()),
    backgroundDefault: Boolean(cell.isBgDefault()),
  };
}

function hashRows(rows) {
  return createHash("sha256").update(JSON.stringify(rows)).digest("hex");
}

export function createXtermScreenSession(options = {}) {
  const columns = positiveInteger(options.columns ?? options.cols, DEFAULT_COLUMNS, 1_000);
  const rows = positiveInteger(options.rows, DEFAULT_ROWS, 1_000);
  const scrollback = positiveInteger(options.scrollback, DEFAULT_SCROLLBACK, 1_000_000);
  const terminal = new XtermTerminal({
    cols: columns,
    rows,
    scrollback,
    allowProposedApi: true,
    convertEol: false,
    disableStdin: true,
  });
  terminal.loadAddon(new Unicode11Addon());
  terminal.unicode.activeVersion = "11";
  return { terminal, columns, rows, scrollback };
}

export function writeXtermScreenSession(session, text) {
  return writeTerminal(session.terminal, text);
}

export function snapshotXtermScreenSession(session, options = {}) {
  const { terminal, columns, rows, scrollback } = session;
  const active = terminal.buffer.active;
  const activeBuffer = active === terminal.buffer.normal
    ? "normal"
    : active === terminal.buffer.alternate
      ? "alternate"
      : "unknown";
  const viewport = bufferRows(active, active.viewportY, rows);
  const cursor = {
    x: active.cursorX,
    y: active.cursorY,
    absoluteY: active.baseY + active.cursorY,
    baseY: active.baseY,
    viewportY: active.viewportY,
  };
  const cursorCell = cellSummary(
    active.getLine(active.viewportY + cursor.y)?.getCell(Math.min(cursor.x, columns - 1)),
  );
  const snapshot = {
    columns,
    rows,
    scrollback,
    unicodeVersion: terminal.unicode.activeVersion,
    activeBuffer,
    cursor,
    ...(cursorCell !== undefined ? { cursorCell } : {}),
    viewport,
    viewportSha256: hashRows(viewport),
    content: screenContentFingerprint(viewport),
    styles: styleSummary(active, columns, rows),
    health: {
      normalBufferRestored: activeBuffer === "normal",
      cursorInBounds: cursor.x >= 0 && cursor.x <= columns && cursor.y >= 0 && cursor.y < rows,
    },
  };
  if (options.includeRetained === false) return snapshot;
  const retained = bufferRows(active, 0, active.length);
  return {
    ...snapshot,
    retainedBuffer: {
      lineCount: active.length,
      viewportY: active.viewportY,
      baseY: active.baseY,
      sha256: hashRows(retained),
      tail: retained.slice(-Math.min(rows * 2, 200)),
    },
  };
}

export async function renderExactPtyCaptureWithXterm(file, options = {}) {
  const path = resolve(file);
  const evidence = inspectExactPtyCapture(path);
  const session = createXtermScreenSession(options);
  const decoder = new StringDecoder("utf8");
  try {
    for (const chunk of iterateExactPtyCapture(path)) {
      await writeXtermScreenSession(session, decoder.write(chunk));
    }
    await writeXtermScreenSession(session, decoder.end());
    await writeXtermScreenSession(session, "");
    const snapshot = snapshotXtermScreenSession(session);
    const health = {
      ...snapshot.health,
      exactCaptureFinalized: evidence.state === "complete" && evidence.exact === true,
    };
    return {
      protocol: XTERM_SCREEN_PROTOCOL,
      file: basename(path),
      ...snapshot,
      health,
      ok: Object.values(health).every(Boolean),
      capture: {
        format: evidence.format,
        state: evidence.state,
        exact: evidence.exact,
        compressed: evidence.compressed,
        rawBytes: evidence.rawBytes,
        rawSha256: evidence.rawSha256,
        segmentCount: evidence.segmentCount,
      },
    };
  } finally {
    session.terminal.dispose();
  }
}
