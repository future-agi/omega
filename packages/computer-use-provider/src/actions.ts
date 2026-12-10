/**
 * The desktop actions a computer-use agent can take, and the parser that checks one before it runs.
 *
 * Every tool, and every vendor's native computer tool, turns its input into a {@link ComputerAction}
 * through {@link parseComputerAction}. The parser fills defaults and refuses what cannot be carried
 * out exactly: coordinates outside the screen, unknown buttons, key names that are not X keysyms,
 * text or waits past their caps. A refusal is a {@link ComputerActionError} whose message says what
 * to send instead, so a model can repair its call.
 */

/** A mouse button. */
export type ComputerMouseButton = "left" | "right" | "middle";
/** A scroll direction. */
export type ComputerScrollDirection = "up" | "down" | "left" | "right";
/** A point on the screen, in pixels from the top-left corner. */
export interface ComputerPoint {
  readonly x: number;
  readonly y: number;
}
/** The size of the desktop's screen in pixels. */
export interface ComputerScreen {
  readonly width: number;
  readonly height: number;
}

type OptionalPoint = ComputerPoint | { readonly x?: never; readonly y?: never };
type MouseModifiers = { readonly modifiers?: readonly string[] };

/** One desktop action, after {@link parseComputerAction} filled its defaults. */
export type ComputerAction =
  | { readonly type: "screenshot" }
  | { readonly type: "cursor_position" }
  | ({ readonly type: "left_mouse_down" } & OptionalPoint)
  | ({ readonly type: "left_mouse_up" } & OptionalPoint)
  | ({ readonly type: "click"; readonly x: number; readonly y: number; readonly button: ComputerMouseButton; readonly clicks: 1 | 2 | 3 } & MouseModifiers)
  | { readonly type: "move"; readonly x: number; readonly y: number }
  | { readonly type: "drag"; readonly from: ComputerPoint; readonly to: ComputerPoint; readonly button: ComputerMouseButton }
  /**
   * `sensitive: true` marks text for a password or credential field: the session record stores it
   * as `type (N characters)` whatever its redaction setting. A `key` or `hold_key` action that is not
   * a chord carries the flag the same way, since one character per key can spell a password.
   */
  | { readonly type: "type"; readonly text: string; readonly sensitive?: true }
  | { readonly type: "key"; readonly keys: string; readonly sensitive?: true }
  | { readonly type: "hold_key"; readonly key: string; readonly duration: number; readonly sensitive?: true }
  | ({ readonly type: "scroll"; readonly x: number; readonly y: number; readonly direction: ComputerScrollDirection; readonly amount: number } & MouseModifiers)
  | { readonly type: "wait"; readonly ms: number }
  | { readonly type: "open_app"; readonly app: string }
  | { readonly type: "open_url"; readonly url: string }
  | ComputerZoomAction;

/** The `type` of a {@link ComputerAction}. */
export type ComputerActionType = ComputerAction["type"];

/** Every action type, in the order the tools list them. */
export const COMPUTER_ACTION_TYPES: readonly ComputerActionType[] = Object.freeze([
  "screenshot", "click", "move", "drag", "type", "key", "scroll", "wait", "open_app",
  "cursor_position", "left_mouse_down", "left_mouse_up", "hold_key", "zoom", "open_url"
]);

/** The longest one `hold_key` action holds its key, in seconds. */
export const MAX_HOLD_KEY_SECONDS = 10;

/** The longest text one `type` action sends. */
export const COMPUTER_MAX_TYPE_CHARS = 2000;
/** The longest one `wait` action waits, in milliseconds. */
export const COMPUTER_MAX_WAIT_MS = 10_000;
/** The most key chords one `key` action presses. */
export const COMPUTER_MAX_KEY_CHORDS = 8;
/** The most scroll steps one `scroll` action takes. */
export const COMPUTER_MAX_SCROLL_AMOUNT = 20;

/** A refused action: the message names the field, the allowed range and the value received. */
export class ComputerActionError extends Error {
  override readonly name = "ComputerActionError";
}

const BUTTONS: readonly ComputerMouseButton[] = ["left", "right", "middle"];
const DIRECTIONS: readonly ComputerScrollDirection[] = ["up", "down", "left", "right"];

/**
 * Checks an action against the screen and fills its defaults: `button: "left"`, `clicks: 1`,
 * `amount: 3` scroll steps, `ms: 1000`.
 *
 * @throws ComputerActionError when the action cannot be carried out exactly as asked.
 */
export function parseComputerAction(input: unknown, screen: ComputerScreen): ComputerAction {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new ComputerActionError("an action must be an object with a 'type'");
  }
  const raw = input as Record<string, unknown>;
  const type = raw.type;
  switch (type) {
    case "screenshot":
    case "cursor_position":
      return { type };
    case "zoom":
      return { type, region: zoomRegion(Object.hasOwn(raw, "region") ? raw.region : undefined, screen) };
    case "left_mouse_down":
      return { type, ...optionalPoint(raw, screen) };
    case "left_mouse_up":
      return { type, ...optionalPoint(raw, screen) };
    case "click":
      return {
        type,
        ...point(raw, screen, ""),
        button: oneOf(raw.button, BUTTONS, "button", "left"),
        clicks: clickCount(raw.clicks),
        ...mouseModifiers(Object.hasOwn(raw, "modifiers") ? raw.modifiers : undefined)
      };
    case "move":
      return { type, ...point(raw, screen, "") };
    case "drag":
      return {
        type,
        from: point(objectField(raw, "from"), screen, "from."),
        to: point(objectField(raw, "to"), screen, "to."),
        button: oneOf(raw.button, BUTTONS, "button", "left")
      };
    case "type": {
      const text = raw.text;
      if (typeof text !== "string" || text.length === 0) throw new ComputerActionError("text must be a non-empty string");
      if (text.length > COMPUTER_MAX_TYPE_CHARS) {
        throw new ComputerActionError(`text must be at most ${COMPUTER_MAX_TYPE_CHARS} characters; got ${text.length}. Split it into several type actions.`);
      }
      return { type, text, ...(Object.hasOwn(raw, "sensitive") && raw.sensitive === true ? { sensitive: true as const } : {}) };
    }
    case "key": {
      const keys = raw.keys;
      if (typeof keys !== "string") throw new ComputerActionError("keys must be a string such as 'ctrl+s' or 'Return'");
      normalizeKeyCombos(keys);
      return { type, keys: keys.trim(), ...(Object.hasOwn(raw, "sensitive") && raw.sensitive === true ? { sensitive: true as const } : {}) };
    }
    case "hold_key": {
      const duration = Object.hasOwn(raw, "duration") ? raw.duration : undefined;
      if (typeof duration !== "number" || !Number.isFinite(duration) || duration < 0 || duration > MAX_HOLD_KEY_SECONDS) {
        throw new ComputerActionError(`duration must be a finite number from 0 to ${MAX_HOLD_KEY_SECONDS} seconds`);
      }
      return { type, key: heldKey(Object.hasOwn(raw, "key") ? raw.key : undefined), duration, ...(Object.hasOwn(raw, "sensitive") && raw.sensitive === true ? { sensitive: true as const } : {}) };
    }
    case "scroll":
      return {
        type,
        ...point(raw, screen, ""),
        direction: oneOf(raw.direction, DIRECTIONS, "direction", undefined),
        amount: integerIn(raw.amount, 1, COMPUTER_MAX_SCROLL_AMOUNT, "amount", 3),
        ...mouseModifiers(Object.hasOwn(raw, "modifiers") ? raw.modifiers : undefined)
      };
    case "wait":
      return { type, ms: integerIn(raw.ms, 0, COMPUTER_MAX_WAIT_MS, "ms", 1000) };
    case "open_app": {
      const app = raw.app;
      if (typeof app !== "string" || !/^[a-z][a-z0-9_-]{0,31}$/.test(app)) {
        throw new ComputerActionError("app must be the id of an allowed app, such as 'editor'");
      }
      return { type, app };
    }
    case "open_url":
      return { type, url: checkOpenUrl(Object.hasOwn(raw, "url") ? raw.url : undefined) };
    default:
      throw new ComputerActionError(`unknown action type '${String(type)}'; use one of ${COMPUTER_ACTION_TYPES.join(", ")}`);
  }
}

/** The longest URL `open_url` opens, in characters. */
export const COMPUTER_MAX_URL_CHARS = 2048;

const URL_REFUSED = "url must be an http or https address without credentials";

/**
 * The URL `open_url` opens, in its normalized form: one `http:` or `https:` address, with no credentials,
 * whitespace, control characters or backslashes. Anything else (`file:`, `javascript:`, `data:`, a bare host,
 * a leading option) is refused with one fixed message that does not repeat the value.
 */
function checkOpenUrl(value: unknown): string {
  if (typeof value !== "string" || !/^https?:\/\/[^\s\u0000-\u001f\u007f-\u009f\\]+$/i.test(value)) {
    throw new ComputerActionError(URL_REFUSED);
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new ComputerActionError(URL_REFUSED);
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.username !== "" || parsed.password !== "" || parsed.hostname === "") {
    throw new ComputerActionError(URL_REFUSED);
  }
  // The limit applies to the normalized address, which percent-encodes what the input held as plain characters.
  if (parsed.href.length > COMPUTER_MAX_URL_CHARS) throw new ComputerActionError(URL_REFUSED);
  return parsed.href;
}

const MODIFIER_ALIASES = {
  ctrl: "ctrl", control: "ctrl", ctl: "ctrl",
  alt: "alt", option: "alt", opt: "alt",
  shift: "shift",
  super: "super", meta: "super", cmd: "super", command: "super", win: "super", windows: "super"
};
const KEY_ALIASES = new Map(Object.entries({
  ...MODIFIER_ALIASES,
  enter: "Return", return: "Return",
  esc: "Escape", escape: "Escape",
  tab: "Tab", space: "space",
  backspace: "BackSpace", delete: "Delete", del: "Delete", insert: "Insert",
  home: "Home", end: "End",
  pageup: "Prior", pgup: "Prior", prior: "Prior",
  pagedown: "Next", pgdn: "Next", next: "Next",
  up: "Up", down: "Down", left: "Left", right: "Right",
  arrowup: "Up", arrowdown: "Down", arrowleft: "Left", arrowright: "Right"
}));

function keysymEntries(names: readonly string[]): [string, string][] {
  return names.map((name) => [name.toLowerCase(), name]);
}

const MODIFIER_NAMES = new Map([
  ...Object.entries(MODIFIER_ALIASES),
  ...keysymEntries(["Control_L", "Control_R", "Shift_L", "Shift_R", "Alt_L", "Alt_R", "Super_L", "Super_R", "Meta_L", "Meta_R", "Hyper_L", "Hyper_R"])
]);
const HELD_NAMES = new Map([
  ...MODIFIER_NAMES, ...KEY_ALIASES,
  ...keysymEntries(["Caps_Lock", "Num_Lock", "Scroll_Lock", "Print", "Pause", "Menu", "ISO_Left_Tab"])
]);

function heldKey(value: unknown): string {
  const name = typeof value === "string" && value.length <= 32 ? canonicalKey(value, HELD_NAMES) : undefined;
  if (name === undefined) throw new ComputerActionError("key must be a single known key such as a, F5, Return or Control_R");
  return name;
}

/**
 * The spelling xdotool is sent for one key name. X looks keysyms up case-sensitively, so a name
 * accepted in any case is sent in its canonical spelling: aliases keep their mapping, F-keys are
 * uppercased, a single letter or digit is sent as typed (its case is the key), and a name from
 * `names` (keyed in lower case) becomes the keysym's own spelling. Returns `undefined` for a name
 * that is not known.
 */
function canonicalKey(part: string, names: ReadonlyMap<string, string>): string | undefined {
  if (/^[A-Za-z0-9]$/.test(part)) return part;
  if (/^F(?:[1-9]|[12][0-9]|3[0-5])$/i.test(part)) return part.toUpperCase();
  return names.get(part.toLowerCase());
}

const MAX_MOUSE_MODIFIERS = 4;
// xdotool's unsided aliases press the left keys. Keep the requested spelling in the action,
// but don't press/release the same physical key twice via e.g. ctrl + Control_L.
const LEFT_KEYSYM = new Map(Object.entries({ ctrl: "Control_L", alt: "Alt_L", shift: "Shift_L", super: "Super_L" }));

function mouseModifiers(value: unknown): MouseModifiers {
  if (value === undefined) return {};
  const length: unknown = Array.isArray(value) ? value.length : undefined;
  if (typeof length !== "number" || !Number.isInteger(length) || length < 0 || length > MAX_MOUSE_MODIFIERS) {
    throw new ComputerActionError(`modifiers must be an array of up to ${MAX_MOUSE_MODIFIERS} modifier keys`);
  }
  const modifiers = new Map<string, string>();
  // Indexed own data entries only: a caller's iterator or getters cannot yield more than the count checked above.
  for (let index = 0; index < length; index++) {
    const raw: unknown = Object.getOwnPropertyDescriptor(value, index)?.value;
    const name = typeof raw === "string" && raw.length <= 32 ? MODIFIER_NAMES.get(raw.toLowerCase()) : undefined;
    if (name === undefined) throw new ComputerActionError("modifiers must name modifier keys such as ctrl, shift, alt or super");
    const keysym = LEFT_KEYSYM.get(name) ?? name;
    if (modifiers.has(keysym)) throw new ComputerActionError(`duplicate modifier '${name}'`);
    modifiers.set(keysym, name);
  }
  return modifiers.size === 0 ? {} : { modifiers: [...modifiers.values()] };
}

const KEY_NAME = /^[A-Za-z0-9_]+$/;
const KEYPAD = ["Enter", "Add", "Subtract", "Multiply", "Divide", "Decimal", "Separator", "Equal", "Space", "Tab", "Home", "End",
  "Up", "Down", "Left", "Right", "Prior", "Next", "Page_Up", "Page_Down", "Insert", "Delete", "Begin", "F1", "F2", "F3", "F4",
  ..."0123456789"];
// The keysyms a key chord may name in any case besides letters, digits and F1-F35, so a typo such as
// 'Retun' is refused here. Each maps from its lower-case name to the spelling X looks up.
const KEYSYMS = new Map([
  ...keysymEntries([
    "Return", "Escape", "Tab", "space", "BackSpace", "Delete", "Insert", "Home", "End", "Prior", "Next", "Page_Up", "Page_Down",
    "Up", "Down", "Left", "Right", "Break", "Sys_Req", "Linefeed", "Clear", "Help", "Undo", "Redo", "Find", "Cancel", "Select",
    "Execute", "Begin", "Mode_switch", "Multi_key",
    "minus", "equal", "plus", "comma", "period", "slash", "backslash", "semicolon", "colon", "apostrophe", "quotedbl", "grave",
    "asciitilde", "exclam", "at", "numbersign", "dollar", "percent", "asciicircum", "ampersand", "asterisk", "parenleft",
    "parenright", "underscore", "bracketleft", "bracketright", "braceleft", "braceright", "less", "greater", "question", "bar",
    ...KEYPAD.map((name) => `KP_${name}`),
    "XF86AudioRaiseVolume", "XF86AudioLowerVolume", "XF86AudioMute", "XF86AudioPlay", "XF86AudioPause", "XF86AudioStop",
    "XF86AudioNext", "XF86AudioPrev", "XF86MonBrightnessUp", "XF86MonBrightnessDown", "XF86Back", "XF86Forward",
    "XF86Reload", "XF86Search", "XF86HomePage"
  ]),
  ...HELD_NAMES
]);
// Keysym families accepted only in their exact X spelling: vendor (XF86) keys, ISO group and level
// keys, and dead keys. Their names follow X's naming rule, so a model cannot slip a lower-case typo past.
const EXACT_KEYSYM_FAMILY = /^(?:XF86_?[A-Za-z0-9]+(?:_[A-Za-z0-9]+)*|ISO_[A-Za-z0-9]+(?:_[A-Za-z0-9]+)*|dead_[a-z]+(?:_[a-z]+)*)$/;
// The Latin-1 keysyms (0xa0-0xff), exact case only: Eacute and eacute are different keys.
const LATIN1_KEYSYMS = new Set([
  "nobreakspace", "exclamdown", "cent", "sterling", "currency", "yen", "brokenbar", "section", "diaeresis", "copyright",
  "ordfeminine", "guillemetleft", "guillemotleft", "notsign", "hyphen", "registered", "macron", "degree", "plusminus",
  "twosuperior", "threesuperior", "acute", "mu", "paragraph", "periodcentered", "cedilla", "onesuperior", "ordmasculine",
  "masculine", "guillemetright", "guillemotright", "onequarter", "onehalf", "threequarters", "questiondown", "multiply",
  "division", "ssharp", "AE", "ae", "ETH", "Eth", "eth", "THORN", "Thorn", "thorn", "Oslash", "oslash", "Ooblique", "ooblique",
  "ydiaeresis", "Ccedilla", "ccedilla", "Ntilde", "ntilde", "Aring", "aring", "Yacute", "yacute",
  ...["A", "E", "I", "O", "U"].flatMap((vowel) => ["grave", "acute", "circumflex", "diaeresis"].flatMap((accent) => [`${vowel}${accent}`, `${vowel.toLowerCase()}${accent}`])),
  ...["A", "O"].flatMap((vowel) => [`${vowel}tilde`, `${vowel.toLowerCase()}tilde`])
]);

/** The spelling xdotool is sent for one part of a key chord, or `undefined` for a name that is not a known key. */
function chordKey(part: string): string | undefined {
  if (EXACT_KEYSYM_FAMILY.test(part) || LATIN1_KEYSYMS.has(part)) return part;
  return canonicalKey(part, KEYSYMS);
}

/**
 * Turns a key string into the chords `xdotool key` presses: `"ctrl+s"`, `"Enter"`, or several chords
 * separated by spaces (`"ctrl+x ctrl+s"`). Common spellings (`cmd`, `Enter`, `PageDown`, `arrowup`)
 * become X keysym names; anything else must be a keysym name such as `F5` or `a`. X looks keysyms up
 * case-sensitively, so a known name given in another case is sent in its X spelling (`f5` becomes
 * `F5`, `caps_lock` becomes `Caps_Lock`); a single letter or digit is sent as typed. Vendor (`XF86…`),
 * ISO (`ISO_…`), dead (`dead_…`) and Latin-1 (`eacute`) keysyms are accepted in their exact X spelling only.
 *
 * @throws ComputerActionError for an empty string, a part that is not a key name, or more than
 *   {@link COMPUTER_MAX_KEY_CHORDS} chords.
 */
export function normalizeKeyCombos(keys: string): string[] {
  const chords = keys.trim().split(/\s+/).filter((chord) => chord.length > 0);
  if (chords.length === 0) throw new ComputerActionError("keys must name at least one key, such as 'Return' or 'ctrl+s'");
  if (chords.length > COMPUTER_MAX_KEY_CHORDS) {
    throw new ComputerActionError(`keys holds at most ${COMPUTER_MAX_KEY_CHORDS} chords; got ${chords.length}`);
  }
  return chords.map((chord) =>
    chord.split("+").map((part) => {
      const key = KEY_NAME.test(part) ? chordKey(part) : undefined;
      if (key === undefined) {
        throw new ComputerActionError(`'${part}' in '${chord}' is not a key name; use names such as ctrl, shift, Return, F5 or a`);
      }
      return key;
    }).join("+")
  );
}

function optionalPoint(raw: Record<string, unknown>, screen: ComputerScreen): OptionalPoint {
  const x = Object.hasOwn(raw, "x"), y = Object.hasOwn(raw, "y");
  if (x !== y) throw new ComputerActionError("supply both x and y or neither");
  return x ? point(raw, screen, "") : {};
}

function point(raw: Record<string, unknown>, screen: ComputerScreen, prefix: string): ComputerPoint {
  return {
    x: coordinate(raw.x, screen.width, `${prefix}x`, screen),
    y: coordinate(raw.y, screen.height, `${prefix}y`, screen)
  };
}

function coordinate(value: unknown, limit: number, name: string, screen: ComputerScreen): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value >= limit) {
    throw new ComputerActionError(
      `${name} must be an integer from 0 to ${limit - 1} (the screen is ${screen.width}x${screen.height}); got ${JSON.stringify(value)}`
    );
  }
  return value;
}

function objectField(raw: Record<string, unknown>, name: string): Record<string, unknown> {
  const value = raw[name];
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new ComputerActionError(`${name} must be an object with x and y`);
  }
  return value as Record<string, unknown>;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], name: string, fallback: T | undefined): T {
  if (value === undefined && fallback !== undefined) return fallback;
  if (typeof value === "string" && (allowed as readonly string[]).includes(value)) return value as T;
  throw new ComputerActionError(`${name} must be one of ${allowed.join(", ")}; got ${JSON.stringify(value)}`);
}

function integerIn(value: unknown, min: number, max: number, name: string, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new ComputerActionError(`${name} must be an integer from ${min} to ${max}; got ${JSON.stringify(value)}`);
  }
  return value;
}

function clickCount(value: unknown): 1 | 2 | 3 {
  const count = integerIn(value, 1, 3, "clicks", 1);
  return count as 1 | 2 | 3;
}

// zoom (computer zoom, an exact screen region). Declared here, after the rest, so the lines the docs cite above keep their numbers.
import { COMPUTER_IMAGE_LIMITS } from "./screen-scale.js";

/**
 * A screen region for `zoom`: `[x0, y0, x1, y1]` in screen pixels. `x0, y0` is the region's top-left
 * pixel and `x1, y1` the corner just past its bottom-right pixel, so the region is `x1 - x0` by
 * `y1 - y0` pixels and `[0, 0, width, height]` is the whole screen.
 */
export type ComputerZoomRegion = readonly [x0: number, y0: number, x1: number, y1: number];

/** A full-resolution image of one region of the screen; read-only, like `screenshot`. */
export type ComputerZoomAction = { readonly type: "zoom"; readonly region: ComputerZoomRegion };

/** The fewest pixels a `zoom` region spans on each side. */
export const COMPUTER_ZOOM_MIN_SIZE = 8;
/**
 * The most pixels a `zoom` region spans on each side: the longest image edge of the largest vendor
 * tier in `COMPUTER_IMAGE_LIMITS` (Anthropic's 2576 px tier), so a region reaches that model at full
 * resolution on that axis. A run on a smaller tier fits the image to its own limit before sending it.
 */
export const COMPUTER_ZOOM_MAX_SIZE = COMPUTER_IMAGE_LIMITS["anthropic-large"].maxEdge;

/** Checks a zoom region: four integers inside the screen, `x0 < x1`, `y0 < y1`, each side within the size limits. */
function zoomRegion(value: unknown, screen: ComputerScreen): ComputerZoomRegion {
  // Indexed own data entries only, as for modifiers: a caller's getters cannot change what was checked.
  const length: unknown = Array.isArray(value) ? value.length : undefined;
  if (length !== 4) throw new ComputerActionError(`region must be [x0, y0, x1, y1] in screen pixels; got ${JSON.stringify(value)}`);
  const limits = [[0, screen.width - 1], [0, screen.height - 1], [1, screen.width], [1, screen.height]] as const;
  const [x0, y0, x1, y1] = limits.map(([min, max], index) => {
    const part: unknown = Object.getOwnPropertyDescriptor(value, index)?.value;
    if (typeof part !== "number" || !Number.isInteger(part) || part < min || part > max) {
      throw new ComputerActionError(
        `region[${index}] must be an integer from ${min} to ${max} (the screen is ${screen.width}x${screen.height}); got ${JSON.stringify(part)}`
      );
    }
    return part;
  }) as [number, number, number, number];
  if (x0 >= x1) throw new ComputerActionError(`region x0 must be less than x1; got [${x0}, ${y0}, ${x1}, ${y1}]`);
  if (y0 >= y1) throw new ComputerActionError(`region y0 must be less than y1; got [${x0}, ${y0}, ${x1}, ${y1}]`);
  const width = x1 - x0, height = y1 - y0;
  if (width < COMPUTER_ZOOM_MIN_SIZE || height < COMPUTER_ZOOM_MIN_SIZE) {
    throw new ComputerActionError(`a zoom region must be at least ${COMPUTER_ZOOM_MIN_SIZE}x${COMPUTER_ZOOM_MIN_SIZE} pixels; got ${width}x${height}`);
  }
  if (width > COMPUTER_ZOOM_MAX_SIZE || height > COMPUTER_ZOOM_MAX_SIZE) {
    throw new ComputerActionError(`a zoom region must be at most ${COMPUTER_ZOOM_MAX_SIZE} pixels on each side; got ${width}x${height}. Take a screenshot instead`);
  }
  return [x0, y0, x1, y1];
}
