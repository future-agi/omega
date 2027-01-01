/** What the receipt of a `/merge-task` says of the edits of its turn, and when the checkout of the task goes. Real git, real files. */
import { existsSync, readFileSync, rmSync, utimesSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryDurableRunStore, InMemoryMemoryStore, type ToolCall } from "@omega/core";
import { chatCommand } from "../chat-command.js";
import { gitWorkspace, LaneMergeProvider, writeFiles } from "./background-merge.test-helper.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

type Call = Omit<ToolCall, "id">;
const add = (value: string): string => `export const add = ${value};\n`;
const editTo = (from: string, to: string): Call => ({
  name: "edit_file",
  arguments: { path: "math.js", oldString: add(from), newString: add(to) },
});
const writeOf = (to: string): Call => ({
  name: "file_write",
  arguments: { path: "math.js", content: add(to) },
});
const NOT_MERGED = "Not complete: 1 file of bg-1 is not in your project as the task left it.";

/** The lane turns `add` into 2; the workspace has 3 by the time of the merge, unless `own` says otherwise. */
function laneStory(merge: () => readonly Call[], own = "3") {
  const workspace = gitWorkspace({ "math.js": add("1") });
  roots.push(workspace);
  const provider = new LaneMergeProvider({
    lane: (checkout) => {
      writeFiles(checkout, { "math.js": add("2") });
      writeFiles(workspace, { "math.js": add(own) });
      // Long before the merge is asked for: a conflict in a file written since then counts as settled.
      utimesSync(path.join(workspace, "math.js"), 1_700_000_000, 1_700_000_000);
    },
    merge,
  });
  return { workspace, provider, math: () => readFileSync(path.join(workspace, "math.js"), "utf8") };
}

/** Line chat; a step that is a function runs between two lines. */
async function lineChat(
  { workspace, provider }: Pick<ReturnType<typeof laneStory>, "workspace" | "provider">,
  steps: readonly (string | (() => void))[],
  options: { readonly args?: readonly string[]; readonly approve?: boolean } = {},
): Promise<{ readonly receipts: readonly string[]; readonly output: string }> {
  let output = "";
  await chatCommand(["--model", "fixture", "--session", "merge-edits", ...(options.args ?? [])], {
    stdout: {
      write: (text) => {
        output += text;
        return true;
      },
    },
    isTty: false,
    provider,
    workspace,
    memory: new InMemoryMemoryStore(),
    sessionStore: new InMemoryDurableRunStore(),
    stdin: (async function* () {
      for (const step of steps) {
        if (typeof step === "string") yield step;
        else step();
      }
      yield "/exit";
    })(),
    confirm: async (request) => options.approve !== false || !/math\.js/u.test(request.command),
  });
  return {
    receipts: output.split("\n").filter((line) => line.includes("merge receipt: ")),
    output,
  };
}

const MERGE = ["/background coder change the sum", "/tasks", "/merge-task bg-1"];

describe("the edits of a merge turn", () => {
  it.each([
    ["with approvals", []],
    ["with full access", ["--yolo"]],
  ] as const)(
    "%s: a file_write settles a file whose changes conflict, and the checkout goes",
    async (_name, args) => {
      const story = laneStory(() => [writeOf("23")]);
      const { receipts, output } = await lineChat(story, MERGE, { args });
      expect(story.math()).toBe(add("23"));
      expect(receipts).toEqual([expect.stringMatching(/ · applied · 1 file edit$/)]);
      expect(output).not.toContain("Not complete");
      expect(existsSync(story.provider.checkout)).toBe(false);
    },
    60_000,
  );

  it.each([
    ["was declined", [editTo("3", "23")], false],
    ["failed", [editTo("no such line", "23")], true],
    ["was taken back", [editTo("3", "9"), editTo("9", "3")], true],
    ["wrote the text that the file holds", [writeOf("3")], true],
  ] as const)(
    "an edit that %s leaves the file unmerged, and the checkout stays",
    async (_name, calls, approve) => {
      const story = laneStory(() => calls);
      let kept = false;
      const { receipts, output } = await lineChat(
        story,
        [
          ...MERGE,
          () => {
            kept = existsSync(story.provider.checkout);
          },
        ],
        { approve },
      );
      expect(story.math()).toBe(add("3"));
      expect(receipts).toEqual([expect.stringMatching(/ · no_changes · 0 file edits$/)]);
      // A file that the turn wrote itself says so by its time, whatever the turn left in it.
      if (!calls.some((call) => call.name === "file_write" || calls.length > 1)) {
        expect(output).toContain(NOT_MERGED);
        expect(output).toContain("different: math.js");
      }
      expect(kept).toBe(true);
    },
    60_000,
  );
});
