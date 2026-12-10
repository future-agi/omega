// Tests the plumbing the eval how-to tests share: the CLI shim runs the built CLI with a throwaway
// HOME, and the stand-in model answers in the Chat Completions format and records what it was sent.
import assert from "node:assert/strict";
import { test } from "node:test";
import { startChatModel } from "./chat-model.ts";
import { mask, scratchProject } from "./omega-cli.ts";

test("the scratch project runs the built CLI with its own HOME", async () => {
  const project = scratchProject(null);
  try {
    const run = await project.omega(["--version"]);
    assert.equal(run.exit, 0, run.stderr);
    assert.match(run.stdout, /\d+\.\d+\.\d+/);
    const home = await project.bash('printf %s "$HOME"');
    assert.notEqual(home.stdout, process.env.HOME);
    project.write("a.json", '{"ok":true}');
    assert.deepEqual(project.readJson<{ ok: boolean }>("a.json"), { ok: true });
  } finally {
    project.remove();
  }
});

test("the stand-in model answers from the request and records it", async () => {
  const model = await startChatModel(({ system, user }) => `${system.length > 0 ? "sys" : "none"}:${user}`);
  try {
    const response = await fetch(`${model.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { authorization: "Bearer k" },
      body: JSON.stringify({ model: "m", messages: [{ role: "system", content: "S" }, { role: "user", content: "hi" }] })
    });
    const body = (await response.json()) as { choices: { message: { content: string } }[] };
    assert.equal(body.choices[0]?.message.content, "sys:hi");
    assert.deepEqual(model.requests, [{ model: "m", system: "S", user: "hi", users: ["hi"], authorization: "Bearer k" }]);
  } finally {
    await model.close();
  }
});

test("mask hides what changes from run to run", () => {
  assert.equal(
    mask("trace_12345678-1234-1234-1234-123456789abc at 2026-09-25T10:00:00.000Z on http://127.0.0.1:4321"),
    "<trace id> at <time> on http://127.0.0.1:<port>"
  );
});
