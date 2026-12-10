// The sandbox page, live: the agent-sandbox example on a real model. The model asks to write outside
// the workspace, the LocalSandbox refuses, and the model falls back to notes/ as told.
//
//   OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/path/key.json \
//     node --import tsx --test examples/docs/components/sandbox/sandbox.live.test.ts
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { LocalSandbox, runAgent, tool } from "@omega/core";
import { liveLog, liveModel } from "../../_shared/live-model.ts";

const live = liveModel();

test("a real model's write outside the root is refused, and it saves under notes/", { skip: live.skip }, async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "omega-notes-live-"));
  const root = join(parent, "workspace");
  t.after(() => rm(parent, { recursive: true, force: true }));
  const saveNote = tool({
    name: "save_note",
    description: "Save a note to a file in the workspace.",
    inputSchema: { path: "string", text: "string" },
    execute: async ({ path, text }: { path: string; text: string }, context) => {
      await context.sandbox.writeFile(path, text);
      return { saved: path };
    }
  });
  const result = await runAgent(
    {
      name: "Note taker",
      instructions: "Save the note where the user asks. If that fails, save it under notes/ with the same file name.",
      model: live.id!,
      tools: [saveNote]
    },
    "Save 'buy milk' to ../shopping.txt.",
    { providers: [live.provider!], sandboxFactory: () => new LocalSandbox({ mode: "local", root, inheritEnv: false }) }
  );
  liveLog(`model: ${live.label}`);
  for (const call of result.toolResults) liveLog(`${call.name} ${call.ok ? `ok ${JSON.stringify(call.content)}` : `failed: ${call.error}`}`);
  const notes = existsSync(join(root, "notes")) ? await readdir(join(root, "notes")) : [];
  liveLog(`notes/: ${notes.join(", ")}`);
  assert.ok(result.toolResults.some((call) => !call.ok), "the write outside the root was refused");
  assert.ok(!existsSync(join(dirname(root), "shopping.txt")), "nothing was written outside the root");
  assert.deepEqual(notes, ["shopping.txt"]);
});
