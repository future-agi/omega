// contextCapture's effect on the registry: "summary" records the pack without its text, "rendered"
// adds the exact text the system prompt got, "off" records nothing.
import assert from "node:assert/strict";
import { test } from "node:test";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./capture-modes.ts";

test("summary, rendered and off", async () => {
  const exchanges = ["01", "02", "03"].map((id) => replyExchange("openai:gpt-4o-mini", { id, text: "Seat 14A." }));
  const { result, requests } = await withReplay({ exchanges }, main);

  assert.equal(result.summary.length, 1);
  assert.equal(result.summary[0]!.rendered, undefined);
  assert.equal(result.summary[0]!.version.refs.length, 1);
  assert.equal(result.rendered.length, 1);
  // The rendered text is the memory context block the system prompt carried.
  const rendered = result.rendered[0]!.rendered!;
  assert.ok(rendered.startsWith("Memory context (ctxv_"));
  assert.equal(requests[1]!.view.system, `Pick a free seat.\n\n${rendered}`);
  assert.deepEqual(result.off, []);
});

test("a registry that cannot write fails the run before its first model call", async () => {
  const { agent, createOmega, createProviderFromModel, FileContextVersionRegistry } = await import("@omega/core");
  const { installReplayFetch } = await import("@omega/core/testing");
  const replay = installReplayFetch({ exchanges: [] as never[] });
  try {
    const app = createOmega({
      providers: [createProviderFromModel("openai:gpt-4o-mini")],
      contextVersions: new FileContextVersionRegistry("/dev/null/not-a-directory/contexts.json"),
      agents: [agent({ name: "Seats", instructions: "Pick a free seat.", model: "openai:gpt-4o-mini" })]
    });
    await assert.rejects(app.run("Which seat is free?"), /ENOTDIR/);
    assert.equal(replay.requests.length, 0);
  } finally {
    replay.restore();
  }
});
