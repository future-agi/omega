import { DynamoDbStoreError, DynamoDbThreadStore, DynamoDbWorkflowRunStore, type DynamoDbCommand, type DynamoDbDocumentClient, type Message } from "@omega/core";

// With the AWS SDK for JavaScript v3, adapt a document client (see the page for the full snippet):
//   const client: DynamoDbDocumentClient = { send: (command) => documents.send(new commands[command.name](command.input as never)) };

/** Stand-in for DynamoDB: a table of items that understands the commands and conditions the stores use. */
export class FakeTable implements DynamoDbDocumentClient {
  readonly items = new Map<string, Record<string, unknown>>();
  readonly commands: string[] = [];
  private static key(pk: unknown, sk: unknown): string { return `${String(pk)}|${String(sk)}`; }
  private passes(part: Record<string, any>, key: Record<string, unknown>): boolean {
    const existing = this.items.get(FakeTable.key(key.pk, key.sk));
    if (part.ConditionExpression === undefined) return true;
    if (part.ConditionExpression === "attribute_not_exists(pk)") return existing === undefined;
    const attribute = part.ExpressionAttributeNames[String(part.ConditionExpression).split(" ")[0]!] as string;
    return existing !== undefined && existing[attribute] === part.ExpressionAttributeValues[":expected"];
  }
  async send(command: DynamoDbCommand): Promise<unknown> {
    this.commands.push(command.name);
    const input = command.input as Record<string, any>;
    if (command.name === "GetItem") return { Item: structuredClone(this.items.get(FakeTable.key(input.Key.pk, input.Key.sk))) };
    if (command.name === "Query") {
      const values = input.ExpressionAttributeValues as Record<string, string>;
      const rows = [...this.items.values()].filter((item) => item.pk === values[":pk"] && String(item.sk).startsWith(values[":prefix"]!))
        .sort((a, b) => (String(a.sk) < String(b.sk) ? -1 : 1));
      if (input.ScanIndexForward === false) rows.reverse();
      return { Items: structuredClone(typeof input.Limit === "number" ? rows.slice(0, input.Limit) : rows) };
    }
    if (command.name === "TransactWriteItems") {
      const actions = input.TransactItems as Record<string, any>[];
      for (const action of actions) {
        const part = (action.Put ?? action.Delete) as Record<string, any>;
        if (!this.passes(part, action.Put ? part.Item : part.Key)) throw Object.assign(new Error("canceled"), { name: "TransactionCanceledException" });
      }
      for (const action of actions) {
        if (action.Put) this.items.set(FakeTable.key(action.Put.Item.pk, action.Put.Item.sk), structuredClone(action.Put.Item));
        else this.items.delete(FakeTable.key(action.Delete.Key.pk, action.Delete.Key.sk));
      }
      return {};
    }
    throw new Error(`The stand-in table does not run ${command.name}.`);
  }
}

/** Keep a conversation and a workflow run in one table, then read them back. */
export async function main(client: DynamoDbDocumentClient = new FakeTable()) {
  const threads = new DynamoDbThreadStore({ client, tableName: "omega" }); // (1)
  const history: Message[] = [{ role: "user", content: "How much is the Aurora?" }, { role: "assistant", content: "Fifty dollars." }];
  await threads.append("support-chat", history); // (2)
  const loaded = await threads.load("support-chat");
  console.log(`thread: ${loaded.map((message) => `${message.role}: ${String(message.content)}`).join(" | ")}`);

  const runs = new DynamoDbWorkflowRunStore({ client, tableName: "omega" });
  const createdAt = "2026-01-01T00:00:00.000Z";
  await runs.save({
    workflow: { id: "demo", name: "Demo", entryNodeIds: ["input"], outputNodeId: "final",
      nodes: [{ id: "input", kind: "input" }, { id: "final", kind: "output", config: { inputFrom: "input" } }],
      edges: [{ id: "input-final", source: "input", target: "final" }] },
    input: { input: "hello" },
    run: { id: "run-1", workflowId: "demo", traceId: "trace-1", status: "waiting", startedAt: createdAt, endedAt: createdAt, supersteps: 1, output: null, steps: [], checkpoints: [] },
    createdAt
  });
  const waiting = await runs.list("waiting"); // (3)
  console.log(`waiting runs: ${waiting.map((run) => run.id).join(", ")}`);

  const refused = await threads.append("bad#id", history).then(() => "accepted", (error: unknown) => error instanceof DynamoDbStoreError ? error.code : "other"); // (4)
  console.log(`bad id: ${refused}`);
  return { loaded, waiting, refused };
}
