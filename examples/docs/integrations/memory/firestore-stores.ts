import { FirestoreThreadStore, FirestoreWorkflowRunStore, type FirestoreData, type FirestoreDocumentClient, type FirestoreQuery, type FirestoreTransactionClient } from "@omega/core";

// A stand-in for Firestore: a map of document path to fields. A real host adapts its Firestore SDK instead.
export class FakeFirestore implements FirestoreDocumentClient {
  readonly docs = new Map<string, FirestoreData>();
  async runTransaction<T>(run: (tx: FirestoreTransactionClient) => Promise<T>): Promise<T> {
    const writes: Array<() => void> = [];
    const out = await run({
      get: async (path) => structuredClone(this.docs.get(path)),
      set: (path, data) => { writes.push(() => this.docs.set(path, structuredClone(data))); },
      delete: (path) => { writes.push(() => this.docs.delete(path)); }
    });
    for (const write of writes) write(); // (1)
    return out;
  }
  async query(query: FirestoreQuery): Promise<FirestoreData[]> {
    const rows = [...this.docs].filter(([path]) => path.startsWith(`${query.collection}/`) && !path.slice(query.collection.length + 1).includes("/"))
      .map(([, data]) => structuredClone(data))
      .filter((row) => query.where === undefined || row[query.where.field] === query.where.value);
    const order = query.orderBy;
    if (order !== undefined) rows.sort((a, b) => ((a[order.field] as number) - (b[order.field] as number)) * (order.direction === "asc" ? 1 : -1));
    return rows.slice(0, query.limit);
  }
}

export async function main(client: FirestoreDocumentClient = new FakeFirestore()): Promise<{ history: { content: unknown }[]; waiting: string[]; afterClear: unknown[] }> {
  const threads = new FirestoreThreadStore({ client, maxMessages: 20 }); // (2)
  await threads.append("support-42", [{ role: "user", content: "Where is my order?" }, { role: "assistant", content: "It ships today." }]);
  const history = await threads.load("support-42"); // (3)

  const runs = new FirestoreWorkflowRunStore({ client });
  const createdAt = "2026-01-01T00:00:00.000Z";
  await runs.save({
    workflow: { id: "refund", name: "Refund", entryNodeIds: ["in"], outputNodeId: "out", nodes: [{ id: "in", kind: "input" }, { id: "out", kind: "output", config: { inputFrom: "in" } }], edges: [{ id: "e", source: "in", target: "out" }] },
    input: { input: "order 42" },
    run: { id: "run-1", workflowId: "refund", traceId: "trace-1", status: "waiting", startedAt: createdAt, endedAt: createdAt, supersteps: 1, output: "pending", steps: [], checkpoints: [] },
    createdAt
  }); // (4)
  const waiting = await runs.list("waiting");

  await threads.clear("support-42"); // (5)
  return { history, waiting: waiting.map((run) => run.id), afterClear: await threads.load("support-42") };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main()));
