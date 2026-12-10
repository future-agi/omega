#!/usr/bin/env node
// A deterministic stand-in for the Omega chat TUI whose STARTUP is slow, used
// only by run-task-startup.test.mjs and run-convo-startup.test.mjs.
//
// It exists because the defect under regression is a startup TIMING defect: what
// the driver does while the child has not painted yet. A live model run cannot
// be made to reproduce a 22-second first paint on demand, and the live capture
// that proves the defect (bfcl-live_multiple-210) is a one-off host-contention
// window.
//
// It records every byte it receives BEFORE its first paint into
// FAKE_TUI_EARLY_INPUT_PATH, which is the whole assertion: a correct driver
// writes nothing into a terminal that has not started.
//
// Knobs:
//   FAKE_TUI_FIRST_PAINT_MS    delay before the first frame (0 = immediate)
//   FAKE_TUI_NEVER_PAINTS      "1" = stay silent forever
//   FAKE_TUI_TRUST_GATE        "1" = paint a trust dialog first, cleared only by
//                              the gesture the real overlay takes (navigate then
//                              Enter, or Esc) — never by a bare letter
//   FAKE_TUI_EARLY_INPUT_PATH  where to record pre-paint input
//   FAKE_TUI_RECEIPT_PATH      isolation receipt to write once mounted
//   FAKE_TUI_RECEIPT_JSON      its contents
//   FAKE_TUI_SESSION_WORKSPACE / FAKE_TUI_SESSION_ID / FAKE_TUI_ANSWER
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const firstPaintMs = Number(process.env.FAKE_TUI_FIRST_PAINT_MS ?? 0);
const neverPaints = process.env.FAKE_TUI_NEVER_PAINTS === "1";
const trustGate = process.env.FAKE_TUI_TRUST_GATE === "1";
// A dialog that ignores its own answer key: the "composer never becomes
// available" shape the conversational driver used to hang on.
const trustNeverClears = process.env.FAKE_TUI_TRUST_NEVER_CLEARS === "1";
const earlyInputPath = process.env.FAKE_TUI_EARLY_INPUT_PATH ?? "";
const receiptPath = process.env.FAKE_TUI_RECEIPT_PATH ?? "";
const receiptJson = process.env.FAKE_TUI_RECEIPT_JSON ?? "";
const sessionWorkspace = process.env.FAKE_TUI_SESSION_WORKSPACE ?? "";
const sessionId = process.env.FAKE_TUI_SESSION_ID ?? "";
const answerText = process.env.FAKE_TUI_ANSWER ?? "Exact Answer: 42";

// The real TUI is a full-screen Ink app: every frame clears and REPAINTS all 40
// rows, so a dismissed dialog is pushed out of the driver's recognised tail
// (`strip(buf.slice(-12000)).slice(-1800)`) within a frame or two. A fixture
// that emitted two short lines per frame would leave stale dialog text in that
// tail for a hundred frames — strictly harder than reality, and for a reason
// that has nothing to do with the defect under test. Paint full frames.
const CLEAR = "\x1b[2J\x1b[H";
const ROWS = 40;
const COLS = 100;

// Padding goes ABOVE the content, because the driver's recognised screen is the
// LAST 1800 characters of the stripped tail — i.e. the BOTTOM of the terminal.
// A real TUI puts its dialog and composer at the bottom of the viewport; a
// fixture that padded below them would hide them from the driver for a reason
// that has nothing to do with the defect under test.
function frame(lines) {
  const body = [];
  while (body.length + lines.length < ROWS) body.push("│" + " ".repeat(COLS - 2) + "│");
  body.push(...lines);
  return CLEAR + body.map((line) => `${line}\r\n`).join("");
}

const READY = frame([
  "╭" + "─".repeat(COLS - 2) + "╮",
  "│ › type a task, or /help                                   status=ready",
]);
// The overlay's CURRENT copy: no bracketed letters, because a bare letter no
// longer decides and advertising one that does nothing is worse than showing none.
const TRUST = frame([
  "⚠ New directory — trust check",
  " run reduced  trust this directory",
  "↑/↓ or tab select · enter confirm · esc runs reduced",
]);

let painted = false;
let trustCleared = !trustGate;
/** Has anything been TYPED at the trust overlay? While set, Enter cannot decide. */
let trustTyped = false;
let earlyInput = "";
const out = (text) => process.stdout.write(text);

function recordEarlyInput() {
  if (earlyInputPath.length === 0) return;
  mkdirSync(dirname(earlyInputPath), { recursive: true });
  writeFileSync(earlyInputPath, JSON.stringify({ earlyInput, byteLength: Buffer.byteLength(earlyInput, "utf8") }));
}

function writeDurableAnswer() {
  if (sessionWorkspace.length === 0 || sessionId.length === 0) return;
  const records = resolve(sessionWorkspace, ".omega", "chat-sessions.v2", "records");
  mkdirSync(records, { recursive: true });
  writeFileSync(
    resolve(records, "durable_run_fake.json"),
    JSON.stringify({
      id: "durable_run_fake",
      updatedAt: new Date().toISOString(),
      metadata: {
        chatSessionId: sessionId,
        transcript: [
          { role: "user", content: "task" },
          { role: "assistant", content: answerText },
        ],
      },
    }),
  );
}

function writeReceipt() {
  if (receiptPath.length === 0 || receiptJson.length === 0) return;
  mkdirSync(dirname(receiptPath), { recursive: true });
  writeFileSync(receiptPath, receiptJson);
}

let pending = "";
process.stdin.setRawMode?.(true);
process.stdin.resume();
process.stdin.on("data", (chunk) => {
  const text = chunk.toString("utf8");
  if (!painted) {
    // Everything typed into a terminal that has not started. A correct driver
    // produces an empty file here. ^C is excluded: it is the driver's SHUTDOWN
    // signal, not a startup keystroke, and a child that ignored it would only
    // be measuring the harness's kill path.
    if (text.includes("\x03")) process.exit(0);
    earlyInput += text;
    recordEarlyInput();
    return;
  }
  if (!trustCleared) {
    // The trust overlay is modelled at CHUNK granularity because that is how Ink
    // delivers keys — one key per stdin data event — and because the product's
    // consent contract (packages/cli/src/chat/tui/consent-gesture.ts) is defined
    // over keys, not characters. It used to clear on a bare `r` or `t`. It does
    // not any more, and modelling the old behaviour is what let the harness ship
    // a startup gesture that could never answer the real overlay:
    //
    //   letters   inert, AND they arm a barrier that stops Enter deciding
    //   Enter     decides only when that barrier is clear
    //   arrows    move the highlight and CLEAR the barrier
    //   Esc       always decides, to the caller's safe outcome
    if (text.includes("\x03")) process.exit(0);
    if (text === "\x1b") {
      if (!trustNeverClears) { trustCleared = true; out(READY); return; }
      out(TRUST);
      return;
    }
    if (text === "\x1b[A" || text === "\x1b[B" || text === "\x1b[C" || text === "\x1b[D" || text === "\t") {
      trustTyped = false;
      out(TRUST);
      return;
    }
    if (text === "\r" || text === "\n") {
      if (!trustTyped && !trustNeverClears) { trustCleared = true; out(READY); return; }
      out(TRUST);
      return;
    }
    if (/[^\x00-\x1f\x7f]/.test(text)) trustTyped = true;
    out(TRUST);
    return;
  }
  for (const ch of text) {
    if (ch === "\x03") process.exit(0);
    if (ch === "\x1b") continue;
    if (ch === "\r" || ch === "\n") {
      const line = pending;
      pending = "";
      if (line.trim().length === 0) continue;
      writeDurableAnswer();
      out(frame([
        "▌ you",
        `  ${line}`,
        "▌ omega",
        `  ${answerText}`,
        "╭" + "─".repeat(COLS - 2) + "╮",
        "│ › type a task, or /help                                   status=ready",
      ]));
      continue;
    }
    pending += ch;
    out(ch);
  }
});

if (!neverPaints) {
  setTimeout(() => {
    painted = true;
    recordEarlyInput();
    writeReceipt();
    // The frame arrives in two writes, exactly like a real repaint: a driver
    // that decides on the first chunk is deciding on half a screen.
    out(`${CLEAR}╭${"─".repeat(COLS - 2)}╮\r\n`);
    setTimeout(() => out(trustGate ? TRUST : READY), 120);
  }, Math.max(0, firstPaintMs));
} else {
  recordEarlyInput();
  // Stay alive and silent: the "child is up but has painted nothing" shape.
  setInterval(() => {}, 1_000);
}
