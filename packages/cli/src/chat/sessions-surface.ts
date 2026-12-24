import type { DurableRunRecord, DurableRunStore } from "@omega/core";
import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import { CHAT_SESSION_LIST_DEFAULT_LIMIT, formatSessionList, formatSessionSummaryList, type ChatSessionSummary } from "./session-controls.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";
import { ownField } from "../own-fields.js";
import { formatLiveSessions, listLiveSessions, liveSessionListing } from "./live-sessions.js";
import { resolveChatColor } from "./theme.js";
import { chatOutputColumns } from "./terminal-io.js";
import { buildWorkflowCockpitSummary } from "./workflow-cockpit-summary.js";
import {
  chatSessionRetentionPolicy,
  formatBytes,
  pruneChatSessions,
  savedSessionsWarning,
  type ChatSessionRetentionResult
} from "./session-retention.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

export interface SessionsSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly projectId: string;
  readonly sessionId: string;
  /** The chat's user: only that user's sessions are listed. */
  readonly userId?: string;
  readonly listSessions: () => Promise<readonly DurableRunRecord[]>;
  /** The v2 store enables deletion; injected stores without it still get a truthful preview. */
  readonly sessionStore?: DurableRunStore;
  readonly listSessionSummaries?: () => Promise<readonly ChatSessionSummary[]>;
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
  /** `/sessions live` reads the running chats from the Omega home of this environment. */
  readonly env?: NodeJS.ProcessEnv;
}

export function createSessionsSlashCommand<Ctx>(input: SessionsSlashCommandInput): ChatSlashCommand<Ctx> {
  return {
    name: "/sessions",
    summary: "list this project's resumable sessions (newest first)",
    source: "builtin",
    match: (line) => slashToken(line) === "/sessions",
    run: async (line) => {
      const parsed = parseJsonOnlySessionsArgs(line, input.json);
      if (parsed.ok && parsed.live) {
        const entries = listLiveSessions({ env: input.env ?? input.io.env ?? process.env });
        writeOut(input.io, parsed.json ? `${JSON.stringify({ liveSessions: entries.map(liveSessionListing) })}\n` : formatLiveSessions(entries, { currentPid: process.pid }));
        return;
      }
      if (!parsed.ok) {
        writeOut(input.io, formatSessionsArgumentError(line, parsed.args, parsed.json));
        return;
      }
      let sessionRecords: readonly DurableRunRecord[] = [];
      let sessionSummaries: readonly ChatSessionSummary[] | undefined;
      try {
        if (input.listSessionSummaries !== undefined) {
          sessionSummaries = await input.listSessionSummaries();
        } else {
          sessionRecords = await input.listSessions();
        }
      } catch {
        sessionRecords = [];
        sessionSummaries = [];
      }
      const env = input.env ?? input.io.env ?? process.env;
      if (parsed.prune) {
        if (input.sessionStore === undefined) {
          writeOut(input.io, formatRetentionResult({
            protocol: "omega-chat-session-retention/v1",
            projectId: input.projectId,
            totalSessions: 0,
            protectedSessions: 0,
            totalBytes: 0,
            candidateIds: [],
            candidateBytes: 0,
            policy: chatSessionRetentionPolicy(env),
            warning: false,
            dryRun: parsed.dryRun,
            applied: false,
            removed: 0,
            unsupported: true
          }, parsed.json));
          return;
        }
        const result = await pruneChatSessions(input.sessionStore, input.projectId, input.sessionId, ownField(input, "userId"), {
          // With summaries no record was read here, so the store lists them itself.
          ...(sessionSummaries === undefined ? { records: sessionRecords } : {}),
          dryRun: parsed.dryRun,
          env
        });
        writeOut(input.io, formatRetentionResult(result, parsed.json));
        return;
      }
      const workflow = input.getLastWorkflowReceipt !== undefined
        ? buildWorkflowCockpitSummary(input.getLastWorkflowReceipt())
        : undefined;
      const options = {
        color: resolveChatColor(input.io),
        ...(chatOutputColumns(input.io) !== undefined ? { width: chatOutputColumns(input.io)! - 4 } : {}),
        ...(workflow !== undefined ? { workflow } : {}),
        // QA #18: the human list shows the newest sessions only; `--all` lifts the cap.
        ...(parsed.all ? {} : { limit: CHAT_SESSION_LIST_DEFAULT_LIMIT })
      };
      const rendered = sessionSummaries !== undefined
        ? formatSessionSummaryList(sessionSummaries, input.projectId, input.sessionId, parsed.json, options)
        : formatSessionList(sessionRecords, input.projectId, input.sessionId, parsed.json, {
            ...options,
            ...(input.userId !== undefined ? { userId: input.userId } : {})
          });
      const warning = parsed.json ? undefined : await savedSessionsWarning({
        records: sessionSummaries === undefined ? sessionRecords : undefined,
        store: input.sessionStore,
        projectId: input.projectId,
        currentSessionId: input.sessionId,
        userId: ownField(input, "userId"),
        env
      });
      writeOut(input.io, `${rendered}${warning ?? ""}`);
    }
  };
}

function parseJsonOnlySessionsArgs(
  line: string,
  globalJson: boolean
):
  | { readonly ok: true; readonly json: boolean; readonly all: boolean; readonly live: boolean; readonly prune: boolean; readonly dryRun: boolean }
  | { readonly ok: false; readonly json: boolean; readonly args: string } {
  const args = line.trim().split(/\s+/).slice(1);
  const json = globalJson || args.includes("--json");
  const all = args.includes("--all");
  const prune = args.includes("prune");
  const confirm = prune && args.includes("confirm");
  const dryRun = args.includes("--dry-run");
  const extras = args.filter((arg) => !["--json", "--all", "prune", "--dry-run"].includes(arg) && !(confirm && arg === "confirm"));
  if (extras.length === 0 && !prune && !dryRun) {
    return { ok: true, json, all, live: false, prune: false, dryRun: false };
  }
  if (prune && extras.length === 0 && !all) {
    return { ok: true, json, all: false, live: false, prune: true, dryRun: dryRun || !confirm };
  }
  if (extras.length === 1 && (extras[0] === "live" || extras[0] === "--live") && !all && !prune && !dryRun) {
    return { ok: true, json, all: false, live: true, prune: false, dryRun: false };
  }
  return {
    ok: false,
    json,
    args: args.join(" ")
  };
}

function formatSessionsArgumentError(line: string, args: string, json: boolean): string {
  const error = {
    protocol: "omega-chat-command-error/v0",
    input: line.trim(),
    token: "/sessions",
    reason: "unexpected-arguments",
    args,
    valid: ["--json", "--all", "live", "prune", "confirm", "--dry-run"],
    examples: ["/sessions --json", "/sessions --all", "/sessions prune"]
  };
  if (json) {
    return `${JSON.stringify({ commandError: error })}\n`;
  }
  return [
    "",
    "  Command not run: /sessions only accepts --json, --all, live and prune [confirm].",
    `  Extra arguments: ${args}`,
    "  Try: /sessions prune",
    "  Search: /help sessions",
    ""
  ].join("\n");
}

function formatRetentionResult(result: ChatSessionRetentionResult, json: boolean): string {
  if (json) {
    return `${JSON.stringify({
      sessionRetention: {
        ...result,
        totalBytes: result.totalBytes,
        candidateBytes: result.candidateBytes
      }
    })}\n`;
  }
  const action = result.dryRun ? "preview" : result.applied ? "removed" : "found";
  const suffix = result.unsupported ? " — this store cannot remove records" : "";
  return [
    "",
    `  Session retention ${action}: ${result.candidateIds.length} candidate${result.candidateIds.length === 1 ? "" : "s"} · ${formatBytes(result.candidateBytes)} recoverable${suffix}`,
    `  Store: ${result.totalSessions} session${result.totalSessions === 1 ? "" : "s"} · ${formatBytes(result.totalBytes)} saved data · ${result.protectedSessions} protected (open, titled or pinned)`,
    ...(result.dryRun ? [result.candidateIds.length === 0 ? "  Nothing to remove." : `  Nothing changed. Run /sessions prune confirm to remove ${result.candidateIds.length === 1 ? "it" : "them"}.`] : []),
    ...(result.applied ? [`  Removed ${result.removed} session record${result.removed === 1 ? "" : "s"}.`] : []),
    ""
  ].join("\n");
}
