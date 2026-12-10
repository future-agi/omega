// The tools that start a subagent, on their own: the page's initial code (Chat's ask) reads this set without loading the
// subagent rows' module (subagent-rows.ts re-exports it).

/** The tools that start a subagent: a call of one that did not run is a spawn that was not allowed. */
export const SUBAGENT_SPAWN_TOOLS: ReadonlySet<string> = new Set(["subagent_spawn", "subagent_session_start"]);
