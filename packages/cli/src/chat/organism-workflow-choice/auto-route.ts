/**
 * Signal auto-routing opt-in. By default only a script's explicit orchestration request ("use the
 * task tree", "background lanes", "use the society", "split this across agents") routes a chat turn
 * to the governed organism task tree; the complexity signals are still computed and receipted as
 * telemetry. `OMEGA_CHAT_ORGANISM_AUTO=1` restores the older contract where two or more signals
 * alone escalate the turn.
 */
export const OMEGA_CHAT_ORGANISM_AUTO_ENV = "OMEGA_CHAT_ORGANISM_AUTO" as const;

export function organismSignalAutoRouteEnabled(env: Readonly<Record<string, string | undefined>>): boolean {
  const raw = env[OMEGA_CHAT_ORGANISM_AUTO_ENV]?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

/**
 * An operator route that already chose multi-agent work (`/workflow organism|society|elastic`) is its
 * own opt-in: its task-tree entry keeps following the complexity signals exactly as before, so a
 * signal-heavy turn under `/workflow organism` takes the elastic task-tree entry in the TUI and in
 * line mode alike. Only the default `auto` route needs an explicit request (or the env opt-in).
 */
export function operatorRouteOptsIntoSignalRouting(override: string): boolean {
  return override === "organism" || override === "society" || override === "elastic";
}
