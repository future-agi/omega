/**
 * OMEGA-QA-048 — `/retry-start` in a session that started successfully.
 *
 * One concern: answering `/retry-start` outside the startup-remediation shell.
 *
 * `startup-remediation-shell.ts` registers `/retry-start` on its OWN registry, which only exists
 * while startup is blocked. On a healthy start that registry is never built, so the command the
 * blocked-startup screen tells operators to remember (`run omega setup in another terminal, then
 * type /retry-start here`) came back as `Unknown slash command: /retry-start`, suggesting `/retry` —
 * a different command that re-sends the last turn.
 *
 * Registering it unconditionally makes the name mean one thing everywhere: retry startup resolution.
 * Here there is nothing to retry, so it says so and points at what actually reports startup health,
 * rather than pretending to re-run anything.
 */

import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";

const RETRY_START_PROTOCOL = "omega-chat-retry-start/v0";

export interface RetryStartSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
}

/**
 * The healthy-session `/retry-start`. The remediation shell keeps its own registration, which takes
 * precedence there because that shell runs its own registry — this one is never reached while
 * startup is actually blocked.
 */
export function createRetryStartSlashCommand<Ctx>(
  input: RetryStartSlashCommandInput
): ChatSlashCommand<Ctx> {
  return {
    name: "/retry-start",
    aliases: ["/restart-chat"],
    summary: "retry startup resolution — reports that startup already succeeded in this session",
    acceptsArgs: true,
    source: "builtin",
    match: (line) => ["/retry-start", "/restart-chat"].includes(slashToken(line)),
    run: async (line) => {
      const json = input.json || /(^|\s)--json(\s|$)/u.test(line);
      writeOut(input.io, formatStartupAlreadyResolvedReceipt(json));
    }
  };
}

export function formatStartupAlreadyResolvedReceipt(json: boolean): string {
  if (json) {
    return `${JSON.stringify({
      retryStart: {
        protocol: RETRY_START_PROTOCOL,
        startupResolved: true,
        retried: false,
        reason: "Startup already succeeded in this session; there is nothing to retry.",
        next: ["/status --json", "/doctor --json", "/model"],
        restart: "exit and run omega chat again to pick up new auth or setup",
        modelTurn: false
      }
    })}\n`;
  }
  return [
    "",
    "  Startup already succeeded — nothing to retry.",
    "    This command exists for the blocked-startup screen, where it re-runs startup resolution",
    "    after you fix auth or setup in another terminal. This session got past that.",
    "    Check health: /status · /doctor · pick a model with /model",
    "    New sign-in or setup: leave with /exit and start chat again so it is picked up.",
    "    Details: /retry-start --json",
    ""
  ].join("\n");
}
