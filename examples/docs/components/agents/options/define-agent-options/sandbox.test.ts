// `sandbox`: absent means every file operation fails; local mode writes under its root.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { answer, callTools } from "../../replies.ts";
import { main } from "./sandbox.ts";

test("with no sandbox the write fails as a tool result; a local sandbox writes under its root", async (t) => {
  const workspace = mkdtempSync(join(tmpdir(), "omega-docs-sandbox-"));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const save = (id: string, reply: string) => callTools([{ id, name: "save_note", arguments: { text: "call the courier at 3pm" } }], reply);
  const exchanges = [save("call_01", "01"), answer("I could not save it.", "02"), save("call_02", "03"), answer("Saved.", "04")];
  const { result, requests } = await withReplay({ exchanges }, () => main(workspace));

  assert.equal(result.noSandbox.toolResults[0]!.ok, false);
  assert.equal(result.noSandbox.toolResults[0]!.error, "Sandbox file writes are disabled for this agent.");
  assert.match(requests[1]!.view.toolResults[0]!.output, /Sandbox file writes are disabled/, "the model is told why");
  assert.equal(result.local.toolResults[0]!.ok, true);
  assert.equal(readFileSync(join(workspace, "notes.txt"), "utf8"), "call the courier at 3pm");
});
