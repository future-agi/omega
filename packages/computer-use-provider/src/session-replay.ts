/**
 * A self-contained HTML replay of a computer-use session record: one timeline row per event, with
 * the screenshots embedded. The output has no script and no external resource. Every text field comes
 * from the desktop or the model, so all of it is HTML-escaped, and none of it forms a URL. A record
 * that is malformed (a null entry, an action of an unknown shape, a null screenshot) renders as an
 * "unreadable event" row and never loses the rest of the replay.
 */
import { createHash } from "node:crypto";

import type { ComputerAction } from "./actions.js";
import { chordKeys, countKeys } from "./typed-text.js";
import { describeComputerAction, type ComputerUseEvent, type ComputerUseScreenshotRef } from "./session-record.js";

/** Options for {@link renderComputerUseReplayHtml}. */
export interface ComputerUseReplayOptions {
  readonly title?: string;
  /**
   * Returns the PNG for a ref, or undefined. Load by id from your store (`(ref) => store.load(ref.id)`),
   * never by `ref.path`: the record is untrusted input and a path in it could point anywhere. Loaders
   * should be size-aware: the renderer checks the size only after the loader has returned the bytes.
   * Without a loader, the replay shows the ref.
   */
  readonly loadScreenshot?: (ref: ComputerUseScreenshotRef) => Promise<Uint8Array | undefined>;
  /** Largest single image to embed, in bytes. Larger ones are shown as a ref. A value that is not finite or is negative means the default. @default 5 MiB */
  readonly maxScreenshotBytes?: number;
  /** Total raw PNG bytes to embed in the document. Once used up, later images are shown as a ref. A value that is not finite or is negative means the default. @default 50 MiB */
  readonly maxTotalScreenshotBytes?: number;
  /**
   * Show the text of `type` actions (cut at 40 characters, not masked), every `key` action, and the
   * `detail` of `type` and hidden `key` rows. The replay can only show what the record kept: a row the
   * record redacted when it was written (`redactTypedText`, or a `sensitive` type, key or hold_key action) shows its marker,
   * such as `type (12 characters)`, whatever this option says. @default true. With `false`: `type (N characters)`; a `key` action is
   * shown only when every token is a chord (modifiers plus a named non-printable key such as Return, Tab,
   * F5 or Up, or ctrl/alt/super/meta plus any key: `ctrl+s`), else `key (hidden)` or `key (N keys)`; and
   * `detail hidden` on those rows. Window titles, the detail of an event with no action, and the
   * screenshots are not redacted (see the known limit below). For a run that types credentials, set
   * `OMEGA_COMPUTER_USE_REDACT_TYPED_TEXT=1` (or `redactTypedText`), or `sensitiveTyping: true` on a native loop.
   */
  readonly showTypedText?: boolean;
}

// Known limit: showTypedText=false hides what an action typed, not everything a record can echo of it. The
// window title (activeWindow), the detail of an event that has no action (a separate result or failure
// record), and the screenshots themselves are shown as they are, and they can contain typed text (a search
// box, a file name). Redact them in the record before replaying a session that handled secrets.

const DEFAULT_MAX_SCREENSHOT_BYTES = 5 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_SCREENSHOT_BYTES = 50 * 1024 * 1024;
const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
const CSP = "default-src 'none'; img-src data:; style-src 'unsafe-inline'";
const STYLE = `body{font:14px system-ui,sans-serif;margin:16px}table{border-collapse:collapse;width:100%}td,th{border:1px solid #ccc;padding:4px 8px;vertical-align:top;text-align:left}tr.takeover td{background:#fff4d6}tr.refused td{background:#fde3e3}tr.failed td{background:#fbd0d0;font-weight:600}tr.unreadable td{color:#a00;font-style:italic}img{max-width:100%;border:1px solid #888}.ref{font-family:monospace;color:#555}.warn{color:#a00}`;
const UNREADABLE = "unreadable event";
/** Most events rendered; the rest are dropped with a note, so a huge or hostile array-like cannot exhaust memory. */
const MAX_EVENTS = 100_000;
/** Most characters of row text written (embedded images are bounded by their own budget and not counted); later rows are dropped with a note, so many large fields cannot push the document past the string limit. */
const MAX_ROW_CHARS = 16 * 1024 * 1024;

/**
 * The one way a field becomes text: strings, numbers, booleans and bigints are written, anything else
 * (an object whose toString throws, a Symbol, a null-prototype object) is "". Nothing here calls into
 * a value's own code, so a hostile field cannot throw out of the renderer.
 */
function text(value: unknown): string {
  switch (typeof value) {
    case "string":
      return value;
    case "number":
    case "boolean":
    case "bigint":
      return String(value);
    default:
      return "";
  }
}

/** Longest text field written, in characters; a longer one is cut (with a marker) before it is escaped, so no record can grow the output past the string limit. */
const MAX_FIELD = 4096;

function clip(value: string): string {
  if (value.length <= MAX_FIELD) return value;
  // A cut between the halves of a surrogate pair would leave a lone high surrogate: cut before it.
  const last = value.charCodeAt(MAX_FIELD - 1);
  const end = last >= 0xd800 && last <= 0xdbff ? MAX_FIELD - 1 : MAX_FIELD;
  return `${value.slice(0, end)}… [cut]`;
}

function esc(value: unknown): string {
  return clip(text(value)).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);
}

function limit(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;
const isNum = (value: unknown): value is number => typeof value === "number";
const isPoint = (value: unknown): boolean => isObject(value) && isNum(value.x) && isNum(value.y);

/** True when the value has the shape its `type` promises, so that describing it cannot throw or print "undefined". */
function isReadableAction(action: unknown): action is ComputerAction {
  if (!isObject(action)) return false;
  switch (action.type) {
    case "screenshot":
      return true;
    case "click":
      return isNum(action.x) && isNum(action.y) && typeof action.button === "string";
    case "move":
      return isNum(action.x) && isNum(action.y);
    case "drag":
      return isPoint(action.from) && isPoint(action.to);
    case "type":
      return typeof action.text === "string";
    case "key":
      return typeof action.keys === "string";
    case "scroll":
      return isNum(action.x) && isNum(action.y) && typeof action.direction === "string" && isNum(action.amount);
    case "hold_key":
      return typeof action.key === "string" && Object.hasOwn(action, "duration") && isNum(action.duration);
    case "wait":
      return isNum(action.ms);
    case "open_app":
      return typeof action.app === "string";
    case "open_url":
      return Object.hasOwn(action, "url") && typeof action.url === "string";
    default:
      return false;
  }
}

function describe(action: ComputerAction, showTypedText: boolean): string {
  // A type, key or hold_key action marked sensitive stays hidden, even from a record that kept its text.
  if (showTypedText && !isSensitiveTyping(action)) return describeComputerAction(action);
  if (action.type === "type") return `type (${action.text.length} characters)`;
  if (action.type === "key" && chordKeys(action.keys) === undefined) {
    const count = countKeys(action.keys);
    return count > 1 ? `key (${count} keys)` : "key (hidden)";
  }
  if (action.type === "hold_key" && chordKeys(action.key) === undefined) return "hold_key (hidden)";
  return describeComputerAction(action);
}

function isReadableRef(ref: unknown): ref is ComputerUseScreenshotRef {
  return isObject(ref) && typeof ref.id === "string";
}

function refText(ref: ComputerUseScreenshotRef): string {
  const size = ref.width !== undefined ? ` ${text(ref.width)}x${text(ref.height) || 0}` : "";
  return `<span class="ref">${esc(ref.id)} · ${esc(ref.bytes)} bytes${esc(size)} · sha256 ${esc(ref.sha256)}</span>`;
}

function isPng(bytes: Uint8Array): boolean {
  return bytes.length >= PNG_SIGNATURE.length && PNG_SIGNATURE.every((b, i) => bytes[i] === b);
}

interface Budget {
  readonly maxEach: number;
  remaining: number;
}

async function screenshotCell(ref: ComputerUseScreenshotRef, loader: ComputerUseReplayOptions["loadScreenshot"], budget: Budget): Promise<string> {
  const claimed = typeof ref.bytes === "number" ? ref.bytes : 0;
  if (loader === undefined || budget.remaining < PNG_SIGNATURE.length || claimed > budget.maxEach || claimed > budget.remaining) return refText(ref);
  let bytes: Uint8Array | undefined;
  try {
    bytes = await loader(ref);
  } catch {
    return `${refText(ref)} <span class="warn">image could not be loaded</span>`;
  }
  if (!(bytes instanceof Uint8Array)) return refText(ref);
  // The caps and the digest are checked on the bytes themselves, not on what the record claims.
  if (bytes.length > budget.maxEach || bytes.length > budget.remaining) return refText(ref);
  if (createHash("sha256").update(bytes).digest("hex") !== text(ref.sha256).toLowerCase()) return `${refText(ref)} <span class="warn">image does not match the record</span>`;
  if (!isPng(bytes)) return `${refText(ref)} <span class="warn">image is not a PNG</span>`;
  budget.remaining -= bytes.length;
  return `<img alt="screenshot ${esc(ref.id)}" src="data:image/png;base64,${Buffer.from(bytes).toString("base64")}">`;
}

/**
 * Copies the action's own fields once, so describe(), hidesDetail() and the readable check all see the same
 * values (a getter that alternates "ctrl+s" and a secret cannot show one and hide the other). The point
 * objects of a drag are copied too. A value that is not an object is passed through unchanged.
 */
function snapshotAction(action: unknown): unknown {
  if (!isObject(action)) return action;
  const { type, keys, text, sensitive, key, x, y, button, clicks, from, to, direction, amount, ms, app } = action;
  const duration = Object.hasOwn(action, "duration") ? action.duration : undefined;
  const url = Object.hasOwn(action, "url") ? action.url : undefined;
  const copyPoint = (p: unknown): unknown => (isObject(p) ? { x: p.x, y: p.y } : p);
  return { type, keys, text, sensitive, key, duration, x, y, button, clicks, from: copyPoint(from), to: copyPoint(to), direction, amount, ms, app, url };
}

/** Reads each field once, so a getter that throws or a revoked proxy makes one unreadable row and nothing else. */
function snapshot(event: unknown): Record<string, unknown> | undefined {
  if (!isObject(event)) return undefined;
  try {
    const { seq, at, kind, tool, action, detail, screenshot, activeWindow, redacted } = event;
    const risk = Object.hasOwn(event, "risk") ? event.risk : undefined;
    return { seq, at, kind, tool, action: snapshotAction(action), risk, detail, screenshot, activeWindow, redacted };
  } catch {
    return undefined;
  }
}

const finiteSeq = (event: Record<string, unknown> | undefined): boolean => event !== undefined && isNum(event.seq) && Number.isFinite(event.seq);

/** True for a type, key or hold_key action whose own `sensitive` flag is true. */
const isSensitiveTyping = (action: unknown): boolean =>
  isObject(action) && (action.type === "type" || action.type === "key" || action.type === "hold_key") && action.sensitive === true;

/** The stored markers `redactTypedAction` writes; a record's `redacted` field is shown only when it is one of these. */
const REDACTION_MARKER = /^(?:type \(\d+ characters\)|key \(hidden\)|key \(\d+ keys\)|hold_key \(hidden\))$/;

/** True when default mode hides what the action typed, so the detail (which can echo it) is hidden too. */
function hidesDetail(action: unknown): boolean {
  if (!isObject(action)) return false;
  if (action.type === "type") return true;
  if (action.type === "hold_key") return typeof action.key !== "string" || chordKeys(action.key) === undefined;
  return action.type === "key" && typeof action.keys === "string" && chordKeys(action.keys) === undefined;
}

/** Renders the events as one HTML document, a timeline in seq order (an event whose seq is not a finite number goes last). */
export async function renderComputerUseReplayHtml(events: readonly ComputerUseEvent[], options: ComputerUseReplayOptions = {}): Promise<string> {
  const title = esc(options.title ?? "Computer-use session replay");
  const budget: Budget = {
    maxEach: limit(options.maxScreenshotBytes, DEFAULT_MAX_SCREENSHOT_BYTES),
    remaining: limit(options.maxTotalScreenshotBytes, DEFAULT_MAX_TOTAL_SCREENSHOT_BYTES)
  };
  const showTypedText = options.showTypedText !== false;
  const entries: unknown[] = [];
  const notes: string[] = [];
  const addNote = (message: string) => { if (!notes.includes(message)) notes.push(message); };
  try {
    if (Array.isArray(events)) {
      const length = events.length;
      if (length > MAX_EVENTS) addNote(`only the first ${MAX_EVENTS} events are shown`);
      for (let i = 0; i < Math.min(length, MAX_EVENTS); i += 1) {
        try {
          entries.push(events[i]);
        } catch {
          entries.push(undefined);
          addNote("some events could not be read; the replay is partial");
        }
      }
    }
  } catch {
    addNote("the events could not be read; the replay is empty or partial");
  }
  const ordered = entries.map(snapshot).sort((a, b) => {
    const fa = finiteSeq(a);
    const fb = finiteSeq(b);
    if (fa && fb) return (a as { seq: number }).seq - (b as { seq: number }).seq;
    return fa === fb ? 0 : fa ? -1 : 1;
  });
  const rows: string[] = [];
  let rowChars = 0;
  let takeover = false;
  for (const event of ordered) {
    if (rowChars > MAX_ROW_CHARS) {
      addNote("the output limit was reached; the later events are not shown");
      break;
    }
    if (event === undefined) {
      rows.push(`<tr class="unreadable"><td colspan="6">${UNREADABLE}</td></tr>`);
      continue;
    }
    if (event.kind === "takeover.started") takeover = true;
    const classes = [
      takeover ? "takeover" : "",
      event.kind === "action.refused" ? "refused" : "",
      event.kind === "action.failed" ? "failed" : ""
    ].filter(Boolean);
    if (event.kind === "takeover.ended") takeover = false;
    const what: string[] = [];
    let imageChars = 0;
    let readable = true;
    try {
      if (event.tool !== undefined) what.push(esc(event.tool));
      if (event.action !== undefined) {
        if (!isReadableAction(event.action)) throw new Error("action");
        what.push(esc(typeof event.redacted === "string" && REDACTION_MARKER.test(event.redacted) ? event.redacted : describe(event.action, showTypedText)));
      }
      if (event.detail !== undefined) what.push((!showTypedText || isSensitiveTyping(event.action)) && hidesDetail(event.action) ? "detail hidden" : esc(event.detail));
      if (event.screenshot !== undefined) {
        if (!isReadableRef(event.screenshot)) throw new Error("screenshot");
        const cellHtml = await screenshotCell(event.screenshot, options.loadScreenshot, budget);
        if (cellHtml.startsWith("<img")) imageChars = cellHtml.length;
        what.push(cellHtml);
      }
    } catch {
      readable = false;
    }
    const cell = readable ? what.join("<br>") : UNREADABLE;
    if (!readable) classes.push("unreadable");
    const row = `<tr class="${classes.join(" ")}" data-seq="${esc(event.seq)}"><td>${esc(event.seq)}</td><td>${esc(event.at)}</td><td>${esc(event.kind)}</td><td>${cell}</td><td>${esc(Object.hasOwn(event, "risk") ? event.risk : undefined)}</td><td>${esc(event.activeWindow)}</td></tr>`;
    rows.push(row);
    rowChars += row.length - imageChars;
  }
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${CSP}"><title>${title}</title><style>${STYLE}</style></head>
<body><h1>${title}</h1>
${notes.length === 0 ? "" : `<p class="warn">${esc(notes.join("; "))}</p>\n`}<table><thead><tr><th>#</th><th>Time</th><th>Kind</th><th>Detail</th><th>Risk</th><th>Window</th></tr></thead>
<tbody>
${rows.join("\n")}
</tbody></table></body></html>
`;
}
