/**
 * The approval policy for desktop actions: a risk level per action, the threshold at which a person
 * must approve, actions that are never allowed, and the app allow-list. One function,
 * {@link decideComputerAction}, makes every decision, so the approval handler and the pre-action
 * authorizer built from it cannot disagree.
 */
import type { ToolRiskLevel } from "@omega/core";
import { normalizeKeyCombos, type ComputerAction, type ComputerActionType } from "./actions.js";

/** The risk level of each action type before key chords are looked at. */
export const COMPUTER_ACTION_RISK: Readonly<Record<ComputerActionType, ToolRiskLevel>> = Object.freeze({
  screenshot: "low",
  cursor_position: "low",
  zoom: "low",
  wait: "low",
  move: "low",
  scroll: "low",
  click: "medium",
  left_mouse_down: "medium",
  left_mouse_up: "medium",
  hold_key: "medium",
  drag: "medium",
  type: "medium",
  key: "medium",
  open_app: "medium",
  open_url: "medium"
});

const RISK_ORDER: readonly ToolRiskLevel[] = ["low", "medium", "high", "critical"];

/** What a person (or your own rule) sees when an action needs approval. */
export interface ComputerActionApprovalRequest {
  /** The action, after its defaults were filled. */
  readonly action: ComputerAction;
  readonly risk: ToolRiskLevel;
  /** The tool the model called. */
  readonly tool: string;
  /** Why it needs approval. */
  readonly reason: string;
}

/** An approver's answer: `true`/`false`, or a decision with a reason. */
export type ComputerActionApproval = boolean | { readonly approved: boolean; readonly reason?: string };

/** Decides an action at or above the approval threshold. */
export type ComputerActionApprover = (request: ComputerActionApprovalRequest) => ComputerActionApproval | Promise<ComputerActionApproval>;

/** How desktop actions are governed. Every field is optional. */
export interface ComputerUsePolicy {
  /**
   * Actions at or above this risk need `approve` to say yes; `"never"` asks for none.
   *
   * @default "high"
   */
  readonly approvalThreshold?: ToolRiskLevel | "never";
  /** Asks about an action at or above the threshold. Without it, those actions are refused. */
  readonly approve?: ComputerActionApprover;
  /** Action types the agent may not take. Denying `screenshot` also denies `zoom`; denying `key` also denies `hold_key` and modifier-held clicks and scrolls; denying `click` or `drag` also denies `left_mouse_down` and `left_mouse_up`; denying `open_app` also denies `open_url`. */
  readonly deniedActions?: readonly ComputerActionType[];
  /** App ids `open_app` may start, and the browser app `open_url` starts (a desktop with no browser app among its apps is refused `open_url` when this is set); ids the desktop does not have are ignored. @default every app the desktop has */
  readonly allowedApps?: readonly string[];
  /** Risk levels that replace {@link COMPUTER_ACTION_RISK} for some action types; a type's risk also applies as a floor to the types it covers (see {@link computerActionRisk}). */
  readonly risk?: Partial<Record<ComputerActionType, ToolRiskLevel>>;
}

/** The verdict on one action. */
export interface ComputerActionDecision {
  /** `allow` runs it, `ask` sends it to the approver, `deny` refuses it. */
  readonly verdict: "allow" | "ask" | "deny";
  readonly reason: string;
  readonly risk: ToolRiskLevel;
}

/** What {@link decideComputerAction} looks at. */
export interface ComputerActionDecisionInput {
  readonly action: ComputerAction;
  readonly policy: ComputerUsePolicy;
  /** Whether a person has control of the desktop right now. */
  readonly takeoverActive: boolean;
  /** The apps the desktop can start. */
  readonly desktopApps: readonly string[];
  /** The id of the app `open_url` starts, when the desktop has one. */
  readonly desktopBrowserApp?: string | undefined;
}

/**
 * The risk level of an action, at least that of the older types that cover it (a zoom counts as a `screenshot`, a held key counts as a
 * `key`, an opened address as an `open_app`, a button press or release as a `click` and a `drag`, a modifier-held click or scroll as a `key`). A key chord that reaches the window manager or the session
 * (`super+...`, `ctrl+alt+...`, `alt+F4`, `alt+Tab`, in any case and with raw keysyms such as
 * `Super_L` or `Alt_L+F4`) is `high`; everything else uses the policy's override or
 * {@link COMPUTER_ACTION_RISK}.
 */
export function computerActionRisk(action: ComputerAction, policy: ComputerUsePolicy = {}): ToolRiskLevel {
  // Own fields only: an inherited `risk` (or an inherited entry in it) never lowers or raises a type's risk.
  const risks = Object.hasOwn(policy, "risk") ? policy.risk : undefined;
  const override = (type: ComputerActionType): ToolRiskLevel | undefined =>
    risks !== undefined && risks !== null && Object.hasOwn(risks, type) ? risks[type] : undefined;
  let base = override(action.type) ?? COMPUTER_ACTION_RISK[action.type];
  for (const family of actionFamily(action)) base = maxRisk(base, override(family) ?? COMPUTER_ACTION_RISK[family]);
  if (action.type === "key" && normalizeKeyCombos(action.keys).some(isSystemChord)) return maxRisk(base, "high");
  if (action.type === "hold_key" && isSystemChord(action.key)) return maxRisk(base, "high");
  if ((action.type === "click" || action.type === "scroll") && Object.hasOwn(action, "modifiers") && action.modifiers && isSystemChord(action.modifiers.join("+"))) {
    return maxRisk(base, "high");
  }
  return base;
}

/** Decides one action: refuse during a take-over, refuse denied types and apps off the list, ask at or above the threshold, else allow. */
export function decideComputerAction(input: ComputerActionDecisionInput): ComputerActionDecision {
  const { action, policy } = input;
  const risk = computerActionRisk(action, policy);
  if (input.takeoverActive) {
    return { verdict: "deny", risk, reason: "a person has control of the desktop; wait until they hand it back" };
  }
  const denied = [action.type, ...actionFamily(action)].find((type) => policy.deniedActions?.includes(type) === true);
  if (denied !== undefined) {
    return { verdict: "deny", risk, reason: `'${denied}' actions are not allowed by this policy` };
  }
  if (action.type === "open_app") {
    const allowed = allowedApps(policy, input.desktopApps);
    if (!allowed.includes(action.app)) {
      return { verdict: "deny", risk, reason: `'${action.app}' is not an allowed app; allowed: ${allowed.join(", ") || "none"}` };
    }
  }
  if (action.type === "open_url" && policy.allowedApps !== undefined) {
    // Opening a URL starts the browser app, so the policy's app list governs it too. A desktop that names no browser app it has is not on the list.
    const allowed = allowedApps(policy, input.desktopApps);
    const browser = input.desktopBrowserApp;
    if (browser === undefined || !input.desktopApps.includes(browser)) {
      return { verdict: "deny", risk, reason: `no browser app is allowed; allowed: ${allowed.join(", ") || "none"}` };
    }
    if (!allowed.includes(browser)) {
      return { verdict: "deny", risk, reason: `'${browser}' is not an allowed app; allowed: ${allowed.join(", ") || "none"}` };
    }
  }
  const threshold = policy.approvalThreshold ?? "high";
  if (threshold !== "never" && RISK_ORDER.indexOf(risk) >= RISK_ORDER.indexOf(threshold)) {
    return { verdict: "ask", risk, reason: `${risk}-risk '${action.type}' needs approval (threshold ${threshold})` };
  }
  return { verdict: "allow", risk, reason: `${risk}-risk '${action.type}' is below the approval threshold` };
}

/** The app ids `open_app` may start under a policy: its list, kept to apps the desktop has. */
export function allowedApps(policy: ComputerUsePolicy, desktopApps: readonly string[]): string[] {
  return policy.allowedApps === undefined ? [...desktopApps] : desktopApps.filter((app) => policy.allowedApps!.includes(app));
}

/** Asks the policy's approver about an `ask` verdict; with no approver the answer is no. */
export async function askComputerActionApprover(
  policy: ComputerUsePolicy,
  request: ComputerActionApprovalRequest
): Promise<{ readonly approved: boolean; readonly reason: string }> {
  if (policy.approve === undefined) {
    return { approved: false, reason: `${request.reason}, and no approver is configured` };
  }
  const answer = await policy.approve(request);
  if (typeof answer === "boolean") {
    return { approved: answer, reason: answer ? "approved by the approver" : "refused by the approver" };
  }
  return decidedBy(answer);
}

/**
 * The older action types whose denial and risk also govern an action: a zoom is a screenshot of part of the screen, a held key is a key press, an opened address starts an app, a
 * button press or release is part of a click or drag, and a modifier-held click or scroll presses keys.
 * A policy written before these inputs existed keeps covering them.
 */
function actionFamily(action: ComputerAction): ComputerActionType[] {
  const family: ComputerActionType[] = action.type === "zoom" ? ["screenshot"] : action.type === "hold_key" ? ["key"]
    : action.type === "left_mouse_down" || action.type === "left_mouse_up" ? ["click", "drag"] : action.type === "open_url" ? ["open_app"] : [];
  if ((action.type === "click" || action.type === "scroll") && Object.hasOwn(action, "modifiers") && action.modifiers?.length) family.push("key");
  return family;
}

/** The modifier class of a key name, for the system-chord check: raw X keysyms count as their modifier. */
const MODIFIER_CLASS = new Map(Object.entries({
  super: "super", meta: "super", hyper: "super", cmd: "super", command: "super", win: "super", windows: "super",
  ctrl: "ctrl", control: "ctrl", ctl: "ctrl",
  alt: "alt", option: "alt", opt: "alt"
}));

/**
 * Whether a chord reaches the window manager or the session. Each part is compared case-insensitively,
 * and a left or right modifier keysym (`Super_L`, `Meta_R`, `Hyper_L`, `Alt_L`, `Control_R`) counts as
 * its modifier, so `Alt_L+f4` is rated like `alt+F4`.
 */
function isSystemChord(chord: string): boolean {
  const parts = chord.split("+").map((part) => {
    const name = part.toLowerCase();
    return MODIFIER_CLASS.get(name.replace(/_[lr]$/, "")) ?? name;
  });
  if (parts.includes("super")) return true;
  if (parts.includes("ctrl") && parts.includes("alt")) return true;
  return parts.includes("alt") && (parts.includes("f4") || parts.includes("tab") || parts.includes("iso_left_tab"));
}

function maxRisk(a: ToolRiskLevel, b: ToolRiskLevel): ToolRiskLevel {
  return RISK_ORDER.indexOf(a) >= RISK_ORDER.indexOf(b) ? a : b;
}

// At the end so that no line above it moves (the docs cite this file by line number).
import { approvalAnswer } from "./approval-answer.js";

/** An approver's decision, with text in `approved` read as what it says. An answer that is neither yes nor no refuses, and says so. */
function decidedBy(answer: Exclude<ComputerActionApproval, boolean>): { readonly approved: boolean; readonly reason: string } {
  const said = approvalAnswer(answer.approved);
  if (said === "unclear") {
    const own = answer.reason === undefined ? "" : ` Its reason: ${answer.reason}`;
    return { approved: false, reason: `the approver answered neither yes nor no; it has to return approved: true or approved: false.${own}` };
  }
  return { approved: said === "yes", reason: answer.reason ?? (said === "yes" ? "approved by the approver" : "refused by the approver") };
}
