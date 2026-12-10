// The code behind "Keep workflow state on a thread": the built-in checkpointer saves every round of a workflow run
// to a SQLite run store under a thread id, and the next run on the thread starts from where the last one ended. Each
// `### Step` on the page includes one range of this file, in page order.
import {
  SqliteWorkflowRunStore,
  createOmega,
  createWorkflowCheckpointer,
  tool,
  type AgentWorkflow
} from "@omega/core";

// Step 1: a workflow whose state channel keeps every line of an order.
export const addLine = tool({
  name: "add_line",
  description: "Add an item to the order.",
  inputSchema: { item: "string" }, returnsCommand: true,
  execute: ({ item }: { item: string }) => ({ omegaCommand: { update: { lines: [item] } } }) // (1)
});

export const order: AgentWorkflow = {
  id: "order",
  name: "Order",
  entryNodeIds: ["input"],
  outputNodeId: "final",
  state: { channels: { lines: { reducer: "append" } } }, // (2)
  nodes: [
    { id: "input", kind: "input" },
    { id: "add", kind: "tool", config: { tool: "add_line", arguments: { item: "{{input.item}}" } } },
    { id: "final", kind: "output", config: { inputFrom: "state" } }
  ],
  edges: [
    { id: "input-add", source: "input", target: "add" },
    { id: "add-final", source: "add", target: "final" }
  ]
};

// Step 2: a checkpointer over a run store, and a run on a thread.
export async function addToOrder(path: string, threadId: string, item: string) {
  const store = await SqliteWorkflowRunStore.open(path);
  try {
    const checkpointer = createWorkflowCheckpointer({ store }); // (1)
    const app = createOmega({ tools: [addLine] });
    return await app.runWorkflow(order, { item }, { threadId, checkpointer }); // (2)
  } finally {
    store.close();
  }
}

// Step 3: read the thread's newest state and its history.
export async function readOrder(path: string, threadId: string) {
  const store = await SqliteWorkflowRunStore.open(path);
  try {
    const checkpointer = createWorkflowCheckpointer({ store });
    const app = createOmega();
    const state = await app.getWorkflowState(threadId, { checkpointer }); // (1)
    const history = await app.getWorkflowStateHistory(threadId, { checkpointer, limit: 3 }); // (2)
    return { lines: state?.values?.lines, history };
  } finally {
    store.close();
  }
}

export async function main(path = "orders.sqlite") {
  await addToOrder(path, "order-7", "tea");
  await addToOrder(path, "order-7", "scones");
  await addToOrder(path, "order-8", "coffee");
  const seven = await readOrder(path, "order-7");
  const eight = await readOrder(path, "order-8");
  console.log(`order-7: ${JSON.stringify(seven.lines)}`);
  console.log(`order-8: ${JSON.stringify(eight.lines)}`);
  return { seven, eight };
}

if (process.argv[1] === import.meta.filename) await main();
