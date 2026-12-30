/** The question before a delete says whether a file goes, or a folder with everything in it. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { LocalSandbox, type ToolApprovalRequest } from "@omega/core";
import { afterEach, beforeEach, expect, it } from "vitest";
import { makeChatApproveTool, renderConfirmGate } from "./approval-gate.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";
import { folderOrNot } from "./folder-to-delete.js";
import { chatSandboxPolicy } from "./sandbox-policy.js";
import type { ChatConfirmRequest } from "./types.js";

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-delete-")));
  mkdirSync(path.join(root, "photos/2024"), { recursive: true });
  for (let at = 0; at < 10; at += 1) writeFileSync(path.join(root, `photos/${at}.jpg`), "x");
  mkdirSync(path.join(root, "empty"));
  writeFileSync(path.join(root, "note.txt"), "x");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

async function cardOf(
  args: Record<string, unknown>,
  sandbox = new LocalSandbox(chatSandboxPolicy(root, { confineShell: "off" })),
): Promise<ChatConfirmRequest | undefined> {
  let card: ChatConfirmRequest | undefined;
  const approve = makeChatApproveTool(
    {
      stdout: { write: () => true } as unknown as NodeJS.WritableStream,
      confirm: async (asked) => {
        card = asked;
        return false;
      },
    },
    true,
    sandbox,
    false,
    () => [],
  );
  const request = {
    id: "r",
    callId: "x",
    toolName: "file_delete",
    arguments: args,
    reason: "asks",
  };
  await approve(asBuiltInCall(request as unknown as ToolApprovalRequest));
  return card;
}

it.each(["photos", "photos/", "./photos", "photos/."])(
  "names the folder and what is in it: %s",
  async (named) => {
    const card = await cardOf({ path: named, recursive: true });
    expect(card?.yes).toMatchObject({
      title: "delete a folder and everything in it",
      about: "file",
      always: "this deletes a folder and everything in it",
    });
    expect(card?.detail).toBe("/undo cannot bring them back");
    expect(card?.grants).toEqual([]);
    expect(renderConfirmGate(card!)).toContain("a folder and everything in it");
  },
);

it("says that only an empty folder goes where the rest would stay", async () => {
  const card = await cardOf({ path: "empty" });
  expect(card?.yes?.title).toBe("delete an empty folder");
  expect(card?.yes?.always).toBe("this deletes a folder when nothing is in it");
});

it("says of a file what it said, also with recursive", async () => {
  for (const args of [{ path: "note.txt" }, { path: "photos/1.jpg", recursive: true }]) {
    const card = await cardOf(args);
    expect(card?.yes?.title).toBe("delete a file");
    expect(card).toMatchObject({ command: `delete ${args.path}`, factor: "file_delete" });
  }
});

it.skipIf(process.platform === "win32")("says of a link to a folder that a file goes", async () => {
  symlinkSync(path.join(root, "photos"), path.join(root, "link"));
  const card = await cardOf({ path: "link", recursive: true });
  expect(card?.yes?.title).toBe("delete a file");
  expect(card).toMatchObject({ command: "delete link", factor: "file_delete" });
});

it("says nothing new where it cannot look", async () => {
  const seen = new LocalSandbox(chatSandboxPolicy(root, { confineShell: "off" }));
  expect([await folderOrNot(seen, "photos"), await folderOrNot(seen, "note.txt")]).toEqual([true, false]);
  expect(await folderOrNot({}, "photos")).toBeUndefined();
  expect(await folderOrNot(new LocalSandbox(chatSandboxPolicy(root, { confineShell: "off" })), "missing")).toBeUndefined();
  expect(
    await folderOrNot(
      { listEntriesBounded: () => Promise.reject(new Error("no such folder")) },
      "photos",
    ),
  ).toBeUndefined();
});
