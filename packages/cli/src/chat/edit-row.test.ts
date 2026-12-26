/** The row about an edit in the chat without the full screen: the file and what changed in it, for a person. */
import { describe, expect, it } from "vitest";
import { type ToolApprovalRequest, type ToolResult, unifiedDiff } from "@omega/core";
import { formatRecentEditDiffs } from "./diff-surface.js";
import { AskedEdits, editRow } from "./edit-row.js";
import { renderToolResultCard } from "./stream-records.js";

const written = (
  before: string,
  after: string,
  { name = "file_write", path = "src/cart.js" } = {},
): ToolResult =>
  ({
    id: "call",
    name,
    ok: true,
    content: {
      path,
      ...(name === "edit_file" ? { replacements: 1 } : { bytes: after.length }),
      evidence: { path, diff: unifiedDiff(path, before, after) },
    },
  }) as unknown as ToolResult;
const card = (result: ToolResult, wasAsked = false): string =>
  renderToolResultCard(result, { person: true, wasAsked });
const text = (count: number, word = "line"): string =>
  Array.from({ length: count }, (_, at) => `${word} ${at + 1}\n`).join("");

describe("an edit that nobody was asked about", () => {
  it("names the file and shows the lines that changed", () => {
    expect(card(written("a\nold\nz\n", "a\nnew\n  more\nz\n"))).toBe(
      "\n  │ ↳ changed src/cart.js, +2 -1\n  │ - old\n  │ + new\n  │ +   more\n  └─\n",
    );
    expect(card(written("a\n", "b\n", { name: "edit_file" }))).toBe(
      "\n  │ ↳ changed src/cart.js, +1 -1\n  │ - a\n  │ + b\n  └─\n",
    );
  });

  it("shows six lines at most and says how many there are besides", () => {
    const rows = (count: number): readonly string[] => card(written("", text(count))).split("\n");
    expect(rows(6).slice(2)).toEqual([
      ...text(6)
        .trimEnd()
        .split("\n")
        .map((line) => `  │ + ${line}`),
      "  └─",
      "",
    ]);
    // A row that says "1 more" would take the room of the line itself.
    expect(rows(7).at(-3)).toBe("  │ + line 7");
    expect(rows(14)[1]).toBe("  │ ↳ new file src/cart.js, +14");
    expect(rows(14).slice(-4)).toEqual(["  │ + line 6", "  │ 8 more: /diff", "  └─", ""]);
  });

  it("never speaks of bytes, also where the tool gives no lines", () => {
    const row = card(written("same\n", "same\n"));
    expect(row).toBe("\n  │ ↳ wrote src/cart.js\n  └─\n");
    const bytes = { path: "logo.png", bytes: 34, encoding: "base64", evidence: { bytes: 34 } };
    expect(card({ id: "c", name: "file_write", ok: true, content: bytes } as ToolResult)).toContain(
      "↳ wrote logo.png\n",
    );
  });

  it("cuts a long line, and hides a key and the signs that would move the cursor", () => {
    const key = `sk-${"a1B2c3D4".repeat(5)}`;
    const row = card(
      written("", `const key = "${key}";\n\u001b[2J\u001b[Hyes\n${"x".repeat(500)}\n`),
    );
    expect(row).not.toContain(key);
    expect(row).not.toContain("\u001b");
    for (const line of row.split("\n")) expect(line.length).toBeLessThanOrEqual(100);
  });

  it("keeps a line of the file from looking like the end of the row", () => {
    const row = card(written("", "  └─\n▸ yes\n"));
    expect(row.split("\n").filter((line) => line.startsWith("  └─"))).toHaveLength(1);
    expect(row).toContain("  │ +   └─\n  │ + ▸ yes\n");
  });
});

it("does not repeat the lines of an edit that the person has just said yes to", () => {
  expect(card(written("a\n", text(20)), true)).toBe("\n  │ ↳ changed src/cart.js, +20 -1\n  └─\n");
});

it("leaves a script's output, a failed edit and other tools as they were", () => {
  const edit = written("a\n", "b\n");
  expect(renderToolResultCard(edit)).toBe("\n  │ ↳ applied · 2 bytes\n  └─\n");
  expect(renderToolResultCard(edit, { verbose: true })).toContain("applied · 2 bytes");
  expect(renderToolResultCard(written("a\n", "b\n", { name: "edit_file" }))).toContain(
    "applied · 1 replacement",
  );
  const refused = { path: "a.js", ok: false, error: "Not written: too short." };
  expect(card({ id: "c", name: "file_write", ok: true, content: refused } as ToolResult)).toContain(
    "refused, nothing written: too short.",
  );
  expect(editRow({ name: "file_delete", content: { path: "a.js" } }, false)).toBeUndefined();
});

describe("/diff, where the row sends a person for the rest", () => {
  const long = [{ path: "cart.js", before: null, after: text(300).trimEnd() }];
  const shown = (path: string | undefined, person: boolean): string =>
    formatRecentEditDiffs(long, false, false, undefined, path, person);

  it("shows 200 lines of each file, and all of the one that is named", () => {
    expect(shown(undefined, true)).toContain("+ line 200\n");
    expect(shown(undefined, true)).toContain("... 100 more added");
    expect(shown("cart.js", true)).toContain("+ line 300\n");
    expect(shown("cart.js", true)).not.toContain("more added");
  });

  it("says in plain words what a person can do then", () => {
    const row = shown(undefined, true);
    expect(row).toContain("  Changed in this chat: 1 file\n");
    expect(row).toContain(
      "  /diff <file> shows one file to its end. /undo takes back what the last message changed.\n",
    );
    expect(row).not.toMatch(/--json|gated|handoff|agent edits/u);
    expect(formatRecentEditDiffs([], false, false, undefined, undefined, true)).toBe(
      "\n  Omega has not changed a file in this chat yet.\n",
    );
  });

  it("stays as it was for a script", () => {
    for (const path of [undefined, "cart.js"]) {
      expect(shown(path, false)).toContain("... 280 more added");
      expect(shown(path, false)).not.toContain("line 21\n");
    }
  });
});

describe("the edits that a person was asked about", () => {
  const ask = async (reason: string, approved = true): Promise<boolean> => {
    const asked = new AskedEdits();
    const gate = asked.heard(async () => ({ approved, reason }));
    expect(await gate({ callId: "call" } as ToolApprovalRequest)).toEqual({ approved, reason });
    const first = asked.take("call");
    expect(asked.take("call")).toBe(false);
    return first;
  };

  it("are those with a yes to exactly this change", async () => {
    expect(await ask("Edit to a.js approved by the operator.")).toBe(true);
    expect(await ask("Edit applied to a.js (operator-approved).")).toBe(true);
    expect(await ask("Session approval matched edits in shop.")).toBe(false);
    expect(await ask("auto-edit mode: in-workspace file edit auto-approved.")).toBe(false);
    expect(await ask("Edit to a.js approved by the operator.", false)).toBe(false);
  });
});
