import { chmodSync, existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { LocalSandbox, type ToolApprovalRequest } from "@omega/core";
import { makeChatApproveTool } from "./approval-gate.js";
import { FILE_MOVE_PREVIEW_MAX_BYTES } from "./approval-file-move.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";
import { undoKeeps } from "./edit-history-recorder.js";
import { chatSandboxPolicy } from "./sandbox-policy.js";
import type { ChatConfirmRequest } from "./types.js";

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

/** `undoKeeps`: whether /undo of the chat can bring the replaced file back (edit-history-recorder.ts records the move). */
function gate(
  files: Files,
  answer: boolean,
  undoKeeps: boolean | ((path: string) => boolean) = true,
) {
  const prompts: ChatConfirmRequest[] = [];
  const kept: string[] = [];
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
    (path) => {
      kept.push(path);
      return typeof undoKeeps === "function" ? undoKeeps(path) : undoKeeps;
    },
  );
  return { approve, prompts, kept };
}

describe("file_move overwrite approval", () => {
  it("names and shows the replaced destination, offers once or deny only, and says /undo brings it back", async () => {
    const files: Files = new Map([
      ["src.txt", utf8("src content\n")],
      ["tgt.txt", utf8("target orig\n")],
    ]);
    const { approve, prompts, kept } = gate(files, true);

    const decision = await approve(move({ from: "src.txt", to: "tgt.txt", overwrite: true }));

    expect(decision.approved).toBe(true);
    expect(prompts).toHaveLength(1);
    const card = prompts[0]!;
    expect(card.command).toBe("move src.txt -> tgt.txt (replaces existing tgt.txt)");
    expect(card.factor).toBe("file_move_overwrite");
    expect(card.risk).toBe("high");
    expect(card.grants).toEqual([]);
    expect(card.detail).toContain("tgt.txt already exists and will be replaced.");
    expect(card.detail).toContain("target orig");
    expect(card.detail).toContain("/undo restores the source and tgt.txt.");
    expect(kept).toEqual(["tgt.txt", "src.txt"]);
  });

  it("says the replaced content is lost when /undo cannot bring it back", async () => {
    const files: Files = new Map([
      ["src.txt", utf8("s")],
      ["tgt.txt", utf8("t")],
    ]);
    const { approve, prompts } = gate(files, true, false);
    await approve(move({ from: "src.txt", to: "tgt.txt", overwrite: true }));
    expect(prompts[0]!.detail).toContain("cannot be undone");
    expect(prompts[0]!.detail).not.toContain("/undo restores");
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

  it("leaves the destination alone when denied", async () => {
    const files: Files = new Map([
      ["src.txt", utf8("s")],
      ["tgt.txt", utf8("t")],
    ]);
    const { approve } = gate(files, false);
    const decision = await approve(move({ from: "src.txt", to: "tgt.txt", overwrite: true }));
    expect(decision.approved).toBe(false);
    expect(decision.reason).toContain("tgt.txt");
    expect(Buffer.from(files.get("tgt.txt")!).toString("utf8")).toBe("t");
  });

  it("keeps the ordinary move card when the destination does not exist", async () => {
    const files: Files = new Map([["src.txt", utf8("s")]]);
    const { approve, prompts } = gate(files, true);
    await approve(move({ from: "src.txt", to: "new.txt", overwrite: true }));
    expect(prompts[0]!.factor).not.toBe("file_move_overwrite");
  });

  it("says /undo brings back a binary or oversized destination it keeps, without showing it", async () => {
    for (const destination of [
      Uint8Array.from([0xff, 0xfe, 0x00, 0x89]),
      new Uint8Array(FILE_MOVE_PREVIEW_MAX_BYTES + 1).fill(0x61),
    ]) {
      const files: Files = new Map([
        ["src.bin", utf8("s")],
        ["tgt.bin", destination],
      ]);
      const { approve, prompts } = gate(files, true);
      await approve(move({ from: "src.bin", to: "tgt.bin", overwrite: true }));
      expect(prompts[0]!.detail).toContain("its content is not shown");
      expect(prompts[0]!.detail).toContain("/undo restores the source and tgt.bin.");
    }
  });

  it("treats an unreadable destination as replaced, not missing", async () => {
    const files: Files = new Map([
      ["src.txt", utf8("s")],
      ["tgt.txt", utf8("t")],
    ]);
    const prompts: ChatConfirmRequest[] = [];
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
      // What the chat's undoKeeps says of a file it cannot read (see the test on the disk below).
      () => false,
    );
    await approve(move({ from: "src.txt", to: "tgt.txt", overwrite: true }));
    expect(prompts[0]!.factor).toBe("file_move_overwrite");
    expect(prompts[0]!.grants).toEqual([]);
    expect(prompts[0]!.detail).toContain("cannot be undone");
  });

  it("says /undo brings back a text destination replaced by a binary source", async () => {
    const files: Files = new Map([
      ["src.bin", Uint8Array.from([0xff, 0x00])],
      ["tgt.txt", utf8("target orig\n")],
    ]);
    const { approve, prompts } = gate(files, true);
    await approve(move({ from: "src.bin", to: "tgt.txt", overwrite: true }));
    expect(prompts[0]!.detail).toContain("target orig");
    expect(prompts[0]!.detail).toContain("/undo restores the source and tgt.txt.");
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

  // A move onto itself cannot work: the gate gives the tool's own error and asks nobody (call-error.ts).
  it("asks no overwrite card when source and destination are the same file", async () => {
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
      () => false,
    );
    files.set("A.TXT", files.get("a.txt")!);
    const decision = await approve(move({ from: "A.TXT", to: "./a.txt", overwrite: true }));
    expect(prompts).toHaveLength(0);
    expect(decision.approved).toBe(false);
    expect(decision.reason).toContain("Source and destination are the same file");
  });

  it("on the disk, says what the chat's /undo keeps: a large binary file, but not one it cannot read", async () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-move-undo-")));
    try {
      writeFileSync(path.join(root, "src.txt"), "s");
      writeFileSync(
        path.join(root, "big.bin"),
        Buffer.alloc(FILE_MOVE_PREVIEW_MAX_BYTES * 2, 0xff),
      );
      writeFileSync(path.join(root, "locked.txt"), "t");
      const prompts: ChatConfirmRequest[] = [];
      const approve = makeChatApproveTool(
        { confirm: async (request) => (prompts.push(request), false) },
        true,
        new LocalSandbox(chatSandboxPolicy(root, { confineShell: "off" })),
        false,
        () => [],
        (file, isChange) => undoKeeps(root, file, isChange),
      );
      await approve(move({ from: "src.txt", to: "big.bin", overwrite: true }));
      expect(prompts[0]!.detail).toContain("/undo restores the source and big.bin.");
      // A reader that may read every file (root) reads this one too.
      if (process.platform !== "win32" && process.getuid?.() !== 0) {
        chmodSync(path.join(root, "locked.txt"), 0o000);
        await approve(move({ from: "src.txt", to: "locked.txt", overwrite: true }));
        expect(prompts[1]!.factor).toBe("file_move_overwrite");
        expect(prompts[1]!.detail).toContain("cannot be undone");
      }
    } finally {
      if (existsSync(path.join(root, "locked.txt")))
        chmodSync(path.join(root, "locked.txt"), 0o600);
      rmSync(root, { recursive: true, force: true });
    }
  });
});
