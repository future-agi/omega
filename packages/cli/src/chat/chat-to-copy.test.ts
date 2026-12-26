/** Every line that opens a saved chat again keeps the chat's id whole for a shell, also one that a file of the project holds. */
import { expect, it } from "vitest";
import { type ChatBackgroundTask, formatKeptWorkAtExit } from "./background-tasks.js";
import { chatToCopy, savedChatLine, savedChatLineForScripts } from "./chat-to-copy.js";
import { goOnWithNewLimit } from "./hard-budget.js";
import { buildOneShotTurnFailure, oneShotFailureContext } from "./one-shot-turn-failure.js";
import { formatForkReceipt } from "./session-controls.js";

const IDS = [
  ["chat-1f0c2d", "chat-1f0c2d"],
  ["müller", '"müller"'],
  ["my chat", '"my chat"'],
  ["chat;odd", '"chat;odd"'],
  ["it's $odd", "SESSION"],
  ["-odd", "SESSION"],
] as const;

it.each(IDS)("%s stands as %s", (id, shown) => {
  expect(chatToCopy(id)).toBe(shown);
  expect(savedChatLineForScripts(id)).toBe(
    `session saved — resume: omega chat --continue (or --session ${shown})\n`,
  );
  expect(savedChatLine(id)).toBe('Saved. "omega chat --continue" goes on here.\n');
  // While another chat is open in the folder, the newest one can be that one.
  expect(savedChatLine(id, true)).toBe(
    shown.startsWith('"')
      ? `Saved. This goes on here: omega chat --session ${shown}\n`
      : `Saved. "omega chat --session ${shown}" goes on here.\n`,
  );
  const kept = {
    id: "bg-1",
    worktree: { path: "/tmp/kept/bg-1" },
  } as unknown as ChatBackgroundTask;
  expect(formatKeptWorkAtExit([kept], id, [])).toContain(`: omega chat --session ${shown}, then`);
  expect(goOnWithNewLimit(2, id)).toContain(`: omega chat --session ${shown} --max-budget-usd 2`);
  expect(oneShotFailureContext([], "m", id, "record-1", {}).resume).toBe(
    `omega chat --session ${shown}`,
  );
  const failed = buildOneShotTurnFailure({ message: "no", model: "m", sessionId: id });
  expect(failed.next).toContain(`omega chat --session ${shown}`);
  const forked = formatForkReceipt(
    { ok: true, sessionId: id, forkedFrom: "a", turns: 1 } as never,
    false,
  );
  expect(forked).toContain(`Resume with: omega chat --session ${shown}\n`);
});
