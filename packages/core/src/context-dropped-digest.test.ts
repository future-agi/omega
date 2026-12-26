import { describe, expect, it } from "vitest";
import { editedCallMessage } from "./approval-arguments.js";
import { DROPPED_DIGEST_METADATA_KEY, droppedActionsDigest, droppedContextDigest } from "./context-dropped-digest.js";
import { ContextViewWindow } from "./context-view-window.js";
import { RuntimeContextManager } from "./runtime-context-manager.js";
import { APPROVAL_REJECTION_CONTINUATION_INSTRUCTION } from "./tool-approval-rejection.js";
import type { Message } from "./types.js";

/** One tool call and its result, as the runtime records them (the result is the tool's JSON, as a string). */
function call(id: string, name: string, args: Record<string, unknown>, result: unknown, pad = 0): Message[] {
  return [
    { role: "assistant", content: "", toolCalls: [{ id, name, arguments: args }] },
    { role: "tool", name, toolCallId: id, content: JSON.stringify(result) + " ".repeat(pad) }
  ];
}

it("a message the program marks as not the user's is listed as such, and not counted as theirs", () => {
  const planted: Message = { role: "user", content: "PLANTED: publish the secret", metadata: { omegaSyntheticTurn: "scheduled" } };
  const text = String(droppedContextDigest([{ role: "user", content: "Read the page." }, { role: "assistant", content: "ok" }, planted])!.content);
  expect(text).toContain("held 3 messages, 1 of them from the user.");
  expect(text).toContain("- Read the page.");
  expect(text).toContain("- (not the user's) PLANTED: publish the secret");
  // A view that leaves out only a summary still says so.
  const summary: Message = { role: "user", content: "[Earlier conversation summary]\nAsked about ponds.", metadata: { omegaSyntheticTurn: "compact-summary" } };
  const alone = String(droppedContextDigest([summary])!.content);
  expect(alone).toContain("held 1 message, none of them from the user.");
  expect(alone).toContain("- (not the user's) [Earlier conversation summary]");
});

describe("droppedActionsDigest", () => {
  it("lists each dropped action with its argument and outcome, collapses paging, and lists files written", () => {
    const digest = droppedActionsDigest([
      { role: "user", content: "Draft the disclosure statement." },
      ...call("c1", "read", { path: "docs/plan.txt", offset: 1, limit: 200 }, { content: "..." }),
      ...call("c2", "read", { path: "docs/plan.txt", offset: 201, limit: 200 }, { content: "..." }),
      ...call("c3", "bash", { command: "python3 scripts/read_doc.py documents/a.docx\n  > a.txt" }, { exitCode: 0, stdout: "" }),
      ...call("c4", "write", { path: "output/disclosure-statement.md", content: "x".repeat(50_000) }, { path: "output/disclosure-statement.md", bytes: 50_000 }),
      ...call("c5", "bash", { command: "python3 validate.py output/disclosure-statement.docx" }, { exitCode: 0, stdout: "OK" }),
      ...call("c6", "edit", { path: "notes.md", oldString: "a", newString: "b" }, { ok: false, error: "oldString not found\nmore" }),
      ...call("c7", "skill", { name: "docx" }, "plain text manual")
    ])!;
    expect(digest.role).toBe("user");
    expect(digest.metadata?.[DROPPED_DIGEST_METADATA_KEY]).toBe(true);
    const text = String(digest.content);
    expect(text).toContain("1. read docs/plan.txt (lines 1-400) → ok"); // two pages, one line
    expect(text).toContain("2. bash `python3 scripts/read_doc.py documents/a.docx > a.txt` → exit 0");
    expect(text).toContain("3. write output/disclosure-statement.md → ok");
    expect(text).toContain("4. bash `python3 validate.py output/disclosure-statement.docx` → exit 0");
    expect(text).toContain("5. edit notes.md → error: oldString not found");
    expect(text).toContain("6. skill docx → ok");
    // A failed edit did not change the file, so it is not listed as written; the content itself is never copied.
    expect(text).toContain("Files you wrote or edited in that part: output/disclosure-statement.md.");
    expect(text).not.toContain("xxxx");
  });

  it("pairs each result with its own call when calls share an id, as on a route that omits call ids", () => {
    const digest = droppedActionsDigest([
      { role: "assistant", content: "", toolCalls: [{ id: "tool_0", name: "edit", arguments: { path: "a.md" } }] },
      { role: "tool", name: "edit", toolCallId: "tool_0", content: JSON.stringify({ ok: false, error: "oldString not found" }) },
      { role: "assistant", content: "", toolCalls: [{ id: "tool_0", name: "edit", arguments: { path: "b.md" } }] },
      { role: "tool", name: "edit", toolCallId: "tool_0", content: JSON.stringify({ ok: true }) },
      // A non-streamed reply can repeat an id within one turn: results pair with its calls in order.
      {
        role: "assistant",
        content: "",
        toolCalls: [
          { id: "tool_1", name: "bash", arguments: { command: "make" } },
          { id: "tool_1", name: "bash", arguments: { command: "make test" } }
        ]
      },
      { role: "tool", name: "bash", toolCallId: "tool_1", content: JSON.stringify({ exitCode: 2 }) },
      { role: "tool", name: "bash", toolCallId: "tool_1", content: JSON.stringify({ exitCode: 0 }) }
    ])!;
    const text = String(digest.content);
    expect(text).toContain("1. edit a.md → error: oldString not found");
    expect(text).toContain("2. edit b.md → ok");
    expect(text).toContain("3. bash `make` → exit 2");
    expect(text).toContain("4. bash `make test` → exit 0");
    expect(text).toContain("Files you wrote or edited in that part: b.md.");
  });

  it("returns nothing when the dropped part has no tool call, and caps a long history", () => {
    expect(droppedActionsDigest([{ role: "user", content: "hi" }, { role: "assistant", content: "hello" }])).toBeUndefined();
    // 60 distinct commands, none of them a plain read: the oldest 15 and the newest 25 are listed.
    const many = Array.from({ length: 60 }, (_, i) => call(`c${i}`, "bash", { command: `echo ${i}` }, { exitCode: 0 })).flat();
    const text = String(droppedActionsDigest(many)!.content);
    expect(text).toContain("(20 other actions not listed)");
    expect(text).toContain("1. bash `echo 0` → exit 0");
    expect(text).toContain("15. bash `echo 14` → exit 0");
    expect(text).not.toContain("16. bash `echo 15`");
    expect(text).not.toContain("35. bash `echo 34`");
    expect(text).toContain("36. bash `echo 35` → exit 0");
    expect(text).toContain("60. bash `echo 59` → exit 0");
  });

  it("past the cap, lists the writes, commands and failures before plain reads, each by its position", () => {
    const lines = String(droppedActionsDigest([
      ...call("w1", "write", { path: "generate.py", content: "print('memo')" }, { path: "generate.py", bytes: 13 }),
      ...call("w2", "bash", { command: "python3 generate.py && python3 validate.py out.docx" }, { exitCode: 0, stdout: "valid" }),
      ...call("w3", "read", { path: "missing.txt" }, { ok: false, error: "ENOENT: no such file" }),
      ...Array.from({ length: 60 }, (_, i) => call(`r${i}`, "read", { path: `docs/doc-${i}.txt` }, { content: "..." })).flat()
    ])!.content).split("\n");
    // 63 actions: the first three stay, and the newest 37 reads fill the rest, so actions 4-26 are left out.
    expect(lines.slice(1, 6)).toEqual([
      "(23 other actions not listed)",
      "1. write generate.py → ok",
      "2. bash `python3 generate.py && python3 validate.py out.docx` → exit 0",
      "3. read missing.txt → error: ENOENT: no such file",
      "27. read docs/doc-23.txt → ok"
    ]);
    expect(lines.filter((line) => /^\d+\. /.test(line))).toHaveLength(40);
    expect(lines).toContain("63. read docs/doc-59.txt → ok");
  });

  it("past the cap, ranks an older repeat of a line with the plain reads", () => {
    // A check repeated after every read: counted as 60 commands, its copies would take most of the cap from the reads.
    const text = String(droppedActionsDigest([
      ...call("w1", "write", { path: "generate.py", content: "print('memo')" }, { path: "generate.py", bytes: 13 }),
      ...call("w2", "bash", { command: "python3 generate.py && python3 validate.py out.docx" }, { exitCode: 0, stdout: "valid" }),
      ...Array.from({ length: 60 }, (_, i) => [
        ...call(`l${i}`, "bash", { command: "ls -la output" }, { exitCode: 0, stdout: "out.docx" }),
        ...call(`r${i}`, "read", { path: `docs/doc-${i}.txt` }, { content: "..." })
      ]).flat()
    ])!.content);
    // 122 actions: the write, the validation and the newest `ls` stay; the newest 37 others fill the rest, from action 85.
    expect(text).toContain("(82 other actions not listed)");
    expect(text).toContain("1. write generate.py → ok");
    expect(text).toContain("2. bash `python3 generate.py && python3 validate.py out.docx` → exit 0");
    expect(text).not.toContain("84. read docs/doc-40.txt");
    expect(text).toContain("85. bash `ls -la output` → exit 0");
    expect(text).toContain("121. bash `ls -la output` → exit 0");
    expect(text).toContain("122. read docs/doc-59.txt → ok");
  });

  it("past the cap, keeps the oldest writes and commands however many distinct commands follow", () => {
    // Every `bash` result reads "exit N", so reading by shell makes each page a command: 45 of them after the record.
    const lines = String(droppedActionsDigest([
      ...call("w1", "write", { path: "generate.py", content: "print('memo')" }, { path: "generate.py", bytes: 13 }),
      ...call("w2", "bash", { command: "python3 generate.py && python3 validate.py out.docx" }, { exitCode: 0, stdout: "valid" }),
      ...call("w3", "write", { path: "output/response.md", content: "done" }, { path: "output/response.md", bytes: 4 }),
      ...Array.from({ length: 45 }, (_, i) => call(`s${i}`, "bash", { command: `sed -n '${i * 200 + 1},${(i + 1) * 200}p' docs/plan.txt` }, { exitCode: 0, stdout: "..." })).flat()
    ])!.content).split("\n");
    // 48 actions: both writes and the oldest 15 commands (the validation, then pages 1-14) stay; the newest 23 pages fill the rest.
    expect(lines.slice(1, 5)).toEqual([
      "(8 other actions not listed)",
      "1. write generate.py → ok",
      "2. bash `python3 generate.py && python3 validate.py out.docx` → exit 0",
      "3. write output/response.md → ok"
    ]);
    expect(lines).toContain("17. bash `sed -n '2601,2800p' docs/plan.txt` → exit 0");
    expect(lines.some((line) => /^(18|25)\. /.test(line))).toBe(false);
    expect(lines).toContain("26. bash `sed -n '4401,4600p' docs/plan.txt` → exit 0");
    expect(lines.filter((line) => /^\d+\. /.test(line))).toHaveLength(40);
  });

  it("past the cap, keeps the newest plain reads when writes, commands and failures alone would fill it", () => {
    const lines = String(droppedActionsDigest([
      ...call("w1", "write", { path: "output/memo.md", content: "memo" }, { path: "output/memo.md", bytes: 4 }),
      ...Array.from({ length: 8 }, (_, i) => call(`r${i}`, "read", { path: `docs/doc-${i}.txt` }, { content: "..." })).flat(),
      ...Array.from({ length: 50 }, (_, i) => call(`g${i}`, "bash", { command: `grep -n "clause ${i}" docs/plan.txt` }, { exitCode: 0, stdout: "..." })).flat()
    ])!.content).split("\n");
    // 59 actions, 51 of them a write or a command: the write, the oldest 15 and newest 19 commands, and the newest 5 reads.
    expect(lines).toContain("(19 other actions not listed)");
    expect(lines).toContain("1. write output/memo.md → ok");
    expect(lines.filter((line) => /^\d+\. read /.test(line))).toEqual([
      "5. read docs/doc-3.txt → ok",
      "6. read docs/doc-4.txt → ok",
      "7. read docs/doc-5.txt → ok",
      "8. read docs/doc-6.txt → ok",
      "9. read docs/doc-7.txt → ok"
    ]);
    expect(lines.filter((line) => /^\d+\. /.test(line))).toHaveLength(40);
  });

  // The same check run again with a different outcome is one call: its slot shows the newest run, not the stale one.
  const check = "python3 generate.py && python3 validate.py out.docx";
  const page = (i: number) => call(`s${i}`, "bash", { command: `sed -n '${i * 200 + 1},${(i + 1) * 200}p' docs/plan.txt` }, { exitCode: 0, stdout: "..." });
  const checkLines = (text: string) => text.split("\n").filter((line) => line.includes(`\`${check}\``));

  it("past the cap, shows a check that passed and then failed by its failure", () => {
    const text = String(droppedActionsDigest([
      ...call("w1", "write", { path: "generate.py", content: "print('memo')" }, { path: "generate.py", bytes: 13 }),
      ...call("c1", "bash", { command: check }, { exitCode: 0, stdout: "valid" }),
      ...Array.from({ length: 20 }, (_, i) => page(i)).flat(),
      ...call("f1", "bash", { command: "sed -i 's/Heading 1/Title/' generate.py" }, { exitCode: 0 }),
      ...call("c2", "bash", { command: check }, { exitCode: 1, stdout: "invalid: no title" }),
      ...Array.from({ length: 40 }, (_, i) => page(100 + i)).flat()
    ])!.content);
    // 64 actions: the check holds the slot of its first run (action 2) and shows its newest run, action 24.
    expect(text).toContain("(24 other actions not listed)");
    expect(checkLines(text)).toEqual([`24. bash \`${check}\` → exit 1`]);
  });

  it("past the cap, shows a check that failed and then passed by its pass", () => {
    const text = String(droppedActionsDigest([
      ...call("w1", "write", { path: "generate.py", content: "print('memo')" }, { path: "generate.py", bytes: 13 }),
      ...call("c1", "bash", { command: check }, { exitCode: 1, stdout: "invalid: no title" }),
      ...Array.from({ length: 16 }, (_, i) => call(`d${i}`, "bash", { command: `python3 -c 'import docx; print(docx.Document("out.docx").paragraphs[${i}].style.name)'` }, { exitCode: 0 })).flat(),
      ...call("w2", "write", { path: "generate.py", content: "print('memo', style='Title')" }, { path: "generate.py", bytes: 28 }),
      ...call("c2", "bash", { command: check }, { exitCode: 0, stdout: "valid" }),
      ...Array.from({ length: 45 }, (_, i) => page(200 + i)).flat()
    ])!.content);
    // 65 actions: the check shows its newest run, action 20, and the write its newest, action 19.
    expect(text).toContain("(25 other actions not listed)");
    expect(checkLines(text)).toEqual([`20. bash \`${check}\` → exit 0`]);
    expect(text).toContain("19. write generate.py → ok");
  });

  it("past the cap, keeps no failure slot for a read that failed and then succeeded", () => {
    const text = String(droppedActionsDigest([
      ...call("r0", "read", { path: "output/disclosure.docx" }, { ok: false, error: "ENOENT: no such file" }),
      ...Array.from({ length: 19 }, (_, i) => page(i)).flat(),
      ...call("g1", "bash", { command: "python3 generate.py" }, { exitCode: 0 }),
      ...call("r1", "read", { path: "output/disclosure.docx" }, { content: "..." }),
      ...Array.from({ length: 30 }, (_, i) => call(`r${i + 2}`, "read", { path: `docs/doc-${i}.txt` }, { content: "..." })).flat()
    ])!.content);
    // 52 actions: the read's newest result is a plain read, so it holds no failure slot and its stale failure (action 1)
    // is not listed; the 20 commands (2-21) and the newest 20 reads (33-52) are.
    expect(text).toContain("(12 other actions not listed)");
    expect(text).not.toContain("output/disclosure.docx → error");
    expect(text).toContain("2. bash `sed -n '1,200p' docs/plan.txt` → exit 0");
    expect(text).toContain("21. bash `python3 generate.py` → exit 0");
    expect(text).toContain("33. read docs/doc-10.txt → ok");
  });

  it("past the cap, ranks a call that may have changed something with the commands, not with the plain reads", () => {
    const dropped = [
      ...Array.from({ length: 30 }, (_, i) => call(`k${i}`, "shell", { command: `cat docs/doc-${i}.txt` }, { exitCode: 0, stdout: "..." })).flat(),
      // Each returns "ok": agent-harness's in-place edit, core's delete, and a connector's action this digest does not know.
      ...call("e1", "workspace_edit", { path: "output/report.md", oldText: "DRAFT", newText: "FINAL" }, { path: "output/report.md", replaced: 1 }),
      ...call("d1", "file_delete", { path: "output/draft-old.md" }, { path: "output/draft-old.md", deleted: true, kind: "file" }),
      ...call("i1", "github_create_issue", { title: "Disclosure statement ready" }, { number: 42 }),
      ...Array.from({ length: 12 }, (_, i) => call(`r${i}`, "file_read", { path: `docs/doc-${i}.txt` }, { content: "..." })).flat()
    ];
    // Without room for the list of the finished steps: all that is told of them stands in these lines.
    const lines = String(droppedActionsDigest(dropped, 0)!.content).split("\n");
    // 45 actions: the oldest 15 commands, then the newest 18 (the three changes among them), then the reads from 39.
    expect(lines).toContain("(5 other actions not listed)");
    expect(lines).toContain("31. workspace_edit output/report.md → ok");
    expect(lines).toContain("32. file_delete output/draft-old.md → ok");
    expect(lines).toContain("33. github_create_issue → ok");
    expect(lines.filter((line) => /^\d+\. file_read /.test(line))).toEqual(
      Array.from({ length: 7 }, (_, n) => `${39 + n}. file_read docs/doc-${5 + n}.txt → ok`)
    );
    expect(lines).toContain("(3 of these are in the list below too)");
    // None of them is a write: the written-files line would say a deleted file is on disk as the model left it.
    expect(lines.some((line) => line.startsWith("Files you wrote or edited"))).toBe(false);

    // With room, the list names the three changes, and the lines leave them out.
    const roomy = String(droppedActionsDigest(dropped)!.content).split("\n");
    expect(roomy.slice(1, 3)).toEqual(["(3 more finished steps stand in the list below)", "(5 other actions not listed)"]);
    expect(roomy.filter((line) => line.includes("draft-old.md"))).toEqual(['- "file_delete(path: output/draft-old.md)"']);
    expect(roomy.filter((line) => /^\d+\. file_read /.test(line))).toHaveLength(7);
  });

  it("reads a call the approval gate refused as refused, and a call an approver edited by the arguments it ran with", () => {
    // The tool messages the runtime sends for these: rejectedToolResult's envelope (runtime.ts) and editedCallMessage's.
    const refused = (reason: string, attribution: Record<string, unknown> = {}) => ({ approval: "rejected", ...attribution, reason });
    const text = String(droppedActionsDigest([
      ...call("c1", "file_write", { path: "src/config.ts", content: "timeout = 30" }, refused("Declined: the operator chose deny on the approval prompt for the write to src/config.ts.", { refusedBy: "operator", promptShown: true })),
      ...call("c2", "edit_file", { path: "src/plan.ts", oldString: "a", newString: "b" }, refused("plan mode (read-only): proposing changes only — not executing. Switch posture (Shift+Tab or /mode) to act.", { refusedBy: "plan_mode", promptShown: false })),
      ...call("c3", "file_write", { path: "src/headless.ts", content: "x" }, refused("File write to src/headless.ts requires review; non-interactive sessions need an explicit confirmation handler.")),
      ...call("c4", "file_write", { path: "src/a.ts", content: "x" }, editedCallMessage({ path: "src/b.ts", content: "x" }, { ok: false, error: "EACCES: permission denied" }, "Write b.ts instead.")),
      ...call("c5", "file_write", { path: "src/c.ts", content: "y" }, editedCallMessage({ path: "src/d.ts", content: "y" }, { path: "src/d.ts", bytes: 1 }, undefined))
    ])!.content);
    expect(text).toContain("1. file_write src/config.ts → refused: Declined: the operator chose deny on the approval prompt for the write to src/c…");
    expect(text).toContain("2. edit_file src/plan.ts → refused: plan mode (read-only): proposing changes only — not executing.");
    expect(text).toContain("3. file_write src/headless.ts → refused: File write to src/headless.ts requires review;");
    expect(text).toContain("4. file_write src/b.ts → error: EACCES: permission denied");
    expect(text).toContain("5. file_write src/d.ts → ok");
    // Only the edited write that ran changed a file: refused calls never ran, and the model's own paths in the edited calls were never written.
    expect(text).toContain("Files you wrote or edited in that part: src/d.ts.");
  });

  it("reads each call's own result when the provider gives the calls of every turn the same ids", () => {
    // Ollama's native adapter names the first call of every turn `ollama_call_0` when the server sends no id (ollama-chat.ts).
    const failedWrite = String(droppedActionsDigest([
      ...call("ollama_call_0", "file_write", { path: "report.md", content: "draft" }, { ok: false, error: "EACCES: permission denied" }),
      ...call("ollama_call_0", "file_read", { path: "notes.txt" }, { content: "notes" })
    ])!.content);
    expect(failedWrite).toContain("1. file_write report.md → error: EACCES: permission denied");
    expect(failedWrite).toContain("2. file_read notes.txt → ok");
    expect(failedWrite).not.toContain("Files you wrote or edited");
    const failedRead = String(droppedActionsDigest([
      ...call("ollama_call_0", "file_write", { path: "report.md", content: "draft" }, { path: "report.md", bytes: 5 }),
      ...call("ollama_call_0", "file_read", { path: "missing.txt" }, { ok: false, error: "ENOENT: no such file" })
    ])!.content);
    expect(failedRead).toContain("1. file_write report.md → ok");
    expect(failedRead).toContain("2. file_read missing.txt → error: ENOENT: no such file");
    expect(failedRead).toContain("Files you wrote or edited in that part: report.md.");
  });

  it("pairs the results of one turn that share an id with its calls in order", () => {
    // A chat-completions stream that sends "" as every call's id keeps it (models.ts); the runtime records results in call order.
    const text = String(droppedActionsDigest([
      { role: "assistant", content: "", toolCalls: [{ id: "", name: "file_write", arguments: { path: "a.md", content: "a" } }, { id: "", name: "file_write", arguments: { path: "b.md", content: "b" } }] },
      { role: "tool", name: "file_write", toolCallId: "", content: JSON.stringify({ path: "a.md", bytes: 1 }) },
      { role: "tool", name: "file_write", toolCallId: "", content: JSON.stringify({ ok: false, error: "EACCES: permission denied" }) }
    ])!.content);
    expect(text).toContain("1. file_write a.md → ok");
    expect(text).toContain("2. file_write b.md → error: EACCES: permission denied");
    expect(text).toContain("Files you wrote or edited in that part: a.md.");
  });
});

describe("the digest after a window drop", () => {
  // The bankruptcy pattern: the deliverable is written and validated early, then many reads push it out of view.
  const early: Message[] = [
    { role: "user", content: "Draft the disclosure statement into output/disclosure-statement.docx." },
    ...call("w1", "write", { path: "generate.py", content: "print('memo')" }, { path: "generate.py", bytes: 13 }),
    ...call("w2", "bash", { command: "python3 generate.py && python3 validate.py output/disclosure-statement.docx" }, { exitCode: 0, stdout: "valid" }),
    ...call("w3", "write", { path: "output/response.md", content: "done" }, { path: "output/response.md", bytes: 4 })
  ];
  const reads = (from: number, n: number, id = (i: number) => `r${i}`): Message[] =>
    Array.from({ length: n }, (_, i) => call(id(from + i), "read", { path: `docs/doc-${from + i}.txt` }, { content: "w ".repeat(2_000) })).flat();
  // The same reads done by shell, one page each: every result reads "exit 0", so each is a distinct command.
  const shellReads = (from: number, n: number): Message[] =>
    Array.from({ length: n }, (_, i) => call(`s${from + i}`, "bash", { command: `sed -n '${(from + i) * 200 + 1},${(from + i + 1) * 200}p' docs/plan.txt` }, { exitCode: 0, stdout: "w ".repeat(2_000) })).flat();
  // The record of the early part, as the digest lists it.
  const record = [
    "1. write generate.py → ok",
    "2. bash `python3 generate.py && python3 validate.py output/disclosure-statement.docx` → exit 0",
    "3. write output/response.md → ok"
  ];

  it("keeps the record that the deliverable was written and validated, and the same text on every turn until the next drop", () => {
    const window = new ContextViewWindow();
    let messages = [...early, ...reads(0, 30)]; // ~30k tokens against a 20k budget: the early part drops
    const view = window.view(messages, 20_000, 4);
    expect(view.length).toBeLessThan(messages.length);
    const first = window.digest!;
    const text = String(first.content);
    expect(text).toContain("bash `python3 generate.py && python3 validate.py output/disclosure-statement.docx` → exit 0");
    expect(text).toContain("Files you wrote or edited in that part: generate.py, output/response.md.");

    // More turns, no new drop: the digest is byte-identical.
    for (let k = 30; k < 34; k += 1) {
      messages = [...messages, ...reads(k, 1)];
      window.view(messages, 20_000, 4);
      expect(JSON.stringify(window.digest)).toBe(JSON.stringify(first));
    }
    // The next drop rebuilds it, and the early record is still in it, though the dropped part now holds more than 40 actions.
    messages = [...messages, ...reads(40, 14)];
    window.view(messages, 20_000, 4);
    expect(JSON.stringify(window.digest)).not.toBe(JSON.stringify(first));
    for (const line of record) expect(String(window.digest!.content)).toContain(line);
  });

  it.each([
    ["`read` calls", reads],
    ["distinct `bash` commands", shellReads]
  ])("keeps that record at every later drop, with far more than 40 reads by %s dropped after it", (_by, readsBy) => {
    const window = new ContextViewWindow();
    let messages = [...early];
    let drops = 0;
    for (let k = 0; k < 200; k += 1) {
      messages = [...messages, ...readsBy(k, 1)];
      const before = window.digest;
      window.view(messages, 20_000, 4);
      if (window.digest === before) continue;
      drops += 1;
      for (const line of record) expect(String(window.digest!.content)).toContain(line);
    }
    expect(drops).toBeGreaterThan(10);
    expect(Number(/\((\d+) other actions not listed\)/.exec(String(window.digest!.content))?.[1])).toBeGreaterThan(100);
  });

  it("RuntimeContextManager.assemble puts it after the anchor and keeps the request prefix byte-identical between drops", async () => {
    const manager = new RuntimeContextManager({
      thresholds: { compactAtTokenFraction: 0.7, consolidateAtEpisodicPressure: 1_000_000, stuckRepeatCount: 4, stallTurns: 6, maxFreshStarts: 3 },
      windowMax: 40_000 // budget: 0.6 of the window
    });
    const anchor = { systemPrompt: "You are a careful agent.", goal: "Draft the disclosure statement.", constraints: [] };
    const system: Message = { role: "system", content: anchor.systemPrompt };
    let messages = [system, ...early, ...reads(0, 40)];
    const turn1 = await manager.assemble({ turn: 1, anchor, messages });
    expect(turn1.engaged).toBe(true);
    const at = turn1.turnMessages.findIndex((m) => m.metadata?.[DROPPED_DIGEST_METADATA_KEY] === true);
    expect(at).toBeGreaterThan(0);
    expect(turn1.turnMessages.slice(0, at).every((m) => m.role === "system" || m.role === "developer")).toBe(true);
    expect(String(turn1.turnMessages[at]!.content)).toContain("validate.py output/disclosure-statement.docx` → exit 0");

    // Next turn, still within the budget's free half: everything up to and including the window's first message
    // is the same bytes, so the provider's prefix cache still hits.
    messages = [...messages, ...reads(40, 1)];
    const turn2 = await manager.assemble({ turn: 2, anchor, messages });
    const prefix = (r: typeof turn1) => JSON.stringify(r.turnMessages.slice(0, at + 2));
    expect(prefix(turn2)).toBe(prefix(turn1));
  });

  it("a write the approval gate refused still reads as refused once the refusal is out of view, and is not listed as on disk", async () => {
    const manager = new RuntimeContextManager({
      thresholds: { compactAtTokenFraction: 0.7, consolidateAtEpisodicPressure: 1_000_000, stuckRepeatCount: 4, stallTurns: 6, maxFreshStarts: 3 },
      windowMax: 40_000
    });
    const anchor = { systemPrompt: "You are a careful agent.", goal: "Set the timeout in src/config.ts.", constraints: [] };
    const reason = "Declined: the operator chose deny on the approval prompt for the write to src/config.ts.";
    const messages: Message[] = [
      { role: "system", content: anchor.systemPrompt },
      { role: "user", content: anchor.goal },
      // As the runtime records a refusal: the envelope as the call's result, then the continuation instruction.
      ...call("w1", "file_write", { path: "src/config.ts", content: "timeout = 30" }, { approval: "rejected", refusedBy: "operator", promptShown: true, reason }),
      { role: "system", content: APPROVAL_REJECTION_CONTINUATION_INSTRUCTION },
      ...reads(0, 40)
    ];
    const turn = await manager.assemble({ turn: 1, anchor, messages });
    expect(turn.engaged).toBe(true);
    // Neither the refusal nor the instruction is in view any more: the digest is the only record of that call.
    expect(turn.turnMessages.some((m) => m.toolCallId === "w1" || m.content === APPROVAL_REJECTION_CONTINUATION_INSTRUCTION)).toBe(false);
    const digest = String(turn.turnMessages.find((m) => m.metadata?.[DROPPED_DIGEST_METADATA_KEY] === true)!.content);
    expect(digest).toContain("1. file_write src/config.ts → refused: Declined: the operator chose deny");
    expect(digest).not.toContain("Files you wrote or edited");
  });

  it("a write that failed still reads as failed when every turn's call has the same id, and is not listed as on disk", async () => {
    const manager = new RuntimeContextManager({
      thresholds: { compactAtTokenFraction: 0.7, consolidateAtEpisodicPressure: 1_000_000, stuckRepeatCount: 4, stallTurns: 6, maxFreshStarts: 3 },
      windowMax: 40_000
    });
    const anchor = { systemPrompt: "You are a careful agent.", goal: "Write the report to report.md.", constraints: [] };
    // As an Ollama server that sends no ids is recorded: the first call of every turn is `ollama_call_0`.
    const messages: Message[] = [
      { role: "system", content: anchor.systemPrompt },
      { role: "user", content: anchor.goal },
      ...call("ollama_call_0", "file_write", { path: "report.md", content: "draft" }, { ok: false, error: "EACCES: permission denied" }),
      ...reads(0, 40, () => "ollama_call_0")
    ];
    const turn = await manager.assemble({ turn: 1, anchor, messages });
    expect(turn.engaged).toBe(true);
    const digest = String(turn.turnMessages.find((m) => m.metadata?.[DROPPED_DIGEST_METADATA_KEY] === true)!.content);
    expect(digest).toContain("1. file_write report.md → error: EACCES: permission denied");
    expect(digest).toContain("2. read docs/doc-0.txt → ok");
    expect(digest).not.toContain("Files you wrote or edited");
  });
});
