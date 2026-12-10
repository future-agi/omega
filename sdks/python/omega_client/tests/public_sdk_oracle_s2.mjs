// Deterministic loopback comparison through the built public SDK facade only.
// This is protocol simulation, not native-agent or hosted-provider acceptance.
import { readFileSync } from "node:fs";

const url = new URL(process.argv[2]);
if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" ||
    url.username || url.password || url.search || url.hash) {
  throw new Error("The comparison accepts only a loopback HTTP fixture URL.");
}
const { token } = JSON.parse(readFileSync(0, "utf8"));
const { connect, asTool } = await import("../../../../packages/sdk/dist/index.js");
if (typeof connect !== "function" || typeof asTool !== "function") {
  throw new Error("The built public SDK must export connect and asTool.");
}
const client = connect(url.toString(), { token });
const entryId = "e /?#é";
const assistantId = "p /?#é";
const interruptId = "i /?#é";
const createBody = {
  name: "Billing", description: "Answers billing questions.",
  config: { instructions: "Be brief", metadata: { team: "a" } }, default: true
};
const versionBody = { config: { instructions: "Be precise", tools: ["lookup"] }, note: "Updated" };
const resolveBody = { decision: "answer", answer: { approved: true }, edits: { amount: 7 } };
const a = client.assistants;
const i = client.interrupts;
const output = {
  resources: [
    await a.list(entryId),
    await a.get(assistantId),
    await a.create(entryId, createBody),
    await a.createVersion(assistantId, versionBody),
    await a.activate(assistantId, 2),
    await a.diff(assistantId, 0, 2),
    await a.setDefault(entryId, assistantId),
    await a.setDefault(entryId, null),
    await a.delete(assistantId),
    await i.list(),
    await i.list({ status: "all", runId: "r /é", threadId: "t /é" }),
    await i.get(interruptId),
    await i.resolve(interruptId, resolveBody),
    await i.resolve(interruptId, resolveBody, { background: true, idempotencyKey: "resolve-key" })
  ]
};
const defaults = { name: "support", description: "Answers support questions." };
const cached = asTool(client, { ...defaults, assistant: assistantId });
output.metadata = {
  name: cached.name, description: cached.description,
  input_schema: cached.inputSchema, annotations: cached.annotations
};
output.answers = [
  await cached.execute({ input: "one", callId: "call_1" }, { runId: "parent" }),
  await cached.execute({ input: "two", callId: 1.0 }, { runId: "parent" })
];
const mapped = asTool(client, {
  ...defaults, entry: "billing", assistant: { id: assistantId, version: 2 },
  threadId: "t /é", inputSchema: { type: "object" },
  toInput: (args) => ({ question: `refund ${args.order}` }),
  toOutput: (run) => ({ runId: run.id, said: run.output }),
  annotations: { openWorld: false, readOnly: true }
});
output.mapped_metadata = { input_schema: mapped.inputSchema, annotations: mapped.annotations };
output.answers.push(await mapped.execute({ order: 7, callId: "c /é" }, { runId: "r /é" }));
const plain = asTool(client, { ...defaults, inputSchema: { type: "object" } });
output.answers.push(await plain.execute({ order: 8, callId: "c" }, { runId: "parent" }));
const bare = asTool(client, defaults);
output.answers.push(await bare.execute({}, {}));
for (const input of ["__resume__", "__loss__"]) {
  output.answers.push(await bare.execute({ input }, {}));
}
try {
  await bare.execute({ input: "__failed__" }, {});
  throw new Error("The failed run must reject instead of returning output.");
} catch (error) {
  if (error?.code !== "run_not_succeeded") throw error;
  output.failure = { code: error.code, status: error.status ?? null, details: error.details };
}
output.numeric_answers = [];
for (const callId of [1e-7, 1e-6, 1e-5, 1e20, 1e21, 1e22, 1.0000000000000001e18, -1e-6, -1e21, 5e-324]) {
  output.numeric_answers.push(await bare.execute({ input: "numeric", callId }, { runId: "parent" }));
}
process.stdout.write(`${JSON.stringify(output)}\n`);
