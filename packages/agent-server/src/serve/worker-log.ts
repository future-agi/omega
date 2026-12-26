// What the server's log says when the project's worker goes away and comes back.
import type { StudioDevEvent } from "@omega/studio-protocol";

/** An entry of the project, with why it could not be loaded, if so. */
export interface LoggedEntry {
  readonly id: string;
  readonly loadError?: { readonly message: string };
}

/** The log line for a worker event, or undefined for one that needs none. `entries` are the project's as they stand now. */
export function serveWorkerLine(
  event: StudioDevEvent,
  entries: readonly LoggedEntry[] = [],
): string | undefined {
  switch (event.kind) {
    case "studio.worker.exited": {
      const runs =
        event.inFlight === 0
          ? ""
          : `; ${event.inFlight} run(s) it was executing are interrupted and can be continued`;
      return `the project's worker (pid ${event.pid}) exited on its own (${event.signal ?? `code ${event.code}`})${runs}`;
    }
    case "studio.worker.reloaded": {
      const lost = entries.flatMap(({ id, loadError }) =>
        loadError === undefined ? [] : [`${id} could not be loaded: ${loadError.message}`],
      );
      const but =
        lost.length === 0
          ? ""
          : `, but ${lost.join("; ")}. ${lost.length === 1 ? "Its" : "Their"} runs are refused: restart the server when the cause is gone`;
      return oneLine(`the project's worker is running again (pid ${event.pid})${but}`);
    }
    case "studio.worker.failed":
      return oneLine(
        `the project's worker ${event.failure === "crashes" ? "is not running" : "could not load the project"}: ${event.problem}. Runs are refused and /health answers 503 until it runs`,
      );
    default:
      return undefined;
  }
}

/** The error of a module can hold line breaks; the log has one line for each event. */
const oneLine = (text: string): string => text.replace(/\s+/g, " ");
