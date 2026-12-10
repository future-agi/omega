// @langchain/langgraph-sdk (JavaScript) against an Omega agent entry: the calls a stock LangGraph chat UI makes, and a
// useStream-style consumer (the same client loop, with no React) that renders the reply.
// usage: node agent-stream.mjs URL API_KEY ASSISTANT       (LANGGRAPH_JS_SDK_DIR names a directory where @langchain/langgraph-sdk 1.17.0 is installed)
// Prints one line `ROWS:{json}`: {row name: {outcome: pass | error, detail}}.
import { createRequire } from "node:module";
import path from "node:path";

// The SDK resolves from the directory LANGGRAPH_JS_SDK_DIR names (the repository does not depend on it).
const { Client } = createRequire(path.join(process.env.LANGGRAPH_JS_SDK_DIR, "package.json"))("@langchain/langgraph-sdk");

const [url, apiKey, assistant] = process.argv.slice(2);
const INPUT = { messages: [{ role: "user", content: "hello world" }] };
const rows = {};
const check = (condition, message) => { if (!condition) throw new Error(typeof message === "string" ? message : JSON.stringify(message)); };
const row = async (name, fn) => {
  try { rows[name] = { outcome: "pass", detail: String((await fn()) ?? "").slice(0, 300) }; }
  catch (error) { rows[name] = { outcome: "error", detail: `${error?.name}: ${error?.message}`.slice(0, 300) }; }
};
const client = new Client({ apiUrl: url, apiKey });
const finalOf = async (threadId) => (await client.threads.getState(threadId)).values.nodes.final;

await row("runs.stream[messages-tuple]", async () => {
  const thread = await client.threads.create();
  const started = performance.now();
  const chunks = [];
  for await (const part of client.runs.stream(thread.thread_id, assistant, { input: INPUT, streamMode: "messages-tuple" })) {
    if (part.event === "messages") chunks.push({ at: performance.now() - started, data: part.data });
  }
  check(chunks.length >= 1, "no message chunk");
  check(chunks.every(({ data }) => data[0].type === "AIMessageChunk" && typeof data[0].content === "string" && data[1].langgraph_node === assistant), chunks[0]);
  const text = chunks.map(({ data }) => data[0].content).join("");
  const final = await finalOf(thread.thread_id);
  check(text === final, `${text} != ${final}`);
  return JSON.stringify({ chunks: chunks.length, first_chunk_ms: Math.round(chunks[0].at) });
});

await row("runs.stream[messages]", async () => {
  const thread = await client.threads.create();
  const parts = [];
  for await (const part of client.runs.stream(thread.thread_id, assistant, { input: INPUT, streamMode: "messages" })) parts.push(part);
  const shown = parts.filter((part) => part.event === "messages/partial" || part.event === "messages/complete");
  check(parts.some((part) => part.event === "messages/metadata") && shown.length >= 1, parts.map((part) => part.event));
  const final = await finalOf(thread.thread_id);
  check(shown.at(-1).data[0].content === final, shown.at(-1).data);
  return `${shown.length} frames`;
});

await row("threads.getState[messages]", async () => {
  const thread = await client.threads.create();
  await client.runs.wait(thread.thread_id, assistant, { input: INPUT });
  const { values } = await client.threads.getState(thread.thread_id);
  check(Array.isArray(values.messages) && values.messages.map((m) => m.type).join() === "human,ai", values);
  check(values.messages[0].content === "hello world" && values.messages[1].content === values.nodes.final, values.messages);
  check(["input", "nodes", "steps"].every((key) => key in values), Object.keys(values));
  return "human + ai";
});

// What useStream does with a run: streamMode messages-tuple + values, chunks merged by message id, a values frame replacing the list.
await row("useStream-style consumer renders the reply", async () => {
  const thread = await client.threads.create();
  let messages = [];
  const streamed = new Map();
  for await (const part of client.runs.stream(thread.thread_id, assistant, { input: INPUT, streamMode: ["messages-tuple", "values"] })) {
    if (part.event === "messages") {
      const [chunk] = part.data;
      streamed.set(chunk.id, `${streamed.get(chunk.id) ?? ""}${chunk.content}`);
    } else if (part.event === "values" && Array.isArray(part.data.messages)) {
      messages = part.data.messages;
    }
  }
  const reply = messages.filter((message) => message.type === "ai").at(-1);
  check(reply !== undefined && reply.content.length > 0, "no reply rendered");
  check([...streamed.values()].includes(reply.content), { streamed: [...streamed.values()], reply: reply.content });
  check(streamed.has(reply.id), "the streamed message and the state message share an id");
  return reply.content;
});

console.log(`ROWS:${JSON.stringify(rows)}`);
