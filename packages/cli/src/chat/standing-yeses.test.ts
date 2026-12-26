import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loadApprovalRules, saveApprovalRule } from "./approval-rules.js";
import { familyRule } from "./kept-families.js";
import { createChatOperatorState } from "./operator-state.js";
import { endStandingYes, standingYeses } from "./take-back-yes.js";

let workspaceRoot: string;
beforeEach(() => {
  workspaceRoot = realpathSync.native(mkdtempSync(path.join(tmpdir(), "omega-standing-yes-")));
  vi.stubEnv("OMEGA_HOME", path.join(workspaceRoot, "home"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(workspaceRoot, { recursive: true, force: true });
});

const chat = () => ({ workspaceRoot, state: createChatOperatorState(undefined) });
const words = (of: ReturnType<typeof chat>): readonly string[] =>
  standingYeses(of).map((yes) => `${yes.words}${yes.later ? " (later too)" : ""}`);

it("lists every yes of the chat and the saved ones, and each line ends exactly its own", () => {
  const one = chat();
  expect(words(one)).toEqual([]);
  const here = { trustedFolder: true, fenced: false };
  one.state.approvedCommandPrefixes.push("cargo build");
  one.state.approvedToolCalls.editsOnCard(workspaceRoot, here)();
  one.state.approvedToolCalls.pagesOnCard(here, true)();
  one.state.approvedToolCalls.allowComputer("build-box");
  one.state.approvedToolCalls.helpers.approved = true; // "yes, and don't ask again about helpers in this chat"
  saveApprovalRule({ workspaceRoot, pattern: "make docs", sessionId: "s" });
  const all = standingYeses(one);
  expect(all).toHaveLength(6);
  expect(words(one)).toEqual(
    expect.arrayContaining([
      "commands that begin with cargo build",
      "searches and public pages",
      "helpers that work on a task",
      `edits, new files and renames in ${path.basename(workspaceRoot)}`,
      "make docs (later too)",
    ]),
  );
  // One after the other: each ends its own line and no other one.
  for (const [at, yes] of all.entries()) {
    expect(endStandingYes(one, yes)).toBe(
      `Your yes to ${yes.words} no longer counts${yes.later ? ", in this chat and in later ones" : ""}.`,
    );
    expect(standingYeses(one).map(({ named }) => named)).toEqual(
      all.slice(at + 1).map(({ named }) => named),
    );
  }
  expect(loadApprovalRules(workspaceRoot).rules).toEqual([]);
  expect(one.state.approvedToolCalls.helpers.approved).toBe(false);
});

it("shows an answer that holds here and in later chats once, and a wider one beside it", () => {
  const one = chat();
  saveApprovalRule({ workspaceRoot, pattern: "make docs", sessionId: "s" });
  vi.spyOn(one.state.approvedToolCalls, "allowed", "get").mockReturnValue(["exactly: make docs"]);
  expect(words(one)).toEqual(["make docs (later too)"]);
  vi.restoreAllMocks();
  one.state.approvedCommandPrefixes.push("make docs");
  expect(words(one)).toEqual(["commands that begin with make docs", "make docs (later too)"]);
  // Both are yeses to this command, so taking back the first ends both, and the sentence says so.
  expect(endStandingYes(one, standingYeses(one)[0]!)).toMatch(/in this chat and in later ones/u);
  expect(words(one)).toEqual([]);
});

it("names everything that a short command takes with it", () => {
  const one = chat();
  one.state.approvedCommandPrefixes.push("npm", "npm run lint", "make");
  expect(endStandingYes(one, standingYeses(one)[0]!)).toMatch(
    /"npm".*"npm run lint" no longer counts/u,
  );
  expect(words(one)).toEqual(["commands that begin with make"]);
});

it("says a command as a person calls it, and what it does not cover only where that is so", () => {
  const one = chat();
  const web = path.join(workspaceRoot, "web");
  const allowed = [
    `"npm test" with plain options, in ${workspaceRoot}`,
    `"npm run dev" with plain options, in ${web}`,
    "exactly: git push origin main",
    "work_note (this exact tool call)",
  ];
  vi.spyOn(one.state.approvedToolCalls, "allowed", "get").mockReturnValue(allowed);
  expect(standingYeses(one).map(({ words: said, narrow }) => [said, narrow])).toEqual([
    ["npm test", undefined],
    ["npm run dev", "in web"],
    ["git push origin main", "exactly as it was asked"],
    ["work_note", "exactly as it was asked"],
  ]);
});

// On Windows a yes to such a command ends with the chat (kept-families.ts), so there is no saved one to tell from it.
it.skipIf(process.platform === "win32")("tells a yes for an inner folder from one for the open folder, also when both have the same name", () => {
  const open = path.join(workspaceRoot, "web");
  mkdirSync(path.join(open, "web"), { recursive: true });
  const one = { workspaceRoot: open, state: createChatOperatorState(undefined) };
  vi.spyOn(one.state.approvedToolCalls, "allowed", "get").mockReturnValue([
    `"npm run dev" with plain options, in ${open}`,
  ]);
  const inner = path.join(open, "web");
  const pattern = familyRule({
    name: "npm run dev",
    place: inner,
    ranIn: inner,
    print: "a".repeat(64),
  })!;
  saveApprovalRule({ workspaceRoot: open, sessionId: "s", kind: "command-prefix", pattern });
  expect(standingYeses(one).map(({ words: said, narrow, later }) => [said, narrow, later])).toEqual(
    [
      ["npm run dev", undefined, false],
      ["npm run dev", "in web", true],
    ],
  );
});
