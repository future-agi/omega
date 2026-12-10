// The terminal layer of the memory journey driver: one program at a time in a real pseudo-terminal (the
// repository's packages/cli/scripts/tui-e2e/pty_bridge.py), its bytes mirrored into a headless xterm (to read
// the screen) and into an asciicast v2 recording. The recording is one row taller than the program's terminal:
// that bottom row carries the step caption, and the program's scroll region is held to the rows above it.
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, writeSync } from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import xterm from "@xterm/headless";

const ESC = "\x1b";

/** Remove ANSI control sequences, for matching text in a byte stream. */
export function stripAnsi(text) {
  return text
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1bP[^\x1b]*\x1b\\/g, "")
    .replace(/\x1b[()][0-9A-Za-z]/g, "")
    .replace(/\x1b[=>78DEHMNOZc]/g, "");
}

/** Split off a control sequence that the chunk ends inside of, so nothing is drawn in the middle of one. */
export function splitIncomplete(data) {
  const at = data.lastIndexOf("\x1b");
  if (at < 0) return [data, ""];
  const tail = data.slice(at);
  const complete =
    /^\x1b\[[0-?]*[ -/]*[@-~]/.test(tail) ||
    /^\x1b[\]P_^][\s\S]*?(?:\x07|\x1b\\)/.test(tail) ||
    /^\x1b[()*+][\s\S]/.test(tail) ||
    /^\x1b[^[\]P_^()*+]/.test(tail);
  return complete ? [data, ""] : [data.slice(0, at), tail];
}

/** A small seeded generator, so a run's typing rhythm is reproducible. */
export function seededRandom(seed) {
  let state = seed >>> 0 || 1;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Milliseconds on a monotonic clock. */
const clock = () => Number(process.hrtime.bigint() / 1_000_000n);

/** An asciicast v2 file, written as events arrive. */
export class CastRecorder {
  constructor(file, { cols, rows, title, env }) {
    mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    this.fd = openSync(file, "w", 0o644);
    this.started = process.hrtime.bigint();
    this.cols = cols;
    this.rows = rows;
    const header = { version: 2, width: cols, height: rows, timestamp: Math.floor(new Date().getTime() / 1000), title, env };
    writeSync(this.fd, `${JSON.stringify(header)}\n`);
  }

  elapsed() {
    return Number(process.hrtime.bigint() - this.started) / 1e9;
  }

  output(data) {
    if (this.fd === null || data.length === 0) return;
    writeSync(this.fd, `${JSON.stringify([Number(this.elapsed().toFixed(6)), "o", data])}\n`);
  }

  marker(label) {
    if (this.fd === null) return;
    writeSync(this.fd, `${JSON.stringify([Number(this.elapsed().toFixed(6)), "m", label])}\n`);
  }

  close() {
    if (this.fd !== null) closeSync(this.fd);
    this.fd = null;
  }
}

/**
 * The screen the viewer sees: the program's rows plus the caption row. Every byte goes to the headless
 * terminal (to read the screen and the cursor) and to the cast. After the program has been quiet for a beat,
 * the caption row is drawn again, since a full-screen program may clear it.
 */
export class Stage {
  constructor({ cols, rows, cast, redactions = [] }) {
    this.cols = cols;
    this.rows = rows; // the program's rows; the cast is rows + 1
    this.cast = cast;
    this.redactions = redactions;
    this.term = new xterm.Terminal({ cols, rows: rows + 1, scrollback: 5000, allowProposedApi: true });
    this.caption = "";
    this.transcript = ""; // every byte with ANSI removed, for stream matching
    this.pending = Promise.resolve();
    this.captionTimer = null;
    this.carry = "";
    this.leaks = 0; // times a value the demo hides reached the screen
    this.margins = `${ESC}[1;${rows}r`;
    this.emit(`${ESC}[2J${ESC}[H${this.margins}`);
  }

  /** Keep the program's scroll region above the caption row, whatever it resets. */
  holdMargins(data) {
    return data
      .replace(/\x1b\[r/g, this.margins)
      .replace(/\x1b\[(\d*);?(\d*)r/g, (all, top, bottom) => {
        const b = bottom === "" ? this.rows : Math.min(Number(bottom), this.rows);
        return `${ESC}[${top === "" ? 1 : top};${b}r`;
      })
      .replace(/\x1bc/g, `${ESC}c${this.margins}`)
      .replace(/\x1b\[!p/g, `${ESC}[!p${this.margins}`);
  }

  emit(data) {
    for (const value of this.redactions) {
      if (value && (this.transcript.slice(-value.length) + stripAnsi(data)).includes(value)) this.leaks += 1;
    }
    this.cast?.output(data);
    this.transcript += stripAnsi(data);
    this.pending = this.pending.then(() => new Promise((resolve) => this.term.write(data, resolve)));
  }

  /** Bytes from the program. */
  program(data) {
    const [whole, rest] = splitIncomplete(this.carry + data);
    this.carry = rest;
    if (whole !== "") this.emit(this.holdMargins(whole));
    this.scheduleCaption();
  }

  scheduleCaption() {
    if (this.captionTimer) clearTimeout(this.captionTimer);
    this.captionTimer = setTimeout(() => {
      this.captionTimer = null;
      void this.drawCaption();
    }, 150);
  }

  async drawCaption() {
    await this.pending;
    if (this.carry !== "") return this.scheduleCaption();
    const buffer = this.term.buffer.active;
    const x = buffer.cursorX + 1;
    const y = Math.min(buffer.cursorY + 1, this.rows);
    const text = this.caption.length > this.cols - 2 ? `${this.caption.slice(0, this.cols - 3)}…` : this.caption;
    const bar = text === "" ? "" : `${ESC}[2;7m ${text.padEnd(this.cols - 2)} ${ESC}[0m`;
    this.emit(`${ESC}[${this.rows + 1};1H${ESC}[0m${ESC}[2K${bar}${ESC}[${y};${x}H`);
  }

  async setCaption(text) {
    this.caption = text;
    this.cast?.marker(text);
    await this.drawCaption();
  }

  /** Text the driver itself shows (a shell line, a command's output) between programs. */
  async say(text) {
    this.emit(text.replace(/\r?\n/g, "\r\n"));
    await this.drawCaption();
  }

  async clear() {
    this.emit(`${ESC}[?1049l${ESC}[0m${ESC}[2J${ESC}[H${this.margins}${ESC}[?25h`);
    await this.drawCaption();
  }

  /** The program's rows as text, as the viewer sees them at this moment. */
  async screen() {
    await this.pending;
    const buffer = this.term.buffer.active;
    const lines = [];
    for (let row = 0; row < this.rows; row += 1) {
      lines.push(buffer.getLine(buffer.viewportY + row)?.translateToString(true) ?? "");
    }
    return lines.join("\n");
  }

  mark() {
    return this.transcript.length;
  }

  since(mark) {
    return this.transcript.slice(mark);
  }
}

/** One program in a pseudo-terminal, its output on the stage. */
export class PtyProgram {
  constructor({ stage, bridge, argv, env, cwd, rng }) {
    if (!existsSync(bridge)) throw new Error(`pty bridge not found: ${bridge}`);
    this.stage = stage;
    this.rng = rng;
    this.exited = null;
    this.child = spawn("python3", ["-I", bridge, String(stage.cols), String(stage.rows), "--", ...argv], {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const decoder = new StringDecoder("utf8");
    this.child.stdout.on("data", (chunk) => stage.program(decoder.write(chunk)));
    this.stderr = "";
    this.child.stderr.on("data", (chunk) => {
      this.stderr += chunk.toString("utf8");
    });
    this.done = new Promise((resolve) => {
      this.child.on("exit", (code, signal) => {
        this.exited = { code, signal, status: /EXIT (-?\d+)/.exec(this.stderr)?.[1] ?? null };
        resolve(this.exited);
      });
    });
  }

  write(data) {
    if (this.exited === null) this.child.stdin.write(data);
  }

  /** Type a line the way a person does: one key at a time, with an uneven rhythm. */
  async type(text, { submit = true, slow = 1 } = {}) {
    for (const char of text) {
      this.write(char);
      const pause = char === " " ? 70 : 28 + this.rng() * 55;
      await sleep(pause * slow);
    }
    if (submit) {
      await sleep(260);
      this.write("\r");
    }
  }

  /** Wait for `test` (string, RegExp or function of {screen, stream}) holds, reading the screen and the
   * stream since `mark`. Returns what matched, or throws with the reason after `timeoutMs`. */
  async waitFor(test, { mark = 0, timeoutMs = 30_000, label = String(test) } = {}) {
    const deadline = clock() + timeoutMs;
    for (;;) {
      const screen = await this.stage.screen();
      const stream = this.stage.since(mark);
      let hit = null;
      if (typeof test === "string") hit = screen.includes(test) || stream.includes(test) ? test : null;
      else if (test instanceof RegExp) hit = (test.exec(stream) ?? test.exec(screen))?.[0] ?? null;
      else hit = test({ screen, stream }) || null;
      if (hit) return hit;
      if (this.exited !== null) throw new Error(`program exited while waiting for ${label}`);
      if (clock() > deadline) throw new Error(`timed out waiting for ${label}`);
      await sleep(80);
    }
  }

  /** Wait for a pause: nothing has arrived for `ms` (at most `maxMs`). */
  async quiet(ms = 600, maxMs = 8000) {
    const end = clock() + maxMs;
    let last = this.stage.mark();
    let since = clock();
    while (clock() < end) {
      await sleep(60);
      const seen = this.stage.mark();
      if (seen !== last) {
        last = seen;
        since = clock();
      } else if (clock() - since >= ms) return;
      if (this.exited !== null) return;
    }
  }

  async stop(timeoutMs = 8000) {
    if (this.exited !== null) return this.exited;
    const timer = setTimeout(() => this.child.kill("SIGTERM"), timeoutMs);
    const result = await this.done;
    clearTimeout(timer);
    return result;
  }

  kill() {
    if (this.exited === null) this.child.kill("SIGTERM");
    return this.done;
  }
}
