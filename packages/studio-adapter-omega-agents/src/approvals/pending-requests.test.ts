// A waiting call in words: which calls a person can read, what a change does to a file, and that nothing in it is hidden.
import { describe, expect, it } from "vitest";
import { changeNote, fileChangeOf, pendingRequestsOf, seenText } from "./pending-requests.js";

const call = (toolName: string, args: Record<string, unknown>) => ({
  callId: "c1",
  toolName,
  arguments: args,
  reason: "Writing changes a workspace file",
});

describe("the waiting calls of a request", () => {
  it("reads every call, or none when one has another shape", () => {
    const edit = call("workspace_edit", { path: "a.txt", oldText: "1", newText: "2" });
    expect(pendingRequestsOf({ sessionId: "s", agent: "main", requests: [edit] })).toEqual([
      { ...edit, question: undefined },
    ]);
    expect(
      pendingRequestsOf({ requests: [edit, { callId: "c2", toolName: "file_write" }] }),
    ).toBeUndefined();
    for (const other of [undefined, null, [], {}, { requests: [] }, { requests: "all" }])
      expect(pendingRequestsOf(other)).toBeUndefined();
  });

  it("reads own fields only", () => {
    expect(
      pendingRequestsOf(Object.create({ requests: [call("file_write", {})] })),
    ).toBeUndefined();
  });
});

describe("what a call does to a file", () => {
  it("tells a changed text, a whole file and an added text apart", () => {
    expect(
      fileChangeOf(call("workspace_edit", { path: "a.txt", oldText: "1", newText: "" })),
    ).toEqual({ kind: "edit", path: "a.txt", before: "1", after: "" });
    expect(fileChangeOf(call("file_write", { path: "a.txt", content: "x" }))).toEqual({
      kind: "write",
      path: "a.txt",
      content: "x",
      append: false,
    });
    expect(
      fileChangeOf(call("file_write", { path: "a.txt", content: "x", mode: "append" })),
    ).toMatchObject({ append: true });
  });

  it("leaves everything else to its arguments: another tool, a missing text, base64", () => {
    expect(fileChangeOf(call("send_mail", { path: "a.txt", content: "x" }))).toBeUndefined();
    expect(fileChangeOf(call("workspace_edit", { path: "a.txt", oldText: "1" }))).toBeUndefined();
    expect(
      fileChangeOf(call("file_write", { path: "a.png", content: "AAAA", encoding: "base64" })),
    ).toBeUndefined();
    expect(fileChangeOf(call("file_write", { content: "x" }))).toBeUndefined();
  });

  it("says that a write replaces a file that is there, with or without overwrite", () => {
    const words = /replaces all of it\. The request does not hold the old text\./;
    expect(changeNote(fileChangeOf(call("file_write", { path: "a.txt", content: "x" }))!)).toMatch(
      words,
    );
    expect(
      changeNote(
        fileChangeOf(call("file_write", { path: "a.txt", content: "x", overwrite: true }))!,
      ),
    ).toMatch(words);
    expect(
      changeNote(
        fileChangeOf(call("file_write", { path: "a.txt", content: "x", mode: "append" }))!,
      ),
    ).toBe("Adds this text at the end of the file.");
  });

  it("names a line break at the end, which the lines do not show", () => {
    const edit = (oldText: string, newText: string) =>
      changeNote(fileChangeOf(call("workspace_edit", { path: "a.txt", oldText, newText }))!);
    expect(edit("a\n", "a")).toContain("no line break at its end");
    expect(edit("a", "a\n")).toContain("ends with a line break");
    expect(edit("a\n", "b\n")).toBeUndefined();
  });
});

it("writes out what is not seen, and leaves text, tabs and a line's own ending", () => {
  expect(seenText("pay \u202Eevil\u202C now\u200B")).toBe(
    "pay \\u{202e}evil\\u{202c} now\\u{200b}",
  );
  expect(seenText("a\rb\u0000\u2028")).toBe("a\\u{d}b\\u{0}\\u{2028}");
  expect(seenText("\tPreis: 12 €, 漢字 é\r")).toBe("\tPreis: 12 €, 漢字 é");
});
