/**
 * OMEGA-QA-041 — `/connectors` and `/webhooks` in a local chat session.
 *
 * One concern: answering for two commands that are REAL but belong to a mode this session is not in.
 *
 * Both are managed-workspace surfaces, fully implemented in `tui/workspace-controller.ts` and listed
 * in the `tui/slash.ts` catalog. A `--local` session never registered them, so the catalog advertised
 * commands the registry did not hold and the operator got `Unknown slash command: /connectors` with
 * `Did you mean: /connect` — a suggestion for an unrelated command.
 *
 * Dropping them from the catalog would have been the other honest option, but it hides real
 * capability: these commands work, just not here. So they are registered everywhere and say which
 * mode reaches them. Nothing is invented — no local connector or webhook state is read or implied.
 */

import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";

const REMOTE_MANAGED_PROTOCOL = "omega-chat-remote-managed/v0";

/** How a local session reaches the managed workspace these commands operate on. */
const WORKSPACE_COMMAND = "omega chat --workspace-transport daemon --workspace-server <url>";

export interface RemoteManagedSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
}

interface RemoteManagedSurface {
  readonly name: string;
  readonly summary: string;
  readonly what: string;
  /** Terminal commands that reach the same data without a managed chat session, if any exist. */
  readonly alsoReachableBy: readonly string[];
}

const SURFACES: readonly RemoteManagedSurface[] = [
  {
    name: "/connectors",
    summary: "managed-workspace connectors — available when chat is attached to a workspace",
    what: "inspects connectors and governs OAuth/API-key agent bindings on a managed workspace",
    alsoReachableBy: ["omega os connectors", "omega os connectors show <id>"]
  },
  {
    name: "/webhooks",
    summary: "managed-workspace webhooks — available when chat is attached to a workspace",
    what: "inspects webhook events, subscriptions, deliveries and replays on a managed workspace",
    alsoReachableBy: []
  }
];

export function createRemoteManagedSlashCommands<Ctx>(
  input: RemoteManagedSlashCommandInput
): readonly ChatSlashCommand<Ctx>[] {
  return SURFACES.map((surface) => createRemoteManagedSlashCommand<Ctx>(input, surface));
}

function createRemoteManagedSlashCommand<Ctx>(
  input: RemoteManagedSlashCommandInput,
  surface: RemoteManagedSurface
): ChatSlashCommand<Ctx> {
  return {
    name: surface.name,
    summary: surface.summary,
    acceptsArgs: true,
    source: "builtin",
    match: (line) => slashToken(line) === surface.name,
    run: async (line) => {
      const json = input.json || /(^|\s)--json(\s|$)/u.test(line);
      writeOut(input.io, formatRemoteManagedReceipt(surface, json));
    }
  };
}

export function formatRemoteManagedReceipt(surface: RemoteManagedSurface, json: boolean): string {
  if (json) {
    return `${JSON.stringify({
      remoteManaged: {
        protocol: REMOTE_MANAGED_PROTOCOL,
        command: surface.name,
        available: false,
        mode: "local",
        requiresMode: "managed-workspace",
        reason: "This session is local; the command operates on a managed workspace.",
        what: surface.what,
        workspaceCommand: WORKSPACE_COMMAND,
        alsoReachableBy: surface.alsoReachableBy,
        readsLocalState: false,
        modelTurn: false
      }
    })}\n`;
  }
  return [
    "",
    `  ${surface.name} — not available in a local session`,
    `    What it does: ${surface.what}.`,
    `    Reach it: start chat against the workspace — ${WORKSPACE_COMMAND}`,
    ...(surface.alsoReachableBy.length > 0
      ? [`    From a terminal: ${surface.alsoReachableBy.join("  ·  ")}`]
      : []),
    "    Nothing local was read or changed.",
    `    Details: ${surface.name} --json`,
    ""
  ].join("\n");
}
