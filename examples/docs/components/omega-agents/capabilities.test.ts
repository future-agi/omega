// The capability listing: built-in batteries are on for every handle, local memory is configured
// by default, and other batteries need their options. Creating a handle writes nothing.
import assert from "node:assert/strict";
import { mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createOmegaAgent } from "@omega/agent-harness/agents";
import { main } from "./capabilities.ts";

test("default and opted-in statuses, and an untouched workspace", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-agents-capabilities-")));
  try {
    const rows = await main(root);
    assert.deepEqual(rows, [
      ["workspace read/list/search", "built-in", "built-in"],
      ["workspace write/edit", "built-in", "built-in"],
      ["bounded todo planning", "built-in", "built-in"],
      ["named conversation sessions", "built-in", "built-in"],
      ["events and limits", "built-in", "built-in"],
      ["model provider", "configured", "configured"],
      ["approval callback", "unavailable", "configured"],
      ["shell and network tools", "unavailable", "unavailable"],
      ["browser", "configured", "configured"],
      ["sandboxed shell", "unavailable", "configured"],
      ["context compaction", "configured", "configured"],
      ["output offload", "unavailable", "configured"],
      ["long-term memory", "configured", "configured"],
      ["checkpoint and approval recovery", "unavailable", "configured"],
      ["delegation and handoffs", "unavailable", "configured"],
      ["native handoffs", "unavailable", "configured"],
      ["skills", "unavailable", "unavailable"],
      ["MCP servers", "unavailable", "configured"],
      ["forge, Studio and cloud connectors", "unavailable", "unavailable"]
    ]);
    assert.equal(log.mock.calls.length, rows.length + 1);

    // Opting out removes memory without opting out of local conversation persistence.
    const optedOut = await createOmegaAgent({ model: "echo", workspaceRoot: root, memory: false });
    try {
      assert.equal(optedOut.persistence, "local");
      assert.equal(optedOut.capabilities.find((item) => item.name === "long-term memory")?.status, "unavailable");
    } finally {
      await optedOut.close();
    }
    assert.deepEqual(await readdir(root), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
