// Run against the conformance fixture on the root mount, using the installed LangGraph SDK.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";

const requireSDK = createRequire(path.join(process.env.LANGGRAPH_JS_SDK_DIR, "package.json"));
assert.equal(requireSDK("@langchain/langgraph-sdk/package.json").version, "1.17.0");
const { Client } = requireSDK("@langchain/langgraph-sdk");
const [apiUrl, apiKey] = process.argv.slice(2);
const client = new Client({ apiUrl, apiKey, callerOptions: { maxRetries: 0 } });
const reply = "The quick brown fox.";
const input = (content) => ({ messages: [{ role: "user", content }] });
const rows = {};
const row = async (name, run) => {
  try { await run(); rows[name] = { outcome: "pass", detail: "" }; }
  catch (error) { rows[name] = { outcome: "error", detail: `${error.name}: ${error.message}` }; }
};

for (const streamMode of [undefined, "messages-tuple", "messages", "values", "run_modes", ["messages-tuple", "values"]]) {
  await row(`threads.joinStream[${streamMode ?? "default"}]`, async () => {
    const { thread_id: threadId } = await client.threads.create();
    await client.runs.wait(threadId, "streamer", { input: input("stored turn") });
    const historical = [], live = [];
    let marker;
    const signal = AbortSignal.timeout(10_000);
    for await (const part of client.threads.joinStream(threadId, { streamMode, signal })) {
      if (part.event === "studio.replayed") {
        assert.equal(marker, undefined, "single replay boundary");
        marker = part.data;
        assert.equal(marker.threadId, threadId);
        assert.match(marker.lastEventId, /^.+:\d+$/);
        // Start after the boundary: a stream that only replays stored runs cannot deliver this turn.
        await client.runs.create(threadId, "streamer", { input: input("live turn") });
      } else if (part.event !== "end" && part.event !== "metadata") {
        (marker === undefined ? historical : live).push(part);
      }
    }
    assert.ok(marker, "expected a replay boundary rather than EOF");
    for (const [parts, user] of [[historical, "stored turn"], [live, "live turn"]]) {
      const modeList = [streamMode ?? "values"].flat();
      if (modeList.some((mode) => ["values", "run_modes"].includes(mode))) {
        const values = parts.filter((part) => part.event === "values").at(-1)?.data;
        assert.deepEqual(values?.messages.slice(-2).map((message) => message.content), [user, reply]);
      }
      if (modeList.some((mode) => ["messages-tuple", "run_modes"].includes(mode))) {
        const tuples = parts.filter((part) => part.event === "messages");
        assert.ok(tuples.every(({ data }) => data[0].type === "AIMessageChunk" && data[1].langgraph_node === "streamer"));
        assert.equal(tuples.map(({ data }) => data[0].content).join(""), reply);
      }
      if (modeList.includes("messages")) {
        assert.equal(parts.filter((part) => part.event === "messages/metadata").length, 1);
        assert.equal(parts.filter((part) => part.event === "messages/partial").at(-1)?.data[0].content, reply);
      }
    }
    if (streamMode === "messages-tuple") {
      const lastSeen = live.find((part) => part.event === "messages").id;
      const wanted = live.filter((part) => part.event === "messages").slice(1).map((part) => part.id);
      const seen = [];
      for await (const part of client.threads.joinStream(threadId, { streamMode, lastEventId: lastSeen, signal: AbortSignal.timeout(10_000) })) {
        if (part.event === "studio.replayed") break;
        if (part.event === "messages") seen.push(part.id);
      }
      assert.deepEqual(seen, wanted, "rejoin begins after the acknowledged frame");
    }
  });
}

await row("threads.joinStream[unsupported]", async () => {
  const { thread_id: threadId } = await client.threads.create();
  await assert.rejects(async () => {
    for await (const _ of client.threads.joinStream(threadId, { streamMode: "lifecycle", signal: AbortSignal.timeout(5_000) })) { /* collect */ }
  }, (error) => {
    assert.equal(error.status, 422);
    const { detail } = JSON.parse(error.text);
    assert.match(detail, /^Unsupported stream mode "lifecycle" in stream_modes?\b/);
    assert.ok(detail.includes("Accepted: values, updates, messages, messages-tuple"), detail);
    assert.ok(detail.includes("Retry with stream_mode=values"), detail);
    return true;
  });
});

console.log(`ROWS:${JSON.stringify(rows)}`);
