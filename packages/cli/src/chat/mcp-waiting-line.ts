/** Which MCP servers a starting chat still waits for, and how its waiting line names them. */
import { displayText } from "../display-cut.js";

export interface McpWaitingOptions {
  /** Called with the servers that have not answered yet: at the start, after each one that answers or fails, and with none when the wait ends. */
  readonly onWaiting?: (names: readonly string[]) => void;
}

/** Returns what ends the reports: a server that answers after the wait must not touch the line of an open chat. */
export function reportWaitingServers<
  Server extends { readonly name: string; readonly enabled?: boolean },
>(
  servers: readonly Server[],
  answers: readonly Promise<unknown>[],
  isSkipped: (server: Server) => boolean,
  onWaiting: McpWaitingOptions["onWaiting"],
): () => void {
  if (onWaiting === undefined) return () => undefined;
  const waiting = new Map<number, string>();
  servers.forEach((server, index) => {
    if (server.enabled !== false && !isSkipped(server)) waiting.set(index, server.name);
  });
  const tell = (): void => onWaiting([...waiting.values()]);
  if (waiting.size > 0) tell();
  answers.forEach((answer, index) => {
    const settled = (): void => {
      if (waiting.delete(index)) tell();
    };
    answer.then(settled, settled);
  });
  return () => {
    const left = waiting.size;
    waiting.clear();
    if (left > 0) tell();
  };
}

const NAMED_SERVERS = 2;
const NAME_CHARACTERS = 40;

/** `waiting for MCP servers docs, search and 1 more`; undefined when none is left. The names are outside text. */
export function waitingServersHint(names: readonly string[]): string | undefined {
  if (names.length === 0) return undefined;
  const shown = names
    .filter((_, index) => index < NAMED_SERVERS)
    .map((name) => displayText(name, { max: NAME_CHARACTERS, suffix: "…" }));
  const more = names.length - shown.length;
  const listed = more > 0 ? `${shown.join(", ")} and ${more} more` : shown.join(" and ");
  return `waiting for MCP server${names.length === 1 ? "" : "s"} ${listed}`;
}
