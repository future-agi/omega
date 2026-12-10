// ListTasksOptions: what a bench adapter's listTasks(options) receives. runBench passes the run
// config's taskIds, limit and datasetPath through, and uses the list it gets back as it is.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createAdapter } from "@omega/agent-harness";

const orderStatus = {
  taskId: "order-status",
  goal: "Where is order A-100?",
  tools: [
    {
      name: "lookup_order",
      description: "Look up an order.",
      inputSchema: { type: "object", properties: { orderId: { type: "string" } } },
      response: { status: "shipped" }
    }
  ],
  expected: [{ name: "lookup_order", arguments: { orderId: "A-100" } }]
};

export async function main(dir: string) {
  const datasetPath = join(dir, "tasks.jsonl");
  writeFileSync(datasetPath, `${JSON.stringify(orderStatus)}\n`);
  const smoke = createAdapter("smoke");
  const toolcall = createAdapter("toolcall");
  const ids = (tasks: readonly { id: string }[]) => tasks.map((task) => task.id);
  const wanted = ["write-file", "answer-pong"];
  return {
    all: ids(await smoke.listTasks()),
    picked: ids(await smoke.listTasks({ taskIds: [...wanted, "no-such-task"] })), // (1)
    firstTwo: ids(await smoke.listTasks({ limit: 2 })), // (2)
    pickedThenCut: ids(await smoke.listTasks({ taskIds: wanted, limit: 1 })),
    ownDataset: ids(await toolcall.listTasks({ datasetPath })) // (3)
  };
}
