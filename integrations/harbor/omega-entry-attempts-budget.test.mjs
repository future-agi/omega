import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import test from "node:test";

const root = new URL("../../", import.meta.url);

function deploy(t) {
  const scratch = new URL(".omega/harbor-budget-tests/", root);
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(join(scratch.pathname, "entry-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const entry = join(dir, "omega-entry.mjs");
  const workdir = join(dir, "work");
  const goal = join(dir, "goal.txt");
  const result = join(dir, "result.json");
  copyFileSync(new URL("./omega-entry.mjs", import.meta.url), entry);
  mkdirSync(workdir);
  mkdirSync(join(dir, "dist"));
  writeFileSync(join(dir, "package.json"), '{"type":"module"}');
  writeFileSync(join(dir, "dist/index.js"), `export * from ${JSON.stringify(new URL("packages/agent-harness/dist/index.js", root).href)};`);
  const core = join(dir, "node_modules/@omega/core");
  mkdirSync(core, { recursive: true });
  writeFileSync(join(core, "package.json"), '{"type":"module","exports":"./index.js"}');
  writeFileSync(join(core, "index.js"), `export * from ${JSON.stringify(new URL("packages/core/dist/index.js", root).href)};`);
  writeFileSync(goal, "Reply with the word blue. No files or tool calls are needed.\n");
  return { dir, entry, workdir, goal, result };
}

function reply(vendor, model, stream, response) {
  if (vendor === "openai") {
    const usage = { prompt_tokens: 20, completion_tokens: 2, total_tokens: 22 };
    if (stream) {
      const base = { id: "fixture", object: "chat.completion.chunk", model };
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.end([
        { ...base, choices: [{ index: 0, delta: { role: "assistant", content: "blue" }, finish_reason: null }] },
        { ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
        { ...base, choices: [], usage }
      ].map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n");
    } else {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ id: "fixture", object: "chat.completion", model, usage,
        choices: [{ index: 0, message: { role: "assistant", content: "blue" }, finish_reason: "stop" }] }));
    }
    return;
  }
  const message = { id: "fixture", type: "message", role: "assistant", model };
  const text = { type: "text", text: "blue" };
  if (stream) {
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end([
      { type: "message_start", message: { ...message, content: [], stop_reason: null, usage: { input_tokens: 20, output_tokens: 0 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "blue" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
      { type: "message_stop" }
    ].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
  } else {
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ ...message, content: [text], stop_reason: "end_turn", usage: { input_tokens: 20, output_tokens: 2 } }));
  }
}

async function runBudgeted(t, vendor, model, flags) {
  const { dir, entry, workdir, goal, result } = deploy(t);
  const endpoint = vendor === "openai" ? "/v1/chat/completions" : "/v1/messages";
  let requests = 0;
  const server = createServer(async (request, response) => {
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (request.url !== endpoint || request.method !== "POST" || body.model !== model) {
        response.writeHead(400).end();
        return;
      }
      requests += 1;
      reply(vendor, model, body.stream === true, response);
    } catch {
      response.destroy();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); server.closeAllConnections(); });
  const url = `http://127.0.0.1:${server.address().port}`;
  const child = spawn(process.execPath, [entry, "--instruction-file", goal, "--workdir", workdir,
    "--model", `${vendor}/${model}`, "--result", result, "--profile", "lean",
    "--attempts-budget-usd", "2", "--attempts-budget-sec", "10", ...flags], {
    cwd: workdir, stdio: ["ignore", "ignore", "pipe"],
    env: { PATH: process.env.PATH, HOME: dir, OPENAI_API_KEY: "fixture-key", OPENAI_BASE_URL: `${url}/v1`,
      ANTHROPIC_API_KEY: "fixture-key", ANTHROPIC_BASE_URL: url, OMEGA_MODEL_RETRY: "off", OMEGA_TRACE_EXPORT_MODE: "off" }
  });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
  try {
    const [code, signal] = await once(child, "close");
    assert.equal(signal, null, stderr);
    return { code, stderr, requests, result: JSON.parse(readFileSync(result, "utf8")) };
  } finally {
    clearTimeout(timer);
  }
}

for (const [vendor, model] of [["openai", "gpt-4.1-mini"], ["anthropic", "claude-sonnet-4-6"]]) {
  for (const [mode, flags, width] of [
    ["budgeted single", ["--attempts", "1"], 1],
    ["isolated copies", ["--attempts", "2"], 2],
    ["swarm own-check", ["--swarm"], 4]
  ]) {
    test(`${vendor}/${model} reaches the provider in ${mode} mode`, async (t) => {
      const run = await runBudgeted(t, vendor, model, flags);
      const detail = `${JSON.stringify(run.result)}\n${run.stderr}`;
      assert.ok(run.requests > 0, `no model requests reached loopback: ${detail}`);
      assert.doesNotMatch(detail, /attempts budget reached/i);
      assert.equal(run.result.status, "completed", detail);
      assert.equal(run.code, 0, detail);
      assert.equal(run.result.attempts?.attemptsRun, width);
      assert.equal(run.result.attempts?.budgetStops, 0);
      assert.ok(run.result.usage?.costUsd > 0, detail);
    });
  }
}
