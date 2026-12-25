import { Box, Text, useInput, type Key } from "ink";
import { useEffect, useRef, useState } from "react";
import { useShownAt } from "../use-shown-at.js";
import type { WithTheme } from "../types.js";
import { carriesPasteMarker, keptTextErase, sanitizeStrayPromptText } from "../terminal-input.js";
import { reusableLoginEntryHint, reusableLoginEntryLabel, reusableLoginLabel, type ReusableLoginEntry } from "../../reusable-login.js";
import {
  AUTH_MENU_REUSABLE_LOGINS,
  OAUTH_PROVIDER_MENU_ENTRIES,
  authMenuOffers,
  oauthMethodToVendor,
  providerSignInMethods,
  reuseMethodToVendor,
  vendorToReuseMethod,
  type AuthMethod,
  type OAuthProviderCoverage,
  type OAuthProviderMenuEntry,
  type OAuthProviderMethod,
  type ProviderSignInMethod
} from "../auth-menu-offers.js";
import { CONNECT_OAUTH_PROVIDERS } from "../../../connect/providers.js";
import type { ConnectVendor } from "../../../connect/store.js";
import { truncateText } from "../../utils.js";
import { regExpTest } from "../../../own-fields.js";
import { CONSENT_SHORTCUT_ARM_MS, consentShortcutsArmed } from "../consent-gesture.js";
import { asConsentKey, terminalQuietBefore } from "../terminal-input-guard.js";
import { TYPING_PAUSE_MS } from "../typing-pause.js";
import { boundedOverlayWidth } from "./overlay-width.js";

// The menu and import guidance share a non-UI rule; retain the existing public import path.
export {
  AUTH_MENU_REUSABLE_LOGINS,
  OAUTH_PROVIDER_MENU_ENTRIES,
  authMenuOffers,
  oauthMethodToVendor,
  providerSignInMethods,
  reuseMethodToVendor,
  vendorToReuseMethod,
  type AuthMethod,
  type AuthMenuEntry,
  type OAuthProviderCoverage,
  type OAuthProviderMenuEntry,
  type OAuthProviderMethod,
  type ProviderSignInMethod
} from "../auth-menu-offers.js";

interface AuthKey {
  readonly upArrow?: boolean;
  readonly downArrow?: boolean;
  readonly return?: boolean;
  readonly escape?: boolean;
  /** Ink reports Ctrl-C as `c` + ctrl; a chord is never a choice and never typing. */
  readonly ctrl?: boolean;
  readonly meta?: boolean;
}

export type AuthOverlayAction =
  | { readonly kind: "choose"; readonly method: AuthMethod }
  | { readonly kind: "move"; readonly delta: -1 | 1 }
  | { readonly kind: "cancel" }
  /**
   * Printable text this menu does not own. It REPLACES the composer, so without handing it back the
   * sentence someone was typing is destroyed by the menu that interrupted them — and every character
   * used to fall through to `noop`.
   */
  | { readonly kind: "stray"; readonly text: string }
  /** Enter after typing: nothing is chosen, and the menu says why (it used to be a silent no-op). */
  | { readonly kind: "refuse" }
  | { readonly kind: "noop" };

/**
 * The order: API key first and highlighted (works for every supported provider, no browser or
 * terms prompt), then Subscription / OAuth sign-in (Anthropic Claude Pro/Max, Claude Code import, ChatGPT, GitHub
 * Copilot, xAI, Google Gemini / AI Ultra, Qwen Code, OpenRouter PKCE, Snowflake Cortex, DigitalOcean GenAI), Anthropic Console, and Future AGI AI Gateway.
 */
export interface AuthMethodEntry {
  readonly method: AuthMethod;
  readonly label: string;
  readonly hint: string;
  readonly coverage?: OAuthProviderCoverage;
}

export const AUTH_METHODS: readonly AuthMethodEntry[] = ([
  {
    method: "apikey",
    label: "Use an API key",
    hint: "paste a key from any supported model provider"
  },
  {
    method: "oauth",
    label: "Sign in with a subscription / OAuth",
    hint: "Claude Pro/Max, ChatGPT, Google, Vertex AI, GitHub Copilot, Azure CLI and more providers"
  },
  {
    method: "browser-anthropic",
    label: "Sign in to the Anthropic Console",
    hint: "opens the Anthropic Console in your browser to create an API key (metered), then paste it here"
  },
  {
    method: "gateway",
    label: "Future AGI AI Gateway",
    hint: "one Future AGI Gateway login for 39 frontier models (`omega login --device` or `omega login gateway --key-stdin --gateway-url <url>`)"
  },
  {
    method: "reuse",
    label: "Reuse existing login",
    hint: `use a ${AUTH_MENU_REUSABLE_LOGINS.map(reusableLoginLabel).join(" / ")} login already saved on this machine — instant if one exists`
  }
] satisfies readonly AuthMethodEntry[]).filter((entry) => authMenuOffers({ method: entry.method }));

export const OAUTH_PROVIDER_METHODS: readonly AuthMethodEntry[] = OAUTH_PROVIDER_MENU_ENTRIES.map((entry) => ({
  method: entry.method,
  label: entry.label,
  hint: entry.hint,
  coverage: entry.coverage
}));

/**
 * Order the auth methods when one or more reusable logins were detected on this machine.
 * Keeps "Use an API key" at row 1 (highlighted by default, preserving X03 / bare-Enter safety),
 * and places each detected login as its own explicit-pick row right below it.
 * Detection can reorder only already-offered reuse rows; it cannot create one.
 */
export function orderAuthMethods(
  detectedOffer?: string,
  detectedReusables?: readonly ReusableLoginEntry[]
): readonly AuthMethodEntry[] {
  const reuse = AUTH_METHODS.find((m) => m.method === "reuse");
  const apikey = AUTH_METHODS.find((m) => m.method === "apikey");
  if (reuse === undefined || apikey === undefined) {
    return AUTH_METHODS;
  }
  const offeredEntries = (detectedReusables ?? []).filter((entry) => authMenuOffers({ reuse: entry.vendor }));
  if (offeredEntries.length > 0) {
    const reuseRows: AuthMethodEntry[] = offeredEntries.map((entry) => ({
      method: vendorToReuseMethod(entry.vendor),
      label: reusableLoginEntryLabel(entry),
      hint: reusableLoginEntryHint(entry)
    }));
    return [
      apikey,
      ...reuseRows,
      ...AUTH_METHODS.filter((m) => m.method !== "reuse" && m.method !== "apikey")
    ];
  }
  if (detectedOffer === undefined || detectedOffer.length === 0) {
    return AUTH_METHODS;
  }
  return [
    apikey,
    { ...reuse, label: detectedOffer, hint: "found on this machine — no browser, no key, ready in seconds" },
    ...AUTH_METHODS.filter((m) => m.method !== "reuse" && m.method !== "apikey")
  ];
}

/** Pure key dispatch — exported so the keystroke matrix is testable without mounting Ink. */
export function authOverlayAction(
  ch: string,
  key: AuthKey,
  sel: number,
  count: number,
  methods: readonly AuthMethodEntry[] = AUTH_METHODS,
  /**
   * Has the user typed printable text into this overlay already? `ApiKeyOverlay` (S26) settled this
   * rule for the same reason: "BEFORE any key is typed, a digit 1-9 quick-picks that vendor; once the
   * key has content, digits append … so quick-pick never eats a real keystroke."
   */
  typed = false
): AuthOverlayAction {
  if (key.escape || (key.ctrl === true && ch === "c")) { return { kind: "cancel" }; }
  if (key.ctrl === true || key.meta === true) { return { kind: "noop" }; }
  // One digit key, never the start of a longer read: "3 bugs to fix" typed ahead is text.
  const digit = /^[1-9]$/.test(ch) ? Number(ch) : 0;
  if (!typed && digit >= 1 && digit <= count) {
    const m = methods[digit - 1];
    if (m !== undefined) { return { kind: "choose", method: m.method }; }
  }
  if (key.return) {
    // Typing disarms Enter, exactly as it does on the onboarding chooser: the keystroke that ends a
    // sentence must not also answer a question the user was not looking at.
    if (typed) { return { kind: "refuse" }; }
    const m = methods[sel];
    return m !== undefined ? { kind: "choose", method: m.method } : { kind: "noop" };
  }
  if (key.upArrow && sel > 0) { return { kind: "move", delta: -1 }; }
  if (key.downArrow && sel < count - 1) { return { kind: "move", delta: 1 }; }
  // Paste markers (Ink hands them over as `[200~`) and escape bytes are not the user talking.
  const text = sanitizeStrayPromptText(ch);
  if (text !== undefined) { return { kind: "stray", text }; }
  return { kind: "noop" };
}

/** A word of 16 or more characters. */
const MAY_HOLD_A_KEY = /\S{16,}/u;

export interface AuthOverlayProps extends WithTheme {
  readonly onChoose: (method: AuthMethod) => void;
  /** Text for the API-key field, which is not on screen yet. It may be a key: never show it. */
  readonly onKeyText?: (text: string) => void;
  readonly onCancel?: () => void;
  /**
   * The one-line offer for a login already saved on this machine (`reusableLoginOffer(...)`).
   */
  readonly reusableOffer?: string;
  /** Per-vendor detected reusable logins; each renders as its own row starting at row 1. */
  readonly detectedReusables?: readonly ReusableLoginEntry[];
  /** Text typed here that the menu does not own — handed to the composer draft. */
  readonly onStrayInput?: (text: string) => void;
  /** Backspace or Delete: drop the last character of that same text. */
  readonly onStrayErase?: () => void;
  /**
   * The person opened this menu to sign in, so what is typed at it may be the key: all of it goes here and is never shown.
   * Then `onStrayInput` gets nothing.
   */
  readonly onHeldText?: (text: string) => void;
  /**
   * The menu opened without being asked for (first run, or a sign-in that ended), so the person may be typing a
   * message. A digit or Enter chooses only when it stands alone: the menu was on screen for
   * {@link CONSENT_SHORTCUT_ARM_MS}, and nothing was typed for {@link TYPING_PAUSE_MS} before it and after it. Any
   * other digit is text, and any other Enter does nothing. An arrow key says that the person is choosing.
   * What directly follows the digit is held until a space or a pause: with a space it is a message, without one it
   * may be a key, so the digit of the API-key row then opens the masked field with it.
   */
  readonly openedItself?: boolean;
  /** The message box already holds text, so the person may still be typing it: the menu opens as if it was typed here. */
  readonly typedBefore?: boolean;
  /** Optional initial step (`"main"` default, or `"oauth-providers"` for tests / direct entry). */
  readonly initialStep?: "main" | "oauth-providers";
  /** Terminal width used to keep the bordered menu readable in narrow windows. */
  readonly columns?: number; /** The home of a saved profile, when keys are stored there. */ readonly keyHome?: string;
}

/** A bordered "Log in / add a provider" menu — pick a method or choose an OAuth provider. */
export function AuthOverlay({
  theme,
  onChoose,
  onCancel,
  reusableOffer,
  detectedReusables,
  onStrayInput,
  onStrayErase,
  onHeldText,
  onKeyText,
  openedItself = false,
  typedBefore = false,
  initialStep = "main",
  columns, keyHome
}: AuthOverlayProps) {
  const [step, setStep] = useState<"main" | "oauth-providers">(initialStep);
  const [sel, setSel] = useState(0);
  const [typed, setTypedState] = useState(typedBefore);
  const [refused, setRefused] = useState(false);
  const [leftOut, setLeftOut] = useState(false);
  // Read through refs: burst input can arrive before Ink commits the menu state change.
  const stepRef = useRef<"main" | "oauth-providers">(initialStep);
  const selRef = useRef(0);
  const typedRef = useRef(typedBefore);
  const shownAtRef = useShownAt();
  const pastingRef = useRef(false);
  const handleKey = useRef<(ch: string, key: Key) => void>(() => undefined);
  const setTyped = (value: boolean): void => { typedRef.current = value; setTypedState(value); };
  /** The person moved with the arrows after the menu was on screen. */
  const navigatedRef = useRef(false);
  /** What waits for a pause: a digit or Enter that chooses when nothing follows it, or a read of several characters. `text`: with what came right behind. */
  const waitingRef = useRef<{ readonly timer: ReturnType<typeof setTimeout>; readonly text: string; readonly choice: AuthOverlayAction } | undefined>(undefined);
  /** The API-key field opens: what still comes here belongs to it. */
  const keyFieldRef = useRef(false);
  const strayRef = useRef(onStrayInput);
  strayRef.current = onStrayInput;
  const stopWaiting = (): string => {
    const text = waitingRef.current?.text ?? "";
    clearTimeout(waitingRef.current?.timer);
    waitingRef.current = undefined;
    return text;
  };
  useEffect(() => () => {
    const choice = waitingRef.current?.choice, text = stopWaiting();
    if (text.length === 1 || (choice?.kind === "stray" && !mayHoldKey(choice, text))) { strayRef.current?.(text); }
  }, []);
  const methods = step === "oauth-providers" ? OAUTH_PROVIDER_METHODS : orderAuthMethods(reusableOffer, detectedReusables);
  const act = useRef<(action: AuthOverlayAction) => void>(() => undefined);
  useInput((ch, key) => { handleKey.current(ch, key); });
  /** The digit or Enter was not alone (`more`), or nothing followed it for {@link TYPING_PAUSE_MS}. */
  const settle = useRef<(more: boolean) => void>(() => undefined);
  settle.current = (more) => {
    const choice = waitingRef.current?.choice;
    const text = stopWaiting();
    if (choice === undefined) { return; }
    const mayBeKey = text.length > 1 && !/\s/u.test(text) && choice.kind === "choose" && choice.method === "apikey";
    if (mayBeKey) { onKeyText?.(text.slice(1)); }
    if (mayBeKey || (!more && text.length <= 1)) { act.current(choice); }
    else if (text.length > 0) { act.current({ kind: "stray", text }); }
    else { setTyped(true); }
  };
  const wait = (choice: AuthOverlayAction, text: string): void => {
    stopWaiting(); if (mayHoldKey(choice, text)) { setLeftOut(true); }
    const waiting = {
      choice,
      text,
      // On a busy machine the time can be over while the next key is still unread, so read once more first.
      timer: setTimeout(() => { setImmediate(() => { if (waitingRef.current === waiting) { settle.current(false); } }); }, TYPING_PAUSE_MS),
    };
    waitingRef.current = waiting;
    if (wordIsOver(choice, text)) { settle.current(true); }
  };
  /** Backspace: a digit that has not chosen yet is gone, and nothing is chosen. Of text, it takes the last character. */
  const takeBack = (held: typeof waitingRef.current, erase: { readonly erased: number; readonly text: string }): void => {
    const waiting = held?.text ?? "";
    const typedHere = typedRef.current;
    if (held !== undefined && waiting.length === 0) { settle.current(true); }
    const rest = waiting.slice(0, Math.max(0, waiting.length - erase.erased)) + erase.text;
    if (waiting.length > 0) {
      stopWaiting();
      // It may still be a key, so it waits on. A digit that is left is no choice any more, but for the row of the key
      // field: what comes next may be the key, which the message box would show.
      const keyRow = held?.choice.kind === "choose" && held.choice.method === "apikey";
      if (held !== undefined && rest.length > (keyRow ? 0 : 1)) { wait(held.choice, rest); return; }
    } else if (typedHere) {
      for (let left = erase.erased; left > 0; left -= 1) { onStrayErase?.(); }
    }
    if (rest.length > 0) {
      navigatedRef.current = false;
      act.current({ kind: "stray", text: rest });
    }
  };
  handleKey.current = (ch, key) => {
    const marker = carriesPasteMarker(ch);
    const pastePayload = pastingRef.current || marker;
    if (marker && /\[200~/.test(ch)) { pastingRef.current = true; }
    if (marker && /\[201~/.test(ch)) { pastingRef.current = false; }
    const pastedText = sanitizeStrayPromptText(ch);
    if (marker && pastedText === undefined) { return; }
    setLeftOut(false);
    const plain = pastePayload ? undefined : authOverlayAction(ch, key, 0, 0, []);
    const text = pastePayload ? pastedText : plain?.kind === "stray" ? plain.text : undefined;
    if (keyFieldRef.current) {
      if (text !== undefined) { onKeyText?.(text); }
      return;
    }
    const held = waitingRef.current;
    const erase = pastePayload ? undefined : keptTextErase(ch, key);
    if (erase !== undefined) {
      takeBack(held, erase);
      return;
    }
    if (held !== undefined && held.text.length > 0 && text !== undefined) {
      wait(held.choice, held.text + text);
      return;
    }
    if (held !== undefined) {
      settle.current(true);
      if (keyFieldRef.current) { return; }
    }
    const activeMethods = stepRef.current === "oauth-providers" ? OAUTH_PROVIDER_METHODS : orderAuthMethods(reusableOffer, detectedReusables);
    const pressed: AuthOverlayAction = pastePayload
      ? pastedText !== undefined
        ? { kind: "stray" as const, text: pastedText }
        : { kind: "noop" as const }
      : authOverlayAction(ch, key, selRef.current, activeMethods.length, activeMethods, typedRef.current);
    const onScreen = Date.now() - shownAtRef.current >= CONSENT_SHORTCUT_ARM_MS;
    if (pressed.kind === "choose" && openedItself && !navigatedRef.current && onScreen && terminalQuietBefore() >= TYPING_PAUSE_MS) {
      wait(pressed, key.return ? "" : ch);
      return;
    }
    const early = openedItself && !(navigatedRef.current && onScreen);
    if (pressed.kind === "move" && onScreen) { navigatedRef.current = true; }
    if (pressed.kind === "stray") { navigatedRef.current = false; if (pressed.text.length > 1) { wait(pressed, pressed.text); return; } }
    act.current(early && pressed.kind === "choose" ? key.return ? { kind: "noop" } : { kind: "stray", text: ch } : pressed);
  };
  act.current = (action) => {
    const activeStep = stepRef.current;
    const activeMethods = activeStep === "oauth-providers" ? OAUTH_PROVIDER_METHODS : orderAuthMethods(reusableOffer, detectedReusables);
    if (action.kind === "choose") {
      if (action.method === "oauth") {
        stepRef.current = "oauth-providers";
        selRef.current = 0;
        navigatedRef.current = false;
        setStep("oauth-providers");
        setSel(0);
        setTyped(false);
        setRefused(false);
        return;
      }
      if (openedItself && action.method === "apikey") { keyFieldRef.current = true; }
      onChoose(action.method);
    } else if (action.kind === "move") {
      // Navigating is an unambiguous act of choosing, so it re-arms the digit and Enter keys.
      setTyped(false);
      setRefused(false);
      const next = Math.min(Math.max(0, selRef.current + action.delta), activeMethods.length - 1);
      selRef.current = next;
      setSel(next);
    } else if (action.kind === "cancel") {
      if (activeStep === "oauth-providers") {
        stepRef.current = "main";
        selRef.current = 0;
        setStep("main");
        setSel(0);
        setTyped(false);
        setRefused(false);
      } else {
        onCancel?.();
      }
    } else if (action.kind === "stray") {
      if (onHeldText !== undefined) { setTyped(true); onHeldText(action.text); return; }
      // The message box shows its text. A word this long may be a key, so it does not go there.
      if (regExpTest(MAY_HOLD_A_KEY, action.text)) { setLeftOut(true); return; }
      setTyped(true);
      onStrayInput?.(action.text);
    } else if (action.kind === "refuse") {
      setRefused(true);
    }
  };
  const selected = methods[sel] ?? methods[0]!;
  const selectedVendor = step === "oauth-providers" ? oauthMethodToVendor(selected.method) : undefined;
  const availableMethodsLine =
    step === "oauth-providers" && selected.method === "claude-code"
      ? `available for anthropic: ${providerSignInMethods("anthropic").map((m) => m.label).join(" · ")}`
      : selectedVendor !== undefined
        ? `available for ${selectedVendor}: ${providerSignInMethods(selectedVendor).map((m) => m.label).join(" · ")}`
        : undefined;
  const coverageLines = selected.coverage === undefined
    ? []
    : [
        `connects: ${selected.coverage.connection} · models: ${selected.coverage.modelList}`,
        `works: chat · tools: ${selected.coverage.tools} · images: ${selected.coverage.images}`,
        `limits: ${selected.coverage.limits}`
      ];
  const width = boundedOverlayWidth(columns, 114);
  const contentWidth = width === undefined ? undefined : Math.max(8, width - 4);
  const clip = (text: string, reserve = 0): string => contentWidth === undefined
    ? text
    : truncateText(text, Math.max(1, contentWidth - reserve));
  const footer = typed
    ? `↑/↓ select · enter choose · esc ${step === "oauth-providers" ? "back" : "cancel"}`
    : `↑/↓ select · 1-${methods.length} quick-pick · enter choose · esc ${step === "oauth-providers" ? "back" : "cancel"}`;

  return (
    <Box borderStyle="round" borderColor={theme.glow} backgroundColor={theme.panel} flexDirection="column" paddingX={1} {...(width !== undefined ? { width } : {})}>
      <Text bold color={theme.accent} wrap="truncate-end">
        {clip(step === "oauth-providers" ? "sign in with a subscription / OAuth" : "log in / add a provider")}
      </Text>
      <Box flexDirection="column" marginTop={1}>
        {methods.map((m, i) => {
          const active = sel === i;
          return (
            <Text key={m.method}>
              <Text color={active ? theme.accentBright : theme.dim}>{active ? "▸ " : "  "}</Text>
              <Text color={active ? theme.accentBright : theme.text} bold={active} inverse={active} wrap="truncate-end">{` ${i + 1}. ${clip(m.label, 6)} `}</Text>
            </Text>
          );
        })}
      </Box>
      {/* One contextual line for the highlighted method — keeps rows short (no per-row wrapping). */}
      <Box marginTop={1} flexDirection="column">
        <Text color={theme.muted} wrap="truncate-end">{clip(selected.hint)}</Text>
        {availableMethodsLine !== undefined ? (
          <Text color={theme.dim} wrap="truncate-end">{clip(availableMethodsLine)}</Text>
        ) : null}
        {coverageLines.map((line) => (
          <Text key={line} color={theme.dim} wrap="truncate-end">{clip(line)}</Text>
        ))}
      </Box>
      {/* Where it lands + the OTHER login. This overlay authenticates a MODEL VENDOR. Org/account
          sign-in (email one-time code or --password) is `omega account login` and writes account.json. */}
      <Box marginTop={1} flexDirection="column">
        <Text color={theme.dim} wrap="truncate-end">{clip(keyHome === undefined ? "stored ~/.omega/connect.json (0600, or $OMEGA_HOME) · /logout drops it" : `stored ${keyHome}/connect.json (0600) · /logout drops it`)}</Text>
        <Text color={theme.dim} wrap="truncate-end">{clip("org/account is separate: omega account login (email code or --password)")}</Text>
      </Box>
      {leftOut ? (
        <Box marginTop={1}>
          <Text color={theme.warn} wrap="wrap">{"that text is not kept, because it may hold an API key. to enter a key, choose \"Use an API key\" first"}</Text>
        </Box>
      ) : typed ? (
        <Box marginTop={1}>
          <Text color={refused ? theme.warn : theme.muted} wrap="truncate-end">{clip(refused
            ? "you were typing, so Enter did not choose — press ↑/↓ to pick a way to log in"
            : onHeldText !== undefined
              ? "what you typed is not shown · ↑/↓, then \"Use an API key\" puts it into the key field"
              : "your typing is kept for your message · press ↑/↓ to pick a way to log in")}</Text>
        </Box>
      ) : null}
      <Box marginTop={1}>
        <Text color={theme.dim} wrap="truncate-end">{clip(footer)}</Text>
      </Box>
    </Box>
  );
}

interface TermsKey {
  readonly escape?: boolean;
  readonly ctrl?: boolean;
  readonly meta?: boolean;
}

/**
 * Pure key dispatch for {@link SubscriptionTermsCard}: `y` acknowledges; `n`, Esc and Ctrl-C go back;
 * every other key, Enter included, does nothing — an acknowledgment is never the stray Enter that chose
 * the menu row.
 */
export function subscriptionTermsAction(ch: string, key: TermsKey, armed = true): "accept" | "decline" | "noop" {
  if (key.escape === true || (key.ctrl === true && ch === "c")) { return "decline"; }
  if (key.ctrl === true || key.meta === true) { return "noop"; }
  if (ch === "n" || ch === "N") { return "decline"; }
  if (!armed) { return "noop"; }
  if (ch === "y" || ch === "Y") { return "accept"; }
  return "noop";
}

/** Props of {@link SubscriptionTermsCard}. */
export interface SubscriptionTermsCardProps extends WithTheme {
  /** The vendor-specific terms notice, one unwrapped paragraph; the card wraps it. */
  readonly notice: string;
  /** Optional vendor id so the card heading names the exact provider whose terms are shown. */
  readonly vendor?: string; /** The home of a saved profile, when the acknowledgment is saved there. */ readonly keyHome?: string;
  readonly onAccept: () => void;
  readonly onDecline: () => void;
}

/**
 * Subscription/OAuth terms card asked inside the TUI before opening the browser or device flow.
 * Shows ONLY the selected vendor's own terms notice. One answer per card.
 */
export function SubscriptionTermsCard({ theme, notice, vendor, keyHome, onAccept, onDecline }: SubscriptionTermsCardProps) {
  const answered = useRef(false);
  const shownAtRef = useRef(Date.now());
  useInput((ch, inkKey) => {
    if (answered.current) { return; }
    const key = asConsentKey(inkKey);
    const armed = consentShortcutsArmed({
      shownMs: Date.now() - shownAtRef.current,
      strayText: false,
      arrivalBarrier: false
    });
    const action = subscriptionTermsAction(ch, key, armed);
    if (action === "accept") { answered.current = true; onAccept(); }
    else if (action === "decline") { answered.current = true; onDecline(); }
  });
  const vendorLabel =
    vendor !== undefined ? (CONNECT_OAUTH_PROVIDERS[vendor as ConnectVendor]?.label ?? vendor) : undefined;
  const heading = vendorLabel !== undefined ? `subscription login terms · ${vendorLabel}` : "subscription login terms";
  return (
    <Box borderStyle="round" borderColor={theme.warn} backgroundColor={theme.panel} flexDirection="column" paddingX={1}>
      <Text bold color={theme.warn}>{heading}</Text>
      <Box marginTop={1}>
        <Text color={theme.text}>{`⚠ ${notice}`}</Text>
      </Box>
      <Box marginTop={1}>
        <Text color={theme.muted}>{`your acknowledgment is saved in ${keyHome === undefined ? "~/.omega/connect.json (or $OMEGA_HOME)" : `${keyHome}/connect.json`}; later logins for this vendor do not ask again`}</Text>
      </Box>
      <Box marginTop={1}>
        <Text color={theme.dim}>{"y acknowledge and continue · n or esc go back"}</Text>
      </Box>
    </Box>
  );
}

/** Text that waits and has a word that may be a key: it is said at once that it is left out. */
function mayHoldKey(choice: AuthOverlayAction, text: string): boolean {
  return choice.kind === "stray" && regExpTest(MAY_HOLD_A_KEY, text);
}

/** Behind a digit, any space says that a message is typed. Other text waits for the end of its last word, which may come in parts. */
function wordIsOver(choice: AuthOverlayAction, text: string): boolean {
  return regExpTest(choice.kind === "stray" ? /\s$/u : /\s/u, text);
}
