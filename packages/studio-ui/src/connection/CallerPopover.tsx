// What this sign-in may and may not do (omega serve), in one popover: one concern. The server says what THIS caller may do: info.caller.may
// lists the abilities the front's authorization decision allows (the same decision each operation goes through); every other ability is
// listed under "You can't", with the reason of a refusal this page has met (a 403, kept by refusals-seen.ts). A server that does not say
// (no `may`) leaves "You can" to the capabilities it advertises and "You can't" to the refusals met. The popover is about who you are: the
// title names the caller (info.caller), a key as a key; below it the caller's role, id and the server's host, what a reload and a new tab
// keep, and one line on what the role may do, with both grouped lists behind a disclosure so the popover stays short. Deploy, Schedules
// and Stop live in the header (its menu on a phone), not here. Every kind has Use a different key, which keeps this sign-in until the
// server accepts the new key, and one Sign out. Tab stays inside the popover while it is open, and browser Back closes it at every width.

import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type FormEvent, type ReactElement } from "react";
import { STUDIO_CALLER_ABILITIES, StudioClientError, type StudioCaller, type StudioCallerAbility, type StudioCallerKind } from "@omega/studio-protocol/client";
import { serveOwnStop } from "../app/header-actions.js";
import { tabStops, tabTarget } from "../app/useModalFocus.js";
import { useOptionalConnection } from "./ConnectionProvider.js";
import { isEmbedded } from "./embed.js";
import { gateForInfo } from "./gate.js";
import { KeyProblem } from "./KeyProblem.js";
import { separateProbe } from "./link-offer.js";
import { NOT_A_LINK, PASTE_FIRST, REJECTED_KEY } from "./reconnect-copy.js";
import { tokenFromPaste } from "./token.js";
import { chipWords, isServerToken, signedInWords, shortenedByServer } from "./caller-words.js";
import { refusalsSeen, refusalsVersion, subscribeRefusals } from "./refusals-seen.js";
import { initials } from "./caller-initials.js";
import { callerRefusedReason, OPERATOR_ONLY_ABILITIES } from "./caller-may.js";
import { noteSignedOut } from "./signed-out.js";
import { noteSwitched } from "./key-switched.js";
import { useBackCloses } from "./use-back-closes.js";

const ABILITY_WORDS: Readonly<Record<StudioCallerAbility, { readonly can: string; readonly cannot: string; readonly refusal: string }>> = {
  run: { can: "Run agents and send chat messages", cannot: "Run agents or send chat messages", refusal: "run" },
  "assistants:create": { can: "Create agents", cannot: "Create agents", refusal: "assistants:create" },
  "assistants:edit": { can: "Edit agents and switch their versions", cannot: "Edit agents or switch their versions", refusal: "assistants:edit" },
  "assistants:delete": { can: "Delete agents", cannot: "Delete agents", refusal: "assistants:delete" },
  "prices:write": { can: "Change prices", cannot: "Change prices", refusal: "prices" },
  "deployment:stop": { can: "Stop the deployment", cannot: "Stop the deployment", refusal: "deployment:stop" },
  "deployment:deploy": { can: "Open Deploy and deploy", cannot: "Open Deploy and deploy", refusal: "deployment:deploy" },
  "threads:create": { can: "Start conversations", cannot: "Start conversations", refusal: "threads:create" },
  "threads:delete": { can: "Delete conversations", cannot: "Delete conversations", refusal: "threads:delete" },
  "runs:delete": { can: "Delete runs", cannot: "Delete runs", refusal: "runs:delete" },
  "source:read": { can: "Open an agent's code", cannot: "Open an agent's code", refusal: "source:read" },
  "threads:update": { can: "Rename conversations and edit their metadata", cannot: "Rename conversations or edit their metadata", refusal: "threads:update" },
  "runs:create": { can: "Run several inputs", cannot: "Run several inputs", refusal: "runs:create" },
  "crons:create": { can: "Make schedules", cannot: "Make schedules", refusal: "crons:create" },
  "crons:update": { can: "Pause, resume, edit and run schedules now", cannot: "Pause, resume, edit or run schedules now", refusal: "crons:update" },
  "crons:delete": { can: "Delete schedules", cannot: "Delete schedules", refusal: "crons:delete" },
  "projects:create": { can: "Create projects", cannot: "Create projects", refusal: "projects:create" },
  "projects:update": { can: "Rename projects", cannot: "Rename projects", refusal: "projects:update" },
  "projects:delete": { can: "Delete projects", cannot: "Delete projects", refusal: "projects:delete" },
  "queues:create": { can: "Create review queues", cannot: "Create review queues", refusal: "queues:create" },
  "queues:delete": { can: "Delete review queues", cannot: "Delete review queues", refusal: "queues:delete" },
  "queues:add": { can: "Add runs to review queues", cannot: "Add runs to review queues", refusal: "queues:add" },
  "queues:review": { can: "Review runs in queues", cannot: "Review runs in queues", refusal: "queues:review" },
  "evaluators:create": { can: "Create evaluators and new versions of them", cannot: "Create evaluators or new versions of them", refusal: "evaluators:create" },
  "evaluators:delete": { can: "Delete evaluators", cannot: "Delete evaluators", refusal: "evaluators:delete" },
  "datasets:update": { can: "Add, import, edit and remove tests", cannot: "Add, import, edit or remove tests", refusal: "datasets:update" },
  "datasets:delete": { can: "Delete test sets", cannot: "Delete test sets", refusal: "datasets:delete" },
  "experiments:create": { can: "Run tests", cannot: "Run tests", refusal: "experiments:create" },
  "shares:create": { can: "Share runs", cannot: "Share runs", refusal: "shares:create" },
  "feedback:create": { can: "Rate runs", cannot: "Rate runs", refusal: "feedback:create" },
  "store:write": { can: "Add, change and delete keyed store items", cannot: "Add, change or delete keyed store items", refusal: "store:write" },
  "memory:write": { can: "Add, edit and delete memories", cannot: "Add, edit or delete memories", refusal: "memory:write" },
  "calls:try": { can: "Try a call", cannot: "Try a call", refusal: "calls:try" },
  "team:add": { can: "Add agents to an entry's team", cannot: "Add agents to an entry's team", refusal: "team:add" }
};

const SERVE_OWN_STOP_WORDS = { can: "Stop this server", cannot: "Stop this server", refusal: "deployment:stop" } as const;
const abilityWords = (ability: StudioCallerAbility, serveOwn: boolean) =>
  ability === "deployment:stop" && serveOwn ? SERVE_OWN_STOP_WORDS : ABILITY_WORDS[ability];

/** Refusals met that the ability list does not name (a refusal key it has no row for), worded from the key. */
const REFUSED_WORDS: Readonly<Record<string, string>> = {
  "assistants:default": "Make an agent the default",
  "assistants:versions": "Switch an agent's version"
};

/** What a caller is when the server has not decided its abilities (no `may`): omega serve names no role, so only the kind is said. */
const KIND_WORDS: Readonly<Record<StudioCallerKind, string>> = { user: "App user", key: "Deployment key", service: "Platform service" };
/** Abilities only the deployment's operator holds (the front's operator-only operations: deploy, stop, an agent's code, a call's try); no app caller gets them. */
const OPERATOR_ONLY = OPERATOR_ONLY_ABILITIES;

/** "a", "a and b", "a, b and c". */
const joined = (words: readonly string[]) => words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)!}`;

/**
 * The role a caller has, named from the server's decision (info.caller.may; the server sends no role): every ability, the operator's
 * included, is "Full access" (the operator); every one but the operator-only ones (which no app caller is given) an Editor whose deploy
 * and code are the operator's, so "Full access" never sits beside a refusal; one that may run but not everything an Editor; one that
 * may not run a Viewer, whatever else it may do (the summary and the lists below name those). A key or the platform service keeps
 * its kind beside the name. A server that has not decided says the kind and that it decides each action.
 */
export function roleWords(caller: StudioCaller): string {
  const kind = isServerToken(caller) ? "Server token" : KIND_WORDS[caller.kind] ?? caller.kind;
  const may = caller.may;
  if (may === undefined) return `${kind}; the server decides each action`;
  const role = STUDIO_CALLER_ABILITIES.every((ability) => may.includes(ability)) ? "Full access"
    : STUDIO_CALLER_ABILITIES.every((ability) => OPERATOR_ONLY.has(ability) || may.includes(ability)) ? "Editor (deploy and code are operator-only)"
    : may.includes("run") ? "Editor" : "Viewer";
  // omega serve's token is named as the key page names it, first: "Server token (Editor)"; it is never called a key.
  if (isServerToken(caller)) return `${kind} (${role})`;
  if (caller.kind === "key") return `${role} (API key)`;
  return caller.kind === "service" ? `${role} (platform service)` : role;
}

/** The caller's id as the server gave it (an id-only principal's name is its id); none for a key or the service, nor one that reads as an email address. */
export function callerId(caller: StudioCaller): string | undefined {
  const id = caller.kind !== "user" ? undefined : caller.unnamed === true ? caller.name : caller.id;
  return id === undefined || id === "" || id.includes("@") ? undefined : id;
}

const READ_WORDS: ReadonlyArray<readonly [string, string]> = [
  ["runs", "Read runs"],
  ["threads", "Open conversations"],
  ["presets", "Read the agents you are shown"],
  ["prices", "Read model prices"]
];

/** The areas both lists are grouped by, in order, with the abilities each holds in the order they are listed. The reads are Data's. */
const AREAS: ReadonlyArray<readonly [string, readonly StudioCallerAbility[]]> = [
  ["Run and chat", ["run", "threads:create", "threads:update", "runs:create", "crons:create", "crons:update", "crons:delete"]],
  ["Agents", ["assistants:create", "assistants:edit", "assistants:delete", "team:add"]],
  ["Deploy", ["deployment:deploy", "deployment:stop", "source:read", "calls:try"]],
  ["Projects and review", ["projects:create", "projects:update", "projects:delete", "queues:create", "queues:add", "queues:review", "queues:delete", "shares:create", "feedback:create"]],
  ["Data", ["prices:write", "threads:delete", "runs:delete", "store:write", "memory:write"]],
  ["Evaluators and tests", ["evaluators:create", "evaluators:delete", "datasets:update", "datasets:delete", "experiments:create"]]
];
const DATA = 4;
/** Every ability in list order; one no area names goes last, under Data. */
const ABILITY_ORDER: readonly StudioCallerAbility[] = [...new Set([...AREAS.flatMap(([, abilities]) => abilities), ...STUDIO_CALLER_ABILITIES])];

/** The area an ability (or a refusal key with no ability row, such as "assistants:default") is listed under. */
function areaOf(key: string): number {
  const area = AREAS.findIndex(([, abilities]) => (abilities as readonly string[]).includes(key));
  return area >= 0 ? area : key.startsWith("assistants:") ? 1 : DATA;
}

/** One list (You can, or You can't) by area, each under its small heading; an empty area is left out. */
function Areas({ testId, rows }: { readonly testId: string; readonly rows: ReadonlyArray<ReadonlyArray<readonly [string, string]>> }): ReactElement {
  return (
    <div className="caller-areas" data-testid={testId}>
      {AREAS.map(([title], area) => rows[area]!.length === 0 ? null : (
        <section key={title} aria-label={title}>
          <h3 className="caller-area" style={AREA}>{title}</h3>
          <ul className="caller-list">
            {rows[area]!.map(([words, reason]) => <li key={words}>{words}{reason === "" ? "" : ` — ${reason}`}</li>)}
          </ul>
        </section>
      ))}
    </div>
  );
}

/**
 * What a reload and a new tab keep: the key stays in this tab only (token.ts). A copied link carries omega dev's own key
 * alone (StudioConnection.linkCarriesKey); with any other key every new tab asks for it again, one opened from a copied link included.
 * The credential is named as the key page names it: omega serve's server token, omega dev's Studio key, a sign-in's access key.
 */
export function keepWords(linkCarriesKey: boolean, caller: StudioCaller | null = null): string {
  const what = linkCarriesKey ? "the Studio key" : caller === null ? "your key" : isServerToken(caller) ? "the server token"
    : caller.kind === "user" ? "your access key" : caller.kind === "key" ? "the API key" : "the key";
  return linkCarriesKey
    ? `Reloading this tab keeps you signed in. A local access link copied here opens a new tab signed in; any other new tab asks for ${what} again.`
    : `Reloading this tab keeps you signed in. A new tab asks for ${what} again, even one opened from a link you copied here.`;
}

/** An area's small heading in the lists (inline: this module loads when the chip first opens, and its styles with it). */
const AREA = { margin: "6px 0 1px", fontSize: 11, fontWeight: 600, color: "var(--text-2)", textTransform: "uppercase", letterSpacing: "0.04em" } as const;

/** The footer's buttons a little narrower than the app's 14 px each side, so the three share one row of the 320 px popover. */
const PAD = { padding: "0 10px" } as const;

/** "Delete assistants" as it reads inside a sentence: "delete assistants". */
const inSentence = (words: string) => words.charAt(0).toLowerCase() + words.slice(1);

/** The changes this page offers: every ability but opening an agent's code and trying a call, which change nothing. */
const WRITES: readonly StudioCallerAbility[] = STUDIO_CALLER_ABILITIES.filter((ability) => ability !== "source:read" && ability !== "calls:try");

/**
 * The refused rows as short phrases for the summary, in list order. Rows that share their first word and each name one thing
 * ("Delete runs", "Delete test sets") are said once: "delete anything" when every row this page has with that word is refused, else
 * "delete runs or test sets". A row that already says two things ("Open Deploy and deploy") stays whole.
 */
function refusedPhrases(refused: readonly string[]): string[] {
  const single = (words: string) => !/ (and|or) |,/.test(words);
  const verb = (words: string) => words.split(" ", 1)[0]!;
  const every = Object.values(ABILITY_WORDS).map(({ cannot }) => cannot);
  const phrases: string[] = [];
  const said = new Set<string>();
  for (const words of refused) {
    const shared = single(words) ? refused.filter((other) => single(other) && verb(other) === verb(words)) : [words];
    if (shared.length < 2) { phrases.push(inSentence(words)); continue; }
    if (said.has(verb(words))) continue;
    said.add(verb(words));
    const things = shared.map((other) => other.slice(verb(words).length + 1));
    const all = every.filter((other) => verb(other) === verb(words)).every((other) => refused.includes(other));
    phrases.push(`${verb(words).toLowerCase()} ${all ? "anything" : `${things.slice(0, -1).join(", ")} or ${things.at(-1)!}`}`);
  }
  return phrases;
}

/**
 * The one line on what the role may do, above the grouped lists: everything (with the operator's abilities said to be the operator's
 * when they are all that is refused, as the Full access role is named); nothing but looking; everything but a few things, named
 * (those that share a verb said once, "delete anything"); the one or two changes the role may make, named; or that it may make some
 * changes and not others, with where to see which (the disclosure below is closed). Opening an agent's code is not a change, so it is
 * never named as one. A server that has not decided says it decides each change.
 */
export function summaryWords(may: readonly string[] | undefined, refused: readonly string[], serveOwn = false): string {
  if (may === undefined) return "The server decides each change when you try it, and a refusal shows next to the control.";
  if (refused.length === 0) return "You can do everything this page offers.";
  if (refused.length === OPERATOR_ONLY.size && [...OPERATOR_ONLY].every((ability) => refused.includes(abilityWords(ability, serveOwn).cannot))) {
    return serveOwn
      ? "You can do everything this page offers. Deploying, stopping this server, an agent's code and trying a call are kept for the server's operator."
      : "You can do everything this page offers. Deploying, stopping the deployment, an agent's code, trying a call and adding agents to a team are kept for the server's operator.";
  }
  const can = WRITES.filter((ability) => may.includes(ability)).map((ability) => inSentence(abilityWords(ability, serveOwn).can));
  if (can.length === 0) return "You can look at everything here but not change anything.";
  const phrases = refusedPhrases(refused);
  if (phrases.length <= 4) return `You can do everything this page offers except: ${phrases.join("; ")}.`;
  if (can.length <= 2) return `You can look at everything here and ${joined(can)}, but not change anything else.`;
  return `You can make some changes here but not others. Open "Everything you can and can't do" to see which.`;
}

/** What the key field says when the server did not take the key: 401 is a key it does not know, 403 one it knows that has no Studio. */
function refusedKeyWords(error: unknown): string {
  if (error instanceof StudioClientError && error.status === 401) return REJECTED_KEY;
  if (error instanceof StudioClientError && error.status === 403) return "That key signs in, but it has no access to Studio on this server.";
  return "The server did not answer. You are still signed in; try again.";
}

/**
 * Use a different key, inside the popover. The new key is asked about with a client of its own (link-offer.ts separateProbe), so this
 * tab's key, its gate and its slot stay as they are until the server accepts the new one. Only then does the tab take it
 * (StudioConnection.useKey, which stores it) and reload, so nothing the old key read stays on screen; framed by a host, where the key
 * lives in memory only, it switches without the reload. A key the server refuses leaves this tab signed in as before and says so; the
 * same refusal again is said again (the alert is a new element each time). The field is masked, with Show to check what was pasted.
 * Cancel, Escape or a click outside while the key is being checked abandons the check: the form is gone (`live` is false) by the time
 * the answer comes, so even a key the server accepts switches nothing. The reload waits until the popover's history entry is off
 * (`leave`), so the reloaded page's Back is the user's own.
 */
function KeySwitch({ who, done, leave }: { readonly who: string; readonly done: () => void; readonly leave: (then: () => void) => void }): ReactElement {
  const connection = useOptionalConnection()?.connection;
  const field = useRef<HTMLInputElement>(null);
  const live = useRef(true);
  const [text, setText] = useState("");
  const [shown, setShown] = useState(false);
  const [checking, setChecking] = useState(false);
  const [problem, setProblem] = useState<{ readonly words: string; readonly times: number }>();
  useEffect(() => { field.current?.focus(); }, []);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  const say = (words: string) => { setProblem((last) => ({ words, times: (last?.times ?? 0) + 1 })); field.current?.focus(); };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (checking || connection === undefined) return;
    if (text.trim() === "") { say(PASTE_FIRST); return; }
    const token = tokenFromPaste(text);
    if (token === undefined) { say(NOT_A_LINK); return; }
    if (connection.holdsKey(token)) { say("That is the key this tab already uses."); return; }
    setChecking(true);
    let refused: string | undefined;
    try { refused = gateForInfo(await separateProbe(window.location.origin)(token)).kind === "ready" ? undefined : REJECTED_KEY; }
    catch (error) { refused = refusedKeyWords(error); }
    // Cancelled (or the popover closed) while the server was asked: the answer is dropped and this tab keeps its key.
    if (!live.current) return;
    setChecking(false);
    if (refused !== undefined) { say(refused); return; }
    void connection.useKey(token);
    // The reloaded page says once who it is signed in as (key-switched.ts, CallerChip): Use this key was the confirmation.
    if (isEmbedded()) done(); else leave(() => { noteSwitched(); window.location.reload(); });
  };
  return (
    <form className="caller-key" data-testid="caller-key-form" noValidate onSubmit={(event) => { void submit(event); }}>
      <label htmlFor="caller-key-field" className="caller-key-label">Paste the other access key or its Studio link</label>
      <span className="caller-key-row">
        <input id="caller-key-field" ref={field} className="caller-key-field" data-testid="caller-key-field" type={shown ? "text" : "password"}
          autoComplete="off" spellCheck={false} value={text} onChange={(event) => setText(event.target.value)}
          aria-invalid={problem !== undefined} aria-describedby="caller-key-note" />
        <button type="button" className="button" data-variant="secondary" data-testid="caller-key-show" aria-pressed={shown} onClick={() => setShown(!shown)}>{shown ? "Hide" : "Show"}</button>
      </span>
      {problem !== undefined && <KeyProblem key={problem.times} className="caller-key-problem" testId="caller-key-problem">{problem.words}</KeyProblem>}
      <span id="caller-key-note" className="quiet caller-key-note">You stay signed in as {who} until the server accepts the new key.</span>
      <span className="caller-popover-actions">
        <button type="submit" className="button" data-variant="primary" data-testid="caller-key-use" aria-disabled={checking}>{checking ? "Checking the key…" : "Use this key"}</button>
        <button type="button" className="button" data-variant="secondary" data-testid="caller-key-cancel" onClick={done}>Cancel</button>
      </span>
    </form>
  );
}

/** `toLink`: true when the popover closes because a tap outside landed on a link (CallerChip). */
export function CallerPopover({ caller, capabilities, close, signOut, toLink }: { readonly caller: StudioCaller | null; readonly capabilities: readonly string[]; readonly close: () => void;
  readonly signOut: () => void; readonly toLink?: { readonly current: boolean } }): ReactElement {
  useSyncExternalStore(subscribeRefusals, refusalsVersion);
  const refused = new Map(refusalsSeen());
  const heading = useRef<HTMLHeadingElement>(null);
  const switchButton = useRef<HTMLButtonElement>(null);
  const [switching, setSwitching] = useState(false);
  const connection = useOptionalConnection()?.connection;
  const linkCarriesKey = connection?.linkCarriesKey === true;
  const info = connection?.info;
  const serveOwn = serveOwnStop(info);
  useEffect(() => { heading.current?.focus(); }, []);
  // Browser Back closes the popover at every width and leaves the page where it was (use-back-closes.ts, shared with the phone's ☰
  // menu, so one overlay's step back has landed before the next adds its entry). `leave` runs Sign out's or an accepted key's reload
  // once the popover's entry is off.
  const leave = useBackCloses(true, close, { toLink });
  // The popover is as tall as the window below its own top (under the chip on a wide screen, at 56 px on a phone) less a margin, never
  // taller: its body scrolls and the footer (Use a different key, Sign out, Close) stays whole below it without scrolling. Measured, as
  // the chip's bottom depends on the header's height; until then (and with no layout) the stylesheet's guess holds.
  const box = useRef<HTMLDivElement>(null);
  const [maxHeight, setMaxHeight] = useState<string>("calc(100vh - 72px)");
  useLayoutEffect(() => {
    const fit = () => { const top = box.current?.getBoundingClientRect().top; if (top !== undefined) setMaxHeight(`${Math.max(160, Math.floor(window.innerHeight - top - 8))}px`); };
    fit();
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, []);
  // One ID row for every caller with an id, an id-only caller's too (its heading names it by the same id), in the same layout.
  const id = caller === null ? undefined : callerId(caller);
  // A name the server cut at its cap (STUDIO_CALLER_NAME_MAX) ends in its marker "…": the heading keeps it and says "(shortened by the
  // server)" after it, so the last letters kept never read as the end of the name.
  const capped = caller !== null && shortenedByServer(caller);
  // A person's initials, and an id-only caller's from its id (caller-initials.ts), in the same slot as the chip's.
  const avatar = caller?.kind === "user" ? initials(caller.name, caller.unnamed === true) : "";
  const reads = READ_WORDS.filter(([capability]) => capabilities.includes(capability));
  const decided = caller?.may !== undefined;
  const may = decided ? new Set<string>(caller.may) : undefined;
  // What the server says this caller may do, else (an older server) what it advertises plus the refusals met.
  // Both lists by area (AREAS); the reads are Data's first rows.
  const canDo: string[][] = AREAS.map(() => []);
  const cannot: Array<Array<readonly [string, string]>> = AREAS.map(() => []);
  canDo[DATA]!.push(...reads.map(([, words]) => words));
  const named = new Set<string>();
  // Whether the role is refused anything a project admin could grant (an operator-only ability is no role's to grant).
  let roleRefusesAny = false;
  if (decided) {
    for (const ability of ABILITY_ORDER) {
      const words = abilityWords(ability, serveOwn);
      if (may!.has(ability)) { canDo[areaOf(ability)]!.push(words.can); continue; }
      named.add(words.refusal);
      // An operator-only ability says whose it is: no role is given it, so the operator's line is its reason.
      cannot[areaOf(ability)]!.push([words.cannot, refused.get(words.refusal) ?? (OPERATOR_ONLY.has(ability) ? callerRefusedReason(ability, info) : "")]);
      if (!OPERATOR_ONLY.has(ability)) roleRefusesAny = true;
    }
  }
  for (const [action, reason] of refused) {
    if (named.has(action)) continue;
    const row = STUDIO_CALLER_ABILITIES.find((ability) => ABILITY_WORDS[ability].refusal === action);
    // A refusal met for an ability the list allows (a decision about one item, or a role changed since) stays under You can:
    // the list decided it, so it is not a You can't row too and does not change the summary. Kept only where the list did not decide.
    if (row !== undefined && may?.has(row) === true) continue;
    cannot[areaOf(row ?? action)]!.push([row === undefined ? REFUSED_WORDS[action] ?? action : abilityWords(row, serveOwn).cannot, reason]);
    if (row === undefined || !OPERATOR_ONLY.has(row)) roleRefusesAny = true;
  }
  const refusedAny = cannot.some((rows) => rows.length > 0);
  const endSwitch = () => { setSwitching(false); setTimeout(() => switchButton.current?.focus(), 0); };
  // Tab and Shift+Tab go round the popover's own stops while it is open (it is a dialog); Escape and a click outside close it (CallerChip).
  const keepTab = (event: { readonly key: string; readonly shiftKey: boolean; preventDefault(): void }) => {
    if (event.key !== "Tab" || box.current === null) return;
    const target = tabTarget(tabStops(box.current), document.activeElement as HTMLElement | null, event.shiftKey);
    if (target !== undefined) { event.preventDefault(); target.focus(); }
  };
  return (
    <div className="caller-popover" ref={box} style={{ display: "flex", flexDirection: "column", maxHeight, overflow: "hidden" }} role="dialog" aria-labelledby="caller-popover-title" data-testid="caller-popover" onKeyDown={keepTab}>
      {/* Everything but the footer scrolls here; the 2 px keep the focused heading's outline inside the scrolled box. */}
      <div className="caller-popover-body" data-testid="caller-popover-body" style={{ flex: "1 1 auto", minHeight: 0, overflowY: "auto", overscrollBehavior: "contain", margin: -2, padding: 2 }}>
        <div className="caller-popover-who" style={{ display: "flex", alignItems: "center", gap: 10, margin: "0 0 8px" }}>
          {avatar !== "" && <span className="caller-initials caller-avatar" style={{ width: 32, height: 32, fontSize: 13 }} aria-hidden="true" data-testid="caller-avatar" data-initials={avatar} />}
          <h2 id="caller-popover-title" className="caller-popover-title" style={{ margin: 0, minWidth: 0 }} tabIndex={-1} ref={heading}>{caller === null ? "What this caller may do on this server" : signedInWords(caller)}
            {/* The whole name as the server gives it, wrapped, its marker kept; a name the server cut at its cap says so in words too. */}
            {capped && <span className="quiet"> (shortened by the server)</span>}</h2>
        </div>
        <dl className="caller-facts" data-testid="caller-facts">
          {caller !== null && <div><dt>Role</dt><dd>{roleWords(caller)}</dd></div>}
          {id !== undefined && <div><dt>ID</dt><dd>{id}</dd></div>}
          {/* The host only: a path, query or fragment (where a key could be) is left out. */}
          <div><dt>Server</dt><dd>{window.location.host}</dd></div>
        </dl>
        <p className="caller-summary" data-testid="caller-summary">{summaryWords(caller?.may, cannot.flat().map(([words]) => words), serveOwn)}</p>
        {caller?.may !== undefined && roleRefusesAny && <p className="quiet caller-grant" style={{ margin: "0 0 6px", fontSize: 12 }} data-testid="caller-grant">A project admin can change what your role may do.</p>}
        {/* The key stays in this tab's storage (token.ts); framed by a host it is in memory only, so the host hands it over again. */}
        {!isEmbedded() && <p className="quiet caller-reload">{keepWords(linkCarriesKey, caller)}</p>}
        {/* Both grouped lists, closed until asked for, so the popover stays short. */}
        <details className="caller-abilities" data-testid="caller-abilities">
          <summary>Everything you can and can't do</summary>
          <p className="caller-popover-head">You can't</p>
          {!refusedAny
            ? <p className="quiet caller-none">{decided ? "Nothing this page offers is refused to you." : "Nothing has been refused on this page yet. The server decides each change when you try it, and a refusal shows next to the control."}</p>
            : <Areas testId="caller-refused" rows={cannot} />}
          <p className="caller-popover-head">You can</p>
          <ul className="caller-list"><li data-testid="caller-open">Open Studio on this server</li></ul>
          <Areas testId="caller-may" rows={canDo.map((rows) => rows.map((words) => [words, ""] as const))} />
        </details>
      </div>
      {/* Pinned below the body: always whole in the window, however long the lists are. */}
      <div className="caller-popover-actions" data-testid="caller-popover-footer" style={{ flex: "0 0 auto", flexWrap: "wrap", marginTop: 8, paddingTop: 8, borderTop: "1px solid var(--border)" }}>
        {switching
          ? <KeySwitch who={caller === null ? "the key you use now" : chipWords(caller)} done={endSwitch} leave={leave} />
          : <>
            {/* Use a different key keeps this sign-in until a new key is accepted; Sign out alone signs this tab out (signed-out.ts). Both
                are secondary buttons; Close is a quiet one (no border) at the row's end, set apart from them. */}
            <button type="button" className="button" data-variant="secondary" style={PAD} data-testid="caller-switch-key" ref={switchButton} onClick={() => setSwitching(true)}>{caller !== null && isServerToken(caller) ? "Use a different server token" : "Use a different key"}</button>
            <button type="button" className="button" data-variant="secondary" style={PAD} data-testid="caller-sign-out" onClick={() => { noteSignedOut(); leave(signOut); }}>Sign out</button>
            <button type="button" className="button" data-variant="secondary" style={{ ...PAD, marginLeft: "auto", borderColor: "transparent" }} onClick={close}>Close</button>
          </>}
      </div>
    </div>
  );
}
