import { writeFileSync } from "node:fs";
import { readPtyCapture } from "./pty-capture-parser.mjs";

const rawPath = process.argv[2];
let outPath;
let optionStart = 3;
if (process.argv[3] !== undefined && !process.argv[3].startsWith("--")) {
  outPath = process.argv[3];
  optionStart = 4;
}

let cols = Number(process.env.TUI_SIM_COLS ?? 100);
let rows = Number(process.env.TUI_SIM_ROWS ?? 40);
let keepFrames = Number(process.env.TUI_SIM_SNAPSHOT_FRAMES ?? 8);

for (let i = optionStart; i < process.argv.length; i++) {
  const arg = process.argv[i];
  if (arg === "--cols") {
    cols = Number(process.argv[++i] ?? cols);
  } else if (arg === "--rows") {
    rows = Number(process.argv[++i] ?? rows);
  } else if (arg === "--frames") {
    keepFrames = Number(process.argv[++i] ?? keepFrames);
  } else if (arg === "--help" || arg === "-h") {
    console.error("usage: node screen-snapshot.mjs <raw-capture> [out.json] [--cols n] [--rows n] [--frames n]");
    process.exit(2);
  } else {
    console.error(`unknown option: ${arg}`);
    process.exit(2);
  }
}

if (!rawPath) {
  console.error("usage: node screen-snapshot.mjs <raw-capture> [out.json] [--cols n] [--rows n] [--frames n]");
  process.exit(2);
}

cols = Number.isFinite(cols) && cols > 0 ? Math.floor(cols) : 100;
rows = Number.isFinite(rows) && rows > 0 ? Math.floor(rows) : 40;
keepFrames = Number.isFinite(keepFrames) && keepFrames >= 0 ? Math.floor(keepFrames) : 8;

const capture = readPtyCapture(rawPath);
const rawSegments = capture.sourceSegments;
const screen = Array.from({ length: rows }, () => []);
let row = 0;
let col = 0;
let savedRow = 0;
let savedCol = 0;
let sequenceCount = 0;
let repaintCount = 0;
const frames = [];
let lastFrameText = "";

function clampCursor() {
  row = Math.max(0, Math.min(rows - 1, row));
  col = Math.max(0, Math.min(cols - 1, col));
}

function clearRow(targetRow) {
  screen[targetRow] = [];
}

function clearAll() {
  for (let i = 0; i < rows; i++) clearRow(i);
}

function newline() {
  row += 1;
  if (row >= rows) {
    screen.shift();
    screen.push([]);
    row = rows - 1;
  }
}

function putChar(ch) {
  if (ch === "\t") {
    const nextStop = Math.min(cols, col + (8 - (col % 8)));
    while (col < nextStop) putChar(" ");
    return;
  }
  if (col >= cols) {
    col = 0;
    newline();
  }
  screen[row][col] = ch;
  col += 1;
}

function lineText(line) {
  let end = line.length;
  while (end > 0 && (line[end - 1] ?? " ") === " ") end -= 1;
  return Array.from({ length: end }, (_, i) => line[i] ?? " ").join("");
}

function screenLines({ trimBlank = true } = {}) {
  const lines = screen.map(lineText);
  if (!trimBlank) return lines;
  let first = 0;
  let last = lines.length - 1;
  while (first <= last && lines[first].trim().length === 0) first += 1;
  while (last >= first && lines[last].trim().length === 0) last -= 1;
  return lines.slice(first, last + 1);
}

function captureFrame(reason) {
  if (keepFrames <= 0) return;
  const lines = screenLines();
  const text = lines.join("\n");
  if (text.length === 0 || text === lastFrameText) return;
  lastFrameText = text;
  frames.push({
    index: repaintCount,
    reason,
    cursor: { row, col },
    lines,
  });
  while (frames.length > keepFrames) frames.shift();
}

function parseParams(paramsText) {
  const privatePrefix = paramsText.startsWith("?");
  const normalized = privatePrefix ? paramsText.slice(1) : paramsText;
  const params = normalized.length === 0
    ? []
    : normalized.split(";").map((part) => Number(part === "" ? 0 : part));
  return { privatePrefix, params };
}

function param(params, index, fallback) {
  const value = Number(params[index]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function eraseInLine(mode) {
  if (mode === 1) {
    for (let x = 0; x <= col; x++) screen[row][x] = " ";
  } else if (mode === 2) {
    clearRow(row);
  } else {
    for (let x = col; x < cols; x++) screen[row][x] = " ";
  }
}

function eraseInDisplay(mode) {
  if (mode === 2 || mode === 3) {
    clearAll();
    row = 0;
    col = 0;
  } else if (mode === 1) {
    for (let y = 0; y < row; y++) clearRow(y);
    for (let x = 0; x <= col; x++) screen[row][x] = " ";
  } else {
    for (let x = col; x < cols; x++) screen[row][x] = " ";
    for (let y = row + 1; y < rows; y++) clearRow(y);
  }
}

function handleCsi(paramsText, final) {
  sequenceCount += 1;
  const { privatePrefix, params } = parseParams(paramsText);
  if (privatePrefix && params.includes(2026) && final === "l") {
    repaintCount += 1;
    captureFrame("sync-output-end");
    return;
  }
  if (privatePrefix) return;
  switch (final) {
    case "A":
      row -= param(params, 0, 1);
      break;
    case "B":
      row += param(params, 0, 1);
      break;
    case "C":
      col += param(params, 0, 1);
      break;
    case "D":
      col -= param(params, 0, 1);
      break;
    case "E":
      row += param(params, 0, 1);
      col = 0;
      break;
    case "F":
      row -= param(params, 0, 1);
      col = 0;
      break;
    case "G":
      col = param(params, 0, 1) - 1;
      break;
    case "H":
    case "f":
      row = param(params, 0, 1) - 1;
      col = param(params, 1, 1) - 1;
      break;
    case "J":
      eraseInDisplay(params[0] ?? 0);
      break;
    case "K":
      eraseInLine(params[0] ?? 0);
      break;
    case "s":
      savedRow = row;
      savedCol = col;
      break;
    case "u":
      row = savedRow;
      col = savedCol;
      break;
    // SGR, mode toggles, and scrolling region controls do not affect text content here.
    case "m":
    case "h":
    case "l":
    case "r":
    case "n":
    case "t":
      break;
    default:
      break;
  }
  clampCursor();
}

function parseRawSegment(raw) {
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "\x1b") {
      const next = raw[i + 1];
      if (next === "[") {
        let j = i + 2;
        while (j < raw.length && !/[@-~]/.test(raw[j])) j += 1;
        if (j < raw.length) {
          handleCsi(raw.slice(i + 2, j), raw[j]);
          i = j;
          continue;
        }
      } else if (next === "]") {
        let j = i + 2;
        while (j < raw.length) {
          if (raw[j] === "\x07") break;
          if (raw[j] === "\x1b" && raw[j + 1] === "\\") {
            j += 1;
            break;
          }
          j += 1;
        }
        i = j;
        continue;
      } else if (next === "(" || next === ")" || next === "#" || next === "%") {
        i += 2;
        continue;
      } else if (next === "7") {
        savedRow = row;
        savedCol = col;
        i += 1;
        continue;
      } else if (next === "8") {
        row = savedRow;
        col = savedCol;
        clampCursor();
        i += 1;
        continue;
      } else {
        i += 1;
        continue;
      }
    }
    if (ch === "\x07") continue;
    if (ch === "\r") {
      col = 0;
      continue;
    }
    if (ch === "\n") {
      newline();
      continue;
    }
    if (ch === "\b") {
      col = Math.max(0, col - 1);
      continue;
    }
    const code = ch.codePointAt(0) ?? 0;
    if (code >= 32 && code !== 127) putChar(ch);
  }
}

for (let segmentIndex = 0; segmentIndex < rawSegments.length; segmentIndex++) {
  if (segmentIndex > 0) {
    clearAll();
    row = 0;
    col = 0;
    savedRow = 0;
    savedCol = 0;
  }
  parseRawSegment(rawSegments[segmentIndex].text);
}

captureFrame("final");

const finalLines = screenLines();
const output = {
  file: rawPath,
  captureEvidence: capture.evidence,
  countsPartial: capture.evidence.compacted,
  cols,
  rows,
  sequenceCount,
  repaintCount,
  final: {
    cursor: { row, col },
    lineCount: finalLines.length,
    lines: finalLines,
  },
  frames,
};

const serialized = `${JSON.stringify(output, null, 2)}\n`;
if (outPath) writeFileSync(outPath, serialized);
console.log(serialized);
