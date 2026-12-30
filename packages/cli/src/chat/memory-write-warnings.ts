/**
 * A failed automatic memory write is reported only as a `memory.write.failed` trace event (core runtime). Line mode and
 * the TUI both turn those events into the same short warnings here.
 */
import { memoryFolderRefused } from "../memory-file-problem.js";
import type { ToolSecretTraceEvent } from "./tool-secret-notice.js";

export interface MemoryWriteWarnings {
  /** A record write at any scope but `session` failed this turn. */
  readonly project?: string;
  /** A session record write failed this turn. */
  readonly session?: string;
}

const eventDatum = (event: ToolSecretTraceEvent, key: string): unknown =>
  event.data !== null && typeof event.data === "object"
    ? Object.getOwnPropertyDescriptor(event.data, key)?.value
    : undefined;

/** Why memory writes failed, the reason a person can act on first. */
const WRITE_REASONS = [
  "its folder is not writable",
  "the memory file is held until you trust the folder",
  "the memory file is held",
  "the memory file is only read",
  "the project is busy",
] as const;
type WriteReason = (typeof WRITE_REASONS)[number] | "write failed";

/**
 * Decided by the kind of the error. A system error starts with its code (`EACCES: ...`), and the text after it names a path: a folder may be called
 * `blockchain`. The text about a held file can name one too. The other sentences of the store name none, so there a word is enough.
 */
function memoryWriteReason(error: string): WriteReason {
  if (memoryFolderRefused(error)) return "its folder is not writable";
  const system = /^(E[A-Z0-9]+): /u.exec(error)?.[1];
  if (system !== undefined)
    return /^(?:EBUSY|EAGAIN|ELOCKED)$/u.test(system) ? "the project is busy" : "write failed";
  if (/memory file is held|nothing is saved in it|nothing in it was changed/u.test(error))
    return /until the folder is trusted|trust the folder/u.test(error)
      ? "the memory file is held until you trust the folder"
      : "the memory file is held";
  if (error.includes("memory file is read-only")) return "the memory file is only read";
  return /lock|lease|busy/i.test(error) ? "the project is busy" : "write failed";
}

const failedWriteReason = (events: readonly ToolSecretTraceEvent[]): WriteReason => {
  const reasons = events.map((event) =>
    memoryWriteReason(String(eventDatum(event, "error") ?? "")),
  );
  return WRITE_REASONS.find((reason) => reasons.includes(reason)) ?? "write failed";
};

/**
 * The turn's memory write warnings. Only a record write names a `scope`; the maintenance sweep and session digests
 * (`operation`) are housekeeping, and their failure does not mean the turn was not saved.
 */
export function memoryWriteWarnings(events: readonly ToolSecretTraceEvent[]): MemoryWriteWarnings {
  const failed = events.filter(
    (event) =>
      event.kind === "memory.write.failed" && typeof eventDatum(event, "scope") === "string",
  );
  const session = failed.filter((event) => eventDatum(event, "scope") === "session");
  const project = failed.filter((event) => eventDatum(event, "scope") !== "session");
  return {
    ...(project.length > 0
      ? { project: `not saved to project memory: ${failedWriteReason(project)}` }
      : {}),
    ...(session.length > 0
      ? { session: `not saved to session memory: ${failedWriteReason(session)}` }
      : {}),
  };
}

/** The notice the TUI shows under a turn whose memory write failed. */
export function memoryWriteFailureNotice(warnings: MemoryWriteWarnings): string | undefined {
  const parts = [warnings.session, warnings.project].filter(
    (part): part is string => part !== undefined,
  );
  if (parts.length === 0) return undefined;
  // Only a write that failed for no reason it names can be a file that is unreadable or no memory store.
  const unexplained = parts.some((part) => part.endsWith(": write failed"));
  const goesOn = unexplained
    ? "The memory file may be unreadable or not a memory store; chat goes on without saving to it."
    : "Chat goes on without saving to it.";
  return `⚠ ${parts.join("; ")}. ${goesOn}`;
}

interface MemoryWarningRoute {
  readonly original: NodeJS.Process["emitWarning"];
  readonly routed: NodeJS.Process["emitWarning"];
  readonly notifiers: Array<(text: string) => boolean>;
}

const routes = new WeakMap<NodeJS.Process, MemoryWarningRoute>();

/**
 * While the TUI owns the screen, a memory store warning (`OmegaMemoryWarning`, such as an empty sealed store) goes to
 * `notify` instead of being printed over the frame. `notify` returns false when it cannot show it; the warning then
 * prints as before. One wrapper is installed per process and the most recent live route gets the warning, so routes
 * may be removed in any order. Returns the function that removes this route; the last one puts `emitWarning` back.
 */
export function routeMemoryWarnings(
  notify: (text: string) => boolean,
  proc: NodeJS.Process = process,
): () => void {
  let route = routes.get(proc);
  if (route === undefined) {
    const notifiers: Array<(text: string) => boolean> = [];
    const original = proc.emitWarning;
    const routed = ((warning: unknown, ...rest: unknown[]) => {
      const first = rest[0];
      const type =
        typeof first === "string" ? first : (first as { type?: unknown } | undefined)?.type;
      const name = typeof type === "string" ? type : warning instanceof Error ? warning.name : "";
      const message =
        typeof warning === "string" ? warning : warning instanceof Error ? warning.message : "";
      if (name === "OmegaMemoryWarning" && message.length > 0) {
        const text = `⚠ memory: ${message}`;
        for (let index = notifiers.length - 1; index >= 0; index -= 1) {
          if (notifiers[index]?.(text) === true) return;
        }
      }
      (original as (...args: unknown[]) => void).call(proc, warning, ...rest);
    }) as NodeJS.Process["emitWarning"];
    route = { original, routed, notifiers };
    routes.set(proc, route);
    proc.emitWarning = routed;
  }
  const active = route;
  active.notifiers.push(notify);
  let removed = false;
  return () => {
    if (removed) return;
    removed = true;
    const index = active.notifiers.lastIndexOf(notify);
    if (index >= 0) active.notifiers.splice(index, 1);
    if (active.notifiers.length > 0) return;
    routes.delete(proc);
    if (proc.emitWarning === active.routed) proc.emitWarning = active.original;
  };
}
