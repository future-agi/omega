const DEFAULT_NO_TIMEOUT_STALL_MS = 4 * 60 * 1000;
// xhigh reasoning turns legitimately think for many minutes with no repaint
// beyond the spinner, which normalizeMeaningfulLine deliberately ignores.
const XHIGH_NO_TIMEOUT_STALL_MS = 10 * 60 * 1000;
const MAX_FINGERPRINT_LINES = 160;
const MAX_INCREMENT_SCAN_CHARS = 96 * 1024;
const MAX_SYNC_FRAME_CHARS = 512 * 1024;
const SYNC_OUTPUT_START = "\x1b[?2026h";
const SYNC_OUTPUT_END = "\x1b[?2026l";

function envNumber(name) {
  const raw = process.env[name];
  if (raw === undefined || raw.trim().length === 0) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? Math.max(0, value) : undefined;
}

export function configuredNoProgressStallMs(turnTimeoutMs) {
  const explicit = envNumber("TUI_SIM_NO_PROGRESS_STALL_MS") ?? envNumber("TUI_SIM_STALL_MS");
  if (explicit !== undefined) return explicit;
  if (turnTimeoutMs > 0) return 0;
  return String(process.env.TUI_SIM_EFFORT ?? "").trim().toLowerCase() === "xhigh"
    ? XHIGH_NO_TIMEOUT_STALL_MS
    : DEFAULT_NO_TIMEOUT_STALL_MS;
}

function normalizeMeaningfulLine(line) {
  const cleaned = line
    .replace(/^\s*[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏↻]\s*/, "")
    .replace(/[░▒▓▍]/g, "")
    .replace(/\s+\(\d+(?:\.\d+)?(?:ms|s|m|h)\)/gi, "")
    .replace(/\b\d+(?:\.\d+)?(?:ms|s|m|h)\s+elapsed\b/gi, "")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length === 0) return "";
  if (/^agent working\b/i.test(cleaned)) return "";
  if (/^(?:working|thinking|running)(?:[.… ]|$)/i.test(cleaned)) return "";
  if (/^gpt[-\w.]*$/i.test(cleaned)) return "";
  if (/^gpt[-\w.]*\b.*\b\d+%/i.test(cleaned)) return "";
  if (/^⏎ send\b/i.test(cleaned)) return "";
  if (/^▌ omega$/i.test(cleaned)) return "";
  if (/^[╭╰]/.test(cleaned)) return "";
  if (/^│ ›.*(?:working|type a task|\/help)/i.test(cleaned)) return "";
  if (/^(?:╰|╭|│)$/u.test(cleaned)) return "";
  return cleaned
    .replace(/\bworked \d+(?:ms|s|m|h)\b.*$/i, "worked")
    .replace(/\b\d+%$/g, "%");
}

function normalizedMeaningfulLines(strippedText) {
  const seen = new Set();
  const lines = [];
  for (const line of strippedText.split("\n")) {
    const normalized = normalizeMeaningfulLine(line);
    if (normalized.length > 0 && !seen.has(normalized)) {
      seen.add(normalized);
      lines.push(normalized);
    }
  }
  return lines.slice(-MAX_FINGERPRINT_LINES);
}

function fingerprintFromLines(lines) {
  return lines.join("\n");
}

function currentFingerprint(watch) {
  const pending = normalizeMeaningfulLine(watch.pendingLine);
  if (pending.length === 0 || watch.meaningfulSet.has(pending)) {
    return fingerprintFromLines(watch.meaningfulLines);
  }
  return fingerprintFromLines([...watch.meaningfulLines, pending].slice(-MAX_FINGERPRINT_LINES));
}

function rememberLine(watch, normalized) {
  if (watch.meaningfulSet.has(normalized)) return false;
  watch.meaningfulSet.add(normalized);
  watch.meaningfulLines.push(normalized);
  while (watch.meaningfulLines.length > MAX_FINGERPRINT_LINES) {
    watch.meaningfulSet.delete(watch.meaningfulLines.shift());
  }
  return true;
}

function scanIncrement(watch, increment) {
  if (increment.length === 0) return false;
  const previous = watch.fingerprint;
  const text = watch.pendingLine + increment;
  const lines = text.split("\n");
  watch.pendingLine = lines.pop() ?? "";
  for (const line of lines) {
    const normalized = normalizeMeaningfulLine(line);
    if (normalized.length > 0) rememberLine(watch, normalized);
  }
  watch.fingerprint = currentFingerprint(watch);
  return watch.fingerprint !== previous;
}

function boundedIncrement(watch, strippedText) {
  if (strippedText.length < watch.scannedLength) {
    watch.scannedLength = 0;
    watch.pendingLine = "";
  }
  let increment = strippedText.slice(watch.scannedLength);
  watch.scannedLength = strippedText.length;
  if (increment.length <= MAX_INCREMENT_SCAN_CHARS) return increment;

  increment = increment.slice(-MAX_INCREMENT_SCAN_CHARS);
  const firstNewline = increment.indexOf("\n");
  watch.pendingLine = "";
  return firstNewline >= 0 ? increment.slice(firstNewline + 1) : increment;
}

export function meaningfulProgressFingerprint(strippedText) {
  return fingerprintFromLines(normalizedMeaningfulLines(strippedText));
}

export function createProgressWatch(strippedText, now = Date.now()) {
  const meaningfulLines = normalizedMeaningfulLines(strippedText);
  return {
    fingerprint: fingerprintFromLines(meaningfulLines),
    lastMeaningfulAt: now,
    meaningfulLines,
    meaningfulSet: new Set(meaningfulLines),
    pendingLine: "",
    scannedLength: strippedText.length,
  };
}

export function updateProgressWatch(watch, strippedText, now = Date.now()) {
  const changed = scanIncrement(watch, boundedIncrement(watch, strippedText));
  if (changed) {
    watch.lastMeaningfulAt = now;
    return true;
  }
  return false;
}

function stripTerminalSequences(value) {
  return String(value ?? "")
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -\/]*[@-~]/g, "")
    .replace(/\x1b[()][AB0]/g, "")
    .replace(/\x1b[=>78]/g, "")
    .replace(/\x1b/g, "")
    .replace(/\x07/g, "")
    .replace(/\r/g, "");
}

function synchronizedFrameFingerprint(rawFrame) {
  return meaningfulProgressFingerprint(stripTerminalSequences(rawFrame));
}

function processOutsideTerminalText(watch, rawText) {
  if (rawText.length === 0) return false;
  return scanIncrement(watch, stripTerminalSequences(rawText));
}

/**
 * Track semantic terminal progress from complete synchronized Ink repaints.
 * Cursor redraw bytes are animation, while a changed normalized screen is progress.
 */
export function createTerminalProgressWatch(rawText = "", now = Date.now()) {
  const watch = createProgressWatch("", now);
  watch.terminalBuffer = "";
  watch.inSynchronizedFrame = false;
  watch.synchronizedFrameFingerprint = undefined;
  updateTerminalProgressWatch(watch, rawText, now, { initialize: true });
  watch.lastMeaningfulAt = now;
  return watch;
}

export function updateTerminalProgressWatch(watch, rawIncrement, now = Date.now(), options = {}) {
  const initialize = options.initialize === true;
  let changed = false;
  watch.terminalBuffer = `${watch.terminalBuffer ?? ""}${String(rawIncrement ?? "")}`;

  while (watch.terminalBuffer.length > 0) {
    if (!watch.inSynchronizedFrame) {
      const start = watch.terminalBuffer.indexOf(SYNC_OUTPUT_START);
      if (start < 0) {
        const keep = Math.min(SYNC_OUTPUT_START.length - 1, watch.terminalBuffer.length);
        const outside = watch.terminalBuffer.slice(0, watch.terminalBuffer.length - keep);
        watch.terminalBuffer = watch.terminalBuffer.slice(watch.terminalBuffer.length - keep);
        changed = processOutsideTerminalText(watch, outside) || changed;
        break;
      }
      changed = processOutsideTerminalText(watch, watch.terminalBuffer.slice(0, start)) || changed;
      watch.terminalBuffer = watch.terminalBuffer.slice(start + SYNC_OUTPUT_START.length);
      watch.inSynchronizedFrame = true;
    }

    const end = watch.terminalBuffer.indexOf(SYNC_OUTPUT_END);
    if (end < 0) {
      if (watch.terminalBuffer.length > MAX_SYNC_FRAME_CHARS) {
        watch.terminalBuffer = watch.terminalBuffer.slice(-MAX_SYNC_FRAME_CHARS);
      }
      break;
    }

    const fingerprint = synchronizedFrameFingerprint(watch.terminalBuffer.slice(0, end));
    if (watch.synchronizedFrameFingerprint === undefined) {
      watch.synchronizedFrameFingerprint = fingerprint;
    } else if (fingerprint !== watch.synchronizedFrameFingerprint) {
      watch.synchronizedFrameFingerprint = fingerprint;
      changed = true;
    }
    watch.terminalBuffer = watch.terminalBuffer.slice(end + SYNC_OUTPUT_END.length);
    watch.inSynchronizedFrame = false;
  }

  if (changed && !initialize) watch.lastMeaningfulAt = now;
  return changed;
}
