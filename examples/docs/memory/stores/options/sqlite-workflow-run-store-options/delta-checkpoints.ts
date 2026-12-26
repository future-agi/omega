// SqliteWorkflowRunStoreOptions.workflowCheckpointEncoding: "delta" stores each of a run's checkpoints as its change
// from the one before, so a long run's row stays small. Reads still return every checkpoint whole.
import {
  createOmega,
  createWorkflowCheckpointer,
  defineWorkflow,
  inputStep,
  openSqliteWorkflowRunStore,
  outputStep,
  tool,
  toolStep,
} from "@omega/core";

export async function main(databasePath = ".omega/workflow-runs.db") {
  const store = await openSqliteWorkflowRunStore(databasePath, {
    workflowCheckpointEncoding: "delta",
  }); // (1)
  try {
    const fetchPage = (name: string) =>
      tool({
        name: `fetch_${name}`,
        description: `Fetch the ${name} page of a site.`,
        inputSchema: { site: "string" },
        execute: ({ site }: { site: string }) => ({
          page: `${site}/${name}`,
          text: `${name} page text. `.repeat(200),
        }),
      });
    const site = { arguments: { site: "{{input.site}}" } };
    const crawl = defineWorkflow({
      name: "Crawl",
      steps: [
        inputStep(),
        toolStep("home", fetchPage("home"), site),
        toolStep("docs", fetchPage("docs"), site),
        toolStep("blog", fetchPage("blog"), site),
        outputStep("final", { inputFrom: "nodes.blog.content" }),
      ],
    });
    const checkpointer = createWorkflowCheckpointer({ store }); // (2)
    const run = await createOmega().runWorkflow(
      crawl,
      { site: "example.com" },
      { threadId: "crawl-1", checkpointer },
    );
    const saved = await store.get(run.id); // (3)
    return {
      status: run.status,
      checkpoints: run.checkpoints,
      saved: saved?.run.checkpoints ?? [],
    };
  } finally {
    store.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();
