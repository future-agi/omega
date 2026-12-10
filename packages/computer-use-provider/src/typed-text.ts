/**
 * Which key actions could be typed text, shared by the session record (write-time redaction) and the
 * replay (render-time hiding), so both draw the same line between a chord and typed text.
 */

/** Longest key string split into tokens; a longer one is treated as typed text without being split. */
const MAX_KEYS_LENGTH = 4096;

const MODIFIERS = new Set(["ctrl", "control", "alt", "shift", "super", "meta", "cmd", "command", "win", "windows", "option", "altgr"]);
const NAMED_KEYS = new Set([
  "return", "enter", "tab", "escape", "esc", "backspace", "delete", "del", "insert", "home", "end",
  "page_up", "page_down", "pageup", "pagedown", "prior", "next", "up", "down", "left", "right", "menu", "print", "pause",
  "kp_enter", "arrowup", "arrowdown", "arrowleft", "arrowright"
]);
/** Keys that type a character alone (so a bare one is hidden, space included: it reveals the word breaks of typed text) and are a chord only under a modifier that acts instead of typing. */
const MODIFIED_KEYS = new Set(["space", "minus", "plus", "equal"]);
const ALT_MODIFIERS = new Set(["alt", "altgr", "option"]);

/** One key token: modifiers plus a key, where the whole token cannot print a character by itself. */
function isChord(token: string): boolean {
  const parts = token.toLowerCase().split("+");
  const key = parts.pop() as string;
  if (parts.some((m) => !MODIFIERS.has(m))) return false;
  if (NAMED_KEYS.has(key) || /^f(?:[1-9]|1\d|2[0-4])$/.test(key)) return true;
  if (key.length !== 1 && !MODIFIED_KEYS.has(key)) return false;
  // Alt, AltGr, Option and ctrl+alt (AltGr on Windows) type characters (altgr+q is "@", option+p is "π"), like shift.
  // A printable key is a chord only with a modifier that acts instead of typing (ctrl+s, super+l).
  if (parts.some((m) => ALT_MODIFIERS.has(m))) return false;
  return parts.some((m) => m !== "shift");
}

/** The keys of a key action when every token is a chord; undefined when any token could be typed text. Shared by describe() and hidesDetail(). */
export function chordKeys(keys: string): string | undefined {
  // A string past the field cap is hidden without being split: a huge one cannot allocate a token list.
  if (keys.length > MAX_KEYS_LENGTH) return undefined;
  const tokens = keys.split(/\s+/).filter(Boolean);
  return tokens.length > 0 && tokens.every(isChord) ? keys : undefined;
}

/** The number of whitespace-separated tokens, counted by a scan that allocates no token list, so a huge string is safe. */
export function countKeys(keys: string): number {
  let count = 0;
  let inToken = false;
  for (let i = 0; i < keys.length; i += 1) {
    const code = keys.charCodeAt(i);
    const space = code < 128 ? code === 32 || (code >= 9 && code <= 13) : /\s/.test(keys[i] as string);
    if (!space && !inToken) count += 1;
    inToken = !space;
  }
  return count;
}


/** The environment variable that turns write-time redaction on for every session record in the process. */
export const OMEGA_COMPUTER_USE_REDACT_TYPED_TEXT_ENV = "OMEGA_COMPUTER_USE_REDACT_TYPED_TEXT";

/** True when the environment variable is `1` or `true` (any case). */
export function redactTypedTextFromEnvironment(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  const value = env[OMEGA_COMPUTER_USE_REDACT_TYPED_TEXT_ENV]?.trim().toLowerCase();
  return value === "1" || value === "true";
}

/** What a stored action looks like once its text is gone, with the marker that stands for it. */
export interface RedactedAction {
  readonly action: { readonly type: "type"; readonly text: "" } | { readonly type: "key"; readonly keys: "" } | { readonly type: "hold_key"; readonly key: ""; readonly duration: number };
  readonly marker: string;
}

/**
 * The redaction of one action, or undefined when it keeps its text: a `type` action when `redactAll` is
 * set or its own `sensitive` flag is true; a `key` action that could be typed text (not a chord) when
 * `redactAll` is set. Every field is read once, so a getter cannot show one value and store another.
 */
export function redactTypedAction(action: unknown, redactAll: boolean): RedactedAction | undefined {
  if (typeof action !== "object" || action === null) return undefined;
  const { type, text, keys, sensitive, key } = action as { type?: unknown; text?: unknown; keys?: unknown; sensitive?: unknown; key?: unknown };
  const duration = Object.hasOwn(action, "duration") ? (action as { duration?: unknown }).duration : undefined;
  // One character per held key can spell a password, so a held key that is not a chord is hidden too.
  if (type === "hold_key" && typeof key === "string" && typeof duration === "number" && (redactAll || sensitive === true) && chordKeys(key) === undefined) {
    return { action: { type: "hold_key", key: "", duration }, marker: "hold_key (hidden)" };
  }
  if (type === "type" && typeof text === "string" && (redactAll || sensitive === true)) {
    return { action: { type: "type", text: "" }, marker: `type (${text.length} characters)` };
  }
  if (type === "key" && typeof keys === "string" && (redactAll || sensitive === true) && chordKeys(keys) === undefined) {
    const count = countKeys(keys);
    return { action: { type: "key", keys: "" }, marker: count > 1 ? `key (${count} keys)` : "key (hidden)" };
  }
  return undefined;
}
