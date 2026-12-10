// SubagentSupervisorOptions: runner, store and supervisorId. Where sessions are kept, which runner
// they use, and why a restarted supervisor needs a fixed id.
import { rmSync } from "node:fs";
import { join } from "node:path";
import {
  CommandSubagentRunner,
  createShellSubagentProfile,
  FileSubagentSessionStore,
  SubagentSupervisor
} from "@omega/core";
import { node, workspace } from "../workspace.ts";

export async function main() {
  const { root, sandbox } = workspace();
  const file = join(root, "sessions.json");
  const talk = createShellSubagentProfile({ id: "long", ...node("console.log('x'.repeat(40))") });
  const hang = createShellSubagentProfile({ id: "stuck", ...node("setInterval(() => {}, 1000)") });

  const desk = new SubagentSupervisor({
    runner: new CommandSubagentRunner({ previewChars: 12, defaultTimeoutMs: 5_000 }), // (1)
    store: new FileSubagentSessionStore(file), // (2)
    supervisorId: "review-desk" // (3)
  });
  const started = await desk.start({ task: "print", profile: talk, sandbox });
  const finished = await desk.wait(started.id);
  let duplicate = "";
  try {
    new SubagentSupervisor({ supervisorId: "review-desk" });
  } catch (error) {
    duplicate = (error as Error).message;
  }
  const left = await desk.start({ task: "wait", profile: hang, sandbox, timeoutMs: 1_000 });
  desk.dispose(); // as if this supervisor had stopped with the session still running

  const reopen = (supervisorId: string) =>
    new SubagentSupervisor({ store: new FileSubagentSessionStore(file), supervisorId });
  const other = reopen("other-desk");
  const sweptByOther = (await other.sweepStaleSessions()).length; // (4)
  other.dispose();
  const restarted = reopen("review-desk");
  const sweptOnRestart = (await restarted.sweepStaleSessions()).map((session) => session.status);
  restarted.dispose();
  const stored = await new FileSubagentSessionStore(file).list(); // the file itself is encrypted at rest
  await desk.wait(left.id);
  rmSync(root, { recursive: true, force: true });
  return {
    preview: finished.result?.evidence.stdoutPreview,
    sessionBudget: finished.budget.maxDurationMs,
    leftBudget: left.budget.maxDurationMs,
    duplicate,
    sweptByOther,
    sweptOnRestart,
    storedStatuses: stored.map((session) => session.status)
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
