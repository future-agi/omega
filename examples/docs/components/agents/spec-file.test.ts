// The JSON spec file runs like the agent() version, and a spec naming an unregistered tool is blocked.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createOmega, createProviderFromModel, parseAgentSpec } from "@omega/core";
import { withReplay } from "@omega/core/testing";
import { answer, SMALLEST_REPLIES } from "./replies.ts";
import { main } from "./spec-file.ts";

test("the spec file runs with the tool it names registered on the app", async () => {
  const { result, requests } = await withReplay({ exchanges: SMALLEST_REPLIES }, () => main());
  assert.equal(result.agentId, "order-support");
  assert.equal(result.content, "Order A-1042 has shipped and should arrive on 2 October.");
  assert.deepEqual(requests[0]!.view.tools, ["lookup_order"]);
});

test("a spec file with an empty instructions field is refused by parseAgentSpec", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-spec-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "bad.agent.json");
  writeFileSync(file, JSON.stringify({ id: "x", name: "X", instructions: "", model: "echo" }));
  await assert.rejects(main(pathToFileURL(file)), { message: "Invalid AgentSpec:\n$.instructions: must be a non-empty string." });
});

test("the same spec on an app that lacks the tool is blocked before any model call", async () => {
  const spec = parseAgentSpec(JSON.parse(readFileSync(new URL("./order-support.agent.json", import.meta.url), "utf8")));
  const app = createOmega({ providers: [createProviderFromModel(spec.model)], agents: [spec] });
  await assert.rejects(app.run("Where is order A-1042?"), {
    message: "Agent contract blocked:\n$.tools[0]: No tool is registered for 'lookup_order'."
  });
});

test("a plain spec with `tools: []` is offered no tools through app.run, as agent() is", async () => {
  const spec = { id: "plain", name: "Plain", instructions: "Answer briefly.", model: "openai:gpt-4o-mini", tools: [] };
  const { requests } = await withReplay({ exchanges: [answer("I cannot look orders up.")] }, async () => {
    const app = createOmega({ providers: [createProviderFromModel(spec.model)], tools: [], agents: [spec] });
    return app.run("Where is order A-1042?");
  });
  assert.deepEqual(requests[0]!.view.tools, []);
});

test("omega validate prints the verdict on stdout and the unresolved tool on stderr, and exits 0", () => {
  const root = fileURLToPath(new URL("../../../../", import.meta.url));
  const spec = "examples/docs/components/agents/order-support.agent.json";
  const run = spawnSync(process.execPath, ["packages/cli/dist/index.js", "validate", "--spec", spec], { cwd: root, encoding: "utf8" });
  assert.equal(run.status, 0);
  assert.equal(run.stdout, `AgentSpec valid: ${spec}\n`);
  assert.equal(
    run.stderr,
    `Warning: the spec is valid but 1 capability declaration(s) resolve to nothing this CLI can run, so \`omega run --spec ${spec}\` will be blocked:\n` +
      "- tool 'lookup_order' is not registered and is not declared in omega.capabilities.json.\n" +
      "Declare them in omega.capabilities.json, register them through the SDK, or remove them from the spec. " +
      `\`omega contract --spec ${spec}\` is the full registry verdict.\n`
  );
});
