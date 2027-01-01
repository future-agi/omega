import { messageBoxText } from "./message-box.test-helper.js";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { cleanup, render } from "ink-testing-library";
import { afterEach, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { createMockTuiController } from "./mock-controller.js";
import type { TuiStatus } from "./types.js";

const STATUS = {
  model: "stub-model",
  branch: "main",
  mode: "default",
  sandbox: true,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  costPriced: false,
  bgTasks: 0,
  busy: false,
  statusLabel: "ready",
} satisfies TuiStatus;

let home = "";
afterEach(() => {
  cleanup();
  rmSync(home, { recursive: true, force: true });
});

it("Up in a new chat brings the last question back, not how the chat before was left", async () => {
  home = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-up-own-words-")));
  const store = path.join(home, ".omega");
  mkdirSync(store);
  const lines = ["make the box blue", "/rename Box", "/exit"].map((text) =>
    JSON.stringify({ text }),
  );
  writeFileSync(path.join(store, "chat-input-history.jsonl"), `${lines.join("\n")}\n`);
  const view = render(
    <ChatApp
      controller={createMockTuiController({ schedule: () => {} })}
      initialStatus={STATUS}
      columns={100}
      rows={40}
      env={{ HOME: home, OMEGA_HOME: store }}
      workspaceRoot={home}
    />,
  );
  await vi.waitFor(() => expect(view.lastFrame() ?? "").toContain("Ask anything"));
  view.stdin.write("\u001b[A");
  await vi.waitFor(() => expect(messageBoxText(view.lastFrame() ?? "")).toBe("make the box blue"));
  view.stdin.write("\u001b[A");
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(messageBoxText(view.lastFrame() ?? "")).not.toMatch(/^\//u);
});
