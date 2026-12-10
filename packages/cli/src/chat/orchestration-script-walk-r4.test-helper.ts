/**
 * Test support for the round-4 walk tests: a host that fails to open, as the child-process host does when no
 * launcher passes its probe, and the tool result of one run on it. No model or provider is called.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileOmegaDurableTaskJournalStore, type JsonObject, type ToolExecutionContext } from "@omega/core";
import { OrchestrationHostError, type OrchestrationInterpreterHost } from "./orchestration-script-host.js";
import { createOrchestrationScriptTool } from "./orchestration-script-tool.js";
import { FakeLaneLauncher, TEST_ROSTER } from "./orchestration-script.test-helper.js";

/** The reason a launcher-less host gives; the surfaces must carry it to the operator. */
export const SANDBOX_UNAVAILABLE_REASON = "no OS sandbox could be resolved: the bwrap probe failed and docker did not answer";

/** A host that fails to open with `code`. */
export function failingHost(code: "sandbox_unavailable" | "scripts_disabled", message: string): OrchestrationInterpreterHost {
  return {
    kind: "child-process",
    open: async () => {
      throw new OrchestrationHostError(code, message);
    }
  };
}

/** The tool result of one run (file journal in a fresh temp workspace) on a host that fails to open with `code`. */
export async function failingHostResult(
  code: "sandbox_unavailable" | "scripts_disabled" = "sandbox_unavailable",
  message = SANDBOX_UNAVAILABLE_REASON
): Promise<JsonObject> {
  const root = mkdtempSync(path.join(tmpdir(), "omega-walk-r4-host-"));
  const journalPath = (runId: string): string => path.join(root, ".omega", "orchestration-scripts", runId, "journal.json");
  const tool = createOrchestrationScriptTool({
    permissionMode: () => "full-access",
    getLauncher: () => new FakeLaneLauncher(),
    getSubagents: () => TEST_ROSTER,
    openJournal: (runId) => new FileOmegaDurableTaskJournalStore(journalPath(runId)),
    journalPath,
    host: failingHost(code, message),
    env: {},
    newRunId: () => "osr-sandboxunavail2a"
  });
  const context = { sessionId: "walk-r4-fixture", userId: "fixture-operator" } as ToolExecutionContext;
  try {
    return await tool.execute({ script: 'return await agent("hello");' }, context) as JsonObject;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
