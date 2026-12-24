import { describe, expect, it } from "vitest";
import { createEditHistorySlashCommands } from "./edit-history-surface.js";
import type { ChatEditDelta } from "./types.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

function capture(): { readonly stdout: { write(value: string): boolean }; readonly text: () => string } {
  const chunks: string[] = [];
  return {
    stdout: {
      write(value: string): boolean {
        chunks.push(value);
        return true;
      }
    },
    text: () => chunks.join("")
  };
}

describe("edit history surface", () => {
  it("threads workflow cockpit evidence through undo and redo receipts", async () => {
    const out = capture();
    const writes: Array<{ readonly path: string; readonly content: string }> = [];
    const deletes: string[] = [];
    const undoStack: ChatEditDelta[] = [
      { path: "src/example.ts", before: "before", after: "after" }
    ];
    const redoStack: ChatEditDelta[] = [];
    const commands = createEditHistorySlashCommands({
      io: { stdout: out.stdout },
      json: false,
      sandbox: {
        readFile: async () => writes.at(-1)?.content ?? "after",
        writeFile: async (path, content) => { writes.push({ path, content }); },
        deleteFile: async (path) => { deletes.push(path); }
      },
      undoStack,
      redoStack,
      getLastWorkflowReceipt: editWorkflowReceipt
    });

    await commands.find((command) => command.name === "/undo")?.run("/undo --json", undefined as never);
    await commands.find((command) => command.name === "/redo")?.run("/redo --json", undefined as never);

    const lines = out.text().split("\n").filter((line) => line.startsWith("{"));
    const undo = JSON.parse(lines[0]!) as {
      undo: {
        path: string;
        action: string;
        workflow: { summary: string; blocker?: string; last: { available: boolean } };
      };
    };
    expect(undo.undo).toMatchObject({
      path: "src/example.ts",
      action: "restored",
      workflow: {
        summary: "needs setup: next action Inspect /undo --json and /redo --json before claiming edit recovery readiness.",
        blocker: "needs setup: next action Inspect /undo --json and /redo --json before claiming edit recovery readiness.",
        last: { available: true }
      }
    });
    const redo = JSON.parse(lines[1]!) as {
      redo: {
        path: string;
        action: string;
        workflow: { summary: string; blocker?: string; last: { available: boolean } };
      };
    };
    expect(redo.redo).toMatchObject({
      path: "src/example.ts",
      action: "reapplied",
      workflow: {
        summary: "needs setup: next action Inspect /undo --json and /redo --json before claiming edit recovery readiness.",
        blocker: "needs setup: next action Inspect /undo --json and /redo --json before claiming edit recovery readiness.",
        last: { available: true }
      }
    });
    expect(writes).toEqual([
      { path: "src/example.ts", content: "before" },
      { path: "src/example.ts", content: "after" }
    ]);
    expect(deletes).toEqual([]);
  });

  it("emits a protocol receipt (not a bare {undo:nothing}) when there is nothing to undo", async () => {
    const out = capture();
    const [undo] = createEditHistorySlashCommands({
      io: { stdout: out.stdout },
      json: true,
      sandbox: {
        readFile: async () => { throw new Error("Unexpected read"); },
        writeFile: async () => undefined,
        deleteFile: async () => undefined
      },
      undoStack: [],
      redoStack: []
      // no getLastWorkflowReceipt → workflow-undefined branch
    });

    await undo?.run("/undo --json", undefined as never);

    const receipt = JSON.parse(out.text().trim()) as {
      protocol: string;
      command: string;
      status: string;
      undo: string;
      next: { help: string };
    };
    expect(receipt.protocol).toBe("omega-chat-edit-history/v0");
    expect(receipt.command).toBe("undo");
    expect(receipt.status).toBe("nothing");
    expect(receipt.undo).toBe("nothing"); // back-compat key retained
    expect(receipt.next.help).toBe("/help undo");
  });

  it("threads workflow cockpit evidence through empty undo human output", async () => {
    const out = capture();
    const [undo] = createEditHistorySlashCommands({
      io: { stdout: out.stdout },
      json: false,
      sandbox: {
        readFile: async () => { throw new Error("Unexpected read"); },
        writeFile: async () => undefined,
        deleteFile: async () => undefined
      },
      undoStack: [],
      redoStack: [],
      getLastWorkflowReceipt: editWorkflowReceipt
    });

    await undo?.run("/undo", undefined as never);

    expect(out.text()).toContain("Nothing to undo");
    expect(out.text()).toContain("Workflow: needs setup: next action Inspect /undo --json and /redo --json before claiming edit recovery readiness.");
    expect(out.text()).toContain("inspect=/route last --json");
    expect(out.text()).toContain("control=/route elastic|auto|direct|organism|society");
  });
});

describe("empty /undo in a resumed session", () => {
  it.each([false, true] as const)("says earlier edits are not tracked (workflow=%s), and keeps the JSON receipt", async (workflow) => {
    const out = capture();
    const sandbox = {
      readFile: async () => { throw new Error("Unexpected read"); },
      writeFile: async () => undefined,
      deleteFile: async () => undefined
    };
    const base = { io: { stdout: out.stdout }, sandbox, undoStack: [] as ChatEditDelta[], redoStack: [] as ChatEditDelta[], resumedSession: () => true, ...(workflow ? { getLastWorkflowReceipt: editWorkflowReceipt } : {}) };
    const [undo] = createEditHistorySlashCommands({ ...base, json: false });
    await undo?.run("/undo", undefined as never);
    expect(out.text()).toContain("\n  Nothing to undo (edits made before this session was resumed are not tracked by /undo).\n");
    expect(out.text()).toContain("  next: /diff -> /redo -> Ask: revert a change -> /undo\n");
    expect(out.text()).not.toContain("no edits applied this session");

    if (!workflow) {
      const json = capture();
      const [undoJson] = createEditHistorySlashCommands({ ...base, io: { stdout: json.stdout }, json: true });
      await undoJson?.run("/undo", undefined as never);
      expect(JSON.parse(json.text().trim())).toEqual({
        protocol: "omega-chat-edit-history/v0",
        command: "undo",
        status: "nothing",
        undo: "nothing",
        next: { help: "/help undo" }
      });
    }
  });
});

describe("line-mode empty edit-history guidance", () => {
  it.each([
    ["undo", false], ["redo", false], ["undo", true], ["redo", true]
  ] as const)("gives ordered %s recovery steps with workflow=%s without applying an edit", async (command, workflow) => {
    const out = capture();
    const otherEntry: ChatEditDelta = { path: "untouched.txt", before: "before", after: "after" };
    const undoStack = command === "redo" ? [otherEntry] : [];
    const redoStack = command === "undo" ? [otherEntry] : [];
    const mutations: string[] = [];
    const commands = createEditHistorySlashCommands({
      io: { stdout: out.stdout }, json: false, undoStack, redoStack,
      sandbox: {
        readFile: async () => { throw new Error("Unexpected read"); },
        writeFile: async () => { mutations.push("write"); },
        deleteFile: async () => { mutations.push("delete"); }
      },
      ...(workflow ? { getLastWorkflowReceipt: editWorkflowReceipt } : {})
    });

    await commands.find((entry) => entry.name === `/${command}`)!.run(`/${command}`, undefined as never);

    const why = command === "undo" ? "Nothing to undo (no edits applied this session)." : "Nothing to redo.";
    expect(out.text()).toContain(`\n  ${why}\n`);
    expect(out.text()).toContain(command === "undo"
      ? "  next: /diff -> /redo -> Ask: make a file change -> /undo\n"
      : "  next: /diff -> /undo -> /redo\n");
    if (workflow) {
      expect(out.text()).toContain("Workflow: needs setup: next action Inspect /undo --json and /redo --json before claiming edit recovery readiness.");
      expect(out.text()).toContain("inspect=/route last --json");
      expect(out.text()).toContain("control=/route elastic|auto|direct|organism|society");
    } else {
      expect(out.text()).not.toContain("Workflow:");
    }
    expect(mutations).toEqual([]);
    expect(undoStack).toEqual(command === "redo" ? [otherEntry] : []);
    expect(redoStack).toEqual(command === "undo" ? [otherEntry] : []);
  });

  it.each([
    ["undo", false], ["redo", false], ["undo", true], ["redo", true]
  ] as const)("preserves the %s JSON receipt with workflow=%s", async (command, workflow) => {
    const out = capture();
    const commands = createEditHistorySlashCommands({
      io: { stdout: out.stdout }, json: false, undoStack: [], redoStack: [],
      sandbox: { readFile: async () => { throw new Error("Unexpected read"); }, writeFile: async () => { throw new Error("Unexpected write"); }, deleteFile: async () => { throw new Error("Unexpected delete"); } },
      ...(workflow ? { getLastWorkflowReceipt: editWorkflowReceipt } : {})
    });

    await commands.find((entry) => entry.name === `/${command}`)!.run(`/${command} --json`, undefined as never);

    const receipt = JSON.parse(out.text());
    if (workflow) {
      expect(Object.keys(receipt)).toEqual([command]);
      expect(Object.keys(receipt[command])).toEqual(["status", "workflow"]);
      expect(receipt[command]).toMatchObject({ status: "nothing", workflow: { last: { available: true } } });
    } else {
      expect(out.text()).toBe(`${JSON.stringify({ protocol: "omega-chat-edit-history/v0", command, status: "nothing", [command]: "nothing", next: { help: `/help ${command}` } })}\n`);
    }
    expect(out.text()).not.toContain("  next:");
  });

  it.each([
    ["undo", "before", false], ["undo", null, false], ["redo", "before", false],
    ["undo", "before", true], ["undo", null, true], ["redo", "before", true]
  ] as const)("preserves %s mutation and stack semantics before=%s failure=%s", async (command, before, fail) => {
    const out = capture();
    const entry: ChatEditDelta = { path: "owned-fixture.txt", before, after: "after" };
    const undoStack = command === "undo" ? [entry] : [];
    const redoStack = command === "redo" ? [entry] : [];
    const mutations: unknown[] = [];
    const commands = createEditHistorySlashCommands({
      io: { stdout: out.stdout }, json: false, undoStack, redoStack,
      sandbox: {
        readFile: async () => (command === "undo" ? "after" : "before"),
        writeFile: async (path, content) => { mutations.push({ path, content }); if (fail) throw new Error("fixture refusal"); },
        deleteFile: async (path) => { mutations.push({ path, deleted: true }); if (fail) throw new Error("fixture refusal"); }
      }
    });

    await commands.find((item) => item.name === `/${command}`)!.run(`/${command}`, undefined as never);

    expect(mutations).toEqual([command === "undo" && before === null
      ? { path: entry.path, deleted: true }
      : { path: entry.path, content: command === "undo" ? before : "after" }]);
    expect(undoStack).toEqual((command === "undo") === fail ? [entry] : []);
    expect(redoStack).toEqual((command === "redo") === fail ? [entry] : []);
    expect(out.text()).not.toContain("Nothing to");
    expect(out.text()).not.toContain("next:");
    if (fail) expect(out.text()).toContain(`could not ${command} owned-fixture.txt: fixture refusal`);
    else expect(out.text()).toContain(command === "undo" ? "undid edit" : "redid edit");
  });
});

describe("/undo and /redo leave a file alone when it changed since", () => {
  function harness(files: Map<string, string>, undoStack: ChatEditDelta[], redoStack: ChatEditDelta[] = []) {
    const out = capture();
    const missing = (): Error => Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" });
    const commands = createEditHistorySlashCommands({
      io: { stdout: out.stdout }, json: false, undoStack, redoStack,
      sandbox: {
        readFile: async (path) => { const text = files.get(path); if (text === undefined) throw missing(); return text; },
        writeFile: async (path, content) => { files.set(path, content); },
        deleteFile: async (path) => { files.delete(path); }
      }
    });
    const run = async (name: "/undo" | "/redo") => commands.find((command) => command.name === name)!.run(name, undefined as never);
    return { out, run };
  }

  it("/undo refuses to overwrite a hand edit made after the agent's write, and keeps the entry", async () => {
    const entry: ChatEditDelta = { path: "calc.py", before: "v1\n", after: "v2\n" };
    const files = new Map([["calc.py", "v2\nUSER_ADDED_LINE\n"]]);
    const undoStack = [entry];
    const { out, run } = harness(files, undoStack);
    await run("/undo");
    expect(files.get("calc.py")).toBe("v2\nUSER_ADDED_LINE\n");
    expect(out.text()).toContain("could not undo calc.py: file changed since this edit, not undoing");
    expect(undoStack).toEqual([entry]);
  });

  it("/undo of a created file refuses when the file was deleted since, and /redo refuses when it was recreated", async () => {
    const created: ChatEditDelta = { path: "new.txt", before: null, after: "x\n" };
    const files = new Map<string, string>();
    const { out, run } = harness(files, [created]);
    await run("/undo");
    expect(out.text()).toContain("file changed since this edit, not undoing");

    const redoFiles = new Map([["new.txt", "someone else\n"]]);
    const redo = harness(redoFiles, [], [created]);
    await redo.run("/redo");
    expect(redoFiles.get("new.txt")).toBe("someone else\n");
    expect(redo.out.text()).toContain("could not redo new.txt: file changed since the undo, not redoing");
  });

  it("/redo refuses when the file changed after the undo", async () => {
    const entry: ChatEditDelta = { path: "a.txt", before: "old\n", after: "new\n" };
    const files = new Map([["a.txt", "v2\n"]]);
    files.set("a.txt", "new\n");
    const undoStack = [entry];
    const redoStack: ChatEditDelta[] = [];
    const { out, run } = harness(files, undoStack, redoStack);
    await run("/undo");
    expect(files.get("a.txt")).toBe("old\n");
    files.set("a.txt", "old\nhand edit\n");
    await run("/redo");
    expect(files.get("a.txt")).toBe("old\nhand edit\n");
    expect(out.text()).toContain("file changed since the undo, not redoing");
    expect(redoStack).toEqual([entry]);
  });
});

function editWorkflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "edit recovery integration work",
      signalCount: 3,
      signals: ["undo", "redo", "edit recovery"],
      suggestedTool: "run_task_tree"
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-edit-history",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: ["Inspect /undo --json and /redo --json before claiming edit recovery readiness."]
      },
      taskTree: {
        expected: true,
        toolCalled: true,
        toolName: "run_task_tree",
        phase: "drive",
        stopReason: "preflight-blocked",
        organCoverage: {
          externalResearchNodeCount: 1,
          runtimeOrganNodeCount: 1,
          capabilityMapNodeCount: 1,
          coveredNodeCount: 3,
          coveredOrgans: ["external research", "runtime organs", "capability map"],
          fullStackOrganCoverage: true
        }
      }
    }
  };
}
