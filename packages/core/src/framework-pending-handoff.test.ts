import { expect, it } from "vitest";
import { createOmega } from "./framework.js";
import { functionModel } from "./testing.js";

it("refuses a restored tool turn in runJson before dispatch, rather than replaying it during JSON repairs", async () => {
  const provider = functionModel({ respond: () => '{"ok":true}' });
  const app = createOmega({ providers: [provider], autoTracing: false,
    agents: [{ id: "main", name: "main", instructions: "Work safely", model: provider.id }] });
  await expect(app.runJson("Continue", {
    sessionId: "pending-handoff-control",
    pendingToolTurn: { index: 0, messages: [{ role: "system", content: "Work safely" }, { role: "user", content: "Continue" },
      { role: "assistant", content: "", toolCalls: [{ id: "write", name: "file_write", arguments: { path: "artifact.txt", content: "once" } }] }] }
  } as never)).rejects.toThrow(/runJson cannot restore.*app.run/);
  expect(provider.calls).toBe(0);
});
