// The code behind "Save checkpoints to your own store": a checkpoint saver over a SQLite table you
// own, fed from the workflow runner's awaited `onEvent`, and a resume from the latest checkpoint of
// a thread. Each `### Step` on the page includes one range of this file, in page order.
import { DatabaseSync } from "node:sqlite";
import {
  AgentWorkflowRunner,
  createOmega,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowStreamEvent
} from "@omega/core";

// Step 1: a saver over your own store, one row per checkpoint, keyed by a thread id.
export class SqliteCheckpointSaver {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path, { timeout: 5_000 });
    this.db.exec(`CREATE TABLE IF NOT EXISTS workflow_checkpoints (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      thread_id TEXT NOT NULL,
      checkpoint_id TEXT NOT NULL UNIQUE,
      body TEXT NOT NULL)`);
  }

  async put(threadId: string, checkpoint: AgentWorkflowCheckpoint): Promise<void> {
    this.db
      .prepare("INSERT INTO workflow_checkpoints (thread_id, checkpoint_id, body) VALUES (?, ?, ?)")
      .run(threadId, checkpoint.id, JSON.stringify(checkpoint)); // (1)
  }

  async history(threadId: string): Promise<AgentWorkflowCheckpoint[]> {
    const rows = this.db
      .prepare("SELECT body FROM workflow_checkpoints WHERE thread_id = ? ORDER BY seq")
      .all(threadId) as { body: string }[];
    return rows.map((row) => JSON.parse(row.body) as AgentWorkflowCheckpoint);
  }

  async latest(threadId: string): Promise<AgentWorkflowCheckpoint | undefined> {
    return (await this.history(threadId)).at(-1); // (2)
  }

  close(): void {
    this.db.close();
  }
}

// The workflow: three tool steps, where the publish step fails while the CMS is down.
export const outside = { cmsUp: false, calls: [] as string[] };
const call = (name: string, result: Record<string, string>) =>
  tool({
    name,
    description: `Release step: ${name}.`,
    inputSchema: { version: "string" },
    execute: () => {
      outside.calls.push(name);
      if (name === "publish_notes" && !outside.cmsUp) throw new Error("CMS returned 503");
      return result;
    }
  });
const version = { arguments: { version: "{{input.version}}" } };
export const release = defineWorkflow({
  name: "Release notes",
  steps: [
    inputStep(),
    toolStep("collect", call("collect_changes", { changes: "12 merged" }), version),
    toolStep("draft", call("draft_notes", { notes: "Faster cold start." }), version),
    toolStep("publish", call("publish_notes", { url: "https://example.com/2.4.0" }), version),
    outputStep("final", { inputFrom: "nodes.publish.content" })
  ]
});

// Step 2: save every checkpoint as the runner takes it.
export function saveCheckpoints(saver: SqliteCheckpointSaver, threadId: string) {
  return async (event: AgentWorkflowStreamEvent) => {
    if (event.kind === "workflow.checkpointed") {
      await saver.put(threadId, event.checkpoint!); // (1)
    }
  };
}

export async function startRelease(saver: SqliteCheckpointSaver, threadId: string) {
  const app = createOmega();
  const onEvent = saveCheckpoints(saver, threadId);
  return app.runWorkflow(release, { version: "2.4.0" }, { onEvent }); // (2)
}

// Step 3: later, in any process, resume the thread from its latest checkpoint.
export async function resumeRelease(saver: SqliteCheckpointSaver, threadId: string) {
  const checkpoint = await saver.latest(threadId);
  if (checkpoint === undefined) throw new Error(`No checkpoint saved for ${threadId}.`);
  const app = createOmega({ tools: release.tools }); // (1)
  const runner = new AgentWorkflowRunner({
    runtime: app.runtime,
    onEvent: saveCheckpoints(saver, threadId) // (2)
  });
  return runner.resume(release.workflow, { input: { version: "2.4.0" } }, { checkpoint });
}

export async function main(path = "checkpoints.sqlite") {
  const saver = new SqliteCheckpointSaver(path);
  try {
    const first = await startRelease(saver, "release-2.4.0");
    outside.cmsUp = true;
    const second = await resumeRelease(saver, "release-2.4.0");
    console.log(`first run: ${first.status}; resumed run: ${second.status}`);
    return { first, second, history: await saver.history("release-2.4.0") };
  } finally {
    saver.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();
