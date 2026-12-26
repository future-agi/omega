/** The name of a file, an address and a sentence stand in one line on a card, so no name puts a "Yes" or a "No" on a row of its own. */
import { cleanup, render } from "ink-testing-library";
import { afterEach, beforeEach, expect, it } from "vitest";
import { noAnswerBefore } from "../prompt-ready.test-helper.js";
import { defaultTuiTheme } from "../theme.js";
import type { TuiApprovalRequest } from "../types.js";
import { ApprovalOverlay } from "./ApprovalOverlay.js";

beforeEach(noAnswerBefore);
afterEach(cleanup);

const LIST = "x\n  Yes\n❯ No\n.txt";
const DECISIONS = ["once", "deny"] as const;

it.each<[string, Partial<TuiApprovalRequest>]>([
  [
    "a new file",
    {
      kind: "file_edit",
      command: `write src/${LIST}`,
      detail: "@@ new file · 1 lines @@\n+a",
      yes: {},
    },
  ],
  [
    "a change",
    { kind: "file_edit", command: `edit src/${LIST}`, detail: "@@ -1,1 +1,1 @@\n-a\n+b", yes: {} },
  ],
  [
    "a file to delete",
    {
      command: `src/${LIST}`,
      yes: { title: "delete a file", about: "file", always: "this deletes a file" },
    },
  ],
  [
    "an address",
    { command: `https://example.com/${LIST}`, yes: { title: "open a web page", about: "address" } },
  ],
  [
    "the folder",
    {
      command: "npm test",
      yes: { place: `shop/${LIST}`, again: "x", brief: `"npm ${LIST}"` },
      allowedDecisions: ["once", "session", "deny"],
    },
  ],
  [
    "the script of the project",
    { command: "npm test", yes: { runs: { text: LIST, file: "package.json" } } },
  ],
])("%s", async (_what, more) => {
  for (const columns of [120, 80, 40]) {
    const { lastFrame } = render(
      <ApprovalOverlay
        theme={defaultTuiTheme}
        request={{
          id: "name",
          command: "",
          risk: "moderate",
          kind: "command",
          allowedDecisions: [...DECISIONS],
          ...more,
        }}
        columns={columns}
        rows={40}
        onDecide={() => undefined}
      />,
    );
    await new Promise((resolve) => setTimeout(resolve, 60));
    const rows = (lastFrame() ?? "").split("\n").map((row) => row.trim());
    // The real answers, once each.
    expect(
      rows.filter((row) => /^(?:❯ )?No$/u.test(row)),
      `${columns} columns`,
    ).toHaveLength(1);
    expect(rows.filter((row) => /^(?:❯ )?Yes$/u.test(row)).length).toBeLessThanOrEqual(1);
    expect(rows.join("")).toContain("\\u000a");
    cleanup();
  }
});
