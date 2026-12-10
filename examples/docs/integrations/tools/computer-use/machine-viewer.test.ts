// "Computer use": the machine desktop's viewer example, run against a stand-in desktop. It opens the viewer, prints its address, then closes the viewer before the desktop. The real desktop needs Docker (machine-desktop.docker.test.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./machine-viewer.ts";

test("the example prints the viewer address, then closes the viewer and the desktop in that order", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const events: string[] = [];
  const create = (async () => ({
    desktop: {
      openViewer: async () => {
        events.push("openViewer");
        return { url: "http://127.0.0.1:5999/v/token", close: async () => { events.push("viewer.close"); } };
      }
    },
    close: async () => { events.push("close"); return { closed: true }; }
  })) as never;
  await main(create);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), ["http://127.0.0.1:5999/v/token"]);
  assert.deepEqual(events, ["openViewer", "viewer.close", "close"]);
});
