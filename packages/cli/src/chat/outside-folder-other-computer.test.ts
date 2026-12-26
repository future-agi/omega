/**
 * A path on another computer is not looked at before a yes. The disk of a Windows computer is played here and every look at it
 * is counted, so that the tests hold on every system.
 */
import path from "node:path";
import { type LocalSandbox, type ToolApprovalRequest, withBuiltInToolIdentity } from "@omega/core";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { beginReply, createEditHistoryMiddleware } from "./edit-history-recorder.js";
import { stepEditHistory } from "./edit-history-step.js";
import { outsideChange } from "./outside-file-yes.js";
import { OutsideFiles } from "./outside-files.js";
import { outsideFolderRefusal } from "./outside-folder-refusal.js";
import { ReadRootSandbox } from "./read-root-sandbox.js";

const pc = vi.hoisted(() => ({
  looks: [] as string[],
  opened: [] as string[],
  folders: ["C:", "C:\\work", "C:\\work\\shop", "C:\\work\\other", "Z:"],
  links: new Map([
    ["C:\\work\\shop\\share", "\\\\server\\share"],
    ["C:\\work\\near", "shop\\share\\docs"],
    ["C:\\work\\mup", "\\??\\GLOBALROOT\\Device\\Mup\\server\\share"],
    ["C:\\work\\lanman", "\\??\\GLOBALROOT\\Device\\LanmanRedirector\\server\\share"],
    ["C:\\work\\unc", "\\??\\GLOBAL\\UNC\\server\\share"],
    ["C:\\work\\chain", "mup\\docs"],
    ["C:\\work\\disk", "\\??\\Volume{0a1b2c3d-0000-0000-0000-100000000000}\\other"],
  ]),
}));
vi.mock("node:path", async (original) => {
  const { win32 } = await original<typeof import("node:path")>();
  return { ...win32, default: win32 };
});
vi.mock("node:fs", async (original) => {
  const look = (place: string): "folder" | "link" => {
    pc.looks.push(place);
    const name = place.replace(/\\$/u, "");
    if (pc.folders.includes(name)) return "folder";
    if (pc.links.has(name)) return "link";
    throw Object.assign(new Error(`ENOENT: ${place}`), { code: "ENOENT" });
  };
  const stat = (place: string, options?: { readonly throwIfNoEntry?: boolean }) => {
    try {
      const kind = look(place);
      return { isDirectory: () => kind === "folder", isSymbolicLink: () => kind === "link" };
    } catch (error) {
      if (options?.throwIfNoEntry !== false) throw error;
      return undefined;
    }
  };
  const real = (place: string): string => {
    look(place);
    return place.replace(/^Z:/u, "\\\\server\\share"); // a drive letter of a share
  };
  return {
    ...(await original<typeof import("node:fs")>()),
    lstatSync: stat,
    statSync: stat,
    realpathSync: Object.assign(real, { native: real }),
    readlinkSync: (place: string) => pc.links.get(place),
  };
});
vi.mock("./read-root-sandbox.js", () => ({
  ReadRootSandbox: class {
    primaryRoot = "C:\\work\\shop";
    fileToolWriteRoots = () => [this.primaryRoot, ...pc.opened];
  },
}));

vi.mock("./sandbox-policy.js", () => ({ chatForbiddenPaths: () => [] }));
vi.mock("./reduced-run-stop.js", () => ({ insideBackgroundLane: () => false }));

const { platform } = process;
beforeAll(() => void Object.defineProperty(process, "platform", { value: "win32" }));
afterAll(() => void Object.defineProperty(process, "platform", { value: platform }));
beforeEach(() => {
  pc.looks.length = 0;
  pc.opened.length = 0;
});

const refusal = (tool: string, args: Record<string, string>): string | undefined =>
  outsideFolderRefusal(
    { toolName: tool, arguments: args } as unknown as ToolApprovalRequest,
    tool,
    new (ReadRootSandbox as unknown as new () => LocalSandbox)(),
  );
const looksThere = (): readonly string[] => pc.looks.filter((place) => /server/u.test(place));
const BY_HAND = /lies outside the folder that is open here .* change it yourself\.$/u;

describe.each([
  "//server/share/x.txt",
  "\\\\server\\share\\x.txt",
  "\\\\?\\UNC\\server\\share\\x.txt",
  "\\\\.\\UNC\\server\\share\\x.txt",
])("%s", (there) => {
  it.each([
    ["file_write", { path: there }],
    ["edit_file", { path: there }],
    ["file_delete", { path: there }],
    ["file_move", { from: there, to: "a.txt" }],
  ])("%s %j is refused without any look", (tool, args) => {
    expect(refusal(tool, args)).toMatch(BY_HAND);
    expect(pc.looks).toEqual([]);
  });

  it("a move to it is refused without a look at that computer", () => {
    expect(refusal("file_move", { from: "a.txt", to: there })).toMatch(BY_HAND);
    expect(looksThere()).toEqual([]);
  });
});

it.each([
  "share\\x.txt",
  ...["near", "mup", "lanman", "unc", "chain"].map((link) => `C:\\work\\${link}\\x.txt`),
])("%s goes through a link to another computer: the link is read and not followed", (named) => {
  for (const tool of ["file_write", "file_delete"]) {
    expect(refusal(tool, { path: named })).toMatch(BY_HAND);
    expect(refusal("file_move", { from: "a.txt", to: named })).toMatch(BY_HAND);
  }
  expect(pc.looks.length).toBeGreaterThan(0);
  expect(looksThere()).toEqual([]);
});

it("a link to a disk of this computer by its volume name is on this computer", () => {
  expect(refusal("file_write", { path: "C:\\work\\disk\\x.txt" })).not.toMatch(BY_HAND);
});

it("a drive letter that stands for a share gets no look by the name of that computer", () => {
  expect(refusal("file_write", { path: "Z:\\x.txt" })).toMatch(BY_HAND);
  expect(looksThere()).toEqual([]);
});

it.each([
  "//server/share/x.txt",
  "\\\\?\\UNC\\server\\share\\x.txt",
  "share\\x.txt",
  "C:\\work\\near\\x.txt",
  "Z:\\x.txt",
])("%s gets no card either, and no look by the name of that computer", (named) => {
  const request = {
    callId: "c",
    toolName: "file_write",
    arguments: { path: named, content: "x" },
  } as unknown as ToolApprovalRequest;
  const sandbox = new (ReadRootSandbox as unknown as new () => LocalSandbox)();
  expect(outsideChange(request, "file_write", sandbox, new OutsideFiles(), true)).toBeUndefined();
  expect(looksThere()).toEqual([]);
});

it("a folder of this computer is named as before, and a share that the person opened stays open", () => {
  expect(refusal("file_write", { path: "C:\\work\\other\\x.txt" })).toContain(
    "type /add-dir --write C:\\work\\other.",
  );
  expect(path.sep).toBe("\\"); // the paths of this file are those of Windows
  pc.opened.push("\\\\server\\share");
  expect(refusal("file_write", { path: "\\\\server\\share\\x.txt" })).toBeUndefined();
});

describe("/undo and /redo", () => {
  const there = "//server/share/x.txt";
  const inFolder = "a.txt";
  it.each([
    ["a file", { path: there }],
    [
      "the new place of a move",
      { path: inFolder, also: { path: there, before: null, after: "b" } },
    ],
    [
      "the old place of a move",
      { path: there, also: { path: inFolder, before: null, after: "b" } },
    ],
  ])("of a saved change that names %s there: left alone, without a look", (_name, place) => {
    const edit = { before: "a", after: "b", reply: beginReply(1, "x"), ...place };
    for (const command of ["undo", "redo"] as const)
      for (const force of [false, true]) {
        const step = stepEditHistory(
          command,
          { undoStack: [edit], redoStack: [edit] },
          { workspaceRoot: "C:\\work\\shop", wholeReply: false, force },
        );
        expect(step?.left[0]?.why).toContain("outside the workspace");
        expect(step?.written).toEqual([]);
      }
    expect(looksThere()).toEqual([]);
  });

  it("the record of a call that nobody was asked about does not look there", async () => {
    const reply = beginReply(1, "x");
    const history = { undoStack: [], redoStack: [], reply: () => reply };
    const { last } = createEditHistoryMiddleware({ workspaceRoot: "C:\\work\\shop", history });
    for (const [name, args] of [
      ["file_write", { path: there, content: "x" }],
      ["file_delete", { path: there }],
      ["file_move", { from: inFolder, to: there }],
    ] as const) {
      const context = { tool: { name, annotations: withBuiltInToolIdentity(name, {}) } };
      await last.wrapToolExecution!(
        { id: "c", name, arguments: args },
        async () => ({ id: "c", name, ok: false, content: "refused" }),
        context as never,
      );
    }
    expect(history.undoStack).toEqual([]);
    expect(looksThere()).toEqual([]);
  });
});
