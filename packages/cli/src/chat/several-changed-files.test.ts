/** Edits of several files in one answer are one question, and its yes is for exactly these edits of the files as they stood on the card. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { JsonObject, ToolCall } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HELD } from "./held-kinds.js";
import { SessionToolApprovals } from "./session-tool-approvals.js";
import { saidOfChangeWithOthers, severalChangedFiles } from "./several-changed-files.js";
import type { Where } from "./several-new-files.js";

let base: string;
let shop: string;
let answers: SessionToolApprovals;
const at = (name: string): string => path.join(shop, name);
const save = (name: string, text: string): void => {
  mkdirSync(path.dirname(at(name)), { recursive: true });
  writeFileSync(at(name), text);
};
const where = (more: Partial<Where> = {}): Where => ({
  root: shop,
  answers,
  standing: { trustedFolder: true, fenced: true },
  undoKeeps: () => true,
  level: "default",
  asksAlone: () => false,
  ...more,
});
const edit = (id: string, file: string, more: JsonObject = {}): ToolCall => ({
  id,
  name: "edit_file",
  arguments: { path: file, oldString: "oldName", newString: "newName", ...more },
});
const THREE = [edit("1", "a.js"), edit("2", "src/b.js"), edit("3", "c.js")];
/** The card for the first call of an answer. */
const card = (reply: readonly ToolCall[], more: Partial<Where> = {}, rows?: number) => {
  answers.facts.noteReply(reply);
  return severalChangedFiles(where(more), reply[0]!.id, reply[0]!.arguments, "edit_file", rows);
};
const said = (call: ToolCall, more: Partial<Where> = {}) =>
  saidOfChangeWithOthers(where(more), call.id, call.arguments);

beforeEach(() => {
  base = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-changed-files-")));
  shop = path.join(base, "shop");
  for (const name of ["a.js", "src/b.js", "c.js"]) save(name, "one\ncall(oldName);\nthree\n");
  answers = new SessionToolApprovals();
  answers.nextMessage("rename oldName to newName everywhere");
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

describe("edits of several files in one answer", () => {
  it("are one card with a list and the change of each under its name", () => {
    const several = card(THREE)!;
    expect(several.card).toMatchObject({
      title: "edit 3 files",
      once: "yes, all 3",
      place: "shop",
      marksYes: true,
      files: [
        { name: "a.js", lines: 2 },
        { name: "src/b.js", lines: 2 },
        { name: "c.js", lines: 2 },
      ],
    });
    for (const name of ["a.js", "src/b.js", "c.js"])
      expect(several.detail).toContain(`@@ edit ${name} @@\n`);
    expect(several.detail.match(/^-call\(oldName\);$/gmu)).toHaveLength(3);
    expect(several.detail.match(/^\+call\(newName\);$/gmu)).toHaveLength(3);
  });

  it("one yes covers each of the others once", () => {
    card(THREE)!.answered(true);
    expect([said(THREE[1]!), said(THREE[2]!), said(THREE[1]!)]).toEqual(["yes", "yes", undefined]);
  });

  it("one no is a no to all of them", () => {
    card(THREE)!.answered(false);
    expect([said(THREE[1]!), said(THREE[2]!)]).toEqual(["no", "no"]);
  });

  it("both kinds of group are on in this version", () => {
    expect(HELD).toMatchObject({ newFiles: true, changedFiles: true });
  });
});

describe("a yes does not count", () => {
  it.each<[string, () => Partial<Where> | void, ToolCall?]>([
    [
      "when the file was changed meanwhile, also elsewhere in it",
      () => save("src/b.js", "mine\ncall(oldName);\nthree\n"),
    ],
    ["when the file is gone", () => rmSync(at("src/b.js"))],
    [
      "when the folder is trusted no longer",
      () => ({ standing: { trustedFolder: false, fenced: true } }),
    ],
    ["at another level", () => ({ level: "plan" })],
    ["for another text", () => undefined, edit("2", "src/b.js", { newString: "evil" })],
    [
      "for each place, when the card showed one",
      () => undefined,
      edit("2", "src/b.js", { replaceAll: true }),
    ],
  ])("%s", (_when, happens, call = THREE[1]!) => {
    card(THREE)!.answered(true);
    expect(said(call, happens() ?? {})).toBeUndefined();
  });

  it("after the person's next message", () => {
    card(THREE)!.answered(true);
    answers.nextMessage("go on");
    expect(said(THREE[1]!)).toBeUndefined();
  });
});

describe("a file has a question of its own, and ends the group", () => {
  it.each<[string, () => ToolCall]>([
    ["when the edit does not fit it", () => edit("2", "src/b.js", { oldString: "not there" })],
    ["when the edit changes nothing", () => edit("2", "src/b.js", { newString: "oldName" })],
    ["when it does not exist", () => edit("2", "new.js")],
    [
      "outside the folder",
      () => (writeFileSync(path.join(base, "other.js"), "oldName\n"), edit("2", "../other.js")),
    ],
    ["behind a link", () => (symlinkSync(at("c.js"), at("link.js")), edit("2", "link.js"))],
    ["when its path begins with the home folder", () => edit("2", "~/notes.js")],
    ["in a hidden folder", () => (save(".github/x.yml", "oldName\n"), edit("2", ".github/x.yml"))],
    [
      "when it tells Omega what to do",
      () => (save("AGENTS.md", "oldName\n"), edit("2", "AGENTS.md")),
    ],
    [
      "when programs load it by themselves",
      () => (save("package.json", '{"name":"oldName"}\n'), edit("2", "package.json")),
    ],
    [
      "with a secret in it",
      () => (
        save(
          "k.js",
          `oldName\nkey = "${["sk-proj-", "Ab3dEf6hIj9kLm2nOp5q".repeat(2)].join("")}"\n`,
        ),
        edit("2", "k.js")
      ),
    ],
    [
      "with a sign in the file that nobody sees",
      () => (save("h.js", "oldName\na\u202eb\n"), edit("2", "h.js")),
    ],
    ["when it is the same file", () => edit("2", "./a.js")],
    ["with an argument that the card does not show", () => edit("2", "src/b.js", { mode: "x" })],
  ])("%s", (_why, second) => {
    expect(card([THREE[0]!, second(), THREE[2]!])).toBeUndefined();
  });

  it("when a rule asks about it", () => {
    const asksAlone = (args: JsonObject): boolean => args["path"] === "src/b.js";
    expect(card(THREE, { asksAlone })).toBeUndefined();
  });

  it("when another call stands between them, or two have one id", () => {
    const read: ToolCall = { id: "r", name: "file_read", arguments: { path: "c.js" } };
    expect(card([THREE[0]!, read, THREE[1]!])).toBeUndefined();
    expect(card([THREE[0]!, { ...THREE[1]!, id: "1" }])).toBeUndefined();
  });

  it("when somebody else's text stands in the chat, or nobody trusts the folder", () => {
    expect(card(THREE, { standing: { trustedFolder: false, fenced: true } })).toBeUndefined();
    answers.facts.noteOutside();
    expect(card(THREE)).toBeUndefined();
  });

  it("when the window is too low for the names", () => {
    expect(card(THREE, {}, 15)).toBeUndefined();
    expect(card(THREE, {}, 16)).toBeDefined();
  });
});

it("twelve files are one question, and no Enter alone says yes to more than six", () => {
  const many = Array.from({ length: 14 }, (_, nth) => edit(`${nth}`, `page-${nth}.js`));
  for (const { arguments: args } of many) save(String(args["path"]), "oldName\n");
  const several = card(many)!;
  expect(several.files).toHaveLength(12);
  expect(several.card.marksYes).toBeUndefined();
  expect(card(many.slice(0, 6))!.card.marksYes).toBe(true);
});
