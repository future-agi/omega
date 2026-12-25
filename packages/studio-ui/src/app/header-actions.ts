// The header's Deploy, Schedules, Stop or resume and Monitor can be opened from elsewhere: on a phone the first three leave the header row
// for the ☰ menu's Deployment items (ProjectsLink.tsx), and inside an agent all four leave it (DeployMenu.tsx, the ☰ menu). One concern: the window events that ask for them, and the hook each button uses to listen. Each
// button stays mounted (hidden, not removed), so the panel it opens keeps its own state.

import { useEffect } from "react";

export type HeaderAction = "deploy" | "schedules" | "stop" | "monitor";
const EVENT = { deploy: "studio:open-deploy", schedules: "studio:open-schedules", stop: "studio:open-stop", monitor: "studio:open-monitor" } as const;
/** Stop and Resume belong to the Deploy button (its panel, or the header's Stop or resume for a caller who may stop but not deploy). */
const BUTTON = { deploy: ".header-deploy", schedules: ".header-schedules", stop: ".header-deploy", monitor: ".header-monitor" } as const;

/** Only `omega serve` is a deployment: under `omega dev` the stop would halt the local server, not what was deployed. */
export function served(info: unknown): boolean {
  if (typeof info !== "object" || info === null || !Object.hasOwn(info, "server")) return false;
  const server: unknown = Reflect.get(info, "server");
  return typeof server === "object" && server !== null && Object.hasOwn(server, "name") && Reflect.get(server, "name") === "omega serve";
}

/** Asks the header's button for `action` to open its panel. */
export function openHeaderAction(action: HeaderAction): void {
  window.dispatchEvent(new Event(EVENT[action]));
}

/** Whether the header has the button for `action` now (Schedules shows only when the server lists any). */
export function headerHas(action: HeaderAction): boolean {
  return document.querySelector(`[data-testid="header"] ${BUTTON[action]}`) !== null;
}

/** Calls `open` whenever another control (the ☰ menu on a phone) asks for `action`. */
export function useOpenedFromPopover(action: HeaderAction, open: () => void): void {
  useEffect(() => {
    // A page with no window to listen on (a server render, a test's stand-in) has no popover to ask.
    if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
    window.addEventListener(EVENT[action], open);
    return () => window.removeEventListener(EVENT[action], open);
  }, [action, open]);
}

let focusedSchedule: string | undefined;
/** Opens the Schedules dialog at one schedule (a run's "Schedule:" link): the dialog shows it marked and in view. */
export function openSchedule(cronId: string): void {
  focusedSchedule = cronId;
  openHeaderAction("schedules");
}
/** The schedule the dialog was asked to show, without taking it (a render reads it; takeScheduleFocus clears it after). */
export function scheduleFocus(): string | undefined {
  return focusedSchedule;
}
/** The schedule the dialog was asked to show, once: a later opening shows none. */
export function takeScheduleFocus(): string | undefined {
  const cronId = focusedSchedule;
  focusedSchedule = undefined;
  return cronId;
}

/** Under omega serve: true when its info names no deployment (serve started for a project), false for a deployment's own server. */
export function servedForProject(info: unknown): boolean {
  if (!served(info)) return false;
  return !Object.hasOwn(info as object, "deployment") || Reflect.get(info as object, "deployment") === null;
}

/** Under omega serve for a project, its Stop and Resume act on the serve process itself (the deploy capability shows only in dev mode). */
export function serveOwnStop(info: unknown): boolean {
  if (!servedForProject(info)) return false;
  const capabilities: unknown = Object.hasOwn(info as object, "capabilities") ? Reflect.get(info as object, "capabilities") : undefined;
  return !Array.isArray(capabilities) || !capabilities.includes("deploy");
}
