// The Add a model sheet's state (STUDIO-10X §6.16): one concern, pure. Three ways on: paste a key for this session,
// run on a model whose key Studio found, or set it up yourself and look again. Each Continue says what happened:
// "Checking…" while the provider is asked, a refusal with the provider's name, or that the provider could not be
// asked (the key is kept: Send anyway uses it, Continue checks it again). A saved key's failed model read offers Check again without a key.

import { oneKeyProblem, type KeyCheck, type StudioModelNeed } from "./model-access.js";

export type Way = "paste" | "other" | "self";
export type Phase = "idle" | "checking" | "refused" | "unreachable" | "still-missing" | "failed" | "readiness-failed";

export interface SheetState {
  readonly way: Way;
  readonly phase: Phase;
  /** The model picked under "Use a model you already have". */
  readonly other: string | undefined;
  /** What went wrong, in omega dev's words (failed, or a typed one-key refusal). */
  readonly problem?: string;
  /** omega dev refused what was given (a 4xx: a path that is no key file, a model it does not know): change it, don't retry it. */
  readonly refusedInput?: boolean;
}

export function initialSheet(need: StudioModelNeed): SheetState {
  return { way: "paste", phase: "idle", other: need.alternatives[0]?.model };
}

/** The ways this machine offers: Use another model only when Studio found another key; the command shows when there is one. */
export function waysFor(need: StudioModelNeed): Way[] {
  return ["paste", ...(need.alternatives.length > 0 ? ["other" as const] : []), "self"];
}

export function afterKeyCheck(state: SheetState, check: KeyCheck): SheetState {
  const clean = { way: state.way, other: state.other };
  if (typeof check === "string") return { ...clean, phase: check === "kept" ? "idle" : check };
  return check.outcome === "not-ready" ? { ...clean, phase: "still-missing" }
    : { ...clean, phase: check.outcome, problem: check.message };
}

/** A request from the sheet failed: say so, and leave it usable (Continue tries again). */
export function afterFailure(state: SheetState, error: unknown): SheetState {
  // The server's sentence goes inside the line's brackets, so its own full stop is dropped ("…at x.)." reads as a typo).
  const said = error instanceof Error ? error.message.trim().replace(/\.$/, "") : "";
  const status = (error as { readonly status?: unknown } | null)?.status;
  const refusedInput = typeof status === "number" && status >= 400 && status < 500;
  return { ...state, phase: "failed", problem: said !== "" ? said : "no answer", refusedInput };
}

const NOT_TEXT = new Set(["radio", "checkbox", "button", "submit", "reset"]);

/** Whether a key press is typing (a text field or a list), where single letters are text, not commands. A radio is not. */
export function isTyping(target: EventTarget | null): boolean {
  const element = target as { readonly tagName?: string; readonly type?: string; readonly isContentEditable?: boolean } | null;
  const tag = element?.tagName?.toLowerCase();
  if (tag === "textarea" || tag === "select" || element?.isContentEditable === true) return true;
  return tag === "input" && !NOT_TEXT.has((element?.type ?? "text").toLowerCase());
}

/** What the server's label of a key begins with when runs send it to an address of one's own (studio keys/providers.ts). */
const OWN_ADDRESS = "API key for ";
/** The address of one's own that a key label names ("API key for gateway.example.com"); undefined for a provider's own key. */
export const ownAddress = (keyLabel: string | undefined): string | undefined => keyLabel?.startsWith(OWN_ADDRESS) === true ? keyLabel.slice(OWN_ADDRESS.length) : undefined;

export function phaseLine(phase: Phase, need: StudioModelNeed, problem?: string, refusedInput = false): string | undefined {
  // Who takes or refuses a pasted key: the address it goes to.
  const asked = ownAddress(need.provider?.keyLabel) ?? need.provider?.name ?? "The provider";
  switch (phase) {
    // What was given cannot work as it is (a path with no key file): say so and what to do, never "try again".
    case "failed": return refusedInput ? `${problem ?? "omega dev refused it"}. Change it, then press Continue.`
      : `That did not go through (${problem ?? "no answer"}). Press Continue to try again.`;
    case "readiness-failed": return "Your key is saved, but Studio could not check it just now.";
    case "checking": return "Checking…";
    case "refused": return problem ?? `${asked} refused this key.`;
    case "unreachable": return problem ?? `Couldn't check this key with ${asked} just now. It is kept for this session: press Send anyway to use it, or Continue to check it again.`;
    case "still-missing": return oneKeyProblem(need) ?? (`Studio still finds no ${need.provider?.name ?? ""} credentials in the environment it runs in.`.replace("no  ", "no ") +
      (need.setupNeedsRestart === true ? " What the setup sets is read when omega dev starts: start it again, then open the link it prints." : ""));
    case "idle": return undefined;
  }
}

/**
 * The sheet's first sentence: what the agent is written for and what is wrong: no credentials found, or (opened from a
 * failure card) the provider refused the ones Studio found. `deployment`: omega serve, whose credentials are its
 * deployment's environment.
 */
export function needLine(agent: string, need: StudioModelNeed, refused = false, deployment = false): string {
  const provider = need.provider?.name;
  if (deployment) {
    // omega serve: the credentials are the deployment's environment, not this machine's.
    // Advisory: a deployment may get its credential another way (workload identity, a secrets manager, its own
    // provider object), so Studio says what it could not find, never that there is none.
    const missing = `Studio found no ${provider === undefined ? "" : `${provider} `}credential in this deployment's environment. If the project gets it another way, send anyway.`;
    return `${agent} is written for ${need.model ?? "a model"}. ${oneKeyProblem(need) ?? missing}`;
  }
  const found = oneKeyProblem(need) ?? (refused
    ? `${provider ?? "The provider"} refused the credentials Studio found on this machine.`
    : provider === undefined ? "Studio found no credentials for it in the environment it runs in." : `Studio found no ${provider} credentials in the environment it runs in.`);
  return `${agent} is written for ${need.model ?? "a model"}. ${found}`;
}

/** The title of each way, in the provider's words: a key to paste, or (Vertex) the path of a key file on this machine. */
export function wayTitle(way: Way, need: StudioModelNeed): string {
  if (way === "other") return "Use a model you already have a key for";
  if (way === "self") return need.setupNeedsRestart === true ? "Set it up yourself, then start omega dev again" : "Set it up yourself, then press r";
  if (need.provider === null) return "Paste an API key for this session";
  if (need.provider.credential === "service-account-file") return "Give the path of a service-account key file for this session";
  return `Paste ${/^[aeiou]/i.test(need.provider.keyLabel) ? "an" : "a"} ${need.provider.keyLabel} for this session`;
}

/** Said next to a model that goes through the one-key gateway, so a person knows what pays for it. */
export const USES_CREDITS_NOTE = "Uses Future AGI credits.";

/** Whether `model` (default: the model the sheet asks about) takes the gateway leg; an own field only, nothing when the server did not say. */
export function usesCredits(need: StudioModelNeed, model: string | null | undefined = need.model): boolean {
  const row = (need.models ?? []).find((item) => Object.hasOwn(item, "model") && item.model === model);
  return row !== undefined && Object.hasOwn(row, "leg") && row.leg === "gateway";
}

/** Studio's fixed words for 403 future_agi_credits_off (server one-key.ts STUDIO_GATEWAY_EXTRA_CODES). */
export const CREDITS_OFF_SENTENCE = "Turn on Future AGI credits or add your own provider key.";
/** Where to turn credits on, in the gateway's own words (gateway remedy, 11-06). No link: Studio runs locally and has no
 * trusted console origin, and the Gateway Models toggle is not on a released head yet.
 */
export const CREDITS_OFF_ACTION = "An organization Owner or Admin can turn them on with \"Turn on Future AGI credits\" on the Gateway Models page, or add your own provider key on the Gateway Providers page.";

/** The credits-off action hint, for a futureagi need whose problem carries Studio's fixed credits-off sentence. Studio
 * never shows gateway prose, so the sentence can only come from Studio; a catalogue prefix or recovery suffix around it
 * (an environment key's diagnostic) still gets the hint.
 */
export function oneKeyActionHint(need: StudioModelNeed, problem?: string): string | undefined {
  const why = problem ?? oneKeyProblem(need);
  return need.provider?.id === "futureagi" && typeof why === "string" && why.includes(CREDITS_OFF_SENTENCE) ? CREDITS_OFF_ACTION : undefined;
}

/** A key file's path is not a secret to hide; an API key is. */
export const keyFieldType = (need: StudioModelNeed) => (need.provider?.credential === "service-account-file" ? "text" : "password");

/** Under omega serve: who sets the credential, and where. */
export const DEPLOYMENT_SETUP_WORDS = "To set it there, whoever runs this deployment sets it in the deployment's environment and deploys again. Then press Check again.";
/** Under omega serve, after Check again: the need read again still finds no credential. */
export const deploymentStillMissing = (need: StudioModelNeed) =>
  `Studio still finds no ${need.provider === null ? "" : `${need.provider.name} `}credential in this deployment's environment.`;
