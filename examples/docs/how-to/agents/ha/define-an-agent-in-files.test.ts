// how-to/agents/define-an-agent-in-files, variation: the spec file of cookbook 03 loads with
// parseAgentSpec and runs on the built-in echo model, the same answer `omega run` prints; a spec
// that breaks the schema is refused with one line per bad field.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { main } from "./define-an-agent-in-files.ts";

const SPEC = "examples/cookbook/03-cli-spec-agent/agent/omega.agent.json";

test("the spec file runs in code on echo, with no model request", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: [] }, () => main(SPEC));
  assert.equal(result.content, "Echo: Merged: add CSV export; fix login timeout");
  assert.equal(result.agentId, "release-notes");
  assert.equal(requests.length, 0);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), ["Echo: Merged: add CSV export; fix login timeout"]);
});

test("a spec with empty instructions is refused before the app is built", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "omega-docs-ha-spec-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "omega.agent.json");
  await writeFile(file, JSON.stringify({ id: "release-notes", name: "Release notes writer", instructions: "", model: "echo" }));
  await assert.rejects(main(file), /Invalid AgentSpec[\s\S]*\$\.instructions/);
});
