/**
 * The host that dies. index.mjs runs it as a separate process on the same root directory, waits for
 * the line it prints once the draft is in durable memory, and kills it with SIGKILL.
 *
 *     node examples/cookbook/44-crash-recovering-governed-process/worker.mjs <root>
 */
import { bootHarness, createModel, defineReportWriter } from "./index.mjs";

const [root] = process.argv.slice(2);
const harness = await bootHarness(root);
const writer = defineReportWriter(harness, {
  model: createModel(),
  afterDraft: async (ctx) => {
    console.log(JSON.stringify({ processId: ctx.processId, workspace: ctx.workspace.rootDir }));
    setInterval(() => {}, 60_000); // keep this process alive until the parent kills it
    await new Promise(() => {}); // never settles: main() stops here
  }
});
await writer.start();
