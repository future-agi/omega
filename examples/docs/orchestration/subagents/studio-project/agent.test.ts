// The Studio project on the subagents page, run as written: its manifest names the lead agent, Studio loads that
// entry, the app is a factory that takes Studio's approval hook, and the reviewer runs in the agent's sandbox. An
// approved subagent_session_start call starts a session that finishes, and the trace Studio reads records it.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { InMemoryTraceSink, type JsonObject, type TraceEvent } from "@omega/core";
import { vendorReply, withReplay } from "@omega/core/testing";
import { discoverStudioProject, loadStudioProject, studioRuntimeHooks } from "@omega/studio";
import { app, lead, trace } from "./agent.ts";

const project = fileURLToPath(new URL("./", import.meta.url));
const COMPLETIONS = "https://llm.example.com/v1/chat/completions";

// Chat Completions replies (JSON and stream) from the testing API, sent at the project's own provider address.
const CHAT_WIRE = "groq:llama-3.3-70b-versatile";
const reply = (options: Parameters<typeof vendorReply>[1]) => ({ request: { method: "POST", url: COMPLETIONS }, response: vendorReply(CHAT_WIRE, options) });

test("the lead agent names its model by id and carries the session tools", () => {
  assert.equal(lead.spec.model, "my-model");
  assert.ok(lead.spec.tools?.includes("subagent_session_start"));
  assert.equal(lead.spec.sandbox?.mode, "local");
});

test("the manifest names the lead agent, and Studio loads it with no error", async () => {
  const manifest = JSON.parse(await readFile(new URL("./omega.studio.json", import.meta.url), "utf8"));
  assert.deepEqual(manifest.entries, [{ id: "lead", kind: "agent", module: "./agent.ts", export: "lead" }]);
  const { project: loaded } = await loadStudioProject(discoverStudioProject(project));
  assert.deepEqual(loaded.entries.map((entry) => [entry.id, entry.loadError ?? null]), [["lead", null]]);
});

test("the app is a factory on Studio's hooks, and an approved spawn runs the reviewer to the end", { timeout: 30_000 }, async () => {
  assert.equal(typeof app, "function");
  assert.equal(app(studioRuntimeHooks()).getAgent("lead").id, "lead");
  await withReplay({ exchanges: [
    reply({ toolCalls: [{ id: "call_1", name: "subagent_session_start", arguments: { profileId: "reviewer", task: "Review diff A: rename helper" } }] }),
    reply({ id: "02", text: "The reviewer has the diff." })
  ] }, () => {
    // Studio's approveTool asks the person in the chat; here a handler that approves stands in for that person. The app
    // is built inside the replay, so its provider sends to it.
    const approved = app({ approveTool: () => ({ approved: true }) });
    return approved.run("lead", "Review diff A");
  });
  const deadline = Date.now() + 20_000;
  const ended = () => (trace as InMemoryTraceSink).events.find((event: TraceEvent) => event.kind === "subagent.finished" || event.kind === "subagent.failed");
  while (ended() === undefined && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
  const kinds = (trace as InMemoryTraceSink).events.map((event: TraceEvent) => event.kind);
  assert.ok(kinds.includes("subagent.started"), kinds.join(", "));
  assert.equal(ended()?.kind, "subagent.finished");
  assert.equal((ended()?.data as JsonObject).exitCode, 0);
});
