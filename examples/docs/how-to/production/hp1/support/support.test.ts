// Checks the plumbing the production how-to tests share: the scratch project runs the real CLI and
// gives shell scripts an `omega` command, and the stand-in servers answer as their pages rely on.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { OMEGA_CLI, mask, scratchProject } from "./omega-cli.ts";
import { startChatModel, startCollector, startHealthEndpoint } from "./local-servers.ts";

test("the scratch project runs the built CLI directly and through the omega shim", async () => {
  assert.ok(existsSync(OMEGA_CLI), "the CLI is built");
  const project = scratchProject(null);
  try {
    const direct = await project.omega(["deployment", "--help"]);
    assert.equal(direct.exit, 0);
    assert.match(direct.stdout, /omega deployment check/);
    project.write("run.sh", "set -euo pipefail\nomega deployment --help | head -1\n");
    const viaShim = await project.bash(join(project.dir, "run.sh"));
    assert.equal(viaShim.exit, 0, viaShim.stderr);
    assert.equal(viaShim.stdout.trim(), "omega deployment");
    assert.equal(project.env().HOME, project.home, "each project has its own HOME");
  } finally {
    project.remove();
  }
});

test("mask replaces ids, ports and times", () => {
  assert.equal(
    mask("rel_0123456789abcdef at http://127.0.0.1:4567/health on 2026-09-25T10:00:00.000Z"),
    "<release id> at http://127.0.0.1:<port>/health on <time>"
  );
});

test("the health endpoint answers with its current state", async () => {
  const health = await startHealthEndpoint();
  try {
    assert.equal((await fetch(health.healthUrl)).status, 200);
    health.state.status = 503;
    assert.equal((await fetch(health.healthUrl)).status, 503);
    assert.equal((await fetch(`${health.url}/other`)).status, 404);
  } finally {
    await health.close();
  }
});

test("the collector records OTLP posts, their service name and their spans", async () => {
  const collector = await startCollector();
  try {
    const body = {
      resourceSpans: [{
        resource: { attributes: [{ key: "service.name", value: { stringValue: "desk" } }] },
        scopeSpans: [{ spans: [{ name: "invoke_agent desk", traceId: "a".repeat(32), attributes: [] }] }]
      }]
    };
    await fetch(`${collector.url}/v1/traces`, {
      method: "POST",
      headers: { authorization: "Bearer t", "content-type": "application/json" },
      body: JSON.stringify(body)
    });
    assert.equal(collector.posts.length, 1);
    assert.equal(collector.posts[0]?.path, "/v1/traces");
    assert.equal(collector.posts[0]?.serviceName, "desk");
    assert.equal(collector.posts[0]?.authorization, "Bearer t");
    assert.deepEqual(collector.posts[0]?.spans.map((span) => span.name), ["invoke_agent desk"]);
  } finally {
    await collector.close();
  }
});

test("the stand-in chat model answers from the prompt, as JSON or as a stream", async () => {
  const model = await startChatModel(({ system, user }) => (system.includes("rule") ? `ruled: ${user}` : `plain: ${user}`));
  try {
    const ask = (stream: boolean, system: string) =>
      fetch(`${model.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "m", stream, messages: [{ role: "system", content: system }, { role: "user", content: "hi" }] })
      });
    const json = (await (await ask(false, "a rule")).json()) as { choices: { message: { content: string } }[] };
    assert.equal(json.choices[0]?.message.content, "ruled: hi");
    const stream = await (await ask(true, "none")).text();
    assert.match(stream, /plain:/);
    assert.match(stream, /\[DONE\]/);
    assert.deepEqual(model.requests.map((request) => request.user), ["hi", "hi"]);
  } finally {
    await model.close();
  }
});
