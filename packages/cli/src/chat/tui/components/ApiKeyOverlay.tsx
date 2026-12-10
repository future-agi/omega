import { Box, Text, useInput } from "ink";
import { useRef, useState } from "react";
import type { WithTheme } from "../types.js";
import { sanitizeStrayPromptText } from "../terminal-input.js";
import { API_KEY_VENDOR_CHOICES } from "../../auth-actions.js";

/**
 * Vendors that accept a pasted API key: every Connect vendor except the keyless local servers, with its
 * `VENDOR_PROFILES` label (auth-actions.API_KEY_VENDOR_CHOICES). It used to be a hand-written list of 8.
 */
export const API_KEY_OVERLAY_VENDORS: readonly { readonly id: string; readonly label: string }[] = API_KEY_VENDOR_CHOICES;

/** How many vendor rows the list shows at once; ↑/↓ scroll it, and a "↑/↓ N more" line counts the rest. */
export const API_KEY_OVERLAY_VISIBLE_VENDORS = 6;

/** The first vendor row shown for highlight `sel` in a list of `count` rows, `visible` at a time. */
export function apiKeyVendorWindowStart(sel: number, count: number, visible = API_KEY_OVERLAY_VISIBLE_VENDORS): number {
  if (count <= visible) return 0;
  return Math.min(Math.max(0, sel - Math.floor(visible / 2)), count - visible);
}

interface ApiKeyKey {
  readonly upArrow?: boolean;
  readonly downArrow?: boolean;
  readonly tab?: boolean;
  readonly return?: boolean;
  readonly escape?: boolean;
  readonly backspace?: boolean;
  readonly delete?: boolean;
  readonly ctrl?: boolean;
  readonly meta?: boolean;
}

export type ApiKeyOverlayAction =
  | { readonly kind: "submit" }
  | { readonly kind: "moveVendor"; readonly delta: -1 | 1 }
  | { readonly kind: "pickVendor"; readonly index: number }
  | { readonly kind: "backspace" }
  | { readonly kind: "append"; readonly ch: string }
  | { readonly kind: "cancel" }
  | { readonly kind: "noop" };

/** Only visible ASCII (incl. the `-`, `_`, `.` API keys use); anything with a control/escape char is rejected. */
const PRINTABLE_KEY_RUN = /^[\x21-\x7e]+$/;

/**
 * The part of a raw chunk that can belong to a secret. The session runs in bracketed-paste mode and
 * this overlay has no paste decoder, so Ink hands it the markers as printable chunks (`[200~`,
 * `[201~`, ESC stripped): accepted verbatim they were stored INSIDE the key, masked, and every turn
 * then failed authentication. A key copied with its trailing newline was rejected whole instead.
 * Markers, escape sequences and line breaks are dropped; what remains must be visible ASCII.
 */
export function secretInputText(ch: string): string | undefined {
  const cleaned = sanitizeStrayPromptText(ch)?.replace(/[\r\n\t]/g, "");
  return cleaned !== undefined && cleaned.length > 0 && PRINTABLE_KEY_RUN.test(cleaned) ? cleaned : undefined;
}

/**
 * Pure key dispatch — exported for deterministic tests (no Ink/stdin). Printable runs append to the key. `keyEmpty`
 * (S26): BEFORE any key is typed, a digit 1-9 quick-picks that vendor; once the key has content, digits append
 * (they're part of the key), so quick-pick never eats a real keystroke.
 */
export function apiKeyOverlayAction(ch: string, key: ApiKeyKey, keyEmpty = false): ApiKeyOverlayAction {
  // Ctrl-C is the universal way out; it is never a character of the key.
  if (key.escape || (key.ctrl === true && ch === "c")) { return { kind: "cancel" }; }
  if (key.return) { return { kind: "submit" }; }
  if (key.upArrow) { return { kind: "moveVendor", delta: -1 }; }
  if (key.downArrow || key.tab) { return { kind: "moveVendor", delta: 1 }; }
  if (key.backspace || key.delete) { return { kind: "backspace" }; }
  if (keyEmpty && !key.ctrl && !key.meta && /^[1-9]$/.test(ch)) { return { kind: "pickVendor", index: Number(ch) - 1 }; }
  if (!key.ctrl && !key.meta && ch.length > 0) {
    const text = secretInputText(ch);
    if (text !== undefined) { return { kind: "append", ch: text }; }
  }
  return { kind: "noop" };
}

export interface ApiKeyOverlayProps extends WithTheme {
  readonly onSubmit: (vendor: string, key: string) => void;
  readonly onCancel?: () => void;
  /**
   * Ask for THIS vendor's key only (TUI-B06, audit FR-03): picking a provider that has no key in `/model`
   * opens the field for it. The vendor list is not shown, ↑/↓ do nothing, and digits are part of the key.
   */
  readonly vendor?: string;
  /** With `vendor`: the model the switch goes to once the key is saved (shown, so the user knows what Enter does). */
  readonly switchTo?: string;
}

/**
 * Secure in-TUI API-key entry (Phase AUTH). Pick a vendor (↑/↓ or Tab), paste/type the key (MASKED — never
 * echoed to the screen/scrollback), Enter to store it. The key never appears in the transcript. With
 * `vendor`, the field is for that vendor alone.
 */
export function ApiKeyOverlay({ theme, onSubmit, onCancel, vendor, switchTo }: ApiKeyOverlayProps) {
  const vendors = API_KEY_OVERLAY_VENDORS;
  const lockedIndex = vendor !== undefined ? vendors.findIndex((v) => v.id === vendor) : -1;
  const locked = lockedIndex >= 0 ? vendors[lockedIndex] : undefined;
  const [vendorSel, setVendorSelState] = useState(Math.max(0, lockedIndex));
  const [key, setKeyState] = useState("");
  // The input handler reads the latest key and vendor from refs, not from the render it was created in: Ink
  // re-attaches the handler only after a render commits, so an Enter right behind the last keystroke used to
  // meet the previous render's empty key and was dropped.
  const keyRef = useRef("");
  const vendorSelRef = useRef(Math.max(0, lockedIndex));
  const setKey = (next: string): void => { keyRef.current = next; setKeyState(next); };
  const setVendorSel = (next: number): void => { vendorSelRef.current = next; setVendorSelState(next); };

  useInput((ch, k) => {
    // A field for one vendor has no list: a digit is part of the key even before anything is typed.
    const action = apiKeyOverlayAction(ch, k, locked === undefined && keyRef.current.length === 0);
    if (action.kind === "submit") {
      if (keyRef.current.trim().length > 0) { onSubmit((locked ?? vendors[vendorSelRef.current]!).id, keyRef.current.trim()); }
    } else if (action.kind === "moveVendor") {
      if (locked === undefined) { setVendorSel(Math.min(Math.max(0, vendorSelRef.current + action.delta), vendors.length - 1)); }
    } else if (action.kind === "pickVendor") {
      if (action.index < vendors.length) { setVendorSel(action.index); }
    } else if (action.kind === "backspace") {
      setKey(keyRef.current.slice(0, -1));
    } else if (action.kind === "append") {
      setKey(keyRef.current + action.ch);
    } else if (action.kind === "cancel") {
      onCancel?.();
    }
  });

  const masked = key.length > 0 ? "•".repeat(Math.min(key.length, 40)) : "";
  const start = apiKeyVendorWindowStart(vendorSel, vendors.length);
  const shown = vendors.slice(start, start + API_KEY_OVERLAY_VISIBLE_VENDORS);
  const below = vendors.length - start - shown.length;
  return (
    <Box borderStyle="round" borderColor={theme.glow} backgroundColor={theme.panel} flexDirection="column" paddingX={1}>
      <Text bold color={theme.accent}>{locked !== undefined ? `${locked.label} needs an API key` : "enter an API key"}</Text>
      {locked !== undefined ? (
        <Box marginTop={1}>
          <Text color={theme.muted}>{`paste it to switch to ${switchTo ?? locked.label}`}</Text>
        </Box>
      ) : (
        <Box flexDirection="column" marginTop={1}>
          {start > 0 ? <Text color={theme.dim}>{`  ↑ ${start} more`}</Text> : null}
          {shown.map((v, offset) => {
            const i = start + offset;
            return (
              <Text key={v.id}>
                <Text color={i === vendorSel ? theme.accentBright : theme.dim}>{i === vendorSel ? "▸ " : "  "}</Text>
                {/* S26: a number gutter (matches AuthOverlay) — press 1-9 to quick-pick one of the first nine
                    vendors before typing the key. Rows past 9 get no number: no key picks them. */}
                <Text color={theme.dim}>{i < 9 ? `${i + 1} ` : "  "}</Text>
                <Text color={i === vendorSel ? theme.accentBright : theme.text} bold={i === vendorSel} inverse={i === vendorSel}>{` ${v.label} `}</Text>
              </Text>
            );
          })}
          {below > 0 ? <Text color={theme.dim}>{`  ↓ ${below} more`}</Text> : null}
        </Box>
      )}
      <Box marginTop={1}>
        <Text color={theme.muted}>{"key: "}</Text>
        {/* S19: the placeholder is DIM (not `text`) so it doesn't read like already-entered input. */}
        <Text color={masked.length > 0 ? theme.text : theme.dim}>{masked.length > 0 ? masked : "(paste your key)"}</Text>
        <Text color={theme.accent}>{"▍"}</Text>
      </Box>
      {/* S25: a "where it's stored" reassurance (the sibling AuthOverlay has one) — local + masked, never in scrollback. */}
      <Box marginTop={1}>
        <Text color={theme.dim}>{"stored in your local Omega config · masked here, never shown in the transcript"}</Text>
      </Box>
      <Box marginTop={1}>
        <Text color={theme.dim}>{locked !== undefined
          ? "paste key (hidden) · enter save and switch · esc or ctrl-c cancel"
          : "↑/↓ or 1-9 pick vendor · paste key (hidden) · enter save · esc or ctrl-c cancel"}</Text>
      </Box>
    </Box>
  );
}
