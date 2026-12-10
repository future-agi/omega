// Delegated work, sessions: a worker already run as a supervised subagent session becomes a
// delegated-work session, the record a review, a merge and a recovery plan all point at. Its events
// replay the delegation, the handoff message and the worker's commitment on a trace.
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FileSubagentSessionStore,
  LocalSandbox,
  SubagentSupervisor,
  createDelegatedWorkSessionEvents,
  createDelegatedWorkSessionFromSubagentSession,
  createShellSubagentProfile
} from "@omega/core";

export async function main() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "omega-delegated-session-")));
  const supervisor = new SubagentSupervisor({
    store: new FileSubagentSessionStore(join(root, "subagent-sessions.json"))
  });
  try {
    const started = await supervisor.start({
      task: "Fix the typo in greet.sh",
      profile: createShellSubagentProfile({
        id: "fixer",
        name: "Typo fixer",
        command: process.execPath,
        args: ["-e", "process.stdin.resume(); process.stdin.on('end', () => console.log('fixed'))"]
      }),
      sandbox: new LocalSandbox({ mode: "local", root, inheritEnv: false }),
      parent: { agentId: "lead" }
    });
    const record = await supervisor.wait(started.id);

    const session = createDelegatedWorkSessionFromSubagentSession(record, { // (1)
      planId: "greet-fixes",
      workItemId: "typo",
      patchRefs: ["omega://worker-patch-captures/patch-typo"]
    });
    console.log(`session: ${session.status}, runtime ${session.runtime.kind}`);
    console.log(`worker ${session.worker.id} -> integrator ${session.integrator.id}`);
    const { transcriptRefs, patchRefs } = session;
    console.log(`transcript: ${transcriptRefs.length} replay ref, ${patchRefs.length} patch`);
    for (const event of createDelegatedWorkSessionEvents(session)) { // (2)
      const status = event.task?.status ?? event.commitment?.status ?? event.message?.intent;
      console.log(`  ${event.kind}: ${status}`);
    }
    return { record, session };
  } finally {
    supervisor.dispose();
  }
}

if (process.argv[1] === import.meta.filename) await main();
