import { builtInToolCallName, type ToolApprovalRequest } from "@omega/core";
import { ownField } from "../own-fields.js";

/**
 * How often each MCP server was connected or changed a tool while the chat ran. The definition below does not show
 * it: a changed tool keeps its imported one, and the runtime keeps the first tool registered under a name.
 */
const serverChanges = new Map<string, number>();

/** An MCP server was connected, unloaded or changed a tool: what a person allowed for it before no longer counts. */
export function forgetSessionApprovalsOfServer(server: string): void {
  serverChanges.set(server, (serverChanges.get(server) ?? 0) + 1);
}

interface AllowedCall {
  readonly tool: string;
  /** The tool's annotations: each import of a server and each written tool has its own object. */
  readonly definition: unknown;
  readonly changes: number;
  readonly trustedFolder: boolean;
}

function allowedCall(request: ToolApprovalRequest, trustedFolder: boolean): AllowedCall {
  const annotations = ownField(request, "annotations");
  const source =
    annotations === undefined ? undefined : ownField(annotations, "provenance")?.source;
  return {
    tool: String(request.toolName),
    // Omega's own tools do not change while it runs, but a model switch builds them again.
    definition: builtInToolCallName(request) === undefined ? annotations : undefined,
    changes: source === undefined ? 0 : (serverChanges.get(source) ?? 0),
    trustedFolder,
  };
}

/**
 * The tool calls a person allowed with "session" on a card. Each entry stands for one call: this tool, as it was
 * defined then, with these arguments. Kept in memory only, until the chat ends or `/clear` starts a new one.
 */
export class SessionToolApprovals {
  #calls = new Map<string, AllowedCall>();

  /**
   * For the card of this call: the function its "session" answer runs. The answer is for what was true when the card
   * was made, and one that comes after `clear()` is not kept. `key` names the tool and its arguments.
   */
  onCard(key: string, request: ToolApprovalRequest, trustedFolder: boolean): () => void {
    const calls = this.#calls;
    const call = allowedCall(request, trustedFolder);
    return () => void calls.set(key, call);
  }

  allows(key: string, request: ToolApprovalRequest, trustedFolder: boolean): boolean {
    const given = this.#calls.get(key);
    if (given === undefined) return false;
    const now = allowedCall(request, trustedFolder);
    return (
      given.definition === now.definition &&
      given.changes === now.changes &&
      given.trustedFolder === now.trustedFolder
    );
  }

  /** The tool of each allowed call. */
  get tools(): readonly string[] {
    return [...this.#calls.values()].map(({ tool }) => tool);
  }

  clear(): void {
    this.#calls = new Map();
  }

  copy(): SessionToolApprovals {
    const copy = new SessionToolApprovals();
    for (const [key, call] of this.#calls) copy.#calls.set(key, call);
    return copy;
  }
}
