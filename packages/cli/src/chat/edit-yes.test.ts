/** One yes for edits, new files and renames in a folder, whichever tool makes them. Nothing is written here. */
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocalSandbox, type JsonObject, type ToolApprovalRequest } from "@omega/core";
import { makeChatApproveTool } from "./approval-gate.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";
import { undoKeeps, undoKeepsChange } from "./edit-history-recorder.js";
import { answerToEdit, type FileChange } from "./edit-yes.js";
import { createChatOperatorState } from "./operator-state.js";
import { chatSandboxPolicy } from "./sandbox-policy.js";
import { SessionToolApprovals } from "./session-tool-approvals.js";
import { createPermissionModeSlashCommand } from "./slash-command-composition.js";
import type { ChatConfirmRequest } from "./types.js";

let base: string;
let answers: SessionToolApprovals;
const cards: ChatConfirmRequest[] = [];
let isAllowed = false;
const state = { trusted: false, mode: "default" as "default" | "plan", refused: false };

beforeEach(() => {
  base = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-edit-yes-")));
  for (const file of [
    "work/shop/src/a.js",
    "work/shop/.git/config",
    "Pictures/one.jpg",
    "Pictures/two.jpg",
    "Documents/letter.txt",
  ]) {
    mkdirSync(path.dirname(path.join(base, file)), { recursive: true });
    writeFileSync(path.join(base, file), "x");
  }
  answers = new SessionToolApprovals();
  cards.length = 0;
  Object.assign(state, { trusted: false, mode: "default", refused: false });
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true });
});

function gate(root: string, answer: "session" | "once" = "session") {
  const trust = Object.assign(() => state.trusted && !state.refused, {
    refused: () => state.refused,
  });
  const approve = makeChatApproveTool(
    {
      stdout: { write: () => true },
      sessionToolApprovals: answers,
      confirm: async (request) => {
        cards.push(request);
        if (answer === "session" && request.grants?.includes("session") === true)
          void request.onApprovalScope?.("session");
        return true;
      },
    },
    true,
    new LocalSandbox(chatSandboxPolicy(root, { confineShell: "off" })),
    false,
    () => [],
    (file, isChange) => undoKeeps(root, file, isChange),
    true,
    () => state.mode,
    () => [],
    trust,
  );
  return async (toolName: string, args: JsonObject, callId = "x"): Promise<boolean> => {
    const before = cards.length;
    const request = {
      id: "r",
      callId,
      toolName,
      arguments: args,
      reason: "asks",
      annotations: { destructive: toolName === "file_move" },
    };
    isAllowed = (await approve(asBuiltInCall(request as unknown as ToolApprovalRequest))).approved;
    return cards.length > before;
  };
}

it.each([false, true])(
  "covers edits, new files and renames in the open folder (trusted: %s)",
  async (trusted) => {
    state.trusted = trusted;
    const asks = gate(path.join(base, "work", "shop"));
    expect(await asks("edit_file", { path: "src/a.js", oldString: "x", newString: "y" })).toBe(
      true,
    );
    expect(cards[0]).toMatchObject({
      grants: ["session"],
      yes: { place: "shop", again: "all edits, new files and renames in shop, in this chat" },
    });
    expect(await asks("file_write", { path: "src/b.js", content: "y" })).toBe(false);
    expect(await asks("file_move", { from: "src/a.js", to: "src/c.js" })).toBe(false);
    for (const command of ["touch src/d.js", "cp src/a.js src/e.js", "echo hi > notes.txt"])
      expect(await asks("shell", { command }), command).toBe(false);
  },
);

/** What the card goes by: only a change without both is allowed before its text was read to the end (ApprovalOverlay.tsx). */
it.each([
  ["src/b.js", false, false],
  ["package.json", false, true],
  ["tools/package.json", false, true],
  ["vite.config.ts", false, true],
  ["Dockerfile", false, false],
  ["tools/deploy.sh", false, false],
  ["tsconfig.json", false, false],
  [".vscode/tasks.json", true, false],
  [".github/workflows/x.yml", true, false],
])("says on the card of %s what its text has to be read for", async (file, always, loaded) => {
  const asks = gate(path.join(base, "work", "shop"));
  expect(await asks("file_write", { path: file, content: "y" })).toBe(true);
  const { yes } = cards.at(-1)!;
  expect([yes?.always !== undefined, yes?.loadedAlone === true]).toEqual([always, loaded]);
});

/** A long change is allowed although only its beginning stands on the card, when /undo gives the file back and nobody else can have led to it. */
describe("a change whose beginning is enough for a yes (takesBack)", () => {
  const shop = (): string => path.join(base, "work", "shop");
  const put = (file: string, mode = 0o644): void => {
    mkdirSync(path.dirname(path.join(shop(), file)), { recursive: true });
    writeFileSync(path.join(shop(), file), "x");
    chmodSync(path.join(shop(), file), mode);
  };
  /** What the card of a change says, without a gate around it. */
  const says = (change: FileChange, trustedFolder = true): { takesBack: boolean; loadedAlone: boolean } => {
    const card = answerToEdit(
      {
        root: shop(),
        answers,
        standing: { trustedFolder, fenced: true },
        undoKeeps: (file) => undoKeepsChange(shop(), file),
      },
      change,
    )?.card;
    // Wherever that is so the card begins with the yes for all edits of the chat.
    if (card?.takesBack === true) expect([change, card.chatFirst]).toEqual([change, true]);
    return { takesBack: card?.takesBack === true, loadedAlone: card?.loadedAlone === true };
  };
  const ENOUGH = { takesBack: true, loadedAlone: false };
  const NOT_ENOUGH = { takesBack: false, loadedAlone: false };
  beforeEach(() => answers.nextMessage("add a search"));

  it("stands on the card that the gate makes, for a file that is there and for a new one", async () => {
    state.trusted = true;
    const asks = gate(shop(), "once");
    expect(await asks("edit_file", { path: "src/a.js", oldString: "x", newString: "y" })).toBe(true);
    expect(cards.at(-1)!.yes?.takesBack).toBe(true);
    for (const file of ["src/a.js", "src/new.js", "new/folder/new.js", path.join(shop(), "src/a.js")]) {
      expect(await asks("file_write", { path: file, content: "y" }), file).toBe(true);
      expect(cards.at(-1)!.yes?.takesBack, file).toBe(true);
    }
  });

  it("only in a folder that the person trusts", async () => {
    expect(says({ write: "src/a.js" })).toEqual(ENOUGH);
    expect(says({ write: "src/a.js" }, false)).toEqual(NOT_ENOUGH);
    const asks = gate(shop(), "once");
    expect(await asks("file_write", { path: "src/a.js", content: "y" })).toBe(true);
    expect(cards.at(-1)!.yes?.takesBack).toBeUndefined();
  });

  /** Commands are held in the folder here, as on most computers; `freeCommands` where nothing holds them. */
  const order = (freeCommands = false): readonly unknown[] => {
    const card = answerToEdit(
      {
        root: shop(),
        answers,
        standing: { trustedFolder: true, fenced: true },
        freeCommands,
        undoKeeps: (file) => undoKeepsChange(shop(), file),
      },
      { write: "src/a.js" },
    )?.card;
    return [card?.chatFirst, card?.takesBack, card?.brief];
  };

  it("the yes for all edits stays first until text from the internet comes in", () => {
    expect(order()).toEqual([true, true, "all edits in shop"]);
    answers.facts.noteOutside();
    expect(order()).toEqual([true, undefined, "all edits in shop"]);
    answers.facts.noteFromTheNet();
    expect(order()).toEqual([undefined, undefined, "all edits in shop"]);
  });

  it("the plain yes stands first where the other one allows more than edits, and the card says so", () => {
    expect(order(true)).toEqual([undefined, true, "all edits in shop"]);
  });

  it("a yes for all edits covers a file that programs load, also once text from the internet stands in the chat", async () => {
    state.trusted = true;
    put("package.json");
    const asks = gate(shop(), "session");
    expect(await asks("file_write", { path: "src/a.js", content: "y" })).toBe(true);
    answers.facts.noteFromTheNet();
    expect(await asks("file_write", { path: "package.json", content: '{"scripts":{"test":"x"}}' })).toBe(false);
  });

  it("not once somebody else's text has come in, also not after the next message", async () => {
    state.trusted = true;
    const asks = gate(shop(), "once");
    answers.facts.noteRequest([{ role: "user", content: "add a search" }]);
    expect(await asks("file_write", { path: "src/a.js", content: "y" })).toBe(true);
    expect(cards.at(-1)!.yes?.takesBack).toBe(true);
    answers.facts.noteOutside();
    for (const message of [undefined, "now add a footer", "and a header"]) {
      if (message !== undefined) answers.nextMessage(message);
      expect(await asks("file_write", { path: "src/a.js", content: "y" })).toBe(true);
      expect([message, cards.at(-1)!.yes?.takesBack]).toEqual([message, undefined]);
    }
  });

  /** /undo is asked about the file as it is when the card is made. */
  it("only when /undo holds the file: not through a link, no folder, nothing in .git, nothing over 64 MB", () => {
    put("src/deep/b.js");
    symlinkSync("a.js", path.join(shop(), "src/link.js"));
    symlinkSync("src", path.join(shop(), "current"));
    symlinkSync(path.join(base, "Documents"), path.join(shop(), "letters"));
    put("large.csv");
    truncateSync(path.join(shop(), "large.csv"), 64 * 1024 * 1024 + 1); // no byte of it is written
    const held = ["src/a.js", "./src/a.js", "src/deep/b.js", "src/new.js", "new/folder/new.js"];
    const notHeld = [
      "src/link.js",
      "current/a.js",
      "current/deep/b.js",
      "current/new.js",
      "letters/letter.txt",
      "letters/new.txt",
      "../../Documents/letter.txt",
      "src",
      "large.csv",
      ".git/config",
      ".git/new",
    ];
    for (const file of held) {
      expect([file, undoKeepsChange(shop(), file)]).toEqual([file, true]);
      expect([file, says({ write: file })]).toEqual([file, ENOUGH]);
    }
    for (const file of notHeld) {
      expect([file, undoKeepsChange(shop(), file)]).toEqual([file, false]);
      expect([file, says({ write: file }).takesBack]).toEqual([file, false]);
    }
  });

  it("looks at the file anew for each card", () => {
    expect(says({ write: "src/a.js" })).toEqual(ENOUGH);
    truncateSync(path.join(shop(), "src/a.js"), 64 * 1024 * 1024 + 1);
    expect(says({ write: "src/a.js" })).toEqual(NOT_ENOUGH);
  });

  it.each([
    "package.json",
    "apps/web/package.json",
    "justfile",
    "Taskfile.yml",
    "Gemfile",
    "build.gradle.kts",
    "pom.xml",
    "CMakeLists.txt",
    "pyproject.toml",
    "tox.ini",
    "Dockerfile",
    "Dockerfile.dev",
    "docker-compose.yml",
    "compose.prod.yaml",
    "Shop.csproj",
    "Procfile",
    "deploy.sh",
    "package-lock.json",
    "yarn.lock",
    "docs/SKILL.md",
    ".eslintrc.cjs",
  ])("never for %s, which something runs or obeys by itself", (file) => {
    expect(says({ write: file }).takesBack, "new").toBe(false);
    put(file);
    expect(says({ write: file }).takesBack, "there").toBe(false);
  });

  it.each(["src/build.ts", "builder.py", "lockfile.md", "module.ts", "src/service.ts", "README.md", "styles.css", "config.json", "index.html"])(
    "but for %s",
    (file) => {
      expect(says({ write: file }), "new").toEqual(ENOUGH);
      put(file);
      expect(says({ write: file }), "there").toEqual(ENOUGH);
    },
  );

  it.skipIf(process.platform === "win32")("never for a file with the right to be run", () => {
    put("tools/release", 0o755);
    expect(says({ write: "tools/release" })).toEqual(NOT_ENOUGH);
    chmodSync(path.join(shop(), "tools/release"), 0o644);
    expect(says({ write: "tools/release" })).toEqual(ENOUGH);
  });

  it("never for what is asked about each time, and not for a new name or a copy", () => {
    for (const file of ["AGENTS.md", ".npmrc", ".github/workflows/x.yml", "node_modules/a/index.js", "vendor/a.js"])
      expect([file, says({ write: file }).takesBack]).toEqual([file, false]);
    for (const copy of [false, true])
      expect(says({ from: "src/a.js", to: "src/c.js", copy }).takesBack).toBe(false);
  });
});

it.each([".git/hooks/pre-commit", ".omega/settings.json"])(
  "refuses a change to %s without a card",
  async (file) => {
    const asks = gate(path.join(base, "work", "shop"));
    expect(await asks("file_write", { path: file, content: "y" })).toBe(false);
    expect(isAllowed).toBe(false);
  },
);

it("asks each time about files that steer Omega or start by themselves, deletes, and a file that would be replaced", async () => {
  const asks = gate(path.join(base, "work", "shop"));
  await asks("file_write", { path: "src/b.js", content: "y" });
  for (const file of [
    "AGENTS.md",
    ".npmrc",
    ".github/workflows/ci.yml",
    "node_modules/a/index.js",
  ]) {
    for (let time = 0; time < 2; time += 1)
      expect(await asks("file_write", { path: file, content: "y" }), file).toBe(true);
    expect(cards.at(-1)).toMatchObject({ grants: [], yes: { always: expect.any(String) } });
  }
  expect(await asks("file_delete", { path: "src/a.js" })).toBe(true);
  expect(await asks("file_move", { from: "src/a.js", to: "src/a.txt" })).toBe(true);
  expect(await asks("file_move", { from: "src/a.js", to: "src/new.js", overwrite: true })).toBe(
    true,
  );
  expect(await asks("shell", { command: "echo hi > src/a.js" })).toBe(true);
});

it("covers the folder on the card, and no other one, when the home folder is open", async () => {
  vi.stubEnv("HOME", base);
  const asks = gate(base);
  expect(await asks("file_move", { from: "Pictures/one.jpg", to: "Pictures/beach-1.jpg" })).toBe(
    true,
  );
  expect(cards[0]!.yes).toMatchObject({
    place: "Pictures",
    again: "all edits, new files and renames in Pictures, in this chat",
  });
  expect(await asks("file_move", { from: "Pictures/two.jpg", to: "Pictures/beach-2.jpg" })).toBe(
    false,
  );
  expect(await asks("file_write", { path: "Documents/letter.txt", content: "y" })).toBe(true);
  expect(await asks("file_write", { path: "work/shop/src/a.js", content: "y" })).toBe(true);
  expect(cards.at(-1)!.yes!.place).toBe("work/shop");
  for (const file of ["list.txt", ".profile", "Library/a.txt"]) {
    expect(await asks("file_write", { path: file, content: "y" }), file).toBe(true);
    expect(cards.at(-1)!.grants, file).toEqual([]);
  }
});

it("does not change the mode, and ends with /mode default", async () => {
  const chat = createChatOperatorState(undefined);
  chat.approvedToolCalls = answers;
  const asks = gate(path.join(base, "work", "shop"));
  await asks("file_write", { path: "src/b.js", content: "y" });
  expect(chat.permissionMode).toBe("default");
  void createPermissionModeSlashCommand({ stdout: { write: () => true } }, false, chat).run(
    "/mode auto-edit",
    undefined,
  );
  expect(answers.editFolders).toHaveLength(1);
  void createPermissionModeSlashCommand({ stdout: { write: () => true } }, false, chat).run(
    "/mode default",
    undefined,
  );
  expect(await asks("file_write", { path: "src/b.js", content: "z" })).toBe(true);
});

it("does not count in plan mode, or after the person refused a team's changes", async () => {
  const asks = gate(path.join(base, "work", "shop"));
  await asks("file_write", { path: "src/b.js", content: "y" });
  state.refused = true;
  expect(await asks("file_write", { path: "src/b.js", content: "z" })).toBe(true);
  expect(cards.at(-1)!.grants).toEqual([]);
  state.refused = false;
  state.mode = "plan";
  const before = cards.length;
  await asks("file_write", { path: "src/b.js", content: "z" });
  expect(cards).toHaveLength(before);
});

it("shows the renames of one reply on one card, and yes means exactly these files", async () => {
  vi.stubEnv("HOME", base);
  const asks = gate(base, "once");
  const move = (id: string, name: string, more: JsonObject = {}) => ({
    id,
    name: "file_move",
    arguments: { from: `Pictures/${name}.jpg`, to: `Pictures/beach-${name}.jpg`, ...more },
  });
  const reply = [move("a", "one"), move("b", "two"), move("c", "one", { overwrite: true })];
  answers.facts.noteReply(reply);
  expect(await asks("file_move", reply[0]!.arguments, "a")).toBe(true);
  expect(cards[0]).toMatchObject({
    command:
      "Pictures/one.jpg -> Pictures/beach-one.jpg\nPictures/two.jpg -> Pictures/beach-two.jpg",
    yes: { title: "rename 2 files", place: "Pictures", once: "yes, both", about: "files" },
  });
  expect(await asks("file_move", { ...reply[1]!.arguments, to: "Pictures/other.jpg" }, "b")).toBe(
    true,
  ); // not what stood on the card
  answers.facts.noteReply(reply);
  expect(await asks("file_move", reply[0]!.arguments, "a")).toBe(true);
  expect(await asks("file_move", reply[1]!.arguments, "b")).toBe(false);
  expect(await asks("file_move", reply[1]!.arguments, "b")).toBe(true); // one yes, one run
  expect(await asks("file_move", reply[2]!.arguments, "c")).toBe(true);
});
