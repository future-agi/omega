import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createCoreAgentToolkit,
  LocalSandbox,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  type AgentSpec,
  type ModelResponse,
  type ToolResult,
} from "@omega/core";
import {
  approvedFileEditGuard,
  createApprovedFileEditMiddleware,
  fileChangedSinceApprovalReason,
  holdApprovedFileEdit,
  releaseApprovedFileEdit,
  settleApprovedFileEdit,
} from "./approval-file-edit-pin.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function workspace(
  files: Record<string, string>,
): Promise<{ root: string; sandbox: LocalSandbox }> {
  const root = await mkdtemp(path.join(tmpdir(), "omega-approval-pin-"));
  roots.push(root);
  for (const [name, text] of Object.entries(files)) await writeFile(path.join(root, name), text);
  return { root, sandbox: new LocalSandbox({ mode: "local", root }) };
}

describe("approved file edit pin", () => {
  it("refuses the write when the file changed after the card was shown, and records no undo", async () => {
    const { root, sandbox } = await workspace({ "notes.txt": "line1\nline2\n" });
    const recorded: unknown[] = [];
    holdApprovedFileEdit("pin-1", {
      path: "notes.txt",
      read: (target) => sandbox.readFile(target),
      shown: "line1\nline2\n",
      undo: {
        before: "line1\nline2\n",
        after: "line1\nB\n",
        record: (...args) => recorded.push(args),
      },
    });
    await writeFile(path.join(root, "notes.txt"), "line1\nline2\nA-ADDED\n");
    expect(
      await approvedFileEditGuard({
        toolName: "file_write",
        path: "notes.txt",
        toolCallId: "pin-1",
      }),
    ).toBe(fileChangedSinceApprovalReason("notes.txt"));
    await settleApprovedFileEdit("pin-1", true);
    expect(recorded).toEqual([]);
  });

  it("lets an unchanged file through and records the undo snapshot read under the lock once the write landed", async () => {
    const { root, sandbox } = await workspace({ "notes.txt": "old\n" });
    const recorded: unknown[] = [];
    holdApprovedFileEdit("pin-2", {
      path: "notes.txt",
      read: (target) => sandbox.readFile(target),
      shown: "old\n",
      undo: { before: "stale\n", after: "new\n", record: (...args) => recorded.push(args) },
    });
    expect(
      await approvedFileEditGuard({
        toolName: "file_write",
        path: "notes.txt",
        toolCallId: "pin-2",
      }),
    ).toBeUndefined();
    await writeFile(path.join(root, "notes.txt"), "new\n");
    await settleApprovedFileEdit("pin-2", true);
    expect(recorded).toEqual([["notes.txt", "old\n", "new\n", "pin-2"]]);
  });

  it("treats a file the card showed as missing as unchanged only while it is still missing", async () => {
    const { root, sandbox } = await workspace({});
    holdApprovedFileEdit("pin-3", {
      path: "fresh.txt",
      read: (target) => sandbox.readFile(target),
      shown: null,
    });
    expect(
      await approvedFileEditGuard({
        toolName: "file_write",
        path: "fresh.txt",
        toolCallId: "pin-3",
      }),
    ).toBeUndefined();
    holdApprovedFileEdit("pin-4", {
      path: "fresh.txt",
      read: (target) => sandbox.readFile(target),
      shown: null,
    });
    await writeFile(path.join(root, "fresh.txt"), "someone else\n");
    expect(
      await approvedFileEditGuard({
        toolName: "file_write",
        path: "fresh.txt",
        toolCallId: "pin-4",
      }),
    ).toBe(fileChangedSinceApprovalReason("fresh.txt"));
  });

  it("refuses a held call whose path is not the one that was approved", async () => {
    const { sandbox } = await workspace({ "a.txt": "a\n" });
    holdApprovedFileEdit("pin-5", {
      path: "a.txt",
      read: (target) => sandbox.readFile(target),
      shown: "a\n",
    });
    expect(
      await approvedFileEditGuard({ toolName: "file_write", path: "b.txt", toolCallId: "pin-5" }),
    ).toBe(fileChangedSinceApprovalReason("b.txt"));
  });

  it("drops an edit with no undo once the guard passes, so a reused call id is not checked against it", async () => {
    const { root, sandbox } = await workspace({ "a.txt": "a\n", "b.txt": "b\n" });
    holdApprovedFileEdit("tool_0", {
      path: "a.txt",
      read: (target) => sandbox.readFile(target),
      shown: "a\n",
    });
    expect(
      await approvedFileEditGuard({ toolName: "edit_file", path: "a.txt", toolCallId: "tool_0" }),
    ).toBeUndefined();
    await writeFile(path.join(root, "a.txt"), "changed\n");
    // No settling middleware ran (a background lane or member copy); the next call reuses the id.
    expect(
      await approvedFileEditGuard({ toolName: "edit_file", path: "a.txt", toolCallId: "tool_0" }),
    ).toBeUndefined();
    expect(
      await approvedFileEditGuard({ toolName: "edit_file", path: "b.txt", toolCallId: "tool_0" }),
    ).toBeUndefined();
  });

  it("releases a held edit left behind by a call that never ran", async () => {
    const { sandbox } = await workspace({ "a.txt": "a\n" });
    holdApprovedFileEdit("tool_1", {
      path: "a.txt",
      read: (target) => sandbox.readFile(target),
      shown: "stale\n",
      undo: { before: "a\n", after: "x\n", record: () => undefined },
    });
    releaseApprovedFileEdit("tool_1");
    expect(
      await approvedFileEditGuard({ toolName: "file_write", path: "b.txt", toolCallId: "tool_1" }),
    ).toBeUndefined();
  });

  it("is a no-op for a call nothing was held for", async () => {
    expect(
      await approvedFileEditGuard({ toolName: "edit_file", path: "x.txt", toolCallId: "unknown" }),
    ).toBeUndefined();
    expect(await approvedFileEditGuard({ toolName: "edit_file", path: "x.txt" })).toBeUndefined();
  });
});

describe("approved file edit pin through the runtime", () => {
  async function run(
    toolName: "file_write" | "edit_file",
    args: Record<string, unknown>,
    files: Record<string, string>,
    change: (root: string) => Promise<void>,
  ) {
    const { root, sandbox } = await workspace(files);
    const recorded: unknown[] = [];
    const tools = createCoreAgentToolkit({ fileMutationGuard: approvedFileEditGuard }).filter(
      (tool) => tool.name === toolName,
    );
    const responses: ModelResponse[] = [
      { content: "", toolCalls: [{ id: "call-edit-1", name: toolName, arguments: args as never }] },
      { content: "done" },
    ];
    const results: ToolResult[] = [];
    const agent: AgentSpec = {
      id: "pin",
      name: "pin",
      model: "scripted",
      instructions: "edit",
      tools: [toolName],
      sandbox: { mode: "local", root },
    };
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register({
        id: "scripted",
        supports: ["text"],
        async generate() {
          return responses.shift() ?? { content: "done" };
        },
      }),
      tools: tools.reduce((registry, tool) => registry.register(tool), new ToolRegistry()),
      middleware: [createApprovedFileEditMiddleware()],
      maxTurns: 4,
      approveTool: async (request) => {
        const shown = await sandbox.readFile(String(args.path));
        holdApprovedFileEdit(request.callId, {
          path: String(args.path),
          read: (target) => sandbox.readFile(target),
          shown,
          undo: {
            before: shown,
            ...(toolName === "file_write" ? { after: String(args.content) } : {}),
            record: (...entry: unknown[]) => recorded.push(entry),
          },
        });
        await change(root); // the file changes while the card is open
        return { approved: true, reason: "operator approved" };
      },
    });
    await runtime.run(
      agent,
      { input: "edit it" },
      {
        onToolResult: (result) => {
          results.push(result);
        },
      },
    );
    return { root, results, recorded };
  }

  it("file_write: an edit made while the card was open is not overwritten (tc-1 case 1)", async () => {
    const { root, results, recorded } = await run(
      "file_write",
      { path: "notes.txt", content: "line1\nline2 B-EDIT\nline3\n" },
      { "notes.txt": "line1\nline2\nline3\n" },
      (dir) => writeFile(path.join(dir, "notes.txt"), "line1\nline2\nline3\nA-ADDED-SECRET-FIX\n"),
    );
    expect(await readFile(path.join(root, "notes.txt"), "utf8")).toBe(
      "line1\nline2\nline3\nA-ADDED-SECRET-FIX\n",
    );
    expect(JSON.stringify(results.map((result) => result.content))).toContain(
      "changed since you approved",
    );
    expect(recorded).toEqual([]);
  });

  it("edit_file: a replaceAll edit does not reach a line added while the card was open (tc-1 case 2)", async () => {
    const { root, results } = await run(
      "edit_file",
      { path: "cfg.txt", oldString: "false", newString: "true", replaceAll: true },
      { "cfg.txt": "debug = false\nname = x\n" },
      (dir) =>
        writeFile(path.join(dir, "cfg.txt"), "debug = false\nname = x\nauth_required = false\n"),
    );
    expect(await readFile(path.join(root, "cfg.txt"), "utf8")).toBe(
      "debug = false\nname = x\nauth_required = false\n",
    );
    expect(JSON.stringify(results.map((result) => result.content))).toContain(
      "changed since you approved",
    );
  });

  it("edit_file: the undo entry holds the content the edit left", async () => {
    const { root, recorded } = await run(
      "edit_file",
      { path: "calc.py", oldString: "a + b", newString: "b + a" },
      { "calc.py": "return a + b\n" },
      async () => undefined,
    );
    expect(await readFile(path.join(root, "calc.py"), "utf8")).toBe("return b + a\n");
    expect(recorded).toEqual([["calc.py", "return a + b\n", "return b + a\n", "call-edit-1"]]);
  });

  it("edit_file: an edit refused because the file changed records no undo entry", async () => {
    const { recorded } = await run(
      "edit_file",
      { path: "cfg.txt", oldString: "false", newString: "true" },
      { "cfg.txt": "debug = false\n" },
      (dir) => writeFile(path.join(dir, "cfg.txt"), "debug = false\nmore\n"),
    );
    expect(recorded).toEqual([]);
  });

  it("file_write: an unchanged file is written and its undo entry recorded after the write", async () => {
    const { root, recorded } = await run(
      "file_write",
      { path: "notes.txt", content: "new\n" },
      { "notes.txt": "old\n" },
      async () => undefined,
    );
    expect(await readFile(path.join(root, "notes.txt"), "utf8")).toBe("new\n");
    expect(recorded).toEqual([["notes.txt", "old\n", "new\n", "call-edit-1"]]);
  });
});
