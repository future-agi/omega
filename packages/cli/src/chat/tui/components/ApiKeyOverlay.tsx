import { Box, Text } from "ink";
import { useEffect, useRef, useState } from "react";
import type { WithTheme } from "../types.js";
import { sanitizeStrayPromptText } from "../terminal-input.js";
import { API_KEY_VENDOR_CHOICES, vendorOfApiKey } from "../../auth-actions.js";
import { useLiveState } from "../live-state.js"; import { pastedApiKey } from "../../../auth/pasted-api-key.js";
import { ChoiceHint, FIELD_HINT } from "./choice-hint.js";
import { mayBeKey } from "../open-field.js";
import { PickList } from "./PickList.js";
import { usePickerInput } from "../picker-input.js";
import { terminalQuietBefore } from "../terminal-input-guard.js";
import { msSince, TYPING_PAUSE_MS } from "../typing-pause.js";

/**
 * Vendors that accept a pasted API key: every Connect vendor except the keyless local servers, with its
 * `VENDOR_PROFILES` label (auth-actions.API_KEY_VENDOR_CHOICES). It used to be a hand-written list of 8.
 */
export const API_KEY_OVERLAY_VENDORS: readonly { readonly id: string; readonly label: string }[] = API_KEY_VENDOR_CHOICES;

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

export interface ApiKeyOverlayProps extends WithTheme {
  readonly onSubmit: (vendor: string, key: string) => void;
  readonly onCancel?: () => void;
  /** The key of this company is asked for: a company with no key was chosen in the list of models, or named with `/login`. */
  readonly vendor?: string;
  /** The key of this company was refused and is asked for again: the question for the company marks it. */
  readonly startVendor?: string;
  /** With `vendor`: the model that is used once the key is saved. */
  readonly switchTo?: string;
  readonly columns?: number;
  readonly terminalRows?: number;
  /**
   * The field came from a menu that opened without being asked for, so what is typed may be a message. Enter saves
   * only after nothing was typed for {@link TYPING_PAUSE_MS}, and never a text with a space in it, which no key has.
   * Nothing typed here is ever shown or handed on: it may be a key.
   */
  readonly openedItself?: boolean;
  /** The field holds a key already ({@link takeEarlyText}), and the list of companies stands first. Esc leads to the field. */
  readonly asksCompany?: boolean;
  /** The computer that the key of `vendor` is sent to: nobody gives it the key of another company then. */
  readonly goesTo?: string | undefined;
  /** Takes what was typed for this field before it was on screen. */
  readonly takeEarlyText?: () => string;
}

/** Pieces of one paste come within this time (ms). */
const SAME_PASTE_MS = 1_000;

/** The companies by name, for the question which of them a key is from. */
const BY_NAME = [...API_KEY_OVERLAY_VENDORS].sort((one, other) => one.label.localeCompare(other.label, "en"));

const labelOf = (vendor: string | undefined): string | undefined =>
  API_KEY_OVERLAY_VENDORS.find((entry) => entry.id === vendor)?.label;

/**
 * One field for an API key, which is never shown. Most keys say by how they begin which company they are from ({@link vendorOfApiKey});
 * for any other one a list asks. Esc in that list goes back to the field, which still holds the key.
 */
export function ApiKeyOverlay({ theme, onSubmit, onCancel, vendor, startVendor, switchTo, columns, terminalRows, openedItself = false, asksCompany: startsWithCompany = false, goesTo, takeEarlyText }: ApiKeyOverlayProps) {
  // The input handler reads the live copies: an Enter right behind the last keystroke comes before the next render.
  const [key, setKey, liveKey] = useLiveState("");
  const [asksCompany, setAsksCompany] = useState(startsWithCompany);
  /** The key begins like one of this company, and another one was asked for. */
  const [other, setOther] = useState<string | undefined>(undefined);
  const [notice, setNotice] = useState<string | undefined>(undefined);
  /** What stands here came before the field was on screen: who sees only dots pastes the key once more, in place of it. */
  const earlyAtRef = useRef<number | undefined>(undefined);
  /** What was typed, with the spaces that a key does not keep. */
  const typedRef = useRef("");
  const locked = labelOf(vendor);
  /** The company that the first letters of the key name, or the one that was asked for. */
  const namedBy = (text: string): string | undefined => vendorOfApiKey(pastedApiKey(text));
  const companyOf = (text: string): string | undefined => (locked !== undefined ? vendor : namedBy(text));
  const submit = (company: string): void => {
    const entered = liveKey().trim();
    typedRef.current = "";
    setKey(""); // the field may be shown again for the next key: it starts empty
    onSubmit(company, entered);
  };

  usePickerInput((ch, k) => {
    const action = apiKeyOverlayAction(ch, k);
    setNotice(undefined);
    if (!k.ctrl && !k.meta && !k.return && !k.tab) typedRef.current += sanitizeStrayPromptText(ch)?.replace(/[\r\n]/gu, "") ?? "";
    if (action.kind === "submit") {
      if (openedItself && /\s\S/u.test(typedRef.current.trim())) { // the spaces copied around a key are none of it
        typedRef.current = "";
        setKey("");
        setNotice("A key has no spaces, so nothing was saved. Paste only the key, or press Esc to write a message.");
        return undefined;
      }
      if (liveKey().trim().length === 0) {
        setNotice("Paste the key first.");
        return undefined;
      }
      if (openedItself && terminalQuietBefore() < TYPING_PAUSE_MS) {
        setNotice("Nothing is saved yet. Press Enter again to save the key.");
        return undefined;
      }
      const company = companyOf(liveKey());
      const named = namedBy(liveKey());
      if (locked !== undefined && named !== undefined && named !== vendor) {
        setOther(named);
        return "drop";
      }
      if (company === undefined) {
        setAsksCompany(true);
        return "drop";
      }
      submit(company);
      return "closed";
    }
    if (action.kind === "backspace") {
      typedRef.current = typedRef.current.slice(0, -1);
      setKey(liveKey().slice(0, -1));
    } else if (action.kind === "append") {
      // The second half of one paste goes behind the first; a key from its beginning, or one that comes later, is the whole once more.
      const early = earlyAtRef.current;
      const isLater = early !== undefined && msSince(early) > SAME_PASTE_MS;
      const isAgain = early !== undefined && action.ch.length > 1 && (namedBy(action.ch) !== undefined || (isLater && mayBeKey(action.ch)));
      if (isAgain || isLater) earlyAtRef.current = undefined;
      if (isAgain) typedRef.current = action.ch;
      setKey(isAgain ? action.ch : liveKey() + action.ch);
    } else if (action.kind === "cancel") {
      onCancel?.();
      return "closed";
    }
    return undefined;
  }, { enterComesAlone: true, isActive: !asksCompany && other === undefined });

  useEffect(() => {
    const early = takeEarlyText?.() ?? "";
    typedRef.current += early;
    const text = secretInputText(early);
    if (text === undefined) return;
    setKey(liveKey() + text);
    earlyAtRef.current = Date.now();
  }, []);

  if (other !== undefined) {
    return (
      <PickList
        theme={theme}
        title={`This looks like a key of ${labelOf(other)}, not of ${locked}.`}
        rows={[
          { id: other, words: `Use it for ${labelOf(other)}` },
          { id: vendor!, words: `Use it for ${locked} all the same` },
        ]}
        {...(columns !== undefined ? { columns } : {})}
        {...(terminalRows !== undefined ? { terminalRows } : {})}
        onPick={(company) => { submit(company); return "closed"; }}
        onBack={() => setOther(undefined)}
      />
    );
  }
  if (asksCompany) {
    return (
      <PickList
        theme={theme}
        title="Which company is this key from?"
        startAt={startVendor}
        rows={BY_NAME.map(({ id, label }) => ({ id, words: label, found: `${label} ${id}` }))}
        nothingFound="No company with this name. Esc, Esc, then: Another service with its own address."
        {...(columns !== undefined ? { columns } : {})}
        {...(terminalRows !== undefined ? { terminalRows } : {})}
        onPick={(company) => { submit(company); return "closed"; }}
        onBack={() => setAsksCompany(false)}
      />
    );
  }
  const company = labelOf(companyOf(key));
  const width = Math.max(8, Math.min((columns ?? 80) - 2, 100));
  return (
    <Box flexDirection="column" marginTop={1} paddingX={1} width={width + 2}>
      <Text bold color={theme.text} wrap="wrap">
        {locked !== undefined ? `Paste your ${locked} key${switchTo !== undefined ? ` to use ${switchTo}` : ""}${goesTo !== undefined ? ` (it is sent to ${goesTo})` : ""}` : "Paste an API key"}
      </Text>
      <Box marginTop={1}>
        <Text color={theme.accentBright}>{"❯ "}</Text>
        <Text color={theme.text}>{"•".repeat(Math.min(key.length, 40))}</Text>
        <Text color={theme.accentBright}>▏</Text>
        {key.length === 0 ? <Text color={theme.dim}>paste it here, it stays hidden</Text> : null}
        {key.length > 0 && locked === undefined && company !== undefined ? <Text color={theme.muted}>{`  ${company}`}</Text> : null}
      </Box>
      {notice !== undefined ? <Text color={theme.warn} wrap="wrap">{notice}</Text> : null}
      <Box marginTop={1}>
        <ChoiceHint theme={theme} text={FIELD_HINT} />
      </Box>
    </Box>
  );
}
