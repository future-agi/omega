import { rm } from "node:fs/promises";
import { acquireProcessClaim, ProcessClaimBusyError } from "@omega/core";
import { OmegaAgentSessionError } from "./session-errors.js";
import { deadTurnLabels } from "./journal.js";
import { fingerprintMatches, parseStoredSession, SessionSchemaError, type SessionConfig, type StoredSession } from "./session-schema.js";
import { preparePrivateDirectories, readStateFile, sessionPaths, sessionRefusal, underMutationLock, workspaceIdentity, writeStateFile } from "./session-store.js";
import type { OmegaAgentReconcileInput, OmegaAgentReconcileResult, OmegaAgentReconciliationOutcome } from "./decision-types.js";

const OUTCOMES = new Set<OmegaAgentReconciliationOutcome>(["applied", "not_applied", "unknown"]);

/**
 * Clear an `interrupted` session the host has inspected: every effect it names must be declared, and nothing is
 * re-run. A `running` session whose run is gone (its claim was free) counts as interrupted, its effects named by
 * the run journal. The committed conversation is kept; the run journal and any decision record are removed; the
 * session becomes idle and `lastRun` records the reconciliation. A suspended, idle or differently configured
 * session is refused untouched.
 */
export async function reconcileNamedSession(input: OmegaAgentReconcileInput & {
  readonly workspaceRoot: string; readonly config: SessionConfig; readonly legacyConfig?: SessionConfig; readonly maxBytes: number; readonly maxMessages: number;
}): Promise<OmegaAgentReconcileResult> {
  const paths = sessionPaths(input.workspaceRoot, input.sessionId);
  const refuse = sessionRefusal(input.sessionId, paths.state, "open");
  const signal = input.signal ?? new AbortController().signal;
  await preparePrivateDirectories(paths, refuse);
  let claim;
  try { claim = acquireProcessClaim(paths.claim); } catch (error) {
    if (error instanceof ProcessClaimBusyError) return refuse("busy", "another run holds it");
    return refuse("storage", `its claim file could not be created (${error instanceof Error ? error.message : String(error)})`);
  }
  try {
    const identity = await workspaceIdentity(input.workspaceRoot);
    return await underMutationLock(paths, signal, 5_000, async () => {
      const read = await readStateFile(paths.state, input.maxBytes, refuse);
      if (read === undefined) return refuse("not_suspended", "it does not exist", "Nothing to reconcile.");
      let stored: StoredSession;
      try { stored = parseStoredSession(read.value, { maxMessages: input.maxMessages, maxTodoItems: input.config.maxTodoItems }); }
      catch (error) { return refuse(error instanceof SessionSchemaError ? "corrupt" : "storage", `stored state is invalid (${error instanceof Error ? error.message : String(error)})`); }
      if (stored.workspace.root !== identity.root || stored.workspace.inode !== identity.inode || !fingerprintMatches(stored, input.config, input.legacyConfig)) {
        refuse("mismatch", "it belongs to another workspace or configuration");
      }
      const e = stored.execution;
      if (e.state !== "interrupted" && e.state !== "running") {
        return refuse("not_suspended", `it is ${e.state}, not interrupted; nothing to reconcile`, "Only an interrupted session is reconciled.");
      }
      const expected = [...new Set(e.state === "interrupted" ? e.uncommittedTools : await deadTurnLabels(paths, input.maxBytes))].sort();
      const named = Object.keys(input.outcomes ?? {}).sort();
      if (named.length !== expected.length || named.some((label, i) => label !== expected[i]) || named.some((label) => !OUTCOMES.has(input.outcomes[label]!))) {
        refuse("not_suspended", `declare exactly the uncertain effects [${expected.join(" | ")}] as applied, not_applied or unknown; got [${named.join(" | ")}]`,
          "Inspect the workspace and each named effect, then declare every one.");
      }
      signal.throwIfAborted();
      if (!claim.isHeld()) refuse("claim_lost", "its claim was taken over; nothing was written");
      const now = new Date().toISOString();
      const next: StoredSession = { ...stored, revision: stored.revision + 1, updatedAt: now, execution: { state: "idle" },
        lastRun: { invocationId: e.invocationId, status: "reconciled", finishedAt: now } };
      writeStateFile(paths.state, JSON.stringify(next));
      await rm(paths.journal, { force: true });
      await rm(paths.decision, { force: true });
      return { sessionId: input.sessionId, revision: next.revision, invocationId: e.invocationId,
        outcomes: Object.fromEntries(named.map((label) => [label, input.outcomes[label]!])), execution: "idle" as const };
    });
  } catch (error) {
    if (error instanceof OmegaAgentSessionError || signal.aborted) throw error;
    return refuse("storage", `it could not be reconciled (${error instanceof Error ? error.message : String(error)})`);
  } finally {
    try { claim.release(); } catch { /* an unremovable claim names this live process until it exits */ }
  }
}
