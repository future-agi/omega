// A waiting call in words: which calls a person can read, what a change does to a file, and that nothing in it is hidden.
import { describe, expect, it } from "vitest";
import {
  changedLines,
  changeNote,
  fileChangeOf,
  pendingRequestsOf,
  valueWords,
} from "./pending-requests.js";
import { seenJson, seenParts, turnsOrder } from "./seen-text.js";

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
      { ...edit, question: undefined, answer: undefined, more: {} },
    ]);
    expect(
      pendingRequestsOf({ requests: [edit, { callId: "c2", toolName: "file_write" }] }),
    ).toBeUndefined();
    for (const other of [undefined, null, [], {}, { requests: [] }, { requests: "all" }])
      expect(pendingRequestsOf(other)).toBeUndefined();
  });

  it("keeps a question with the answers it takes, and every field it has no place for", () => {
    const schema = { type: "object", properties: { color: { enum: ["red", "blue"] } } };
    const ask = { question: "Which color?", schema };
    const [asked] = pendingRequestsOf({ requests: [{ ...call("ask_color", {}), ask }] })!;
    expect(asked).toMatchObject({ question: "Which color?", answer: schema, more: {} });
    const [odd] = pendingRequestsOf({
      requests: [
        { ...call("ask_color", {}), reason: 7, ask: { ...ask, timeout: 3 }, risk: "high" },
      ],
    })!;
    expect(odd).toMatchObject({
      question: undefined,
      answer: undefined,
      reason: undefined,
      more: { reason: 7, ask: { ...ask, timeout: 3 }, risk: "high" },
    });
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
    ).toMatch(/^Adds this text at the end of the file\./);
  });

  const edit = (oldText: string, newText: string) =>
    fileChangeOf(call("workspace_edit", { path: "a.txt", oldText, newText }))!;
  const write = (content: string, more = {}) =>
    fileChangeOf(call("file_write", { path: "a.txt", content, ...more }))!;

  it("says of every text whether it ends with a line break, and when it is empty or the same", () => {
    expect(changeNote(edit("a\n", "a"))).toContain("no line break at its end; the old one has");
    expect(changeNote(edit("a", "a\n"))).toContain("ends with a line break that the old one");
    expect(changeNote(edit("a\n", "b\n"))).toContain("Both texts end with a line break.");
    expect(changeNote(edit("a", "b"))).toContain("Neither text ends with a line break.");
    expect(changeNote(edit("a", ""))).toContain(
      "The new text is empty: the old text is taken out.",
    );
    expect(changeNote(edit("a", "a"))).toContain("The old and the new text are the same.");
    expect(changeNote(write("one\ntwo"))).toContain("The text does not end with a line break.");
    expect(changeNote(write("one\n"))).toContain("The text ends with a line break.");
    expect(changeNote(write(""))).toContain("The text is empty: the file holds nothing then.");
    expect(changeNote(write("", { mode: "append" }))).toContain("nothing is added.");
  });

  it("says where an edit works, and whose line breaks the new text gets", () => {
    expect(changeNote(edit("a", "b"))).toMatch(
      /^Works only when the old text is in the file exactly once;/,
    );
    expect(changeNote(edit("a", "b"))).not.toContain("line breaks that the file has");
    expect(changeNote(edit("a", "b\r\nc"))).toContain("gets the line breaks that the file has.");
  });

  it("holds every line of both texts, also when only the end of one differs or nothing does", () => {
    const shown = (change: ReturnType<typeof edit>) =>
      changedLines(change).lines.map(({ kind, text, open }) => `${kind}${text}${open ? "|" : ""}`);
    expect(shown(edit("delete me\n", "delete me"))).toEqual(["-delete me", "+delete me|"]);
    expect(shown(edit("a\nb", "a\nb\n"))).toEqual([" a", "-b|", "+b"]);
    expect(shown(edit("a\nb", "a\nc"))).toEqual([" a", "-b", "+c"]);
    expect(shown(edit("#!/bin/sh\nls\n", "#!/bin/sh\r\nls\n"))).toEqual([
      "-#!/bin/sh",
      "+#!/bin/sh\r",
      " ls",
    ]);
    expect(shown(edit("same\ntext", "same\ntext"))).toEqual([" same", " text"]);
    expect(shown(edit("a\uE000", "a\uE000\n"))).toEqual(["-a\uE000|", "+a\uE000"]);
    expect(shown(write("one\n\ntwo"))).toEqual(["+one", "+", "+two"]);
    expect(shown(write(""))).toEqual([]);
    for (const [before, after] of [
      ["a\nb\n", "b\na\n"],
      ["x", "x\n\n"],
      ["\n", "\n\n"],
      ["1\n2\n3", "3\n2\n1\n"],
    ] as const) {
      const { lines, added, removed } = changedLines(edit(before, after));
      const side = (kind: "+" | "-") =>
        lines.filter((line) => line.kind === " " || line.kind === kind).map((line) => line.text);
      const rows = (text: string) =>
        text.split("\n").slice(0, text.endsWith("\n") ? -1 : undefined);
      expect(side("-")).toEqual(rows(before));
      expect(side("+")).toEqual(rows(after));
      expect([added, removed]).toEqual(
        ["+", "-"].map((kind) => lines.filter((line) => line.kind === kind).length),
      );
    }
  });
});

describe("what does not show", () => {
  const read = (text: string, place: "line" | "name" = "name") =>
    seenParts(text, place)
      .map((part) => (typeof part === "string" ? part : `[${part.mark}]${part.keeps ?? ""}`))
      .join("");

  it("gets a box: controls, marks of direction, fillers and every space but the ordinary one", () => {
    expect(read("pay \u202Eevil\u202C now\u200B")).toBe("pay [U+202E]evil[U+202C] now[U+200B]");
    for (const code of [
      0x0, 0x7f, 0x85, 0xa0, 0xad, 0x34f, 0x115f, 0x17b4, 0x2003, 0x2028, 0x2065, 0x2800, 0x3000,
      0x3164, 0xe000, 0xfe0f, 0xfeff, 0xffa0, 0xe0100, 0x10ffff,
    ]) {
      const name = `[U+${code.toString(16).toUpperCase().padStart(4, "0")}]`;
      for (const place of ["line", "name"] as const)
        expect(read(`x${String.fromCodePoint(code)}y`, place)).toBe(`x${name}y`);
    }
    expect(read("x\uD800y")).toBe("x[U+D800]y");
  });

  it("leaves what a person can see", () => {
    for (const text of ["Preis: 12 €, 漢字 é", "नमस्ते", "a b c", "\\u{200b} U+200B [LF]", "🙂"]) {
      expect(read(text)).toBe(text);
      expect(read(text, "line")).toBe(text);
    }
  });

  it("shows spaces at the edge of a name and more than one in a row, and in a line the ones at its end", () => {
    expect(read(" my  file.txt ")).toBe("[␣]my[␣␣]file.txt[␣]");
    expect(read("a.txt\r")).toBe("a.txt[CR]");
    expect(read("a\tb\nc")).toBe("a[TAB]b[LF]c");
    expect(read("    if (x)  y  ", "line")).toBe("    if (x)  y[␣␣]");
    expect(read("ls  \r", "line")).toBe("ls[␣␣][CR]");
    expect(read("\tmake", "line")).toBe("[⇥]\tmake");
    expect(read(`ls${" ".repeat(500)}; more`, "line")).toBe("ls[␣×500]; more");
  });

  it("says of a name's letters what cannot be seen: an accent of its own, another alphabet", () => {
    expect(read("caf\u00e9.txt")).toBe("caf\u00e9.txt");
    expect(read("cafe\u0301.txt")).toBe("cafe\u0301[+U+0301].txt");
    expect(read("5 \u212A")).toBe("5 \u212A[U+212A]");
    // "paypal" with two Cyrillic letters, and "pay" of Cyrillic letters alone.
    expect(read("p\u0430yp\u0430l_send")).toBe("p\u0430yp\u0430l[Cyrillic \u0430]_send");
    expect(read("src/\u0440\u0430\u0443.ts")).toBe(
      "src/\u0440\u0430\u0443[Cyrillic \u0440 \u0430 \u0443].ts",
    );
    expect(read("\u03A1ay")).toBe("\u03A1ay[Greek \u03A1]");
    // Two marks at one place, and one beside what does not show.
    expect(read("\u0430e\u0301\u200B")).toBe("\u0430e\u0301[+U+0301][Cyrillic \u0430][U+200B]");
    // A name in its own alphabet is what it seems, also with a word of look-alikes, and the lines of a text stay as they are.
    for (const text of [
      "отчёт о продажах.txt",
      "docs/отчёт.md",
      "Λόγος.md",
      "नमस्ते.txt",
      "tiếng Việt",
    ])
      expect(read(text)).toBe(text);
    expect(read("cafe\u0301 p\u0430y", "line")).toBe("cafe\u0301 p\u0430y");
  });

  it("knows where letters that run from the right can turn a number around", () => {
    expect(turnsOrder("100 \u05D0\u05D1 200")).toBe(true);
    expect(turnsOrder("\u0627\u0628 \u0661\u0662")).toBe(true);
    for (const text of ["\u05D0\u05D1", "100 euro", "\u0661\u0662", "\u06F1\u06F2", ""])
      expect(turnsOrder(text)).toBe(false);
  });

  it("is a JSON escape in JSON, which stays the same value", () => {
    const value = {
      "to\u200B": ["x\ny", "z\u202Ew", "a\u00A0b", "\u{E0100}", "\\u200b", "\uD800"],
      n: [1, null, true, ""],
    };
    const text = seenJson(value);
    expect(text).toContain('"to\\u200b"');
    expect(text).toContain('"\\udb40\\udd00"');
    expect(text).toContain('"\\\\u200b"');
    expect(text).not.toMatch(/[^\n\x20-\x7e]/);
    expect(JSON.parse(text)).toEqual(value);
  });
});

it("names the kind of every value, so that a text is not taken for another one", () => {
  expect(
    ["true", true, "5", 5, "null", null, "", [], [1, 2], {}, "a\nb", "a\nb\n", "\n"].map(
      valueWords,
    ),
  ).toEqual([
    "text",
    "yes or no",
    "text",
    "number",
    "text",
    "no value",
    "empty text",
    "empty list",
    "list of 2",
    "object",
    "text of 2 lines, does not end with a line break",
    "text of 2 lines, ends with a line break",
    "text of 1 line, ends with a line break",
  ]);
});
