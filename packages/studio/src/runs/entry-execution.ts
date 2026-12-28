// What runs an entry's runs here now, or why nothing does: one concern. Asked when a run is accepted, and again when one that
// waited starts, since the code may have been changed meanwhile.

import { StudioProtocolError } from "@omega/studio-protocol";
import type { StudioServerState } from "../routes/route.js";
import type { StudioExecutionContext } from "../run-execution.js";

export function entryExecution(
  state: Pick<StudioServerState, "entries" | "executions">,
  entryId: string,
): StudioExecutionContext {
  const entry = state.entries.get(entryId);
  if (entry === undefined)
    throw new StudioProtocolError(
      "entry_not_found",
      `No entry has the id ${JSON.stringify(entryId)}`,
      404,
      { entryId },
    );
  const context = state.executions.get(entryId);
  if (context !== undefined) return context;
  if (entry.body === undefined) {
    throw new StudioProtocolError(
      "entry_unavailable",
      `Entry ${JSON.stringify(entryId)} failed to load: ${entry.loadError?.message ?? ""}`,
      409,
      {
        entryId,
        loadError: {
          ...(entry.loadError ?? { code: "module_failed", message: "unknown error", hint: null }),
        },
      },
    );
  }
  const reason =
    entry.kind === "agent"
      ? "its module exports no `app` (createOmega) to chat with the agent"
      : "its module exports no `app` (createOmega) to run its workflow with";
  throw new StudioProtocolError(
    "entry_unavailable",
    `Entry ${JSON.stringify(entryId)} cannot run here: ${reason}`,
    409,
    { entryId },
  );
}
