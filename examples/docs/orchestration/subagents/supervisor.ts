// Subagents: supervised sessions. A supervisor starts runs as durable sessions in a store, can
// cancel one, and each finished session can be replayed and compared with another.
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  compareSubagentSessionReplays,
  createShellSubagentProfile,
  createSubagentSessionReplay,
  FileSubagentSessionStore,
  LocalSandbox,
  SubagentSupervisor
} from "@omega/core";
import { REVIEWER } from "./reviewer.ts";

export async function main() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "omega-supervisor-")));
  const store = new FileSubagentSessionStore(join(root, "sessions.json")); // (1)
  const supervisor = new SubagentSupervisor({ store, supervisorId: "review-desk" });
  const sandbox = new LocalSandbox({ mode: "local", root, inheritEnv: false });
  const profile = (id: string, script: string) =>
    createShellSubagentProfile({ id, name: id, command: process.execPath, args: ["-e", script] });
  try {
    const done = await supervisor.start({
      task: "diff: rename helper",
      profile: profile("reviewer", REVIEWER),
      sandbox
    });
    const hung = await supervisor.start({
      task: "diff: big rewrite",
      profile: profile("stuck", "setInterval(() => {}, 1000)"),
      sandbox
    });
    await supervisor.cancel(hung.id, "operator stopped a runaway review"); // (2)
    const finished = await supervisor.wait(done.id);
    const cancelled = await supervisor.wait(hung.id);

    const sessions = await new FileSubagentSessionStore(join(root, "sessions.json")).list(); // (3)
    const comparison = compareSubagentSessionReplays( // (4)
      createSubagentSessionReplay(finished),
      createSubagentSessionReplay(cancelled),
      { maxDurationRegressionMs: 60_000 }
    );
    console.log(`statuses: ${finished.status}, ${cancelled.status}`);
    console.log(`sessions in the store: ${sessions.length}`);
    console.log(`compare: passed=${comparison.passed}, regressed=${comparison.regressed}`);
    return { finished, cancelled, comparison };
  } finally {
    supervisor.dispose();
  }
}

if (process.argv[1] === import.meta.filename) await main();
