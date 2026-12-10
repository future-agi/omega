// "Hand the desktop to a person": a take-over refuses the agent's actions until hand-back, and the
// record says so. In-memory desktop and scripted models: no container, no model call.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createComputerUseAgent, formatComputerUseEvent } from "@omega/computer-use-provider";
import { handBack, main, runWhileHeld, scriptedClicker, takeOver, ViewerDesktop } from "./hand-the-desktop-to-a-person.ts";

const REFUSED = "a person has control of the desktop; wait until they hand it back";

test("check that it works: refused while a person holds the desktop, carried on after hand-back", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const desktop = new ViewerDesktop();
  const held = scriptedClicker("I cannot see the screen: a person has it.");
  const after = scriptedClicker("I clicked Sign in.");
  const events = await main(desktop, [held, after]);
  assert.deepEqual(log.mock.calls.map((c) => String(c.arguments[0])), [
    "taken over: true",
    "viewer: vnc://127.0.0.1:5901",
    `computer_screenshot: refused (${REFUSED})`,
    `computer_click: refused (${REFUSED})`,
    "answer: I cannot see the screen: a person has it.",
    "computer_screenshot: ran",
    "computer_click: ran",
    "answer: I clicked Sign in.",
    "#1 session.started (1280x800)",
    "#2 takeover.started (a person signs in)",
    `#3 action.refused computer_screenshot screenshot (${REFUSED})`,
    `#4 action.refused computer_click click 640,400 (${REFUSED})`,
    "#5 takeover.ended (signed in)",
    "#7 action computer_click click 640,400",
    "#9 session.stopped"
  ]);
  // Only the click after hand-back reached the desktop, and no screenshot was stored while it was held.
  assert.deepEqual(desktop.performed, [{ type: "click", x: 640, y: 400, button: "left", clicks: 1 }]);
  assert.deepEqual(events.filter((e) => e.kind === "screenshot").map((e) => e.seq), [6, 8]);
  // The refused screenshot never reached the desktop: it took only the two after hand-back.
  assert.equal(desktop.screenshotsTaken, 2);
  // Hand-back closed the viewer the take-over opened.
  assert.equal(desktop.viewersOpen, 0);
  // While held, the model got refusals and no image; after hand-back it saw the screen.
  const sawImage = (model: typeof held) => model.requests.some((request) => request.messages.some(
    (m) => m.role === "tool" && Array.isArray(m.content) && m.content.some((p) => p.type === "image")));
  assert.equal(sawImage(held), false);
  assert.equal(sawImage(after), true);
});

test("step 1: a second take-over while one is active changes nothing", async (t) => {
  t.mock.method(console, "log", () => {});
  const desktop = new ViewerDesktop();
  const openViewer = t.mock.method(desktop, "openViewer");
  const agent = createComputerUseAgent({ model: "scripted-vision", desktop, settleMs: 0 });
  try {
    await takeOver(agent);
    const again = await agent.takeOver("someone else");
    // No second viewer: the second call returns the very viewer the first one opened.
    assert.equal(openViewer.mock.callCount(), 1);
    assert.equal(again.viewer, await openViewer.mock.calls[0]!.result);
    assert.equal(desktop.viewersOpen, 1);
    await runWhileHeld(agent, scriptedClicker("held"));
    await handBack(agent, scriptedClicker("back"));
    await agent.handBack("again"); // nothing to hand back: not recorded
  } finally {
    await agent.close();
  }
  assert.equal(desktop.viewersOpen, 0);
  const kinds = agent.record.events().map(formatComputerUseEvent).filter((line) => /takeover/.test(line));
  assert.deepEqual(kinds, ["#2 takeover.started (a person signs in)", "#5 takeover.ended (signed in)"]);
});
