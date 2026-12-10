// "Review a computer session": the timeline is read back from the session record of a scripted
// run on an in-memory desktop. No container, no model call.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ComputerUseSessionRecord } from "@omega/computer-use-provider";
import { main, MemoryDesktop, scriptedEditor, timelineLine } from "./review-a-computer-session.ts";

test("check that it works: one numbered line per event, every screenshot matches", async (t) => {
  t.mock.method(console, "log", () => {});
  const desktop = new MemoryDesktop();
  const model = scriptedEditor();
  const { lines, events } = await main(model, desktop);
  assert.deepEqual(lines.map((line) => line.replace(/sha256 [0-9a-f]{12}/, "sha256 <hex>")), [
    "#1 session.started (1280x800)",
    "#2 shot    shot-2 1280x800 sha256 <hex>",
    "#3 ran     open_app editor [medium] -> xedit",
    "#4 shot    shot-4 1280x800 sha256 <hex>",
    "#5 ran     click 300,300 [medium] -> xedit",
    "#6 shot    shot-6 1280x800 sha256 <hex>",
    "#7 ran     type \"Buy milk\" [medium] -> xedit",
    "#8 shot    shot-8 1280x800 sha256 <hex>",
    "#9 refused key ctrl+s [medium]: a person saves",
    "#10 session.stopped",
    "screenshots that match their reference: 4 of 4",
    "as one log line: #9 action.refused computer_key key ctrl+s (a person saves)",
    "answer: I typed the note. Saving with ctrl+s was refused, so it is not saved."
  ]);
  // The record numbers every event 1, 2, 3, ... and the refused key never reached the desktop.
  assert.deepEqual(events.map((event) => event.seq), events.map((_, index) => index + 1));
  assert.deepEqual(desktop.performed.map((action) => action.type), ["open_app", "click", "type"]);
  // Each screenshot is a different image, so each reference has its own hash.
  const hashes = events.filter((e) => e.kind === "screenshot").map((e) => e.screenshot!.sha256);
  assert.equal(new Set(hashes).size, 4);
  // The model saw the screenshots as images, and the refusal as a tool error.
  const toolMessages = model.requests.at(-1)!.messages.filter((message) => message.role === "tool");
  assert.ok(toolMessages.some((m) => Array.isArray(m.content) && m.content.some((p) => p.type === "image")));
  assert.ok(JSON.stringify(toolMessages.at(-1)).includes("a person saves"));
});

test("step 2: a take-over and a failed action get their own timeline lines", () => {
  const record = new ComputerUseSessionRecord();
  record.append({ kind: "takeover.started", detail: "a person took control" });
  record.append({ kind: "action.failed", tool: "computer_key", action: { type: "key", keys: "ctrl+q" }, risk: "medium", detail: "xdotool exited 1" });
  record.append({ kind: "takeover.ended", detail: "handed back to the agent" });
  assert.deepEqual(record.events().map(timelineLine), [
    "#1 takeover.started (a person took control)",
    "#2 failed  key ctrl+q [medium]: xdotool exited 1",
    "#3 takeover.ended (handed back to the agent)"
  ]);
});
