// The smaller factories: which tools each returns, and that their tools keep their own approval
// policies (the approval options apply; nothing turns them off).
import assert from "node:assert/strict";
import { test } from "node:test";
import { main as coreToolkit } from "./core-toolkit.ts";

const TOOL_MAKERS = ["forge_tool", "compose_tool", "sync_tools", "tool_search"];

test("createCoreAgentToolkit has no tool-making tools, and its tools keep their approval policies", (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { core, files, shellTools, readers, registry } = coreToolkit();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "core: 13 tools; shell always, file_write on-risk",
    "files and terminal: file_list, file_read, extract_pdf, extract_spreadsheet, file_write, file_delete, file_move, terminal_exec",
    "shell tools: shell, grep, find_files, edit_file",
    "selected: file_read, grep, find_files",
    "registry: 13 tools"
  ]);
  assert.equal(core.some((tool) => TOOL_MAKERS.includes(tool.name)), false);
  const mode = (name: string) => core.find((tool) => tool.name === name)?.annotations?.approval?.mode;
  // With no shellApproval, shell keeps on-risk; the option replaced it with always above.
  assert.equal(mode("shell"), "always");
  for (const name of ["file_write", "file_delete", "file_move", "terminal_exec", "edit_file", "fetch_url"]) {
    assert.equal(mode(name), "on-risk", `${name} keeps its own policy`);
  }
  assert.equal(files.some((tool) => tool.name === "shell"), false);
  assert.equal(shellTools.some((tool) => tool.name === "fetch_url"), false, "allowNetwork: false leaves fetch_url out");
  assert.deepEqual(readers.map((tool) => tool.annotations?.readOnly), [true, true, true]);
  assert.deepEqual(registry.list().map((tool) => tool.name).sort(), core.map((tool) => tool.name).sort());
});
