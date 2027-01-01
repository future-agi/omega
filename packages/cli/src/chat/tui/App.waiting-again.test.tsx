/** A message that waited when the chat was left stands in the input box again, and an Enter sends it. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { cleanup, render } from "ink-testing-library";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { ChatApp } from "./App.js";
import { BOX_SAYS_MS } from "./box-saying.js";
import { createMockTuiController } from "./mock-controller.js";
import {
  createTuiTurnQueue,
  formatQueuePreviewFooter,
  TUI_TURN_QUEUE_PERSISTENCE_PROTOCOL,
} from "./turn-queue.js";

afterEach(cleanup);

const STATUS = {
  model: "stand-in",
  branch: "main",
  statusLabel: "ready",
} as unknown as Parameters<typeof ChatApp>[0]["initialStatus"];

it("is put into the box, sent by Enter, and does not wait any more", async () => {
  const home = mkdtempSync(path.join(tmpdir(), "omega-waiting-"));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const turnQueue = createTuiTurnQueue();
  const submit = vi.fn();
  const controller = {
    ...createMockTuiController({ schedule: () => {} }),
    submit,
    turnQueue,
    steer: () => ({ registered: false }),
    steerMember: () => ({ registered: false }),
    takePendingSteers: () => [],
    canSteerNow: () => false,
  };
  const ui = render(
    <ChatApp
      controller={controller as never}
      initialStatus={STATUS}
      columns={100}
      rows={40}
      workspaceRoot={home}
      env={{ OMEGA_HOME: home, HOME: home }}
      version="1.14.2"
    />,
  );
  const screen = (): string => ui.lastFrame() ?? "";
  await vi.waitFor(() => expect(screen()).toContain("Ask anything"));
  turnQueue.restore({
    protocol: TUI_TURN_QUEUE_PERSISTENCE_PROTOCOL,
    items: [{ id: 1, input: "what word did I tell you?" }],
  });
  await vi.waitFor(() => expect(screen()).toMatch(/❯ what word did I tell you\?/u));
  await vi.waitFor(() => expect(screen()).toContain("Your waiting message is back here"));
  expect(turnQueue.size()).toBe(0);
  // Nobody has pressed a key for it: whoever looks at the box later still reads why the words are there.
  await new Promise((resolve) => setTimeout(resolve, BOX_SAYS_MS + 300));
  expect(screen()).toContain("Your waiting message is back here");
  expect(submit).not.toHaveBeenCalled();
  ui.stdin.write("\r");
  await vi.waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
  expect(submit.mock.calls[0]![0]).toBe("what word did I tell you?");
});

it("names no key that does nothing while nothing runs", () => {
  const says = (takesWordsNow: boolean): string =>
    formatQueuePreviewFooter({ total: 1, shown: 1, isLastHeld: false, takesWordsNow }, 120).join(
      " ",
    );
  expect(says(false)).not.toContain("Ctrl+S");
  expect(says(true)).toContain("Ctrl+S");
});
