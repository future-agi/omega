/**
 * W2-11 — real `auto` theme: detect whether the terminal background is LIGHT or DARK, truthfully.
 *
 * Detection cascade (first hit wins):
 *   1. env override — `OMEGA_TUI_BACKGROUND=light|dark` (explicit user intent beats measurement).
 *   2. OSC-11 query — ask the terminal for its background color over the raw tty and classify by
 *      luma. This is the only REAL measurement; it needs a request/response round-trip, so it is
 *      injected via {@link TerminalBackgroundIo} (pure-testable). The query is followed by DA1
 *      (`CSI c`), which terminal emulators answer, after any OSC 11 answer: the DA1 reply ends the
 *      wait, so a terminal without OSC 11 costs one round trip, not a timeout. A timeout still
 *      bounds a link that answers nothing in time; a reply that comes after it is dropped by the
 *      chat's input guard (`createTerminalReplyFilter`, terminal-input.ts), never typed into the
 *      composer.
 *   3. COLORFGBG — the ANSI fg;bg index pair some terminals export (rxvt, mintty, konsole).
 *   4. persisted profile — a previous launch's OSC-11 measurement for this `TERM_PROGRAM`, cached
 *      in the W1-06 preference store and used when this launch's query gets no answer.
 *   5. default — nothing detected (`source: "default"`, reported as dark): entry.tsx registers no
 *      background, so `auto` opens on the neutral palette; an explicitly chosen theme is drawn in full.
 *
 * Live focus-in re-probe (beats startup-only cache when OS switches Light ↔ Dark mid-session):
 *   Exports {@link FOCUS_REPORTING_ENABLE} (`\x1b[?1004h`), {@link FOCUS_REPORTING_DISABLE}
 *   (`\x1b[?1004l`), {@link onBackgroundChange}, and debounced (>= 2000ms), non-blocking
 *   {@link reprobeTerminalBackgroundOnFocus} so focus-in (`\x1b[I`) re-queries OSC-11 when
 *   `theme === "auto"` and hot-updates the auto theme background without blocking input.
 *
 * One concern: background detection + its per-profile persistence contract. The `auto` theme
 * resolution itself lives in theme.ts (`setAutoThemeBackground`); the raw-tty wiring lives in
 * entry.tsx, which runs the query BEFORE Ink attaches to stdin, so an answer that arrives in time is
 * read here and never reaches Ink as keystrokes. The ordinary start asks too, but waits for nothing: background-question.ts.
 */

export type TerminalBackground = "light" | "dark";

/** Where a resolution came from — receipts and tests can name the mechanism honestly. */
export type TerminalBackgroundSource = "env" | "osc11" | "colorfgbg" | "profile" | "default";

export interface TerminalBackgroundResolution {
  readonly background: TerminalBackground;
  readonly source: TerminalBackgroundSource;
  /** Measured luma 0 (black) … 1 (white); present only for `osc11` (the real measurement). */
  readonly luma?: number; /** The measured colour, `#rrggbb`; present only for `osc11`. */ readonly colour?: string;
}

/** The explicit override knob — set `light` or `dark` to skip detection entirely. */
export const TERMINAL_BACKGROUND_ENV_VAR = "OMEGA_TUI_BACKGROUND";

/** The OSC-11 background-color request (BEL-terminated; replies may use BEL or ST). */
export const OSC11_QUERY = "\x1b]11;?\x07";

/**
 * Primary Device Attributes (DA1), sent right after {@link OSC11_QUERY}. Terminal emulators answer it
 * (`ESC [ ? … c`), and answer in order, so its reply is the sentinel that says "no OSC 11 reply is
 * coming" (the technique of the terminal-colorsaurus crate).
 */
export const DA1_QUERY = "\x1b[c";

/** Enable/disable DECSET 1004 terminal focus reporting (`ESC[I` focus-in, `ESC[O` focus-out). */
export const FOCUS_REPORTING_ENABLE = "\x1b[?1004h";
export const FOCUS_REPORTING_DISABLE = "\x1b[?1004l";
export const FOCUS_IN_SEQUENCE = "\x1b[I";
export const FOCUS_OUT_SEQUENCE = "\x1b[O";

/** Minimum debounce interval (ms) between live focus-in OSC-11 re-probes. */
export const FOCUS_REPROBE_DEBOUNCE_MS = 2_000;

/**
 * Upper bound on the whole query. A terminal answers DA1 within a round trip, so this is reached
 * only when nothing answers in time (a pseudo-terminal with no emulator, or a link slower than
 * this); a reply that arrives later is dropped by the chat's input guard.
 */
export const OSC11_DEFAULT_TIMEOUT_MS = 300;
/** Later than this past its time, the bound's timer ran behind a busy moment: an idle Node runs one a millisecond or two late. */
const LATE_TIMER_MS = 20;

/** Luma above this reads as a light background (≤ stays dark — the safe floor on the midpoint). */
export const LIGHT_LUMA_THRESHOLD = 0.5;

/** True when a raw stdin/Ink chunk represents a terminal focus-in report (`ESC[I` or stripped `[I`). */
export function isFocusInSequence(chunk: string): boolean {
  return chunk === FOCUS_IN_SEQUENCE || chunk === "[I" || chunk.includes(FOCUS_IN_SEQUENCE);
}

/** True when a raw stdin/Ink chunk represents a terminal focus-out report (`ESC[O` or stripped `[O`). */
export function isFocusOutSequence(chunk: string): boolean {
  return chunk === FOCUS_OUT_SEQUENCE || chunk === "[O" || chunk.includes(FOCUS_OUT_SEQUENCE);
}

/** `OMEGA_TUI_BACKGROUND=light|dark` (case-insensitive); anything else is ignored, not an error. */
export function backgroundFromEnvOverride(env: NodeJS.ProcessEnv): TerminalBackground | undefined {
  const value = (env[TERMINAL_BACKGROUND_ENV_VAR] ?? "").trim().toLowerCase();
  return value === "light" || value === "dark" ? value : undefined;
}

/**
 * The persistence key for a detected background: the terminal app (`TERM_PROGRAM`, e.g. "iTerm.app",
 * "Apple_Terminal", "vscode", "WezTerm"), falling back to `TERM`, then a fixed unknown bucket.
 */
export function terminalProfileKey(env: NodeJS.ProcessEnv): string {
  const program = (env.TERM_PROGRAM ?? "").trim();
  if (program.length > 0) return program;
  const term = (env.TERM ?? "").trim();
  return term.length > 0 ? term : "unknown-terminal";
}

/**
 * Parse an X11-style color spec — the payload of an OSC-11 reply. Accepts `rgb:R/G/B` and
 * `rgba:R/G/B/A` with 1-4 hex digits per channel (each scaled by its own width, per the xterm
 * ctlseqs spec), plus `#RGB`/`#RRGGBB`/`#RRRGGGBBB`/`#RRRRGGGGBBBB`. Returns channels in 0…1.
 */
export function parseX11Color(spec: string): { r: number; g: number; b: number } | undefined {
  const lc = spec.trim().toLowerCase();
  const scaled = (hex: string | undefined): number | undefined => {
    if (hex === undefined || !/^[0-9a-f]{1,4}$/.test(hex)) return undefined;
    return parseInt(hex, 16) / (16 ** hex.length - 1);
  };
  if (lc.startsWith("rgb:") || lc.startsWith("rgba:")) {
    const parts = lc.slice(lc.indexOf(":") + 1).split("/");
    if (parts.length < 3) return undefined;
    const [r, g, b] = [scaled(parts[0]), scaled(parts[1]), scaled(parts[2])];
    return r === undefined || g === undefined || b === undefined ? undefined : { r, g, b };
  }
  if (lc.startsWith("#")) {
    const digits = lc.slice(1);
    if (!/^[0-9a-f]+$/.test(digits) || digits.length % 3 !== 0 || digits.length > 12 || digits.length === 0) {
      return undefined;
    }
    const width = digits.length / 3;
    const channel = (i: number): number | undefined => scaled(digits.slice(i * width, (i + 1) * width));
    const [r, g, b] = [channel(0), channel(1), channel(2)];
    return r === undefined || g === undefined || b === undefined ? undefined : { r, g, b };
  }
  return undefined;
}

/**
 * Perceptual weight of each channel (BT.709). A plain weighted sum (no gamma linearization) is the
 * standard light-vs-dark heuristic — exact colorimetry is overkill for a binary threshold.
 */
export function lumaOf(rgb: { r: number; g: number; b: number }): number {
  return 0.2126 * rgb.r + 0.7152 * rgb.g + 0.0722 * rgb.b;
}

/**
 * Find a complete OSC-11 reply (`ESC ] 11 ; <color> BEL|ST`) in the accumulated raw-tty buffer and
 * return its luma and colour. `undefined` = no complete, parseable reply yet (keep buffering until the DA1
 * reply or the timeout).
 */
export function parseOsc11Response(buffer: string): { luma: number; colour: string } | undefined {
  const start = buffer.lastIndexOf("\x1b]11;");
  if (start < 0) return undefined;
  const payload = buffer.slice(start + 5);
  const bel = payload.indexOf("\x07");
  const st = payload.indexOf("\x1b\\");
  const end = bel >= 0 && (st < 0 || bel < st) ? bel : st;
  if (end < 0) return undefined; // terminator not seen yet — reply may still be streaming in
  const rgb = parseX11Color(payload.slice(0, end));
  return rgb === undefined ? undefined : { luma: lumaOf(rgb), colour: `#${[rgb.r, rgb.g, rgb.b].map((channel) => Math.round(channel * 255).toString(16).padStart(2, "0")).join("")}` };
}

/** A DA1 reply: `ESC [ ? <params> c`. */
const DA1_REPLY = /\x1b\[\?[0-9;]*c/;

/**
 * Where a complete DA1 reply starts in the accumulated raw-tty buffer, or -1. Pure. Everything an
 * answering terminal sends for {@link OSC11_QUERY} comes before this index.
 */
export function findDa1Response(buffer: string): number {
  return buffer.search(DA1_REPLY);
}

/** One escape sequence: OSC (up to BEL or ST), CSI, SS3, or ESC with one character. Unfinished ones reach the end. */
const ESCAPE_SEQUENCE = /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\|$)|\[[0-?]*[ -/]*(?:[@-~]|$)|O(?:[^]|$)|[^]|$)/g;

/**
 * The text a person typed while the query was reading the terminal, pure: `buffer` (one character per byte)
 * without the terminal's replies, other escape sequences and control characters; Backspace takes the character
 * before it. Empty when fewer than two characters are left: a lone key or a bare Enter is not a message, and
 * it must not answer a card the person has not seen.
 */
export function typedDuringQuery(buffer: string): string {
  let typed = "";
  for (const char of buffer.replace(ESCAPE_SEQUENCE, "")) {
    if (char === "\x7f" || char === "\b") typed = typed.replace(/[^\x80-\xbf\r\n]?[\x80-\xbf]*$/, "");
    else if (char >= " " || char === "\t" || char === "\n" || char === "\r") typed += char;
  }
  return Buffer.from(typed.trim(), "latin1").toString("utf8").length >= 2 ? typed : "";
}

/**
 * `COLORFGBG` is `"<fg>;<bg>"` (sometimes `"<fg>;default;<bg>"`); the LAST field is the background's
 * ANSI index. 0-6 and 8 are the dark palette half; 7 and 9-15 the light half. Non-numeric ("default")
 * or out-of-range values → undefined (a 256-color index would need palette knowledge we don't have).
 */
export function backgroundFromColorFgBg(value: string | undefined): TerminalBackground | undefined {
  if (value === undefined) return undefined;
  const parts = value.split(";");
  const bg = (parts[parts.length - 1] ?? "").trim();
  if (!/^\d{1,2}$/.test(bg)) return undefined;
  const index = Number(bg);
  if (index > 15) return undefined;
  return index === 7 || index >= 9 ? "light" : "dark";
}

/**
 * The raw-tty request/response seam. Pure-testable: tests inject a fake that replies (or doesn't);
 * the real adapter is {@link nodeTerminalBackgroundIo}. `subscribe` attaches a raw byte listener and
 * returns the detach function; the adapter owns raw-mode toggling around the listener's lifetime.
 */
export interface TerminalBackgroundIo {
  readonly isTTY: boolean;
  readonly write: (data: string) => void;
  readonly subscribe: (listener: (chunk: string) => void) => () => void;
  /** Puts typed text back for the next reader of the terminal; called after the detach. */
  readonly giveBack?: (text: string) => void;
  /** Ctrl-C while nothing else listens for keys: it ends the program, as it does without the question. */
  readonly interrupt?: () => void;
}

/**
 * Ask the terminal for its background via OSC-11, followed by the DA1 sentinel, and classify by luma.
 * Settles when the DA1 reply arrives: with the OSC 11 reply seen before it, that measurement; without
 * one, `undefined` at once (the terminal has no OSC 11). On the timeout it settles with an OSC 11
 * reply seen so far, else `undefined`; also `undefined` on a non-tty io, a garbage flood or a write
 * failure — callers fall through the cascade. Never rejects; never holds the process open (the timer
 * is unref'd where supported). What the person typed meanwhile goes back through `io.giveBack`.
 */
export function queryTerminalBackground(
  io: TerminalBackgroundIo,
  timeoutMs = OSC11_DEFAULT_TIMEOUT_MS,
  question = OSC11_QUERY,
): Promise<MeasuredBackground | undefined> {
  if (!io.isTTY) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    let buffer = "";
    let settled = false;
    let measured: MeasuredBackground | undefined;
    let detach: (() => void) | undefined;
    // A timer well past its time ran behind a start that kept the process busy, before the input that came meanwhile
    // is read: the answer may be in it, so the bound settles one turn later (a referenced immediate: the loop runs it).
    const askedAt = performance.now();
    const timer = setTimeout(() => {
      if (performance.now() - askedAt <= timeoutMs + LATE_TIMER_MS) finish(measured);
      else setImmediate(() => finish(measured));
    }, timeoutMs);
    if (typeof timer.unref === "function") timer.unref(); // a silent terminal must not keep the CLI alive
    function finish(result: MeasuredBackground | undefined): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      release();
      resolve(result);
    }
    function release(): void {
      if (detach === undefined) return;
      detach();
      const typed = typedDuringQuery(buffer);
      if (typed.length > 0) io.giveBack?.(typed);
      else if (/[\r\n]$/u.test(buffer.replace(ESCAPE_SEQUENCE, ""))) enterThrownAway(); // a question that comes next has to know
    }
    detach = io.subscribe((chunk) => {
      if (settled) return;
      buffer += chunk;
      const sentinel = findDa1Response(buffer);
      if (sentinel >= 0) answersCame();
      measured = measuredBackground(sentinel >= 0 ? buffer.slice(0, sentinel) : buffer) ?? measured;
      if (buffer.includes("\x03") && io.interrupt !== undefined) {
        finish(measured);
        io.interrupt(); // nobody else would hear Ctrl-C now
      } else if (sentinel >= 0) {
        finish(measured); // DA1 answered: whatever OSC 11 had to say has been said
      } else if (buffer.length > 4096) {
        finish(measured); // garbage flood — stop buffering, fall through the cascade
      }
    });
    if (settled) { release(); return; } // a synchronous emit settled before detach was assigned
    answersDue();
    try {
      io.write(question + DA1_QUERY);
    } catch {
      forgetAnswers();
      finish(undefined);
    }
  });
}

export interface ResolveTerminalBackgroundOptions {
  readonly env: NodeJS.ProcessEnv;
  /** Present → spend the OSC-11 round-trip (entry gates this with {@link shouldQueryTerminalBackground}). */
  readonly io?: TerminalBackgroundIo;
  /** Persisted per-profile measurements from the preference store (`prefs.backgrounds`). */
  readonly profiles?: Readonly<Record<string, TerminalBackground>>;
  readonly timeoutMs?: number;
}

/** Run the full cascade (module doc). Env override first; OSC-11 only when an io is provided. */
export async function resolveTerminalBackground(
  options: ResolveTerminalBackgroundOptions,
): Promise<TerminalBackgroundResolution> {
  const override = backgroundFromEnvOverride(options.env);
  if (override !== undefined) return { background: override, source: "env" };
  if (options.io !== undefined) {
    const measured = await queryTerminalBackground(options.io, options.timeoutMs);
    if (measured !== undefined) return { ...measured, source: "osc11" };
  }
  const declared = backgroundFromColorFgBg(options.env.COLORFGBG);
  if (declared !== undefined) return { background: declared, source: "colorfgbg" };
  const remembered = options.profiles?.[terminalProfileKey(options.env)];
  if (remembered !== undefined) return { background: remembered, source: "profile" };
  return { background: "dark", source: "default" };
}

/**
 * Whether a launch spends the OSC-11 round trip (X02, pure): on a real terminal (stdin and stdout
 * both ttys) whose `TERM` is not `dumb`, with `NO_COLOR` unset, for every saved theme but `plain`, a
 * fresh install (no saved theme, so `auto`) included. A `dumb` terminal (Emacs `M-x shell`, for
 * example) parses no escape sequence and answers neither query.
 * Every colour palette uses the answer: `auto` and `forge` pick their palette by it, and the others
 * drop their panel on a known other background; nothing detected leaves an explicit theme whole. No query
 * means no wait: only {@link queryTerminalBackground} arms the timeout; entry.tsx gives it a tty on a yes.
 */
export function shouldQueryTerminalBackground(options: {
  readonly theme: string | undefined;
  readonly env: NodeJS.ProcessEnv;
  readonly isTTY: boolean;
}): boolean {
  const dumb = (options.env.TERM ?? "").trim().toLowerCase() === "dumb";
  return options.isTTY && !dumb && (options.env.NO_COLOR ?? "").length === 0 && options.theme !== "plain";
}

/**
 * The background the TUI registers for this launch (`setAutoThemeBackground`), pure: the resolved
 * one, or `undefined` when nothing detected it (`source: "default"`) — an unknown background, which
 * `auto` meets with the neutral palette and an explicitly chosen theme with its whole palette, fill included.
 */
export function registeredTerminalBackground(resolution: TerminalBackgroundResolution): TerminalBackground | undefined {
  return resolution.source === "default" ? undefined : resolution.background;
}

/**
 * The slice of the W1-06 preference store this module needs (structural — `TuiPreferencesStore`
 * satisfies it). `save` returns whether the write LANDED; persistence here is fail-soft: a `false`
 * only costs the next launch's instant seed, never the live session.
 */
export interface TerminalBackgroundProfileStore {
  readonly load: () => { readonly backgrounds?: Readonly<Record<string, TerminalBackground>> };
  readonly save: (prefs: { readonly backgrounds: Readonly<Record<string, TerminalBackground>> }) => boolean;
}

/**
 * Cache a measured background for this terminal profile. Load-merge-save: the store's `save`
 * replaces the whole `backgrounds` map (top-level per-key merge), so other profiles' entries are
 * re-read and carried forward. Skips the write when the stored value already matches.
 */
export function persistTerminalBackgroundProfile(
  store: TerminalBackgroundProfileStore,
  profileKey: string,
  background: TerminalBackground,
): boolean {
  const current = store.load().backgrounds ?? {};
  if (current[profileKey] === background) return true; // already durable — no write needed
  return store.save({ backgrounds: { ...current, [profileKey]: background } });
}

/**
 * The real raw-tty adapter (thin, logic-free — all decisions live in the pure functions above).
 * Subscribing flips stdin to raw mode (so the reply is delivered unbuffered, not echoed, and never
 * requires Enter); detaching pauses stdin for Ink to claim and leaves it raw. Back in cooked mode the
 * tty would echo an answer that arrives after the bounded wait (`^[]11;rgb:...` on the screen) when
 * Ink takes stdin late, as on a slow start; raw, the answer waits for Ink, whose input guard drops
 * it. Ink restores the mode when it unmounts, and the TUI's exit path restores it on every exit.
 * Text typed during the query is put back on stdin (`unshift`), where Ink reads it first.
 */
export function nodeTerminalBackgroundIo(
  stdin: NodeJS.ReadStream = process.stdin,
  stdout: NodeJS.WriteStream = process.stdout,
): TerminalBackgroundIo {
  return {
    isTTY: stdin.isTTY === true && stdout.isTTY === true,
    write: (data) => { writeToTerminal(stdout, data); }, // the terminal itself: the stream that masks keys can hold the last letter back
    subscribe: (listener) => {
      const wasRaw = stdin.isRaw === true;
      if (stdin.isTTY === true && !wasRaw) stdin.setRawMode(true);
      const onData = (chunk: Buffer | string): void => {
        listener(typeof chunk === "string" ? chunk : chunk.toString("latin1"));
      };
      stdin.on("data", onData);
      stdin.resume(); // a reader before us may have paused it; unread, the wait below would keep nothing alive and the chat would end
      return () => {
        stdin.off("data", onData);
        stdin.pause();
      };
    },
    interrupt: () => endBy("SIGINT"),
    // Before what the tty still holds, so Ink reads it first.
    giveBack: (text) => { stdin.unshift(Buffer.from(text, "latin1")); },
  };
}

/** What an OSC 11 answer says: the colour, its luma and the half it is in. */
export interface MeasuredBackground {
  readonly background: TerminalBackground;
  readonly luma: number;
  readonly colour: string;
}

/** The background a complete OSC-11 reply in `buffer` says, or `undefined` while there is none. */
export function measuredBackground(buffer: string): MeasuredBackground | undefined {
  const reply = parseOsc11Response(buffer);
  return reply === undefined ? undefined : { background: reply.luma > LIGHT_LUMA_THRESHOLD ? "light" : "dark", ...reply };
}

/** The cascade without the question, for the first screen, which does not wait for an answer: the override, `COLORFGBG`, the last measurement. */
export function backgroundWithoutAsking(env: NodeJS.ProcessEnv, profiles: unknown): TerminalBackground | undefined {
  const known = backgroundFromEnvOverride(env) ?? backgroundFromColorFgBg(env.COLORFGBG);
  if (known !== undefined) return known;
  const key = terminalProfileKey(env);
  const remembered = profiles !== null && typeof profiles === "object" && Object.hasOwn(profiles, key) ? (profiles as Record<string, unknown>)[key] : undefined;
  return remembered === "light" || remembered === "dark" ? remembered : undefined;
}

// ── Live Focus-In OSC-11 Re-Probe & Subscriber Bus ───────────────────────────────────────────────

export type BackgroundChangeListener = (measured: MeasuredBackground) => void;

const backgroundChangeListeners = new Set<BackgroundChangeListener>();
let autoThemeApplier: ((background: TerminalBackground, colour?: string) => void) | undefined;
let registeredReprobeTrigger: (() => boolean) | undefined;
let lastMeasuredBackground: MeasuredBackground | undefined;

/**
 * Subscribe to live terminal background changes (e.g. OS Light ↔ Dark switch detected on focus-in).
 * Returns an unsubscribe function.
 */
export function onBackgroundChange(listener: BackgroundChangeListener): () => void {
  backgroundChangeListeners.add(listener);
  return () => {
    backgroundChangeListeners.delete(listener);
  };
}

/**
 * Register the auto-theme background updater (`setAutoThemeBackground` from `theme.ts`) without
 * adding heavy module imports to startup-critical `terminal-background.ts`.
 */
export function registerAutoThemeBackgroundApplier(
  applier: ((background: TerminalBackground, colour?: string) => void) | undefined,
): void {
  autoThemeApplier = applier;
}

/**
 * Internal bridge registered by `background-question.ts` so `reprobeTerminalBackgroundOnFocus()`
 * arms the active `BackgroundQuestion` reply filter automatically when no custom `trigger` is passed.
 */
export function registerFocusReprobeTrigger(trigger: (() => boolean) | undefined): void {
  registeredReprobeTrigger = trigger;
}

/**
 * Notify all {@link onBackgroundChange} subscribers and hot-update the auto theme applier when a
 * live OSC-11 measurement arrives (only fires listeners when the background or colour changed, or
 * on the first live measurement).
 */
export function notifyBackgroundChange(
  measured: MeasuredBackground,
  options?: { readonly force?: boolean; readonly applyAutoTheme?: (background: TerminalBackground, colour?: string) => void },
): boolean {
  const changed =
    options?.force === true ||
    lastMeasuredBackground === undefined ||
    lastMeasuredBackground.background !== measured.background ||
    lastMeasuredBackground.colour !== measured.colour;
  lastMeasuredBackground = measured;
  if (!changed) return false;
  try {
    (options?.applyAutoTheme ?? autoThemeApplier)?.(measured.background, measured.colour);
  } catch {
    // Fail-soft: never throw during a background refresh.
  }
  for (const listener of [...backgroundChangeListeners]) {
    try {
      listener(measured);
    } catch {
      // Isolate subscriber failures so all other listeners still update.
    }
  }
  return true;
}

export type FocusReprobeSkipReason =
  | "not-auto-theme"
  | "env-override"
  | "unsupported-terminal"
  | "debounced"
  | "write-failed";

export interface FocusReprobeResult {
  readonly triggered: boolean;
  readonly reason: "probed" | FocusReprobeSkipReason;
}

export interface FocusReprobeOptions {
  /** Active theme name; re-probing runs only when `"auto"` (or omitted/`undefined`). */
  readonly theme?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly isTTY?: boolean | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  /** Minimum ms between probes; floored to {@link FOCUS_REPROBE_DEBOUNCE_MS} (2000ms) unless explicitly overridden. */
  readonly debounceMs?: number | undefined;
  readonly now?: (() => number) | undefined;
  /** Custom non-blocking trigger (e.g. `question.reprobe`). Takes precedence over raw `write`. */
  readonly trigger?: (() => boolean) | undefined;
  /** Custom non-blocking writer for `OSC11_QUERY + DA1_QUERY` (defaults to `writeToTerminal(stdout, ...)`). */
  readonly write?: ((data: string) => void) | undefined;
  readonly stdout?: NodeJS.WriteStream | undefined;
}

export interface FocusReprober {
  /** Invoke on terminal focus-in (`\x1b[I`). Debounced, non-blocking, safe when Ink owns stdin. */
  readonly onFocusIn: (override?: FocusReprobeOptions) => FocusReprobeResult;
  /** Last timestamp (ms) a re-probe was emitted, or `undefined` if none yet. */
  readonly lastProbedAt: () => number | undefined;
  readonly reset: () => void;
}

/**
 * Create an isolated, debounced (>= 2000ms), non-blocking focus-in OSC-11 re-prober.
 * Emits `OSC11_QUERY + DA1_QUERY` only when `theme === "auto"` (or unset), no explicit
 * `OMEGA_TUI_BACKGROUND` override is set, and the terminal supports escape queries.
 */
export function createFocusReprober(defaults: FocusReprobeOptions = {}): FocusReprober {
  let lastAt: number | undefined;

  const onFocusIn = (override: FocusReprobeOptions = {}): FocusReprobeResult => {
    const theme = override.theme !== undefined ? override.theme : defaults.theme;
    const env = override.env ?? defaults.env ?? process.env;
    const stdout = override.stdout ?? defaults.stdout ?? process.stdout;
    const isTTY = override.isTTY ?? defaults.isTTY ?? stdout.isTTY === true;
    const platform = override.platform ?? defaults.platform ?? process.platform;
    const now = override.now ?? defaults.now ?? Date.now;
    const debounceMs = Math.max(
      FOCUS_REPROBE_DEBOUNCE_MS,
      override.debounceMs ?? defaults.debounceMs ?? FOCUS_REPROBE_DEBOUNCE_MS,
    );

    if (theme !== undefined && theme !== "auto") {
      return { triggered: false, reason: "not-auto-theme" };
    }
    if (backgroundFromEnvOverride(env) !== undefined) {
      return { triggered: false, reason: "env-override" };
    }
    if (
      platform === "win32" ||
      /^(?:linux|eterm.*)$/iu.test((env["TERM"] ?? "").trim()) ||
      !shouldQueryTerminalBackground({ theme: "auto", env, isTTY })
    ) {
      return { triggered: false, reason: "unsupported-terminal" };
    }

    const currentNow = now();
    if (lastAt !== undefined && currentNow - lastAt < debounceMs) {
      return { triggered: false, reason: "debounced" };
    }

    const trigger = override.trigger ?? defaults.trigger;
    const write = override.write ?? defaults.write;
    try {
      let sent = false;
      if (trigger !== undefined) {
        sent = trigger();
      } else if (write !== undefined) {
        answersDue();
        write(OSC11_QUERY + DA1_QUERY);
        sent = true;
      } else if (registeredReprobeTrigger !== undefined) {
        sent = registeredReprobeTrigger();
      } else {
        answersDue();
        writeToTerminal(stdout, OSC11_QUERY + DA1_QUERY, platform);
        sent = true;
      }
      if (!sent) return { triggered: false, reason: "write-failed" };
      lastAt = currentNow;
      return { triggered: true, reason: "probed" };
    } catch {
      forgetAnswers();
      return { triggered: false, reason: "write-failed" };
    }
  };

  return {
    onFocusIn,
    lastProbedAt: () => lastAt,
    reset: () => {
      lastAt = undefined;
    },
  };
}

const defaultFocusReprober = createFocusReprober();

/**
 * Debounced (>= 2000ms), non-blocking OSC-11 re-probe helper for terminal focus-in (`\x1b[I`).
 * Safe to call directly from input handlers when `theme === "auto"`: never grabs stdin, never
 * blocks input, and relies on the active reply filter to consume OSC-11 + DA1 responses cleanly.
 */
export function reprobeTerminalBackgroundOnFocus(
  options: FocusReprobeOptions = {},
): FocusReprobeResult {
  return defaultFocusReprober.onFocusIn(options);
}

/** Reset module-level focus-reprobe debounce and cached measurement (intended for unit tests). */
export function resetFocusReprobeState(): void {
  defaultFocusReprober.reset();
  lastMeasuredBackground = undefined;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { WriteStream } from "node:tty";
import { answersCame, answersDue, endBy, forgetAnswers } from "./late-answers.js";
import { writeTtyControlSequence } from "./terminal-input.js";
import { enterThrownAway } from "./held-key.js";

/**
 * The console of Windows reads bytes that go to its descriptor in its own code page, and signs such as `─` come out as others.
 * What the stream itself writes, without a `write` that somebody has put over it, comes as it is.
 */
export function writeToTerminal(
  stdout: NodeJS.WriteStream,
  data: string,
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform === "win32" && stdout instanceof WriteStream) WriteStream.prototype.write.call(stdout, data);
  else writeTtyControlSequence(stdout, data);
}
