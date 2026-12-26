/** "session" on the card of a command: it covers the line that stood on the card, and no other one. */
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocalSandbox, type JsonObject, type ToolApprovalRequest } from "@omega/core";
import { makeChatApproveTool } from "./approval-gate.js";
import { loadApprovalRules, saveApprovalRule } from "./approval-rules.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";
import { askingAsLane, type LaneApprovalScope } from "./lane-approval-origin.js";
import { createChatOperatorState } from "./operator-state.js";
import { createSafetyControlSlashCommands } from "./safety-controls-surface.js";
import { copyPermissions, readPermissionCommand } from "./session-permissions.js";
import { SessionToolApprovals } from "./session-tool-approvals.js";
import { createPermissionModeSlashCommand } from "./slash-command-composition.js";
import type { ChatConfirmRequest } from "./types.js";

let folder: string;
let answers: SessionToolApprovals;
const cards: ChatConfirmRequest[] = [];
const state = { trusted: true, typed: [] as string[] };
let run: (command: string, args?: string[], more?: JsonObject) => Promise<string | undefined>;
let approve: ReturnType<typeof makeChatApproveTool>;

const io = () => ({
  stdout: { write: () => true },
  sessionToolApprovals: answers,
  confirm: async (request: ChatConfirmRequest) => {
    cards.push(request);
    void request.onApprovalScope?.("session");
    return true;
  },
});

beforeEach(() => {
  folder = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-command-yes-")));
  mkdirSync(path.join(folder, "other"));
  answers = new SessionToolApprovals();
  cards.length = 0;
  Object.assign(state, { trusted: true, typed: [] });
  approve = makeChatApproveTool(
    io(),
    true,
    new LocalSandbox({ mode: "local", root: folder, inheritEnv: false }),
    false,
    () => state.typed,
    undefined,
    true,
    () => "default",
    () => [],
    () => state.trusted,
  );
  run = async (command, args, more = {}) => {
    const request = {
      id: "r",
      callId: "c",
      toolName: "terminal_exec",
      arguments: { command, ...(args === undefined ? {} : { args }), ...more },
      reason: "asks",
    } as unknown as ToolApprovalRequest;
    return (await approve(asBuiltInCall(request))).reason;
  };
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(folder, { recursive: true, force: true });
});

describe("a yes for the chat to one command", () => {
  it("holds for the same line, however the tool is given it", async () => {
    await run("chmod", ["777", "left-pad"]);
    expect(cards).toHaveLength(1);
    expect(await run("chmod", ["777", "left-pad"])).toContain("Session approval matched");
    expect(await run("chmod 777 left-pad")).toContain("Session approval matched");
    expect(cards).toHaveLength(1);
    expect(answers.commands).toEqual(["chmod 777 left-pad"]);
  });

  it("does not hold for a longer line", async () => {
    await run("chmod 777 left-pad");
    await run("chmod 777 left-pad lodash");
    await run("git push");
    await run("git push origin main");
    expect(cards.map(({ command }) => command)).toEqual([
      "chmod 777 left-pad",
      "chmod 777 left-pad lodash",
      "git push",
      "git push origin main",
    ]);
  });

  it("does not hold in another folder or with other input", async () => {
    await run("chmod 777 left-pad");
    await run("chmod 777 left-pad", undefined, { cwd: "other" });
    await run("chmod 777 left-pad", undefined, { stdin: "yes\n" });
    expect(cards).toHaveLength(3);
    expect(await run("chmod 777 left-pad", undefined, { cwd: "./other" })).toContain(
      "Session approval matched",
    );
  });

  it("is not a prefix of /approve, which still covers the longer lines", async () => {
    await run("chmod 777 left-pad");
    expect(state.typed).toEqual([]);
    state.typed = ["chmod 777"];
    expect(await run("chmod 777 lodash")).toContain("Session approval matched 'chmod 777'");
    expect(cards).toHaveLength(1);
  });

  it("does not count once trust is taken back, and counts again with it", async () => {
    await run("chmod 777 left-pad");
    state.trusted = false;
    await run("chmod 777 left-pad");
    state.trusted = true;
    await run("chmod 777 left-pad");
    expect(cards).toHaveLength(2);
  });

  it("given to a lane, stays with that lane and covers its line only", async () => {
    const lane = {
      io: io(),
      isTty: true,
      confirm: (confirm) => confirm,
      answers: new SessionToolApprovals(),
      orchestration: { approved: false },
      grants: new WeakSet(),
    } as LaneApprovalScope;
    await askingAsLane(lane, () => run("chmod 777 left-pad"));
    await askingAsLane(lane, () => run("chmod 777 left-pad"));
    expect(cards).toHaveLength(1);
    await askingAsLane(lane, () => run("chmod 777 left-pad lodash"));
    await run("chmod 777 left-pad");
    expect(cards).toHaveLength(3);
    expect(lane.answers.commands).toHaveLength(2);
  });
});

describe("the lists", () => {
  it("name and count every kind of answer, and say what ends them", () => {
    const chat = createChatOperatorState(undefined);
    chat.approvedToolCalls = answers;
    const standing = { trustedFolder: true, fenced: true };
    const npmTest = { name: "npm test", place: folder, ranIn: folder, print: "1" };
    answers.familiesOnCard([npmTest], standing)();
    answers.editsOnCard(folder, standing)();
    answers.pagesOnCard(standing, true)();
    const list = typed("/approve list", chat);
    expect(list).toContain("3 session approvals");
    expect(list).toContain('"npm test" with plain options, in ');
    expect(list).not.toContain("exactly");
    expect(list).toContain("/approve clear ends them all");
    expect(typed("/approve list --json", chat)).toMatch(/"approvals": ?3/u);
    expect(typed("/approve clear", chat)).toMatch(/cleared\W+3/u);
  });

  const typed = (line: string, chat: ReturnType<typeof createChatOperatorState>): string => {
    const out: string[] = [];
    const commands = createSafetyControlSlashCommands<undefined>({
      io: {
        stdout: {
          write: (text: string) => {
            out.push(text);
            return true;
          },
        },
      },
      json: false,
      workspaceRoot: folder,
      state: chat,
    });
    void commands.find(({ name }) => name === (/^\/permissions revoke/u.exec(line)?.[0] ?? "/approve"))!.run(line, undefined);
    return out.join("");
  };

  describe("/approve revoke", () => {
    const standing = { trustedFolder: true, fenced: true };
    const yesTo = (...names: string[]): ReturnType<typeof createChatOperatorState> => {
      const chat = createChatOperatorState(undefined);
      chat.approvedToolCalls = answers;
      answers.familiesOnCard(
        names.map((name) => ({ name, place: folder, ranIn: folder, print: "1" })),
        standing,
      )();
      return chat;
    };

    it("ends the yes for a script and says what still stands", () => {
      const chat = yesTo("npm test", "npm run lint");
      answers.editsOnCard(folder, standing)();
      const said = typed("/approve revoke npm test", chat);
      expect(said).toContain('Your yes to "npm test" no longer counts.');
      expect(said).toMatch(
        /Still allowed in this chat: "npm run lint" with plain options, .*; edits, new files and renames in .*\/approve clear ends all of it\./u,
      );
      expect(answers.commands).toEqual(["npm run lint"]);
      expect(answers.editFolders).toEqual([folder]);
    });

    it.each(["npm t", "npm run test", "CI=1 npm test -- a.test.js", '"npm test"'])(
      "knows the script in %s",
      (words) => {
        writeFileSync(path.join(folder, "package.json"), '{"scripts":{"test":"vitest run"}}');
        const chat = yesTo("npm test");
        expect(typed(`/approve revoke ${words}`, chat)).toContain('Your yes to "npm test" no');
        expect(answers.commands).toEqual([]);
      },
    );

    it("ends the yes for one line, also for a longer one that has the command in it", async () => {
      const chat = yesTo();
      await run("chmod 777 left-pad");
      expect(typed("/approve revoke chmod 777 left-pad", chat)).toContain(
        'Your yes to "chmod 777 left-pad" no longer counts.',
      );
      await run("chmod 777 left-pad");
      expect(cards).toHaveLength(2);
      answers.commandOnCard("k", "npm test && npm run lint", standing)();
      typed("/approve revoke npm test", chat);
      expect(answers.commands).toEqual(["chmod 777 left-pad"]);
    });

    it("ends what /approve allowed, also when it covers more", () => {
      const chat = yesTo();
      chat.approvedCommandPrefixes.push("chmod", "cargo build");
      expect(typed("/approve revoke chmod 777 left-pad --json", chat)).toMatch(
        /"removed": ?1,\s*"approvals": ?1/u,
      );
      expect(chat.approvedCommandPrefixes).toEqual(["cargo build"]);
    });

    it("ends the yes for one file outside the folder, by its path or its name", () => {
      const chat = yesTo("npm test");
      for (const words of ["/srv/notes/todo.txt", '"/srv/notes/todo.txt"', "todo.txt"]) {
        answers.outside.allowForChat("/srv/notes/todo.txt");
        expect(typed(`/approve revoke ${words}`, chat)).toContain(
          'Your yes to "/srv/notes/todo.txt" no longer counts.',
        );
        expect(answers.outside.files).toEqual([]);
      }
      expect(answers.commands).toEqual(["npm test"]);
      // Two files of that name: it ends none of them and names both.
      answers.outside.allowForChat("/srv/notes/todo.txt");
      answers.outside.allowForChat("/srv/other/todo.txt");
      const said = typed("/approve revoke todo.txt", chat);
      expect(said).toContain(
        'Nothing was taken back: 2 files have the name "todo.txt", so give the path of the one you mean.',
      );
      expect(said).toContain("the one file /srv/notes/todo.txt; changes to the one file /srv/other");
      typed("/approve revoke other/todo.txt", chat);
      expect(answers.outside.files).toEqual(["/srv/notes/todo.txt"]);
    });

    it("says it when no yes covers the words, and takes nothing back", () => {
      const chat = yesTo("npm test");
      const said = typed("/approve revoke npm run build", chat);
      expect(said).toContain('Nothing was taken back: no yes covers "npm run build".');
      expect(said).toContain('Still allowed in this chat: "npm test" with plain options');
      expect(answers.commands).toEqual(["npm test"]);
    });

    it("takes a row of /approve list as it stands there, and leaves the others", () => {
      const chat = yesTo("npm test");
      chat.approvedCommandPrefixes.push("cargo build");
      answers.commandOnCard("k", "chmod 777 left-pad", standing)();
      answers.editsOnCard(folder, standing)();
      answers.pagesOnCard(standing, true)();
      answers.onCard(
        "tool:notes_add#sha256:1",
        { toolName: "notes_add", arguments: {} } as unknown as ToolApprovalRequest,
        true,
      )();
      const rows = (): string[] =>
        [...typed("/approve list", chat).matchAll(/^ {4}- (.*)$/gmu)].map(([, row]) => row!);
      const all = rows();
      expect(all).toHaveLength(6);
      for (const [at, row] of all.entries()) {
        expect(typed(`/approve revoke ${row}`, chat)).toContain("no longer counts.");
        expect(rows()).toEqual(all.slice(at + 1));
      }
    });

    describe("a saved answer", () => {
      const script = `npm test * @/srv/shop #${"a".repeat(64)}`;
      const ids = (): number[] => loadApprovalRules(folder).rules.map(({ id }) => id);
      beforeEach(() => {
        vi.stubEnv("OMEGA_HOME", path.join(folder, "omega"));
        const save = (pattern: string, kind: "command-prefix" | "exact-command"): unknown =>
          saveApprovalRule({ workspaceRoot: folder, kind, pattern, sessionId: "s" });
        save(script, "command-prefix");
        save("chmod 777 left-pad", "exact-command");
        save(`tool:notes_add#sha256:${"b".repeat(64)}`, "exact-command");
      });

      it("ends with the one of the chat", () => {
        const chat = yesTo("npm test");
        const said = typed("/approve revoke npm test", chat);
        expect(said).toContain(
          'Your yes to "npm test" no longer counts, in this chat and in later ones.',
        );
        expect(ids()).toEqual([2, 3]);
        expect(JSON.parse(typed("/approve revoke chmod 777 left-pad --json", chat))).toMatchObject({
          approve: {
            removed: 1,
            removedForLaterChats: ["chmod 777 left-pad"],
            sessionOnly: false,
            persistent: true,
          },
        });
        expect(typed("/approve revoke cargo build", chat)).toContain("Nothing was taken back");
        expect(ids()).toEqual([3]);
        expect(typed("/approve revoke notes_add", chat)).toContain('Your yes to "notes_add" no');
        expect(ids()).toEqual([]);
      });

      it("goes only by its whole command, and is counted by /approve list", () => {
        const chat = yesTo("npm test", "npm run lint");
        const said = typed("/approve revoke npm", chat);
        expect(said).toContain('Your yes to "npm run lint" and "npm test" no longer counts.\n');
        expect(said).toContain(
          'Still saved for later chats: "npm test" (/permissions revoke 1 ends it).',
        );
        expect(ids()).toEqual([1, 2, 3]);
        expect(typed("/approve revoke npm", chat)).toContain(
          'Nothing was taken back: no yes in this chat covers "npm".',
        );
        expect(typed("/approve list", chat)).toContain(
          "no session command approvals.\n  3 answers are saved for later chats too: /permissions rules",
        );
        expect(typed("/approve clear", chat)).toMatch(
          /approve: .*cleared=0.*\n(?: {2}workflow.*\n)? {2}3 answers are saved for later chats too: \/permissions rules\n$/u,
        );
        expect(ids()).toEqual([1, 2, 3]);
      });

      it("stays when the command is only tried on a copy of the chat", () => {
        const chat = yesTo("npm test");
        const tried = readPermissionCommand("/approve revoke npm test", chat, {
          workspaceRoot: folder,
          env: process.env,
        });
        expect(tried?.after.approvedToolCalls.commands).toEqual([]);
        expect(answers.commands).toEqual(["npm test"]);
        expect(ids()).toEqual([1, 2, 3]);
      });

      it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
        "is named when it cannot be taken out",
        () => {
          const store = path.join(folder, ".omega");
          chmodSync(store, 0o500);
          const said = typed("/approve revoke npm test", yesTo("npm test"));
          chmodSync(store, 0o700);
          expect(said).toContain('Your yes to "npm test" no longer counts.\n');
          expect(said).toContain(
            'Still saved for later chats: "npm test" (/permissions revoke 1 ends it).',
          );
        },
      );

      it("taken back by its number, ends the one of the chat too", () => {
        const chat = yesTo("npm test", "npm run lint");
        expect(typed("/permissions revoke 1", chat)).toMatch(
          /revoked rule #1 — "npm test" prompts again · 2 rules remain\n {2}Your yes to it in this chat ended with it\./u,
        );
        expect(answers.commands).toEqual(["npm run lint"]);
        expect(typed("/permissions revoke 2", chat)).not.toContain("Your yes to it");
      });
    });

    it("/mode default says which yes it ends, and what still stands", () => {
      const chat = yesTo("npm test");
      answers.editsOnCard(folder, standing)();
      const out: string[] = [];
      const stdout = { write: (text: string) => out.push(text) > 0 };
      const mode = createPermissionModeSlashCommand<undefined>({ stdout }, false, chat);
      void mode.run("/mode default", undefined);
      expect(out.join("")).toMatch(
        /mode → default .*\n {2}Your yes to "edits, new files and renames in .*" no longer counts\.\n {2}Still allowed in this chat: "npm test"/u,
      );
      out.length = 0;
      void mode.run("/mode default", undefined);
      expect(out.join("")).not.toContain("no longer counts");
    });

    it("says that full access still asks nothing", () => {
      const chat = yesTo("npm test");
      expect(typed("/approve revoke npm test", chat)).not.toContain("Full access");
      chat.permissionMode = "full-access";
      expect(typed("/approve revoke npm test", chat)).toContain(
        "Full access is on, so commands still run without a question; /mode default ends that.",
      );
    });
  });

  it("/approve names the command, and /approve clear ends the answer", async () => {
    const chat = createChatOperatorState(undefined);
    chat.approvedToolCalls = answers;
    await run("chmod 777 left-pad");
    expect(copyPermissions(chat).approvedToolCalls.commands).toEqual(["chmod 777 left-pad"]);
    expect(typed("/approve list", chat)).toContain("exactly: chmod 777 left-pad");
    expect(typed("/approve clear", chat)).toContain("cleared");
    expect(typed("/approve list", chat)).toContain("no session command approvals");
    await run("chmod 777 left-pad");
    expect(cards).toHaveLength(2);
  });
});
