// The two helpers every terminal agent example stands on: the chat driver runs the built CLI keyless
// in a throwaway home and project, and the scripted model answers the chat's model calls on loopback.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ChatSession, keylessEnv, main as chatMain, makeWorkspace } from "./chat-driver.ts";
import { main as modelMain, startScriptedModel } from "./scripted-model.ts";

test("one echo turn through the driver answers offline", async () => {
  const turn = await chatMain();
  assert.equal(turn["content"], "Echo: hello there");
});

test("a keyless run never sees a model credential or an OMEGA_* setting of the caller", () => {
  const ws = makeWorkspace();
  try {
    process.env["OPENAI_API_KEY"] = "sk-test-not-a-key";
    process.env["OMEGA_LIVE_MODEL"] = "openai:gpt-4o-mini";
    const env = keylessEnv(ws);
    assert.equal(env["OPENAI_API_KEY"], undefined);
    assert.equal(env["OMEGA_LIVE_MODEL"], undefined);
    assert.equal(env["HOME"], ws.home);
    assert.equal(env["OMEGA_NO_UPDATE_CHECK"], "1");
  } finally {
    delete process.env["OPENAI_API_KEY"];
    delete process.env["OMEGA_LIVE_MODEL"];
    ws.cleanup();
  }
});

test("a git workspace holds its files in one commit", () => {
  const ws = makeWorkspace({ git: true, files: { "README.md": "# Demo\n" } });
  try {
    assert.ok(existsSync(join(ws.project, ".git")));
    assert.ok(existsSync(join(ws.project, "README.md")));
  } finally {
    ws.cleanup();
  }
});

test("the scripted model answers by rule, as JSON or as a stream", async () => {
  const { response, exchanges } = await modelMain();
  assert.deepEqual(exchanges.map((exchange) => exchange.rule), ["greet"]);
  assert.equal(
    (response as { choices: { message: { content: string } }[] }).choices[0]!.message.content,
    "Hello from the scripted model."
  );
});

test("the chat's gateway backend reaches the scripted model, and a tool call runs a real tool", async () => {
  const ws = makeWorkspace({ files: { "notes.txt": "ship on Friday\n" } });
  const model = await startScriptedModel([
    {
      name: "read the notes",
      when: (request) => request.lastUser.includes("notes") && request.toolResults === 0,
      reply: () => ({ toolCall: { name: "file_read", arguments: { path: "notes.txt" } } })
    },
    {
      name: "answer from the file",
      when: (request) => request.toolResults > 0,
      reply: (request) => ({ text: `The notes say: ${request.toolResultTexts.join(" ").includes("Friday") ? "ship on Friday" : "?"}` })
    }
  ]);
  const chat = ChatSession.start(ws, ["--backend", "gateway"], model.env);
  try {
    const turn = await chat.turn("What do my notes say?");
    assert.equal(turn["content"], "The notes say: ship on Friday");
    assert.deepEqual((turn["toolCalls"] as { name: string }[]).map((call) => call.name), ["file_read"]);
    assert.deepEqual(model.exchanges.map((exchange) => exchange.rule), ["read the notes", "answer from the file"]);
  } finally {
    await chat.close();
    await model.close();
    ws.cleanup();
  }
});
