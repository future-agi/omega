// The Omega Agents quickstart against recorded OpenAI responses: what the run did, what reached the
// disk, and what the model was shown.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createOmegaAgent } from "@omega/agent-harness/agents";
import { withReplay } from "@omega/core/testing";
import { main } from "./quickstart.ts";
import { inWorkspace, NOTES, QUICKSTART_REPLAY, quickstartReplay, SUMMARY } from "./quickstart-replay.ts";

test("the agent reads notes.md, writes only the approved artifact, and keeps its private session", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await inWorkspace(async (root) => {
    const { result, requests } = await withReplay(QUICKSTART_REPLAY, () => main(root));
    assert.equal(result.status, "completed");
    assert.equal(result.output, "Wrote summary.md.");
    assert.deepEqual(log.mock.calls.map((call) => call.arguments), [["completed", "file_read, file_write"]]);
    // The summary is there, notes.md is untouched, and the automatic session is private.
    assert.equal(result.persistence, "local");
    assert.equal(result.session?.durable, true);
    assert.equal(await readFile(path.join(root, "summary.md"), "utf8"), SUMMARY);
    assert.equal(await readFile(path.join(root, "notes.md"), "utf8"), NOTES);
    assert.deepEqual((await readdir(root)).sort(), [".omega", "notes.md", "summary.md"]);

    // The model sees workspace tools, default local memory tools and the default browser tools, then the file it asked to read.
    assert.ok(requests[0]!.view.tools.includes("browser_open"));
    assert.deepEqual([...requests[0]!.view.tools].filter((name) => !name.startsWith("browser_")).sort(), ["file_list", "file_read", "file_write", "memory_recall", "memory_remember", "omega_todo", "workspace_edit", "workspace_search"]);
    assert.equal(requests[0]!.view.model, "gpt-4o-mini");
    assert.ok(requests[1]!.view.toolResults[0]!.output.includes("Two blockers remain"));
    assert.equal(requests.length, 3);
  });

  // memory: false restores the workspace-only tool view; local sessions and write approvals remain.
  await inWorkspace(async (root) => {
    // Create the provider inside the replay so it captures the recorded transport.
    const { result, requests } = await withReplay(QUICKSTART_REPLAY, async () => {
      const agent = await createOmegaAgent({
        model: "openai:gpt-4o-mini",
        env: { OPENAI_API_KEY: process.env.OPENAI_API_KEY },
        workspaceRoot: root,
        memory: false,
        approval: (request) => request.toolName === "file_write" && request.arguments.path === "summary.md"
      });
      try {
        return await agent.run("Read notes.md and write a one-line summary to summary.md.");
      } finally {
        await agent.close();
      }
    });
    assert.equal(result.status, "completed");
    assert.deepEqual(result.toolsUsed, ["file_read", "file_write"]);
    assert.deepEqual([...requests[0]!.view.tools].filter((name) => !name.startsWith("browser_")).sort(), ["file_list", "file_read", "file_write", "omega_todo", "workspace_edit", "workspace_search"]);
    assert.equal(result.persistence, "local");
    assert.equal(result.session?.durable, true);
    assert.equal(await readFile(path.join(root, "summary.md"), "utf8"), SUMMARY);
    assert.equal(await readFile(path.join(root, "notes.md"), "utf8"), NOTES);
    assert.deepEqual((await readdir(root)).sort(), [".omega", "notes.md", "summary.md"]);
    assert.equal(requests.length, 3);
  });
});

// Exercise the real entry point, not main(): only the CLI should resolve relative arguments.
// Preload recorded responses in the child after the docs network guard; an unused or mismatched
// exchange fails the child, so a skipped entry point cannot look like a successful replay.
const cliReplay = `
  import { installReplayFetch } from ${JSON.stringify(import.meta.resolve("@omega/core/testing"))};
  import { QUICKSTART_REPLAY } from ${JSON.stringify(new URL("./quickstart-replay.ts", import.meta.url).href)};
  const replay = installReplayFetch(QUICKSTART_REPLAY);
  process.once("beforeExit", () => {
    replay.assertDone();
    console.log("replay requests:", replay.requests.length);
    replay.restore();
  });
`;

for (const mode of ["relative", "absolute", "default"] as const) {
  test(`the quickstart CLI replays its approved write with a ${mode} workspace`, async () => {
    await inWorkspace(async (root) => {
      const env = { ...process.env };
      delete env.NODE_TEST_CONTEXT;
      const args = mode === "default" ? [] : [mode === "relative" ? `./${path.basename(root)}` : root];
      const child = spawnSync(process.execPath, [
        "--import", import.meta.resolve("tsx"),
        "--import", new URL("../../_shared/preload.ts", import.meta.url).href,
        "--import", `data:text/javascript,${encodeURIComponent(cliReplay)}`,
        fileURLToPath(new URL("./quickstart.ts", import.meta.url)),
        ...args
      ], { cwd: mode === "default" ? root : path.dirname(root), env, encoding: "utf8", timeout: 30_000 });
      assert.equal(child.status, 0, `${child.error ?? ""}\n${child.stdout}\n${child.stderr}`);
      assert.match(child.stdout, /^completed file_read, file_write$/m);
      assert.match(child.stdout, /^replay requests: 3$/m);
      assert.equal(await readFile(path.join(root, "summary.md"), "utf8"), SUMMARY);
      assert.equal(await readFile(path.join(root, "notes.md"), "utf8"), NOTES);
      assert.deepEqual((await readdir(root)).sort(), [".omega", "notes.md", "summary.md"]);
    });
  });
}

test("the imported quickstart still requires an explicit absolute workspace", async () => {
  await assert.rejects(main("./relative-ws"), /workspaceRoot must be an explicit absolute directory/);
});

test("a write the callback does not approve is refused without creating its requested artifact", async (t) => {
  t.mock.method(console, "log", () => {});
  await inWorkspace(async (root) => {
    // The same run, except that the model asks to write report.md, which the callback does not allow.
    const { result, requests } = await withReplay(quickstartReplay("report.md", "I could not write report.md."), () => main(root));
    assert.equal(result.status, "completed");
    assert.deepEqual(result.toolsUsed, ["file_read"]);
    assert.equal(result.session?.durable, true);
    assert.deepEqual((await readdir(root)).sort(), [".omega", "notes.md"]);
    assert.deepEqual(JSON.parse(requests[2]!.view.toolResults.at(-1)!.output).approval, "rejected");
  });
});
