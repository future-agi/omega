/**
 * A file git lists in other capitals. The disk of a Linux test machine tells `a` from `A`, so most tests give one file its other names with hard
 * links: to the check that is a disk which does not. The last ones need such a disk and run on macOS and Windows.
 */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileMemoryStore } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recordDirectoryTrustDecision } from "./chat/directory-trust.js";
import { ChatSessionStoreV2, chatSessionStoreV2Root } from "./chat/session-store-v2.js";
import { memoryEncryptionHold } from "./project-data-gate.js";
import { heldServeMemory, memoryFileHold, openMemoryFile } from "./project-memory-store.js";
import { listsAnySpelling, opensInOtherCapitals } from "./tracked-spellings.js";

/** Whether the disk of the test folders opens a name in other capitals. */
const FOLDS = (() => {
  const probe = mkdtempSync(path.join(tmpdir(), "omega-folds-"));
  const folds = existsSync(path.join(path.dirname(probe), path.basename(probe).toUpperCase()));
  rmSync(probe, { recursive: true });
  return folds;
})();
let top: string;
let folder: string;
let memory: string;

const at = (...names: string[]): string => path.join(folder, ...names);
const git = (...args: string[]): string =>
  execFileSync("git", args, { cwd: folder, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
/** Puts `name` on git's list without a file of that name. */
const list = (...names: string[]): void => listAs("100644", ...names);
function listAs(mode: "100644" | "120000", ...names: string[]): void {
  const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: folder, input: "" });
  for (const name of names)
    git("update-index", "--add", "--cacheinfo", `${mode},${blob.toString().trim()},${name}`);
}
/** Lets `file` open under these names too, as on a disk that does not tell capitals apart. */
function alsoOpensAs(file: string, ...names: string[]): void {
  for (const name of names) linkSync(file, path.join(path.dirname(file), name));
}
/** The person's own encrypted memory in a repository, in a folder nobody has trusted. */
async function ownMemory(): Promise<void> {
  await openMemoryFile(memory).put({
    kind: "semantic",
    scope: "workspace",
    workspaceId: "w",
    content: "The deploy region is eu-west-3.",
    importance: 0.7,
    tags: [],
  });
}

beforeEach(() => {
  top = mkdtempSync(path.join(tmpdir(), "omega-tracked-spellings-"));
  folder = path.join(top, "project");
  memory = at(".omega", "memory.json");
  mkdirSync(at(".omega"), { recursive: true });
  mkdirSync(path.join(top, "home"), { mode: 0o700 });
  vi.stubEnv("OMEGA_HOME", path.join(top, "home"));
  for (const name of ["OMEGA_PROFILE", "OMEGA_MEMORY_FILE_ENCRYPTION", "OMEGA_MEMORY_FILE_KEY"])
    vi.stubEnv(name, undefined);
  vi.spyOn(process.stderr, "write").mockReturnValue(true);
  git("init", "-q");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(top, { recursive: true, force: true });
});

describe("a name on git's list", () => {
  beforeEach(() => writeFileSync(memory, "{}"));

  it("is the file's own name, or one below it", () => {
    expect(listsAnySpelling(".omega/memory.json\0", memory, folder)).toBe(true);
    expect(listsAnySpelling("a\0.omega/memory.json/x\0b\0", memory, folder)).toBe(true);
    for (const other of ["", "memory.json\0", ".omega/memory.json.key\0", "x/.omega/memory.json\0"])
      expect(listsAnySpelling(other, memory, folder)).toBe(false);
  });

  it.skipIf(FOLDS)("in other capitals is the file only when it leads to it", () => {
    writeFileSync(at(".omega", "Memory.json"), "{}");
    expect(listsAnySpelling(".omega/Memory.json\0", memory, folder)).toBe(false);
    expect(listsAnySpelling(".omega/MEMORY.json\0", memory, folder)).toBe(false);
    alsoOpensAs(memory, "MEMORY.json");
    expect(listsAnySpelling(".omega/MEMORY.json\0", memory, folder)).toBe(true);
    symlinkSync(".omega", at(".OMEGA"));
    expect(listsAnySpelling(".OMEGA/MEMORY.json/x\0", memory, folder)).toBe(true);
  });

  it.skipIf(FOLDS)(
    "with a letter that stands for one of ASCII is the file when it leads to it",
    () => {
      const link = at(".omega", "chat-sessions.v2");
      writeFileSync(link, "");
      const long = ".omega/chat-\u017fe\u017fsions.v2"; // the long s
      expect(listsAnySpelling(`${long}\0`, link, folder)).toBe(false);
      alsoOpensAs(link, path.basename(long));
      expect(listsAnySpelling(`${long}\0`, link, folder)).toBe(true);
      expect(listsAnySpelling(`${long}/records/a.json\0`, link, folder)).toBe(true);
    },
  );

  it.skipIf(process.platform === "win32")(
    "that is short, as Windows gives one, is the file when it leads to it",
    () => {
      mkdirSync(at(".omega", "chat-sessions.v2", "records"), { recursive: true });
      const records = at(".omega", "chat-sessions.v2", "records");
      const short = [".omega/CHAT-S~1.V2/records", "OMEGA~1/chat-sessions.v2/records/a.json"];
      for (const name of short) expect(listsAnySpelling(`${name}\0`, records, folder)).toBe(false);
      symlinkSync(".omega", at("OMEGA~1"));
      symlinkSync("chat-sessions.v2", at(".omega", "CHAT-S~1.V2"));
      for (const name of short) expect(listsAnySpelling(`${name}\0`, records, folder)).toBe(true);
      expect(listsAnySpelling("OMEGA~1/memory.json\0", memory, folder)).toBe(true);
      expect(listsAnySpelling("OMEGA~1/other.json\0", memory, folder)).toBe(false);
    },
  );

  it.skipIf(FOLDS)("is looked for in other capitals only where the disk opens them", () => {
    expect(opensInOtherCapitals(memory, folder)).toBe(false);
    writeFileSync(at(".omega", "MEMORY.JSON"), "{}");
    expect(opensInOtherCapitals(memory, folder)).toBe(false);
    rmSync(at(".omega", "MEMORY.JSON"));
    alsoOpensAs(memory, "MEMORY.JSON");
    expect(opensInOtherCapitals(memory, folder)).toBe(true);
    expect(opensInOtherCapitals(at(".omega", "missing.json"), folder)).toBe(false);
  });
});

describe("a file of .omega/ that git tracks in other capitals", () => {
  it.skipIf(FOLDS)(
    "beside the person's own memory holds that memory, unless it is another file",
    async () => {
      await ownMemory();
      list(".omega/Memory.json.key", ".OMEGA/memory.json.key");
      expect(memoryFileHold(memory)).toBeUndefined();
      alsoOpensAs(`${memory}.key`, "MEMORY.JSON.KEY", "Memory.json.key");
      expect(memoryFileHold(memory)).toBe("came-with-project");
    },
  );

  it.runIf(FOLDS)(
    "counts as tracked: the memory's key, its schedule and a clear memory",
    async () => {
      await ownMemory();
      writeFileSync(`${memory}.dream-schedule.json`, "{}\n");
      expect(memoryFileHold(memory)).toBeUndefined();
      expect(heldServeMemory(folder, undefined)).toEqual({});
      list(".OMEGA/Memory.json.dream-schedule.json");
      expect(memoryFileHold(memory)).toBeUndefined();
      expect(heldServeMemory(folder, undefined)).toEqual({ memoryDreaming: { enabled: false } });
      list(".Omega/memory.JSON.key");
      expect(memoryFileHold(memory)).toBe("came-with-project");
      const clear = at(".omega", "chat-memory.json");
      await new FileMemoryStore(clear, { encryption: false }).list();
      writeFileSync(clear, "{}");
      recordDirectoryTrustDecision({ workspaceRoot: folder, decision: "trusted", sessionId: "t" });
      expect(memoryEncryptionHold(clear)).toBeUndefined();
      list(".OMEGA/Chat-Memory.json");
      expect(memoryEncryptionHold(clear)).toBe("tracked-by-git");
    },
  );

  it.runIf(FOLDS)("is a chat folder that came with the project when it is a link", async () => {
    const store = () =>
      new ChatSessionStoreV2(at(".omega", "chat-sessions.json"), { notify: () => undefined });
    await store().list();
    const root = chatSessionStoreV2Root(at(".omega", "chat-sessions.json"));
    const outside = path.join(top, "outside");
    renameSync(root, outside);
    symlinkSync(outside, at(".omega", "Chat-Sessions.v2"), "junction");
    expect(await store().list()).toEqual([]);
    listAs("120000", ".OMEGA/Chat-Sessions.v2");
    await expect(store().list()).rejects.toThrow("symbolic link");
  });
});
