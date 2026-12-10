import { Box, Text, useInput } from "ink";
import { useRef, useState } from "react";
import type { WithTheme } from "../types.js";
import { sanitizeStrayPromptText } from "../terminal-input.js";
import { reusableLoginLabel } from "../../reusable-login.js";
import { AUTH_MENU_REUSABLE_LOGINS, authMenuOffers, type AuthMethod } from "../auth-menu-offers.js";

// The menu and import guidance share a non-UI rule; retain the existing public import path.
export { AUTH_MENU_REUSABLE_LOGINS, authMenuOffers, type AuthMethod, type AuthMenuEntry } from "../auth-menu-offers.js";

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
 * The order (X03): the API key first and highlighted — it works for every supported provider, it is
 * the fully supported path (`omega setup` calls it the recommended one), and it opens no browser and
 * asks no terms question. Then the Anthropic Console (a browser page, for an API key).
 * The shared rule hides both ChatGPT (Codex) entry points until proven end to end (OT-FIX-TUI-2-b).
 * A detected store cannot restore a hidden method or change the supported default ordering.
 */
export interface AuthMethodEntry {
  readonly method: AuthMethod;
  readonly label: string;
  readonly hint: string;
}

export const AUTH_METHODS: readonly AuthMethodEntry[] = ([
  { method: "apikey", label: "Use an API key", hint: "paste a key from any supported model provider — recommended, fully supported" },
  // F-L04-03: Omega has no Claude plan sign-in. This opens the Anthropic Console for a metered API key;
  // a Claude subscription is used through Claude Code itself (`omega code-worker chat --provider claude-code`).
  { method: "browser-anthropic", label: "Sign in to the Anthropic Console", hint: "opens the Anthropic Console in your browser to create an API key (metered), then paste it here" },
  { method: "reuse", label: "Reuse existing login", hint: `use a ${AUTH_MENU_REUSABLE_LOGINS.map(reusableLoginLabel).join(" / ")} login already saved on this machine — instant if one exists` }
] satisfies readonly AuthMethodEntry[]).filter((entry) => authMenuOffers({ method: entry.method }));

/**
 * WOW-5 — the order when a login store was actually FOUND on this machine.
 *
 * Detection can reorder only an already-offered reuse row; it cannot create one. Today the shared rule
 * offers no reusable login, so even a detected Codex store leaves API key first and Console second.
 * If reuse is proven and offered later, it stays below the recommended API-key action.
 *
 * Pure, so the ordering contract is tested without a filesystem or an Ink mount.
 */
export function orderAuthMethods(detectedOffer?: string): readonly AuthMethodEntry[] {
  if (detectedOffer === undefined || detectedOffer.length === 0) {
    return AUTH_METHODS;
  }
  const reuse = AUTH_METHODS.find((m) => m.method === "reuse");
  const apikey = AUTH_METHODS.find((m) => m.method === "apikey");
  if (reuse === undefined || apikey === undefined) {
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
  const digit = Number.parseInt(ch, 10);
  if (!typed && Number.isInteger(digit) && digit >= 1 && digit <= count) {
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
  // A digit AFTER typing is part of what is being typed, not a menu choice — measured: typing
  // `/getstarted 4` into this menu fired auth method 4 and opened a browser, with the rest of the
  // line discarded. Digits reach here only once `typed` is set, which is what makes that safe.
  // Paste markers (Ink hands them over as `[200~`) and escape bytes are not the user talking.
  const text = sanitizeStrayPromptText(ch);
  if (text !== undefined) { return { kind: "stray", text }; }
  return { kind: "noop" };
}

export interface AuthOverlayProps extends WithTheme {
  readonly onChoose: (method: AuthMethod) => void;
  readonly onCancel?: () => void;
  /**
   * The one-line offer for a login already saved on this machine (`reusableLoginOffer(...)`). Present
   * ⇒ an offered reuse row moves below the API key. A hidden row stays hidden; absent keeps the default.
   */
  readonly reusableOffer?: string;
  /** Text typed here that the menu does not own — handed to the composer draft. */
  readonly onStrayInput?: (text: string) => void;
}

/** A bordered "Log in / add a provider" menu — pick a method; `browser` triggers the real OAuth flow. */
export function AuthOverlay({ theme, onChoose, onCancel, reusableOffer, onStrayInput }: AuthOverlayProps) {
  const [sel, setSel] = useState(0);
  const [typed, setTypedState] = useState(false);
  const [refused, setRefused] = useState(false);
  // Read through a ref: the stray letters and the Enter behind them can land inside one commit.
  const typedRef = useRef(false);
  const setTyped = (value: boolean): void => { typedRef.current = value; setTypedState(value); };
  const methods = orderAuthMethods(reusableOffer);
  useInput((ch, key) => {
    const action = authOverlayAction(ch, key, sel, methods.length, methods, typedRef.current);
    if (action.kind === "choose") { onChoose(action.method); }
    else if (action.kind === "move") {
      // Navigating is an unambiguous act of choosing, so it re-arms the digit and Enter keys.
      setTyped(false);
      setRefused(false);
      setSel((s) => Math.min(Math.max(0, s + action.delta), methods.length - 1));
    }
    else if (action.kind === "cancel") { onCancel?.(); }
    else if (action.kind === "stray") { setTyped(true); onStrayInput?.(action.text); }
    else if (action.kind === "refuse") { setRefused(true); }
  });
  const selected = methods[sel] ?? methods[0]!;
  return (
    <Box borderStyle="round" borderColor={theme.glow} backgroundColor={theme.panel} flexDirection="column" paddingX={1}>
      <Text bold color={theme.accent}>{"log in / add a provider"}</Text>
      <Box flexDirection="column" marginTop={1}>
        {methods.map((m, i) => {
          const active = sel === i;
          return (
            <Text key={m.method}>
              <Text color={active ? theme.accentBright : theme.dim}>{active ? "▸ " : "  "}</Text>
              <Text color={active ? theme.accentBright : theme.text} bold={active} inverse={active}>{` ${i + 1}. ${m.label} `}</Text>
            </Text>
          );
        })}
      </Box>
      {/* One contextual line for the highlighted method — keeps rows short (no per-row wrapping). */}
      <Box marginTop={1}>
        <Text color={theme.muted}>{selected.hint}</Text>
      </Box>
      {/* Where it lands + the OTHER login. This overlay authenticates a MODEL VENDOR. Org/account
          sign-in (email one-time code or --password) is `omega account login` and writes account.json. */}
      <Box marginTop={1} flexDirection="column">
        <Text color={theme.dim}>{"stored ~/.omega/connect.json (0600, or $OMEGA_HOME) · /logout drops it"}</Text>
        <Text color={theme.dim}>{"org/account is separate: omega account login (email code or --password)"}</Text>
      </Box>
      {/* The digit quick-pick has always worked here and was never advertised; a menu that hides its
          own fastest key is a menu people arrow through. */}
      {typed ? (
        <Box marginTop={1}>
          <Text color={refused ? theme.warn : theme.muted}>{refused
            ? "you were typing, so Enter did not choose — press ↑/↓ to pick a way to log in"
            : "your typing is kept for your message · press ↑/↓ to pick a way to log in"}</Text>
        </Box>
      ) : null}
      <Box marginTop={1}>
        <Text color={theme.dim}>{typed
          ? "↑/↓ select · enter choose · esc cancel"
          : `↑/↓ select · 1-${methods.length} quick-pick · enter choose · esc cancel`}</Text>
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
export function subscriptionTermsAction(ch: string, key: TermsKey): "accept" | "decline" | "noop" {
  if (key.escape === true || (key.ctrl === true && ch === "c")) { return "decline"; }
  if (key.ctrl === true || key.meta === true) { return "noop"; }
  if (ch === "y" || ch === "Y") { return "accept"; }
  if (ch === "n" || ch === "N") { return "decline"; }
  return "noop";
}

/** Props of {@link SubscriptionTermsCard}. */
export interface SubscriptionTermsCardProps extends WithTheme {
  /** The terms notice, one unwrapped paragraph (`SUBSCRIPTION_TERMS_NOTICE`); the card wraps it. */
  readonly notice: string;
  readonly onAccept: () => void;
  readonly onDecline: () => void;
}

/**
 * X03 — the subscription terms, asked inside the TUI before the ChatGPT browser login opens anything.
 * It stands in for the CLI's "Type 'yes'" question, and the notice wraps to the terminal: the card is as
 * wide as the screen and the paragraph wraps inside it. One answer per card.
 */
export function SubscriptionTermsCard({ theme, notice, onAccept, onDecline }: SubscriptionTermsCardProps) {
  const answered = useRef(false);
  useInput((ch, key) => {
    if (answered.current) { return; }
    const action = subscriptionTermsAction(ch, key);
    if (action === "accept") { answered.current = true; onAccept(); }
    else if (action === "decline") { answered.current = true; onDecline(); }
  });
  return (
    <Box borderStyle="round" borderColor={theme.warn} backgroundColor={theme.panel} flexDirection="column" paddingX={1}>
      <Text bold color={theme.warn}>{"subscription login terms"}</Text>
      <Box marginTop={1}>
        <Text color={theme.text}>{`⚠ ${notice}`}</Text>
      </Box>
      <Box marginTop={1}>
        <Text color={theme.muted}>{"your acknowledgment is saved in ~/.omega/connect.json (or $OMEGA_HOME); later subscription logins do not ask again"}</Text>
      </Box>
      <Box marginTop={1}>
        <Text color={theme.dim}>{"y acknowledge and open the browser · n or esc go back"}</Text>
      </Box>
    </Box>
  );
}
