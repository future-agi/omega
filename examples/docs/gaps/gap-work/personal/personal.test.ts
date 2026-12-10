// A personal agent, keyless: the personal tools run for real in a local sandbox, the approval
// handler answers each permission prompt, a scripted model plays the assistant, and the process
// store and the `omega personal` commands read a real state file.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withRoutedReplay } from "@omega/core/testing";
import { main as processExample } from "./process.ts";
import { MODEL, responder } from "./replies.ts";
import { main as toolsOutput } from "./tools-output.ts";
import { main as tools } from "./tools.ts";

const printed = (log: { mock: { calls: { arguments: unknown[] }[] } }) =>
  log.mock.calls.map((call) => String(call.arguments[0]));

export const TOOLS_EXPECTED = [
  "asked: Files (high): Workspace writes can change local project state. -> true",
  "asked: Terminal (high): Terminal commands can mutate files, access secrets, or contact networks. -> false",
  "file_write: ran",
  "terminal_exec: refused",
  "notes.txt: call the courier at 3pm",
  "built-in groups: personal.files=ready, personal.terminal=ready, personal.browser=ready, " +
    "personal.desktop=adapter-required, personal.clipboard=planned, personal.notifications=planned, " +
    "personal.productivity=planned, personal.shell-sessions=planned, personal.media-capture=planned, " +
    "personal.devices=planned"
];

test("personal tools: each call asks, the write runs, the refused command never runs", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withRoutedReplay(MODEL, responder(), () => tools(MODEL));
  assert.deepEqual(printed(log), TOOLS_EXPECTED);
  assert.deepEqual([...requests[0]!.view.tools].sort(), [
    "extract_pdf", "extract_spreadsheet", "file_delete", "file_list", "file_move", "file_read",
    "file_write", "terminal_exec"
  ]);
  assert.match(String(result.toolResults[1]!.error ?? result.toolResults[1]!.content), /approv|denied|refus/i);
});

test("the tools output script prints the same lines", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await toolsOutput();
  assert.deepEqual(printed(log), TOOLS_EXPECTED);
});

test("process: the state file drives health and recover; start is not in the public CLI", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { recover } = await processExample();
  assert.deepEqual(printed(log), [
    "running: 1 session, 1 channel, 4 events",
    "health: degraded (process.status=pass, process.heartbeat=pass, server.url=warn)",
    "after a missed heartbeat: unhealthy, exit 1",
    "recover: manual supervisor.run",
    "omega personal start: exit 1"
  ]);
  assert.match(recover.recovery.actions[0].reason, /needs the hosted Future AGI product/);
});
