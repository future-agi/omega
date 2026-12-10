// `sandboxFactory` and `disposeSandboxAfterRun`: a per-session sandbox, disposed when the run ends.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { answer, callTools } from "../../replies.ts";
import { main } from "./sandbox-factory.ts";

test("the factory's sandbox serves the tool, under the session's directory, and is disposed after the run", async (t) => {
  const workspaces = mkdtempSync(join(tmpdir(), "omega-docs-workspaces-"));
  t.after(() => rmSync(workspaces, { recursive: true, force: true }));
  const exchanges = [callTools([{ id: "call_01", name: "save_note", arguments: { text: "call the courier at 3pm" } }]), answer("Saved.", "02")];
  const { result } = await withReplay({ exchanges }, () => main(workspaces));

  assert.equal(result.result.toolResults[0]!.ok, true);
  assert.equal(readFileSync(join(workspaces, "chat-7", "notes.txt"), "utf8"), "call the courier at 3pm");
  assert.deepEqual(result.disposed, ["chat-7"]);
});
