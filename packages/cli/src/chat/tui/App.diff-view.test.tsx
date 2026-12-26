/** `/diff` in the chat: a small diff stands there whole, a larger one opens over the chat and leaves one row. */
import { render } from "ink-testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../reusable-login.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reusable-login.js")>()),
  detectReusableLogins: () => [],
  detectReusableLoginEntries: () => [],
}));

import { ChatApp } from "./App.js";
import { createScriptedController } from "./stories/story-helpers.js";
import type { TuiStatus } from "./types.js";

const STATUS: TuiStatus = {
  model: "sim-model",
  branch: "main",
  sandbox: true,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  costPriced: false,
  bgTasks: 0,
  busy: false,
  statusLabel: "ready",
};
const diffOf = (lines: number): string =>
  `diff --git a/cart.js b/cart.js\n--- a/cart.js\n+++ b/cart.js\n@@ -1,0 +1,${lines} @@\n${Array.from({ length: lines }, (_, line) => `+row ${line + 1}\n`).join("")}`;

let stop = (): void => undefined;
afterEach(() => stop());

async function chat(diff: string) {
  const shown: boolean[] = [];
  const controller = createScriptedController({
    showDiff: (_argv, view) => {
      shown.push(view?.(diff, "working tree") === true);
    },
  });
  const app = render(
    <ChatApp controller={controller} initialStatus={STATUS} columns={80} rows={30} />,
  );
  stop = app.unmount;
  const frame = (): string => app.lastFrame() ?? "";
  await vi.waitFor(() => expect(frame()).toContain("What should we do?"));
  app.stdin.write("/diff");
  await vi.waitFor(() => expect(frame()).toContain("❯ /diff"));
  app.stdin.write("\r");
  await vi.waitFor(() => expect(shown).toHaveLength(1));
  return { shown, frame, stdin: app.stdin, fire: controller.fire };
}

describe("/diff in the chat", () => {
  it("leaves a diff that fits the window to the chat", async () => {
    const { shown, frame } = await chat(diffOf(5));
    expect(shown).toEqual([false]);
    expect(frame()).not.toContain("Esc back");
  });

  it("opens a larger one over the chat; a question of Omega goes first, and one row stays", async () => {
    const { shown, frame, stdin, fire } = await chat(diffOf(80));
    expect(shown).toEqual([true]);
    await vi.waitFor(() => expect(frame()).toMatch(/ 1 to \d+ of 81/u));
    fire((h) => h.onApproval({ id: "a1", command: "npm test", risk: "medium" }));
    await vi.waitFor(() => expect(frame()).toContain("npm test"));
    expect(frame()).not.toContain(" of 81");
    fire((h) => h.onApprovalResolved?.("a1"));
    await vi.waitFor(() => expect(frame()).toMatch(/ 1 to \d+ of 81/u));
    stdin.write("\u001b");
    await vi.waitFor(() => expect(frame()).not.toContain(" of 81"));
    expect(frame()).toContain("1 file changed, +80 −0 · working tree");
    expect(frame()).toContain("What should we do?");
  });
});
