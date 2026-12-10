// Optional deterministic loopback comparison through the built public facade.
// Never import the remote implementation directly or call a model/runtime.
import { readFileSync } from "node:fs";

const url = new URL(process.argv[2]);
if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" ||
    url.username || url.password || url.search || url.hash) {
  throw new Error("The comparison accepts only a loopback HTTP fixture URL.");
}
const { token } = JSON.parse(readFileSync(0, "utf8"));
const { connect } = await import("../../../../packages/sdk/dist/index.js");
const client = connect(url.toString(), { token });
const output = {
  info: await client.info(),
  entries: await client.entries(),
  ready: await client.request("GET", "/ready"),
  health: await client.request("GET", "/health")
};
output.thread = await client.threads.create({ entryId: "echo" }, { idempotencyKey: "thread-key" });
output.first = await client.runs.wait({ input: "remember blue" }, { threadId: "t1", idempotencyKey: "turn-1" });
output.second = await client.runs.wait({ input: "recall color" }, { threadId: "t1", idempotencyKey: "turn-2" });
output.state = await client.threads.state("t1");
const stream = await client.runs.stream({ entry: "echo", input: "hello" }, {
  idempotencyKey: "stream-key", streamMode: ["messages", "updates", "values"],
  subgraphs: false, lastEventId: "0", maxReconnects: 2, reconnectDelayMs: 0, idleTimeoutMs: 500
});
output.run = stream.run;
output.parts = [];
try {
  for await (const part of stream) {
    output.parts.push({ event: part.event, id: part.id ?? null, data: part.data });
  }
  output.last_event_id = stream.lastEventId() ?? null;
} finally {
  stream.close();
}
process.stdout.write(`${JSON.stringify(output)}\n`);
