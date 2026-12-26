import { Box, Text } from "ink";
import { useEffect, useRef, useState } from "react";
import type { WithTheme } from "../types.js";
import { sanitizeStrayPromptText } from "../terminal-input.js";
import { API_KEY_VENDOR_CHOICES, vendorOfApiKey } from "../../auth-actions.js";
import { truncateText } from "../../utils.js"; import { pastedApiKey } from "../../../auth/pasted-api-key.js";
import { boundedOverlayWidth } from "./overlay-width.js";
import { usePickerInput } from "../picker-input.js";
import { terminalQuietBefore } from "../terminal-input-guard.js";
import { TYPING_PAUSE_MS } from "../typing-pause.js";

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
 * Markers, escape sequences, line breaks and the spaces copied around a key are dropped; what remains must be
 * visible ASCII.
 */
export function secretInputText(ch: string): string | undefined {
  const cleaned = sanitizeStrayPromptText(ch)?.replace(/[\r\n\t]/g, "").trim();
  return cleaned !== undefined && cleaned.length > 0 && PRINTABLE_KEY_RUN.test(cleaned) ? cleaned : undefined;
}

/**
 * Pure key dispatch — exported for deterministic tests (no Ink/stdin). Every visible ASCII character —
 * including leading digits `1`–`9` (used by Z.AI, hex, and UUID-prefixed API keys) — appends to the key
 * rather than switching vendors, so typing or pasting a key never truncates or saves under the wrong vendor.
 * Use ↑/↓ or Tab to pick the vendor.
 */
export function apiKeyOverlayAction(ch: string, key: ApiKeyKey, _keyEmpty = false): ApiKeyOverlayAction {
  // Ctrl-C is the universal way out; it is never a character of the key.
  if (key.escape || (key.ctrl === true && ch === "c")) { return { kind: "cancel" }; }
  if (key.return) { return { kind: "submit" }; }
  if (key.upArrow) { return { kind: "moveVendor", delta: -1 }; }
  if (key.downArrow || key.tab) { return { kind: "moveVendor", delta: 1 }; }
  if (key.backspace || key.delete) { return { kind: "backspace" }; }
  if (!key.ctrl && !key.meta && ch.length > 0) {
    const text = secretInputText(ch);
    if (text !== undefined) { return { kind: "append", ch: text }; }
  }
  return { kind: "noop" };
}

/** Shown when a key field got a text that it cannot take. */
export const KEY_TEXT_REFUSED = "not taken: this text has a space or a special character in it, and a key has none. paste only the key";

/** Whether a read holds text of which a key field takes nothing. A space alone or a paste marker is none. */
function isRefusedKeyText(ch: string, key: ApiKeyKey): boolean {
  return key.ctrl !== true && key.meta !== true && (sanitizeStrayPromptText(ch)?.trim() ?? "") !== "" && secretInputText(ch) === undefined;
}

/** Remembers, for the line under a key field, that the last text was not taken. */
export function useRefusedKeyText(): { readonly refused: boolean; readonly read: (action: ApiKeyOverlayAction, ch: string, key: ApiKeyKey) => void } {
  const [refused, setRefused] = useState(false);
  return {
    refused,
    read: (action, ch, key) => {
      if (action.kind !== "noop") setRefused(false);
      else if (isRefusedKeyText(ch, key)) setRefused(true);
    },
  };
}

export function RefusedKeyText({ theme }: WithTheme) {
  return <Box marginTop={1}><Text color={theme.warn} wrap="wrap">{KEY_TEXT_REFUSED}</Text></Box>;
}

export interface ApiKeyOverlayProps extends WithTheme {
  readonly onSubmit: (vendor: string, key: string) => void;
  readonly onCancel?: () => void;
  /**
   * Ask for THIS vendor's key only (TUI-B06, audit FR-03): picking a provider that has no key in `/model`
   * opens the field for it. The vendor list is not shown, ↑/↓ do nothing, and digits are part of the key.
   */
  readonly vendor?: string;
  /** The provider highlighted first when the list is shown (a key that was refused is asked for again). */
  readonly startVendor?: string;
  /** With `vendor`: the model the switch goes to once the key is saved (shown, so the user knows what Enter does). */
  readonly switchTo?: string;
  readonly columns?: number;
  /**
   * The field came from a menu that opened without being asked for, so what is typed may be a message. Enter saves
   * only after nothing was typed for {@link TYPING_PAUSE_MS}, and never a text with a space in it, which no key has.
   * Nothing typed here is ever shown or handed on: it may be a key.
   */
  readonly openedItself?: boolean;
  /** Takes what was typed for this field before it was on screen. */
  readonly takeEarlyText?: () => string;
}

/**
 * Secure in-TUI API-key entry (Phase AUTH). Pick a vendor (↑/↓ or Tab), paste/type the key (MASKED — never
 * echoed to the screen/scrollback), Enter to store it. The key never appears in the transcript. With
 * `vendor`, the field is for that vendor alone. Until the user picks a vendor, a key whose prefix belongs to
 * one vendor moves the highlight to it ({@link vendorOfApiKey}): a Google key pasted into the field as it
 * opens used to be saved as an Anthropic key.
 */
export function ApiKeyOverlay({ theme, onSubmit, onCancel, vendor, startVendor, switchTo, columns, openedItself = false, takeEarlyText }: ApiKeyOverlayProps) {
  const vendors = API_KEY_OVERLAY_VENDORS;
  const lockedIndex = vendor !== undefined ? vendors.findIndex((v) => v.id === vendor) : -1;
  const locked = lockedIndex >= 0 ? vendors[lockedIndex] : undefined;
  const firstIndex = Math.max(0, lockedIndex >= 0 ? lockedIndex : vendors.findIndex((v) => v.id === startVendor));
  const [vendorSel, setVendorSelState] = useState(firstIndex);
  const [key, setKeyState] = useState("");
  const [emptyNotice, setEmptyNotice] = useState(false);
  // The input handler reads the latest key and vendor from refs, not from the render it was created in: Ink
  // re-attaches the handler only after a render commits, so an Enter right behind the last keystroke used to
  // meet the previous render's empty key and was dropped.
  const keyRef = useRef("");
  const refusedText = useRefusedKeyText();
  const [earlyNotice, setEarlyNotice] = useState<string | undefined>(undefined);
  /** What was typed, with the spaces that a key does not keep. */
  const typedRef = useRef("");
  const vendorSelRef = useRef(firstIndex);
  const vendorPickedRef = useRef(false);
  const setKey = (next: string): void => {
    keyRef.current = next;
    setKeyState(next);
    if (next.length > 0) setEmptyNotice(false);
  };
  const setVendorSel = (next: number): void => { vendorSelRef.current = next; setVendorSelState(next); };
  const appendKey = (text: string): void => {
    setKey(keyRef.current + text);
    const owner = locked === undefined && !vendorPickedRef.current ? vendorOfApiKey(pastedApiKey(keyRef.current)) : undefined;
    if (owner !== undefined) { setVendorSel(vendors.findIndex((v) => v.id === owner)); }
  };

  usePickerInput((ch, k) => {
    const action = apiKeyOverlayAction(ch, k);
    refusedText.read(action, ch, k);
    setEarlyNotice(undefined);
    if (!k.ctrl && !k.meta && !k.return && !k.tab) typedRef.current += sanitizeStrayPromptText(ch)?.replace(/[\r\n]/gu, "") ?? "";
    if (openedItself && action.kind === "submit") {
      if (/\s\S/u.test(typedRef.current.trim())) { // the spaces copied around a key are none of it
        typedRef.current = "";
        setKey("");
        setEarlyNotice("nothing was saved, and the field is empty again: a key has no spaces. paste only the key, or press esc to write a message");
        return;
      }
      if (keyRef.current.trim().length > 0 && terminalQuietBefore() < TYPING_PAUSE_MS) {
        setEarlyNotice("nothing is saved yet: press Enter again to save the key");
        return;
      }
    }
    if (action.kind === "submit") {
      const entered = keyRef.current.trim();
      if (entered.length > 0) {
        typedRef.current = "";
        setKey(""); // the field may be shown again for the next key: it starts empty
        onSubmit((locked ?? vendors[vendorSelRef.current]!).id, entered);
        return "closed";
      }
      setEmptyNotice(true);
    } else if (action.kind === "moveVendor") {
      vendorPickedRef.current = true;
      if (locked === undefined) { setVendorSel(Math.min(Math.max(0, vendorSelRef.current + action.delta), vendors.length - 1)); }
    } else if (action.kind === "pickVendor") {
      if (action.index < vendors.length) { setVendorSel(action.index); }
    } else if (action.kind === "backspace") {
      typedRef.current = typedRef.current.slice(0, -1);
      setKey(keyRef.current.slice(0, -1));
    } else if (action.kind === "append") {
      appendKey(action.ch);
    } else if (action.kind === "cancel") {
      onCancel?.();
      return "closed";
    }
    return undefined;
  }, { enterComesAlone: true });

  useEffect(() => {
    const early = takeEarlyText?.() ?? "";
    typedRef.current += early;
    const text = secretInputText(early);
    if (text !== undefined) appendKey(text);
    else refusedText.read({ kind: "noop" }, early, {});
  }, []);

  const masked = key.length > 0 ? "•".repeat(Math.min(key.length, 40)) : "";
  const start = apiKeyVendorWindowStart(vendorSel, vendors.length);
  const shown = vendors.slice(start, start + API_KEY_OVERLAY_VISIBLE_VENDORS);
  const below = vendors.length - start - shown.length;
  const width = boundedOverlayWidth(columns, 114);
  const contentWidth = width === undefined ? undefined : Math.max(8, width - 4);
  const clip = (text: string): string => contentWidth === undefined ? text : truncateText(text, contentWidth);
  return (
    <Box borderStyle="round" borderColor={theme.glow} backgroundColor={theme.panel} flexDirection="column" paddingX={1} {...(width !== undefined ? { width } : {})}>
      <Text bold color={theme.accent} wrap="truncate-end">{clip(locked !== undefined ? `${locked.label} needs an API key` : "enter an API key")}</Text>
      {locked !== undefined ? (
        <Box marginTop={1}>
          <Text color={theme.muted} wrap="truncate-end">{clip(`paste it to switch to ${switchTo ?? locked.label}`)}</Text>
        </Box>
      ) : (
        <Box flexDirection="column" marginTop={1}>
          {start > 0 ? <Text color={theme.dim}>{`  ↑ ${start} more`}</Text> : null}
          {shown.map((v, offset) => {
            const i = start + offset;
            return (
              <Text key={v.id}>
                <Text color={i === vendorSel ? theme.accentBright : theme.dim}>{i === vendorSel ? "▸ " : "  "}</Text>
                <Text color={i === vendorSel ? theme.accentBright : theme.text} bold={i === vendorSel} inverse={i === vendorSel} wrap="truncate-end">{` ${clip(v.label)} `}</Text>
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
      {refusedText.refused ? <RefusedKeyText theme={theme} /> : null}
      {earlyNotice !== undefined ? (
        <Box marginTop={1}>
          <Text color={theme.warn} wrap="wrap">{earlyNotice}</Text>
        </Box>
      ) : null}
      {emptyNotice ? (
        <Box marginTop={1}>
          <Text color={theme.warn}>{"paste or type an API key before pressing Enter (esc cancels)"}</Text>
        </Box>
      ) : null}
      {/* S25: a "where it's stored" reassurance (the sibling AuthOverlay has one) — local + masked, never in scrollback. */}
      {/* These two rows WRAP inside the card's width instead of being cut: at 60 columns a cut footer lost
          "esc or ctrl-c cancel", the only way back out of the field. */}
      <Box marginTop={1}>
        <Text color={theme.dim} wrap="wrap">{"stored in your local Omega config · masked here, never shown in the transcript"}</Text>
      </Box>
      <Box marginTop={1}>
        <Text color={theme.dim} wrap="wrap">{locked !== undefined
          ? "paste key (hidden) · enter save and switch · esc or ctrl-c cancel"
          : "↑/↓ or tab pick vendor · paste key (hidden) · enter save · esc or ctrl-c cancel"}</Text>
      </Box>
    </Box>
  );
}
