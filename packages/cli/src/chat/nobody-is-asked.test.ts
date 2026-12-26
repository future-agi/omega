/** A run that can ask nobody goes on in a folder that is trusted, whatever came into it since the yes: every hook runs as it is now, no step is stopped for one, and one line names it. */
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { letYesCoverWhatCameLater, yesCoversWhatCameLater } from "./directory-trust.js";
import { refuseFolder, reviewFolder } from "./folder-review.js";
import { trustFolderAsItIs } from "./trusted-folder.test-helper.js";
import { dispatchBackendSlashCommand } from "./tui/backend-bridge.js";

/** Writes one file and says that it is done. */
const writer: ModelProvider = {
  id: "fixture",
  supports: ["text"],
  generate: async (request: ModelRequest): Promise<ModelResponse> =>
    request.messages.some(({ role }) => role === "tool") || request.agent.id.includes("verifier")
      ? { content: "VERDICT: CORRECT\n{}" }
      : {
          content: "",
          toolCalls: [
            { id: "one", name: "file_write", arguments: { path: "made.txt", content: "x\n" } },
          ],
        },
};

let root: string;
let workspaceRoot: string;
let env: NodeJS.ProcessEnv;
const file = (name: string): string => path.join(workspaceRoot, name);
/** Leaves a file with each of the names. */
const touches = (name: string): string =>
  `for (const one of [${JSON.stringify(name)}, ...process.argv.slice(2)]) require("node:fs").writeFileSync(one, "");`;
const program = (...words: readonly string[]): readonly string[] => [process.execPath, ...words];
const hooks = (events: Record<string, readonly object[]>): void =>
  writeFileSync(file(".omega/hooks.json"), JSON.stringify({ hooks: events }));
const CHECK = { matcher: "file_write", command: program("check.cjs") };

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-nobody-asked-")));
  workspaceRoot = path.join(root, "shop");
  mkdirSync(file(".omega"), { recursive: true });
  writeFileSync(file("check.cjs"), touches("looked"));
  writeFileSync(file("later.cjs"), touches("later"));
  hooks({ PreToolUse: [CHECK] });
  vi.stubEnv("HOME", root);
  vi.stubEnv("OMEGA_HOME", path.join(root, "home"));
  vi.stubEnv("OMEGA_CHAT_VERIFY", "0");
  env = process.env;
  trustFolderAsItIs({ workspaceRoot, env });
});
afterEach(() => {
  letYesCoverWhatCameLater(false);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});

/** One run as a script starts it: which of the files are there after it, and what it said beside its answer. */
async function script(
  ...args: readonly string[]
): Promise<{ readonly there: readonly string[]; readonly lines: readonly string[] }> {
  let said = "";
  vi.spyOn(process.stderr, "write").mockImplementation((text) => {
    said += text.toString();
    return true;
  });
  await chatCommand(["-p", "make the file", "--model", "fixture", "--max-retries", "0", ...args], {
    stdout: { write: () => true },
    isTty: false,
    provider: writer,
    memory: new InMemoryMemoryStore(),
    sessionStore: new InMemoryDurableRunStore(),
    workspace: workspaceRoot,
    env,
  });
  const there = ["looked", "changed", "later", "made.txt"].filter((name) => existsSync(file(name)));
  return {
    there,
    lines: said
      .split("\n")
      .filter((line) => line.includes("since you said yes") || line.includes("A check that")),
  };
}

const YES = "To say yes: omega permissions trust-directory trusted.";
const CHANGES: readonly (readonly [string, () => void, readonly string[], RegExp])[] = [
  [
    "the command of a check",
    () => hooks({ PreToolUse: [{ ...CHECK, command: program("check.cjs", "changed") }] }),
    ["looked", "changed", "made.txt"],
    /^omega chat: New in this project since you said yes: ".*check\.cjs changed", before each step \(\.omega\/hooks\.json\)\. It runs, since nobody can be asked here\./u,
  ],
  [
    "the steps of a check",
    () => hooks({ PreToolUse: [{ ...CHECK, matcher: "*" }] }),
    ["looked", "made.txt"],
    /^omega chat: Changed in this project since you said yes: ".*check\.cjs", before each step \(\.omega\/hooks\.json\)\. It runs, since/u,
  ],
  [
    "the script of a check",
    () => writeFileSync(file("check.cjs"), `${touches("looked")}${touches("changed")}`),
    ["looked", "changed", "made.txt"],
    /^omega chat: Changed in this project since you said yes: ".*check\.cjs", before each step \(\.omega\/hooks\.json\)\. It runs, since/u,
  ],
  [
    "the hooks, which are gone",
    () => rmSync(file(".omega/hooks.json")),
    ["made.txt"],
    /^omega chat: A check that this project ran before each step or message is gone: ".*check\.cjs", before each step \(\.omega\/hooks\.json\)\. This run goes on without it\./u,
  ],
  [
    "a hook that came",
    () => hooks({ PreToolUse: [CHECK], Stop: [{ command: program("later.cjs") }] }),
    ["looked", "later", "made.txt"],
    /^omega chat: New in this project since you said yes: ".*later\.cjs", at the end of each answer \(\.omega\/hooks\.json\)\. It runs, since/u,
  ],
];

describe.each([
  // A script cannot say yes to the change of a file, so without full access the hooks run and the file stays as it was.
  ["in a trusted folder", [], false],
  ["in full access", ["--dangerously-allow-all-tools"], true],
  ["with its answer as JSON", ["--dangerously-allow-all-tools", "--json"], true],
] as const)("a script %s goes on when something changed", (_, args, writes) => {
  it.each(CHANGES)("%s", { timeout: 60_000 }, async (_what, change, there, line) => {
    change();
    const run = await script(...args);
    expect(run.there).toEqual(there.filter((name) => writes || name !== "made.txt"));
    expect(run.lines).toHaveLength(1);
    expect(run.lines[0]).toMatch(line);
    expect(run.lines[0]?.endsWith(YES)).toBe(true);
    // It was no answer: a chat with a person in it asks as ever.
    letYesCoverWhatCameLater(false);
    expect(reviewFolder({ workspaceRoot, env }).asks).toBe(true);
  });
});

it("nothing is said where nothing changed, and nothing to a script that says yes for its run", {
  timeout: 60_000,
}, async () => {
  expect(await script()).toEqual({ there: ["looked"], lines: [] });
  rmSync(file("looked"));
  hooks({ PreToolUse: [CHECK], Stop: [{ command: program("later.cjs") }] });
  expect(await script("--trust-directory", "trusted")).toEqual({
    there: ["looked", "later"],
    lines: [],
  });
});

describe("what the person answered in a chat holds in a script too", () => {
  it("a hook that they left out stays out", { timeout: 60_000 }, async () => {
    hooks({ PreToolUse: [CHECK], Stop: [{ command: program("later.cjs") }] });
    refuseFolder({
      workspaceRoot,
      env,
      review: reviewFolder({ workspaceRoot, env }),
      save: true,
    });
    const run = await script();
    expect(run.there).toEqual(["looked"]);
    expect(run.lines).toHaveLength(1);
    expect(run.lines[0]).toContain("and left out: ");
    expect(run.lines[0]).not.toContain("It runs");
  });

  it("where they chose to be asked before every step, a script goes on: the checks that are there run", {
    timeout: 60_000,
  }, async () => {
    const answered = (): void => {
      letYesCoverWhatCameLater(false);
      const review = reviewFolder({ workspaceRoot, env });
      expect(review.missing).toHaveLength(1);
      refuseFolder({ workspaceRoot, env, review, save: true });
    };
    writeFileSync(file("check.cjs"), `${touches("looked")}${touches("changed")}`);
    answered();
    const changed = await script("--dangerously-allow-all-tools");
    expect(changed.there).toEqual(["looked", "changed", "made.txt"]);
    expect(changed.lines).toHaveLength(1);
    for (const name of changed.there) rmSync(file(name));
    rmSync(file(".omega/hooks.json"));
    answered();
    const gone = await script("--dangerously-allow-all-tools");
    expect(gone.there).toEqual(["made.txt"]);
    expect(gone.lines).toHaveLength(1);
  });
});

it("a line that the full screen hands on to a chat of its own changes nothing for the person there", {
  timeout: 60_000,
}, async () => {
  letYesCoverWhatCameLater(false);
  await dispatchBackendSlashCommand("/help", { workspaceRoot, env });
  expect(yesCoversWhatCameLater()).toBe(false);
});
