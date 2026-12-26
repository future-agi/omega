/** A long change is opened before it is allowed. Only a file that programs load without being told is read to its end first. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { withUsualLines } from "../../approval-runs-lines.js";
import { answerToEdit } from "../../edit-yes.js";
import { SessionToolApprovals } from "../../session-tool-approvals.js";
import { createTrackedInkRenderer } from "../ink-test-renderer.test-helper.js";
import { keyAlone, noAnswerBefore, ownPromptTime } from "../prompt-ready.test-helper.js";
import { defaultTuiTheme } from "../theme.js";
import { ApprovalOverlay } from "./ApprovalOverlay.js";

const { render, cleanup } = createTrackedInkRenderer();
let root: string;
beforeEach(() => {
  root = path.join(realpathSync(mkdtempSync(path.join(tmpdir(), "omega-loaded-"))), "shop");
  mkdirSync(root);
  ownPromptTime();
  noAnswerBefore();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  rmSync(path.dirname(root), { recursive: true, force: true });
});

it.each([
  ["Dockerfile", ["once"]],
  ["tools/deploy.sh", ["once"]],
  ["tsconfig.json", ["once"]],
  ["package.json", []],
  ["Makefile", []],
])("%s: a yes below its opened text gives %j", async (file, given) => {
  const answers = new SessionToolApprovals();
  answers.nextMessage("write it");
  const standing = { trustedFolder: true, fenced: true };
  const { card } = answerToEdit({ root, answers, standing }, { write: file })!;
  const onDecide = vi.fn();
  const view = render(
    <ApprovalOverlay
      theme={defaultTuiTheme}
      request={{
        id: file,
        command: `write ${file}`,
        detail: [
          "@@ new file \u00b7 59 lines @@",
          ...Array.from({ length: 59 }, (_, at) => `+line ${at + 1}`),
        ].join("\n"),
        risk: "high",
        kind: "file_edit",
        factor: "file_edit",
        workspaceContained: true,
        fromLocalGate: true,
        allowedDecisions: ["deny", "once", "session"],
        yes: withUsualLines(card, "file_write"),
      }}
      onDecide={onDecide}
      columns={80}
      rows={24}
      motion="off"
    />,
  );
  const press = async (key: string): Promise<void> => {
    vi.advanceTimersByTime(4_000);
    view.stdin.write(key);
    await keyAlone();
  };
  await keyAlone();
  await press("1"); // opens the text
  expect(onDecide).not.toHaveBeenCalled();
  await press("1");
  expect(onDecide.mock.calls.map(([decision]) => decision)).toEqual(given);
});
