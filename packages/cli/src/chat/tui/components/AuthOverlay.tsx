import { Box, Text, useInput, type Key } from "ink";
import { useEffect, useRef, useState } from "react";
import { useLiveState } from "../live-state.js"; import { useShownAt } from "../use-shown-at.js";
import type { WithTheme } from "../types.js";
import { carriesPasteMarker, sanitizeStrayPromptText } from "../terminal-input.js";
import type { ReusableLoginEntry, ReusableLoginVendor } from "../../reusable-login.js";
import { OAUTH_PROVIDER_MENU_ENTRIES, OWN_ADDRESS, authMenuOffers, vendorToReuseMethod, type AuthMethod } from "../auth-menu-offers.js";
import { CONNECT_OAUTH_PROVIDERS } from "../../../connect/providers.js";
import type { ConnectVendor } from "../../../connect/store.js";
import { regExpTest } from "../../../own-fields.js";
import { CONSENT_SHORTCUT_ARM_MS, consentShortcutsArmed } from "../consent-gesture.js"; import { notYet } from "./approval-keys.js";
import { asConsentKey, isPasteText, mayStillBeHeld, terminalQuietBefore, wasPressedAgain } from "../terminal-input-guard.js";
import { TYPING_PAUSE_MS } from "../typing-pause.js";
import { CHOICE_HINT, markOf } from "./choice-hint.js";
import { PickList } from "./PickList.js";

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

/** One way to connect, as a line. */
export interface AuthMethodEntry {
  readonly method: AuthMethod;
  readonly label: string;
  /** Beside it: what has to be there first. */
  readonly hint?: string;
}

/** A model server that runs on this computer now. */
export interface LocalServer {
  readonly vendor: string;
  readonly label: string;
}

/** A program whose login can be used, as people call it, and what the login is. */
const FOUND_WORDS: Readonly<Record<ReusableLoginVendor, readonly [name: string, login: string]>> = {
  codex: ["Codex", "your ChatGPT plan"],
  "claude-code": ["Claude Code", "your Claude plan"],
  "github-copilot": ["GitHub Copilot", "from your editor"],
};

const withoutPlace = (label: string): string => label.replace(/ \(local\)$/u, "");

/** The ways that can work on this computer: found logins and model servers only when they are there, by name. */
export function connectMethods(
  found: readonly ReusableLoginEntry[] = [],
  servers: readonly LocalServer[] = [],
): readonly AuthMethodEntry[] {
  const logins = found.filter((entry) => authMenuOffers({ reuse: entry.vendor }));
  const namesOf = (names: readonly string[]): string => names.join(", ");
  return [
    { method: "oauth", label: "Sign in with ChatGPT, Claude or another account" },
    { method: "apikey", label: "Paste an API key" },
    ...(logins.length > 0
      ? [{
          method: logins.length === 1 ? vendorToReuseMethod(logins[0]!.vendor) : ("reuse" as const),
          label: `Use a login found on this computer: ${namesOf(logins.map((entry) => FOUND_WORDS[entry.vendor][0]))}`,
        }]
      : []),
    ...(servers.length > 0
      ? [{
          method: `local:${servers.length === 1 ? servers[0]!.vendor : ""}` as const,
          label: `Use a model on this computer: ${namesOf(servers.map((server) => withoutPlace(server.label)))}`,
        }]
      : []),
    { method: "own-address", label: OWN_ADDRESS },
    { method: "gateway", label: "Future AGI gateway" },
  ];
}

/** The plans that most people have stand first, the others follow by name. */
const PLANS_FIRST: readonly AuthMethod[] = ["oauth-openai", "oauth-anthropic", "claude-code", "oauth-google", "oauth-github-copilot"];
const PLAN_WORDS: Partial<Record<AuthMethod, { readonly label?: string; readonly hint?: string }>> = {
  "oauth-anthropic": { label: "Claude Pro / Max" },
  "claude-code": { label: "Claude Pro / Max, through Claude Code", hint: "needs the claude program on this computer" },
  "oauth-azure": { hint: "run az login first" },
  "oauth-vertex": { hint: "run gcloud auth application-default login first" },
};

/** The plans to sign in with, and the page where Anthropic makes keys, which opens in the browser too. */
export const PLAN_METHODS: readonly AuthMethodEntry[] = [
  ...OAUTH_PROVIDER_MENU_ENTRIES.map((entry): AuthMethodEntry => ({ method: entry.method, label: entry.label, ...PLAN_WORDS[entry.method] }))
    .sort((one, other) => rankOf(one.method) - rankOf(other.method) || one.label.localeCompare(other.label, "en")),
  { method: "browser-anthropic", label: "Anthropic Console", hint: "makes an API key in the browser, to paste here" },
];

function rankOf(method: AuthMethod): number {
  const at = PLANS_FIRST.indexOf(method);
  return at < 0 ? PLANS_FIRST.length : at;
}

/** Pure key dispatch — exported so the keystroke matrix is testable without mounting Ink. */
export function authOverlayAction(
  ch: string,
  key: AuthKey,
  sel: number,
  count: number,
  methods: readonly AuthMethodEntry[] = connectMethods(),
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
  if (key.upArrow) { return { kind: "move", delta: -1 }; }
  if (key.downArrow) { return { kind: "move", delta: 1 }; }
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
  /** The logins of other programs that were found on this computer. */
  readonly detectedReusables?: readonly ReusableLoginEntry[];
  /** The model servers that run on this computer now. One that answers later adds its line, and the mark stays where it is. */
  readonly localServers?: readonly LocalServer[];
  /** Text typed here that the menu does not own — handed to the composer draft. */
  readonly onStrayInput?: (text: string) => void;
  /** Enter behind typed text sends that message, which waits for the model then. False: there is nothing to send. */
  readonly onSend?: () => boolean;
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
  /** The way that was chosen before and led back here: its line is marked, a plan in the list of plans. */
  readonly startAt?: AuthMethod;
  readonly columns?: number;
  readonly terminalRows?: number;
}

/** The login menu, or the `picked` method of it at once, for a person who has chosen it on another card. */
export function AuthOverlay({ picked, ...menu }: AuthOverlayProps & { readonly picked?: AuthMethod | undefined }) {
  return picked === undefined ? <AuthMenu {...menu} /> : <PickedMethod take={() => menu.onChoose(picked)} />;
}

function PickedMethod({ take }: { readonly take: () => void }) {
  useEffect(take, []);
  return null;
}

type MenuStep = "main" | "plans" | "logins" | "servers";

/** The ways to connect a model. A plan, one of several found logins and one of several servers are chosen from a list of their own. */
function AuthMenu({
  theme,
  onChoose,
  onCancel,
  detectedReusables = [],
  localServers = [],
  onStrayInput,
  onSend,
  onKeyText,
  openedItself = false,
  typedBefore = false,
  startAt = "oauth",
  columns,
  terminalRows,
}: AuthOverlayProps) {
  const startsAtPlan = PLAN_METHODS.some((entry) => entry.method === startAt);
  const startMark = startsAtPlan ? "oauth" : startAt;
  const [step, setStep] = useState<MenuStep>(startsAtPlan ? "plans" : "main");
  const [marked, setMarked] = useState<AuthMethod>(startMark);
  const [typed, setTypedState] = useState(typedBefore);
  const [refused, setRefused] = useState(false);
  const [isSent, setSent] = useState(false);
  const [tooEarly, setTooEarly] = useState<string | undefined>(undefined);
  const [leftOut, setLeftOut] = useState(false);
  // Read through refs: burst input can arrive before Ink commits the menu state change.
  const markedRef = useRef<AuthMethod>(startMark);
  const typedRef = useRef(typedBefore);
  const shownAtRef = useShownAt();
  const pastingRef = useRef(false);
  const handleKey = useRef<(ch: string, key: Key) => void>(() => undefined);
  const setTyped = (value: boolean): void => { typedRef.current = value; setTypedState(value); };
  /** The person moved with the arrows after the menu was on screen. */
  const navigatedRef = useRef(false);
  /** A digit or Enter that chooses when nothing follows it. `text`: the digit and what came right behind it. */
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
    const text = stopWaiting();
    if (text.length === 1) { strayRef.current?.(text); }
  }, []);
  const methods = connectMethods(detectedReusables, localServers);
  /** A line that comes or goes above the marked one does not move the mark. */
  const indexOf = (method: AuthMethod): number => Math.max(0, methods.findIndex((entry) => entry.method === method));
  const act = useRef<(action: AuthOverlayAction) => void>(() => undefined);
  useInput((ch, key) => { handleKey.current(ch, key); }, { isActive: step === "main" });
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
    stopWaiting();
    const waiting = {
      choice,
      text,
      // On a busy machine the time can be over while the next key is still unread, so read once more first.
      timer: setTimeout(() => { setImmediate(() => { if (waitingRef.current === waiting) { settle.current(false); } }); }, TYPING_PAUSE_MS),
    };
    waitingRef.current = waiting;
  };
  handleKey.current = (ch, key) => {
    const marker = carriesPasteMarker(ch);
    const pastePayload = pastingRef.current || marker;
    if (marker && /\[200~/.test(ch)) { pastingRef.current = true; }
    if (marker && /\[201~/.test(ch)) { pastingRef.current = false; }
    const pastedText = sanitizeStrayPromptText(ch);
    if (marker && pastedText === undefined) { return; }
    setLeftOut(false);
    setTooEarly(undefined);
    const plain = pastePayload ? undefined : authOverlayAction(ch, key, 0, 0, []);
    const text = pastePayload ? pastedText : plain?.kind === "stray" ? plain.text : undefined;
    if (keyFieldRef.current) {
      if (text !== undefined) { onKeyText?.(text); }
      return;
    }
    const held = waitingRef.current;
    if (held !== undefined && held.text.length > 0 && text !== undefined) {
      wait(held.choice, held.text + text);
      if (/\s/u.test(text)) { settle.current(true); }
      return;
    }
    if (held !== undefined && held.text.length === 0 && key.return) {
      wait(held.choice, ""); // Enter pressed again is no typing: the last one of them chooses
      return;
    }
    if (held !== undefined) {
      settle.current(true);
      if (keyFieldRef.current) { return; }
    }
    const pressed: AuthOverlayAction = pastePayload
      ? pastedText !== undefined
        ? { kind: "stray" as const, text: pastedText }
        : { kind: "noop" as const }
      : authOverlayAction(ch, key, indexOf(markedRef.current), methods.length, methods, typedRef.current);
    const onScreen = consentShortcutsArmed({ shownMs: Date.now() - shownAtRef.current, keyHeld: mayStillBeHeld(), again: wasPressedAgain() });
    if (pressed.kind === "choose" && onScreen && wasPressedAgain()) {
      act.current(pressed);
      return;
    }
    if (pressed.kind === "choose" && openedItself && !navigatedRef.current && onScreen && terminalQuietBefore() >= TYPING_PAUSE_MS) {
      wait(pressed, key.return ? "" : ch);
      return;
    }
    const early = openedItself && !(navigatedRef.current && onScreen);
    if (pressed.kind === "move" && onScreen) { navigatedRef.current = true; }
    if (pressed.kind === "stray") { navigatedRef.current = false; }
    if (early && pressed.kind === "choose" && key.return) { setTooEarly(notYet("Enter", mayStillBeHeld() ? CONSENT_SHORTCUT_ARM_MS : 0)); }
    act.current(early && pressed.kind === "choose" ? key.return ? { kind: "noop" } : { kind: "stray", text: ch } : pressed);
  };
  act.current = (action) => {
    if (action.kind === "choose") {
      const list = action.method === "oauth" ? "plans" : action.method === "reuse" ? "logins" : action.method === "local:" ? "servers" : undefined;
      if (list !== undefined) {
        markedRef.current = action.method;
        setMarked(action.method);
        setTyped(false);
        setRefused(false);
        setStep(list);
        return;
      }
      if (openedItself && action.method === "apikey") { keyFieldRef.current = true; }
      onChoose(action.method);
    } else if (action.kind === "move") {
      // Navigating is an unambiguous act of choosing, so it re-arms the digit and Enter keys.
      setTyped(false);
      setRefused(false);
      const next = methods[(indexOf(markedRef.current) + action.delta + methods.length) % methods.length]!.method;
      markedRef.current = next;
      setMarked(next);
    } else if (action.kind === "cancel") {
      onCancel?.();
    } else if (action.kind === "stray") {
      // The message box shows its text. A word this long may be a key, so it does not go there.
      if (regExpTest(MAY_HOLD_A_KEY, action.text)) { setLeftOut(true); return; }
      setTyped(true);
      setSent(false);
      onStrayInput?.(action.text);
    } else if (action.kind === "refuse") {
      if (onSend?.() === true) {
        setTyped(false);
        setRefused(false);
        setSent(true);
        navigatedRef.current = false;
        shownAtRef.current = Date.now(); // the next Enter is an answer once the list has stood for a moment again
      } else setRefused(true);
    }
  };
  const width = Math.max(8, Math.min((columns ?? 80) - 2, 100));

  if (step !== "main") {
    const entries: readonly AuthMethodEntry[] = step === "plans"
      ? PLAN_METHODS
      : step === "logins"
        ? detectedReusables.map((entry) => ({ method: vendorToReuseMethod(entry.vendor), label: FOUND_WORDS[entry.vendor][0], hint: FOUND_WORDS[entry.vendor][1] }))
        : localServers.map((server) => ({ method: `local:${server.vendor}` as const, label: withoutPlace(server.label) }));
    return (
      <PickList
        key={step}
        theme={theme}
        title={step === "plans" ? "Which account do you have?" : step === "logins" ? "Which login?" : "Which one?"}
        rows={entries.map((entry) => ({ id: entry.method, words: entry.label, ...(entry.hint !== undefined ? { more: entry.hint } : {}) }))}
        {...(terminalRows !== undefined ? { terminalRows } : {})}
        {...(columns !== undefined ? { columns } : {})}
        startAt={startAt}
        onPick={(id) => { onChoose(id as AuthMethod); return "closed"; }}
        onBack={() => setStep("main")}
      />
    );
  }
  const at = indexOf(marked);
  return (
    <Box flexDirection="column" marginTop={1} paddingX={1} width={width + 2}>
      <Text bold color={theme.text}>{"Connect a model"}</Text>
      <Box flexDirection="column" marginTop={1}>
        {methods.map((entry, index) => (
          <Text key={entry.method} wrap="truncate-end">
            <Text color={theme.accentBright}>{markOf(index === at)}</Text>
            <Text color={theme.text} bold={index === at}>{entry.label}</Text>
          </Text>
        ))}
      </Box>
      {leftOut ? (
        <Text color={theme.warn} wrap="wrap">{"That may be a key, so it was not kept. Choose \"Paste an API key\" first."}</Text>
      ) : typed ? (
        <Text color={refused ? theme.warn : theme.muted} wrap="wrap">{refused
          ? "You were typing, so Enter chose nothing. Press Down or Up, then Enter."
          : onSend === undefined ? "What you type goes into your message." : "What you type is your message. Enter sends it."}</Text>
      ) : isSent ? (
        <Text color={theme.muted} wrap="wrap">{"Your message goes out after this."}</Text>
      ) : null}
      <Box marginTop={1}>
        <Text color={tooEarly === undefined ? theme.dim : theme.warn} wrap="truncate-end">{tooEarly ?? CHOICE_HINT}</Text>
      </Box>
    </Box>
  );
}

interface TermsKey {
  readonly return?: boolean;
  readonly upArrow?: boolean;
  readonly downArrow?: boolean;
  readonly escape?: boolean;
  readonly ctrl?: boolean;
  readonly meta?: boolean;
}

/**
 * Pure key dispatch for {@link SubscriptionTermsCard}: Enter takes the marked line (`onYes`: it is the yes), Esc and Ctrl-C go back, and
 * so do `y` and `n` from before. A yes counts only when the card has been there for a moment: an acknowledgment is never the stray Enter
 * that chose the menu row.
 */
export function subscriptionTermsAction(ch: string, key: TermsKey, armed = true, onYes = true): "accept" | "decline" | "move" | "noop" {
  if (key.escape === true || (key.ctrl === true && ch === "c")) { return "decline"; }
  if (key.ctrl === true || key.meta === true) { return "noop"; }
  if (key.upArrow === true || key.downArrow === true) { return "move"; }
  if (ch === "n" || ch === "N" || (key.return === true && !onYes)) { return "decline"; }
  if (!armed) { return "noop"; }
  if (ch === "y" || ch === "Y" || key.return === true) { return "accept"; }
  return "noop";
}

/** Props of {@link SubscriptionTermsCard}. */
export interface SubscriptionTermsCardProps extends WithTheme {
  /** The vendor-specific terms notice, one unwrapped paragraph; the card wraps it. */
  readonly notice: string;
  /** Optional vendor id so the card heading names the exact provider whose terms are shown. */
  readonly vendor?: string;
  readonly onAccept: () => void;
  readonly onDecline: () => void;
}

/**
 * Subscription/OAuth terms card asked inside the TUI before opening the browser or device flow.
 * Shows ONLY the selected vendor's own terms notice. One answer per card.
 */
export function SubscriptionTermsCard({ theme, notice, vendor, onAccept, onDecline }: SubscriptionTermsCardProps) {
  const answered = useRef(false);
  const shownAtRef = useRef(Date.now());
  /** Why the last key did not answer. */
  const [tooEarly, setTooEarly] = useState<string | undefined>(undefined);
  const [onYes, setOnYes, liveOnYes] = useLiveState(true);
  useInput((ch, inkKey) => {
    if (answered.current || isPasteText()) { return; }
    const key = asConsentKey(inkKey);
    const armed = consentShortcutsArmed({ shownMs: Date.now() - shownAtRef.current, keyHeld: mayStillBeHeld(), again: wasPressedAgain() });
    const action = subscriptionTermsAction(ch, key, armed, liveOnYes());
    setTooEarly(action === "noop" && subscriptionTermsAction(ch, key, true, liveOnYes()) !== "noop" ? notYet(key.return === true ? "Enter" : ch, mayStillBeHeld() ? CONSENT_SHORTCUT_ARM_MS : 0) : undefined);
    if (action === "move") { setOnYes(key.upArrow === true); return; }
    if (action === "accept") { answered.current = true; onAccept(); }
    else if (action === "decline") { answered.current = true; onDecline(); }
  });
  const vendorLabel =
    vendor !== undefined ? (CONNECT_OAUTH_PROVIDERS[vendor as ConnectVendor]?.label ?? vendor) : undefined;
  return (
    <Box flexDirection="column" marginTop={1} paddingX={1}>
      <Text bold color={theme.text}>{vendorLabel !== undefined ? `Before you sign in: ${vendorLabel}` : "Before you sign in"}</Text>
      <Box marginTop={1}>
        <Text color={theme.text}>{notice}</Text>
      </Box>
      <Box marginTop={1} flexDirection="column">
        {["Yes, go on", "No, go back"].map((words, index) => (
          <Text key={words} color={theme.text} bold={onYes === (index === 0)}>{`${markOf(onYes === (index === 0))}${words}`}</Text>
        ))}
      </Box>
      <Box marginTop={1}>
        <Text color={tooEarly === undefined ? theme.dim : theme.warn}>{tooEarly ?? CHOICE_HINT}</Text>
      </Box>
    </Box>
  );
}
