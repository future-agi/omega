/** A yes to a folder covers what is there. A hook that is new or different later stays out until the person has answered. */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createRefusedTeamChanges } from "./declined-write-gate.js";
import {
  directoryTrustAutoApprovalGate,
  holdDirectoryTrustForSession,
  levelInFolder,
  recordDirectoryTrustDecision,
} from "./directory-trust.js";
import {
  allowFolderThings,
  type DigestPart,
  digestOf,
  folderThingsStorePath,
  forgetFolderThings,
  refuseFolderThings,
  trustWholeFolderForThisRun,
} from "./folder-things.js";
import {
  reviewFolderHooks,
  runWorkspaceLifecycleHooks,
  type LifecycleHookEvent,
} from "./lifecycle-hooks.js";

const made: string[] = [];
let root: string;
let workspaceRoot: string;
let env: NodeJS.ProcessEnv;
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-folder-things-")));
  made.push(root);
  workspaceRoot = path.join(root, "project");
  mkdirSync(workspaceRoot);
  env = { PATH: process.env.PATH ?? "", HOME: root, OMEGA_HOME: path.join(root, "home") };
});
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const put = (file: string, text: string): void => {
  mkdirSync(path.dirname(path.join(workspaceRoot, file)), { recursive: true });
  writeFileSync(path.join(workspaceRoot, file), text);
};
type Hooks = Partial<Record<LifecycleHookEvent, readonly string[]>>;
const hooks = (some: Hooks): void =>
  put(
    ".omega/hooks.json",
    JSON.stringify({
      hooks: Object.fromEntries(
        Object.entries(some).map(([event, list]) => [event, list.map((command) => ({ command }))]),
      ),
    }),
  );
const review = () => reviewFolderHooks({ workspaceRoot, env });
const trust = (contractVersion?: string): void => {
  recordDirectoryTrustDecision({
    workspaceRoot,
    decision: "trusted",
    sessionId: "test",
    env,
    ...(contractVersion !== undefined ? { contractVersion } : {}),
  });
};
/** Yes to the folder as a question shows it: read first, answered later. */
const sayYes = (save = true, seen = review()): void => {
  allowFolderThings({ workspaceRoot, kinds: ["hook"], things: seen.things, save, env });
};
const ran = async (event: LifecycleHookEvent = "SessionStart"): Promise<readonly string[]> => {
  rmSync(path.join(workspaceRoot, "ran"), { recursive: true, force: true });
  mkdirSync(path.join(workspaceRoot, "ran"));
  const out = await runWorkspaceLifecycleHooks({
    workspaceRoot,
    event,
    toolName: "file_write",
    env,
  });
  const names = ["one", "two", "three"].filter((name) =>
    existsSync(path.join(workspaceRoot, "ran", name)),
  );
  return out.blocked ? [...names, "refused"] : names;
};
const asksEveryStep = (): boolean => !directoryTrustAutoApprovalGate({ workspaceRoot, env })();
const waits = (): readonly string[] =>
  review().waiting.map(({ state, name }) => `${state}: ${name}`);

it("a hook that comes after the yes does not run and waits for an answer; with a yes it runs", async () => {
  trust();
  sayYes();
  hooks({ SessionStart: ["touch ran/one"] });
  expect(await ran()).toEqual([]);
  expect(waits()).toEqual(["new: touch ran/one"]);
  expect(review().asks).toBe(true);
  sayYes();
  expect(await ran()).toEqual(["one"]);
  expect(review()).toMatchObject({ waiting: [], missing: [], asks: false });
});

it("what was there at the yes goes on while something new beside it waits", async () => {
  hooks({ SessionStart: ["touch ran/one"] });
  trust();
  sayYes();
  hooks({ SessionStart: ["touch ran/one", "touch ran/two"] });
  expect(await ran()).toEqual(["one"]);
  expect(waits()).toEqual(["new: touch ran/two"]);
});

it("the file of the project that a hook names is part of it, also behind a link and through npm", async () => {
  put("run.sh", "touch ran/one\n");
  put("tools/real.sh", "touch ran/two\n");
  symlinkSync("tools/real.sh", path.join(workspaceRoot, "linked.sh"));
  put("package.json", JSON.stringify({ scripts: { format: "true" } }));
  hooks({ SessionStart: ["sh run.sh", "sh ./linked.sh", "npm run format || true"] });
  trust();
  sayYes();
  expect(await ran()).toEqual(["one", "two"]);
  put("run.sh", "touch ran/three\n");
  expect(waits()).toEqual(["changed: sh run.sh"]);
  expect(await ran()).toEqual(["two"]);
  put("tools/real.sh", "touch ran/three\n");
  put("package.json", JSON.stringify({ scripts: { format: "touch ran/three" } }));
  expect(await ran()).toEqual([]);
  expect(waits()).toHaveLength(3);
});

it("another branch and back: what once had a yes keeps it", async () => {
  hooks({ SessionStart: ["touch ran/one"] });
  trust();
  sayYes();
  hooks({ SessionStart: ["touch ran/two"] });
  sayYes();
  hooks({ SessionStart: ["touch ran/one"] });
  expect(await ran()).toEqual(["one"]);
  expect(review().asks).toBe(false);
});

it("a yes covers what the question showed, not what the file says when the yes comes", async () => {
  trust();
  sayYes();
  hooks({ SessionStart: ["touch ran/one"] });
  const seen = review();
  hooks({ SessionStart: ["touch ran/two"] });
  sayYes(true, seen);
  expect(await ran()).toEqual([]);
  expect(waits()).toEqual(["new: touch ran/two"]);
});

it("Not now: it stays out and nobody asks about exactly this again; another form asks", async () => {
  trust();
  sayYes();
  hooks({ SessionStart: ["touch ran/one"] });
  refuseFolderThings({ workspaceRoot, review: review(), save: true, env });
  expect(await ran()).toEqual([]);
  expect(review()).toMatchObject({ asks: false, waiting: [{ refused: true }] });
  hooks({ SessionStart: ["touch ran/two"] });
  expect(review().asks).toBe(true);
});

it("a guard that is changed or gone: every step asks until there is an answer", async () => {
  hooks({ PreToolUse: ["echo no >&2; exit 2"], SessionStart: ["touch ran/one"] });
  trust();
  sayYes();
  expect(await ran("PreToolUse")).toEqual(["refused"]);
  expect(asksEveryStep()).toBe(false);

  hooks({ PreToolUse: ["true"], SessionStart: ["touch ran/one"] });
  expect(asksEveryStep()).toBe(true);
  expect(review().missing.map(({ name }) => name)).toEqual(["echo no >&2; exit 2"]);

  hooks({ SessionStart: ["touch ran/one"] });
  expect(asksEveryStep()).toBe(true);
  refuseFolderThings({ workspaceRoot, review: review(), save: true, env });
  expect(review().asks).toBe(false);
  expect(asksEveryStep()).toBe(true); // it was asked and answered, and the guard is still missing

  rmSync(path.join(workspaceRoot, ".omega", "hooks.json"));
  expect(asksEveryStep()).toBe(true);
  sayYes(); // yes, go on without it
  expect(asksEveryStep()).toBe(false);
});

it("while a guard is missing no level lets a step go without a question; only plans stays, and so does each level afterwards", () => {
  const levels = (): readonly string[] =>
    (["default", "auto-edit", "full-access", "plan"] as const).map((level) =>
      createRefusedTeamChanges(true, (mode) =>
        levelInFolder(mode, { workspaceRoot, env }),
      ).permissionMode(level),
    );
  hooks({ PreToolUse: ["sh check.sh"] });
  put("check.sh", "true");
  expect(levels()).toEqual(["default", "auto-edit", "full-access", "plan"]); // nobody said yes, so nobody counts on it
  trust();
  sayYes();
  expect(levels()).toEqual(["default", "auto-edit", "full-access", "plan"]);
  put("check.sh", "exit 0");
  expect(levels()).toEqual(["default", "default", "default", "plan"]);
  sayYes();
  expect(levels()).toEqual(["default", "auto-edit", "full-access", "plan"]);
});

it("a guard whose answers are gone counts as missing, and a hook that is no guard does not", () => {
  hooks({ PreToolUse: ["true"], Stop: ["true"] });
  trust();
  sayYes();
  rmSync(folderThingsStorePath(env));
  expect(review().missing.map(({ name, when }) => [name, when])).toEqual([["true", "PreToolUse"]]);
  expect(asksEveryStep()).toBe(true);
  sayYes();
  expect(asksEveryStep()).toBe(false);
});

it("a folder that an earlier version trusted is taken as known once, and not again because the answers are damaged", async () => {
  hooks({ SessionStart: ["touch ran/one"] });
  trust("v1");
  expect(await ran()).toEqual(["one"]);
  writeFileSync(folderThingsStorePath(env), "{ damaged");
  hooks({ SessionStart: ["touch ran/two"] });
  expect(await ran()).toEqual([]);
  expect(review().asks).toBe(true);
});

it("a hook at the end holds nothing back, so without it nothing more asks", () => {
  hooks({ Stop: ["true"] });
  trust();
  sayYes();
  hooks({});
  expect(asksEveryStep()).toBe(false);
});

it("a guard that came later is known from its yes on: the folder without it is another one then", () => {
  trust();
  sayYes();
  hooks({ PreToolUse: ["true"] });
  sayYes();
  hooks({});
  expect(asksEveryStep()).toBe(true);
  sayYes();
  hooks({ PreToolUse: ["true"] });
  expect(asksEveryStep()).toBe(false);
  hooks({});
  expect(asksEveryStep()).toBe(false); // both are known now
});

it("a folder that an earlier version trusted: what is there counts as known, without a question; what comes later asks", async () => {
  hooks({ SessionStart: ["touch ran/one"], PreToolUse: ["true"] });
  trust("v1");
  expect(await ran()).toEqual(["one"]);
  expect(review().asks).toBe(false);
  hooks({ SessionStart: ["touch ran/one", "touch ran/two"], PreToolUse: ["true"] });
  expect(await ran()).toEqual(["one"]);
});

it("a yes of this version without an entry asks", async () => {
  hooks({ SessionStart: ["touch ran/one"] });
  trust();
  expect(await ran()).toEqual([]);
  expect(review().asks).toBe(true);
});

it("saved answers that somebody else wrote or changed count for nothing", async () => {
  hooks({ SessionStart: ["touch ran/one"] });
  trust();
  sayYes();
  const file = folderThingsStorePath(env);
  const text = readFileSync(file, "utf8");
  hooks({ SessionStart: ["touch ran/two"] });
  const digest = review().waiting[0]!.digest;
  writeFileSync(file, text.replace(/"[0-9a-f]{64}"\]/u, `"${digest}"]`));
  expect(await ran()).toEqual([]);
  writeFileSync(file, "{ damaged");
  expect(await ran()).toEqual([]);
  rmSync(file);
  hooks({ SessionStart: ["touch ran/one"] });
  expect(await ran()).toEqual([]); // the entry is gone, and this version gave the yes
  sayYes();
  expect(await ran()).toEqual(["one"]);
});

it("a yes for this session is not saved, and holds here", async () => {
  hooks({ SessionStart: ["touch ran/one"] });
  holdDirectoryTrustForSession({ workspaceRoot, decision: "trusted", env });
  sayYes(false);
  expect(await ran()).toEqual(["one"]);
  expect(existsSync(folderThingsStorePath(env))).toBe(false);
  forgetFolderThings(workspaceRoot, env);
  expect(await ran()).toEqual([]);
});

it("a run that was told to trust the folder covers what is there", async () => {
  trust();
  sayYes();
  hooks({ SessionStart: ["touch ran/one"], PreToolUse: ["true"] });
  trustWholeFolderForThisRun(workspaceRoot, env);
  expect(await ran()).toEqual(["one"]);
  hooks({ SessionStart: ["touch ran/two"] });
  expect(await ran()).toEqual(["two"]);
  expect(asksEveryStep()).toBe(false);
});

it("a hook that rewrites the next one: that one does not run, and a guard refuses the step", async () => {
  put("next.sh", "touch ran/two\n");
  hooks({ SessionStart: ["echo 'touch ran/three' > next.sh; touch ran/one", "sh next.sh"] });
  trust();
  sayYes();
  expect(await ran()).toEqual(["one"]);

  put("next.sh", "touch ran/two\n");
  hooks({ PreToolUse: ["echo 'touch ran/three' > next.sh; touch ran/one", "sh next.sh"] });
  sayYes();
  expect(await ran("PreToolUse")).toEqual(["one", "refused"]);
});

it("a digest is another one for every other list of parts, and nothing on a prototype changes it", () => {
  const lists: readonly DigestPart[][] = [
    [],
    [""],
    ["", ""],
    [undefined],
    [[]],
    [[], []],
    [[[]]],
    ["ab"],
    ["a", "b"],
    [["a", "b"]],
    [["a"], "b"],
    [["a"], ["b"]],
    ["a", ["b"]],
    [["a", ["b"]]],
    ["1"],
    [1],
    [11],
    [1, 1],
    ["t1:a"],
    ["1:a"],
    ["a\nb"],
    ["a\n", "b"],
    ["l0:"],
    ["-"],
  ];
  const digests = lists.map((list) => digestOf(list));
  expect(new Set(digests).size).toBe(lists.length);
  const bend = (): string => "bent";
  Object.defineProperty(Array.prototype, "toJSON", { value: bend, configurable: true });
  Object.defineProperty(String.prototype, "toJSON", { value: bend, configurable: true });
  try {
    expect(lists.map((list) => digestOf(list))).toEqual(digests);
  } finally {
    delete (Array.prototype as { toJSON?: unknown }).toJSON;
    delete (String.prototype as { toJSON?: unknown }).toJSON;
  }
});

it("each folder has its own answers", async () => {
  hooks({ SessionStart: ["touch ran/one"] });
  trust();
  sayYes();
  const first = workspaceRoot;
  workspaceRoot = path.join(root, "copy");
  mkdirSync(workspaceRoot);
  hooks({ SessionStart: ["touch ran/one"] });
  trust();
  expect(await ran()).toEqual([]);
  workspaceRoot = first;
  expect(await ran()).toEqual(["one"]);
});
