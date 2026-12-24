import { describe, expect, it } from "vitest";
import type { LocalSandbox, ToolApprovalRequest } from "@omega/core";
import { makeChatApproveTool } from "./approval-gate.js";
import {
  createFileMoveUndoMiddleware,
  FILE_MOVE_UNDO_MAX_BYTES,
  settleFileMoveUndo,
} from "./approval-file-move.js";
import { createEditHistorySlashCommands } from "./edit-history-surface.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";
import type { ChatConfirmRequest, ChatEditDelta } from "./types.js";

type Files = Map<string, Uint8Array>;
const trusted = (): boolean => true;

function memorySandbox(
  files: Files,
  unreadable: ReadonlySet<string> = new Set(),
  realPath?: (path: string) => string,
): LocalSandbox {
  const text = (path: string): string => {
    const bytes = files.get(path);
    if (bytes === undefined) throw new Error(`ENOENT: ${path}`);
    return Buffer.from(bytes).toString("utf8");
  };
  return {
    root: "/workspace/project",
    async readFile(path: string) {
      return text(path);
    },
    async readFileBytes(path: string, maxBytes?: number) {
      if (unreadable.has(path))
        throw Object.assign(new Error(`EACCES: permission denied, open '${path}'`), {
          code: "EACCES",
        });
      const bytes = files.get(path);
      if (bytes === undefined)
        throw Object.assign(new Error(`No such file or directory: ${path}`), { code: "ENOENT" });
      return maxBytes === undefined ? bytes : bytes.subarray(0, maxBytes);
    },
    async writeFile(path: string, content: string) {
      files.set(path, Buffer.from(content, "utf8"));
    },
    async deleteFile(path: string) {
      files.delete(path);
    },
    ...(realPath !== undefined
      ? {
          async realPath(path: string) {
            return realPath(path);
          },
        }
      : {}),
  } as unknown as LocalSandbox;
}

const utf8 = (value: string): Uint8Array => Buffer.from(value, "utf8");
const read = (files: Files, path: string): string | undefined => {
  const bytes = files.get(path);
  return bytes === undefined ? undefined : Buffer.from(bytes).toString("utf8");
};

let callSeq = 0;
function move(args: Record<string, unknown>): ToolApprovalRequest {
  callSeq += 1;
  return asBuiltInCall({
    id: "approval-file_move",
    toolName: "file_move" as ToolApprovalRequest["toolName"],
    callId: `call-file_move-${callSeq}`,
    arguments: args as ToolApprovalRequest["arguments"],
    reason: "test approval",
  });
}

function runMove(files: Files, from: string, to: string, copy = false): void {
  files.set(to, files.get(from)!);
  if (!copy) files.delete(from);
}

function gate(files: Files, answer: boolean) {
  const prompts: ChatConfirmRequest[] = [];
  const deltas: ChatEditDelta[] = [];
  const approve = makeChatApproveTool(
    {
      confirm: async (request) => {
        const { reportDecline: _decline, ...card } = request;
        prompts.push(card);
        return answer;
      },
    },
    true,
    memorySandbox(files),
    false,
    () => [],
    (path, before, after) => {
      deltas.push({ path, before, after });
    },
  );
  return { approve, prompts, deltas };
}

describe("file_move overwrite approval", () => {
  it("names and shows the replaced destination, offers once or deny only, and records undo", async () => {
    const files: Files = new Map([
      ["src.txt", utf8("src content\n")],
      ["tgt.txt", utf8("target orig\n")],
    ]);
    const { approve, prompts, deltas } = gate(files, true);

    const request = move({ from: "src.txt", to: "tgt.txt", overwrite: true });
    const decision = await approve(request);

    expect(decision.approved).toBe(true);
    expect(deltas).toEqual([]);
    runMove(files, "src.txt", "tgt.txt");
    await settleFileMoveUndo(request.callId, true);
    expect(prompts).toHaveLength(1);
    const card = prompts[0]!;
    expect(card.command).toBe("move src.txt -> tgt.txt (replaces existing tgt.txt)");
    expect(card.factor).toBe("file_move_overwrite");
    expect(card.risk).toBe("high");
    expect(card.grants).toEqual([]);
    expect(card.detail).toContain("tgt.txt already exists and will be replaced.");
    expect(card.detail).toContain("target orig");
    expect(card.detail).toContain("/undo");
    expect(deltas).toEqual([
      { path: "tgt.txt", before: "target orig\n", after: "src content\n" },
      { path: "src.txt", before: "src content\n", after: null },
    ]);
  });

  it("asks again on every overwrite even after a session grant for the same move", async () => {
    const files: Files = new Map([
      ["a.txt", utf8("a")],
      ["b.txt", utf8("b")],
    ]);
    let prompts = 0;
    const approve = makeChatApproveTool(
      {
        confirm: async (request) => {
          prompts += 1;
          await request.onApprovalScope?.("session");
          return true;
        },
      },
      true,
      memorySandbox(files),
      false,
      () => [],
      undefined,
      undefined,
      undefined,
      undefined,
      trusted,
    );
    await approve(move({ from: "a.txt", to: "b.txt", overwrite: true }));
    await approve(move({ from: "a.txt", to: "b.txt", overwrite: true }));
    expect(prompts).toBe(2);
  });

  it("records nothing and leaves the destination alone when denied", async () => {
    const files: Files = new Map([
      ["src.txt", utf8("s")],
      ["tgt.txt", utf8("t")],
    ]);
    const { approve, deltas } = gate(files, false);
    const decision = await approve(move({ from: "src.txt", to: "tgt.txt", overwrite: true }));
    expect(decision.approved).toBe(false);
    expect(decision.reason).toContain("tgt.txt");
    expect(deltas).toEqual([]);
  });

  it("keeps the ordinary move card when the destination does not exist", async () => {
    const files: Files = new Map([["src.txt", utf8("s")]]);
    const { approve, prompts, deltas } = gate(files, true);
    await approve(move({ from: "src.txt", to: "new.txt", overwrite: true }));
    expect(prompts[0]!.factor).not.toBe("file_move_overwrite");
    expect(deltas).toEqual([]);
  });

  it("says a binary or oversized destination cannot be undone and records no snapshot", async () => {
    for (const destination of [
      Uint8Array.from([0xff, 0xfe, 0x00, 0x89]),
      new Uint8Array(FILE_MOVE_UNDO_MAX_BYTES + 1).fill(0x61),
    ]) {
      const files: Files = new Map([
        ["src.bin", utf8("s")],
        ["tgt.bin", destination],
      ]);
      const { approve, prompts, deltas } = gate(files, true);
      await approve(move({ from: "src.bin", to: "tgt.bin", overwrite: true }));
      expect(prompts[0]!.detail).toContain("cannot be undone");
      expect(deltas).toEqual([]);
    }
  });

  it("treats an unreadable destination as replaced, not missing", async () => {
    const files: Files = new Map([
      ["src.txt", utf8("s")],
      ["tgt.txt", utf8("t")],
    ]);
    const prompts: ChatConfirmRequest[] = [];
    const deltas: ChatEditDelta[] = [];
    const approve = makeChatApproveTool(
      {
        confirm: async (request) => {
          prompts.push(request);
          return true;
        },
      },
      true,
      memorySandbox(files, new Set(["tgt.txt"])),
      false,
      () => [],
      (path, before, after) => {
        deltas.push({ path, before, after });
      },
    );
    await approve(move({ from: "src.txt", to: "tgt.txt", overwrite: true }));
    expect(prompts[0]!.factor).toBe("file_move_overwrite");
    expect(prompts[0]!.grants).toEqual([]);
    expect(prompts[0]!.detail).toContain("cannot be undone");
    expect(deltas).toEqual([]);
  });

  it("does not record undo when the source is binary, even for a text destination", async () => {
    const files: Files = new Map([
      ["src.bin", Uint8Array.from([0xff, 0x00])],
      ["tgt.txt", utf8("target orig\n")],
    ]);
    const { approve, prompts, deltas } = gate(files, true);
    await approve(move({ from: "src.bin", to: "tgt.txt", overwrite: true }));
    expect(prompts[0]!.detail).toContain("target orig");
    expect(prompts[0]!.detail).toContain("cannot be undone");
    expect(deltas).toEqual([]);
  });

  it("shows the replaced file on the line-mode card with once or deny only", async () => {
    const files: Files = new Map([
      ["src.txt", utf8("s")],
      ["tgt.txt", utf8("target orig\n")],
    ]);
    const out: string[] = [];
    const approve = makeChatApproveTool(
      {
        stdout: {
          write: (value: string) => {
            out.push(value);
            return true;
          },
        },
        readControlLine: async () => "d",
      },
      true,
      memorySandbox(files),
      false,
      () => [],
    );
    const decision = await approve(move({ from: "src.txt", to: "tgt.txt", overwrite: true }));
    const text = out.join("");
    expect(decision.approved).toBe(false);
    expect(text).toContain("| command: move src.txt -> tgt.txt (replaces existing tgt.txt)");
    expect(text).toContain("tgt.txt already exists and will be replaced.");
    expect(text).toContain("target orig");
    expect(text).toContain("| choices: [o] once / [d] deny");
  });

  it("fails closed with no way to ask", async () => {
    const files: Files = new Map([
      ["src.txt", utf8("s")],
      ["tgt.txt", utf8("t")],
    ]);
    const approve = makeChatApproveTool({}, false, memorySandbox(files), false, () => []);
    const decision = await approve(move({ from: "src.txt", to: "tgt.txt", overwrite: true }));
    expect(decision.approved).toBe(false);
  });

  it.each([false, true])("/undo then /redo round-trips the overwrite (copy: %s)", async (copy) => {
    const files: Files = new Map([
      ["src.txt", utf8("src content\n")],
      ["tgt.txt", utf8("target orig\n")],
    ]);
    const undoStack: ChatEditDelta[] = [];
    const redoStack: ChatEditDelta[] = [];
    const out: string[] = [];
    const io = {
      stdout: {
        write: (value: string) => {
          out.push(value);
          return true;
        },
      },
    };
    const approve = makeChatApproveTool(
      { confirm: async () => true },
      true,
      memorySandbox(files),
      false,
      () => [],
      (path, before, after) => {
        undoStack.push({ path, before, after });
        redoStack.length = 0;
      },
    );
    const request = move({ from: "src.txt", to: "tgt.txt", overwrite: true, copy });
    await approve(request);
    runMove(files, "src.txt", "tgt.txt", copy);
    await settleFileMoveUndo(request.callId, true);
    expect(undoStack).toHaveLength(copy ? 1 : 2);
    const [undo, redo] = createEditHistorySlashCommands<unknown>({
      io,
      json: false,
      sandbox: memorySandbox(files),
      undoStack,
      redoStack,
    });

    for (const _step of undoStack.slice()) await undo!.run("/undo", undefined);
    expect(read(files, "tgt.txt")).toBe("target orig\n");
    expect(read(files, "src.txt")).toBe("src content\n");

    for (const _step of redoStack.slice()) await redo!.run("/redo", undefined);
    expect(read(files, "tgt.txt")).toBe("src content\n");
    expect(read(files, "src.txt")).toBe(copy ? "src content\n" : undefined);
  });

  it("records nothing when the approved move fails or never reached the disk", async () => {
    const files: Files = new Map([
      ["src.txt", utf8("s")],
      ["tgt.txt", utf8("t")],
    ]);
    const { approve, deltas } = gate(files, true);
    const failed = move({ from: "src.txt", to: "tgt.txt", overwrite: true });
    await approve(failed);
    await settleFileMoveUndo(failed.callId, false);
    // Reported ok, but the files show no move (e.g. another layer refused it): still nothing.
    const unapplied = move({ from: "src.txt", to: "tgt.txt", overwrite: true });
    await approve(unapplied);
    await settleFileMoveUndo(unapplied.callId, true);
    expect(deltas).toEqual([]);
    // A held entry is settled once: a replayed result for the same call records nothing more.
    runMove(files, "src.txt", "tgt.txt");
    await settleFileMoveUndo(unapplied.callId, true);
    expect(deltas).toEqual([]);
  });

  it("settles through the runtime middleware keyed by the call id", async () => {
    const files: Files = new Map([
      ["src.txt", utf8("s")],
      ["tgt.txt", utf8("t")],
    ]);
    const { approve, deltas } = gate(files, true);
    const request = move({ from: "src.txt", to: "tgt.txt", overwrite: true });
    await approve(request);
    runMove(files, "src.txt", "tgt.txt");
    const middleware = createFileMoveUndoMiddleware();
    const afterTool = middleware.afterTool as (
      result: unknown,
      context: unknown,
    ) => Promise<unknown>;
    await afterTool(
      { id: request.callId, name: "file_move", ok: true, content: {} },
      { call: { id: request.callId, name: "file_move", arguments: {} } },
    );
    expect(deltas).toEqual([
      { path: "tgt.txt", before: "t", after: "s" },
      { path: "src.txt", before: "s", after: null },
    ]);
  });

  it("keeps the ordinary move card when source and destination are the same file", async () => {
    const files: Files = new Map([["a.txt", utf8("a")]]);
    const prompts: ChatConfirmRequest[] = [];
    const approve = makeChatApproveTool(
      {
        confirm: async (request) => {
          prompts.push(request);
          return true;
        },
      },
      true,
      memorySandbox(files, new Set(), (path) => path.replace(/^\.\//u, "").toLowerCase()),
      false,
      () => [],
      () => undefined,
    );
    files.set("A.TXT", files.get("a.txt")!);
    await approve(move({ from: "A.TXT", to: "./a.txt", overwrite: true }));
    expect(prompts[0]!.factor).not.toBe("file_move_overwrite");
  });
});
