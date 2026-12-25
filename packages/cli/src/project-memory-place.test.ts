/** A project's memory that a link leads out of the project: in a folder nobody trusted it is not used when the link came with the project, and a link of the person's own is followed. */
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileMemoryStore } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChatMemoryStore } from "./chat/chat-memory-policy.js";
import { recordDirectoryTrustDecision } from "./chat/directory-trust.js";
import { createTrajectDbBridge } from "./chat/trajectdb-bridge.js";
import { memoryCommand } from "./memory-command.js";
import { firstStartPath, noteFirstStart } from "./first-start.js";
import { MemoryFileHeldError } from "./memory-file-problem.js";
import {
  dreamScheduleHeld,
  foreignMemoryNotice,
  foreignMemoryRefusal,
  placeOf,
  projectConfigHold,
  withPath,
} from "./project-data-gate.js";
import { memoryFileHold, openMemoryFile, openMind } from "./project-memory-store.js";

const FACT = "The deploy region is eu-west-3.";
const LINK = process.platform === "win32" ? "junction" : "dir";
let top: string;
let home: string;
/** The person's own project, and another folder that nobody has trusted. */
let mine: string;
let other: string;
let said: string;

const memoryOf = (folder: string): string => path.join(folder, ".omega", "chat-memory.json");
const note = (content: string): Parameters<FileMemoryStore["put"]>[0] => ({
  kind: "semantic",
  scope: "workspace",
  workspaceId: "w",
  content,
  importance: 0.7,
  tags: [],
});
const contents = async (store: FileMemoryStore): Promise<string[]> =>
  (await store.list()).map((record) => record.content);
const git = (...args: string[]): unknown =>
  execFileSync("git", args, { cwd: other, stdio: "ignore" });
/** Puts the link `name` of the other folder in git's list, as a clone has it. `git add` does not do that for a Windows junction. */
function track(name = ".omega"): void {
  if (!existsSync(path.join(other, ".git"))) git("init", "-q");
  const input = { cwd: other, input: "a target", encoding: "utf8" } as const;
  const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], input).trim();
  git("update-index", "--add", "--cacheinfo", `120000,${blob},${name}`);
}
const untrack = (name = ".omega"): unknown => git("update-index", "--force-remove", name);
/** A link of the person's own from the other folder. */
const share = (from = path.join(mine, ".omega")): void =>
  symlinkSync(from, path.join(other, ".omega"), LINK);
/** The same link when it came with the other folder. */
const bring = (from?: string): void => {
  share(from);
  track();
};
const wait = (): Promise<unknown> => new Promise((resolve) => setTimeout(resolve, 30));
/** The person chats in `folder` with an earlier release, and then starts this one for the first time. */
async function updateAfterChatIn(folder: string): Promise<void> {
  await wait();
  const earlier = createTrajectDbBridge({ workspaceRoot: folder, autoDetect: false });
  await earlier.recordTurn({ goal: "g", model: "m", workspace: folder, status: "completed" });
  await wait();
  rmSync(firstStartPath(), { force: true });
  noteFirstStart(process.env, { installedAt: Date.now() + 3_600_000 });
  await wait();
}
/** Every file of the person's project with its bytes. */
const state = (): readonly string[][] =>
  readdirSync(path.join(mine, ".omega"), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name))
    .sort()
    .map((name) => [name, readFileSync(name, "base64")]);

beforeEach(async () => {
  top = realpathSync.native(mkdtempSync(path.join(tmpdir(), "omega-memory-place-")));
  home = path.join(top, "home");
  mine = path.join(top, "mine");
  other = path.join(top, "other");
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(path.join(mine, ".omega"), { recursive: true });
  mkdirSync(other);
  vi.stubEnv("OMEGA_HOME", home);
  for (const name of ["OMEGA_PROFILE", "OMEGA_MEMORY_FILE_ENCRYPTION", "OMEGA_MEMORY_FILE_KEY"])
    vi.stubEnv(name, undefined);
  said = "";
  vi.spyOn(process.stderr, "write").mockImplementation((text) => {
    said += String(text);
    return true;
  });
  await createChatMemoryStore(memoryOf(mine)).put(note(FACT));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(top, { recursive: true, force: true });
});

async function expectHeld(file = memoryOf(other)): Promise<void> {
  const before = state();
  expect(memoryFileHold(file)).toBe("came-with-project");
  const chat = createChatMemoryStore(file);
  await expect(chat.list()).rejects.toThrow(MemoryFileHeldError);
  await expect(chat.put(note("new"))).rejects.toThrow(MemoryFileHeldError);
  expect(state()).toEqual(before);
}

describe("a memory that a link git tracks leads out of a folder nobody has trusted", () => {
  it("is not used, and the line names the place and the way to use it", async () => {
    bring();
    await expectHeld();
    for (const line of [
      foreignMemoryNotice(memoryOf(other), "not-used"),
      foreignMemoryRefusal(memoryOf(other)),
    ]) {
      expect(line).toContain(`is a link to ${memoryOf(mine)}, outside this project`);
      expect(line).toContain("omega permissions trust-directory trusted");
    }
    untrack();
    await updateAfterChatIn(other);
    expect(memoryFileHold(memoryOf(other))).toBeUndefined();
  });

  it.skipIf(process.platform === "win32")("is not used when only the file is a link", async () => {
    mkdirSync(path.join(other, ".omega"));
    symlinkSync(memoryOf(mine), memoryOf(other));
    await updateAfterChatIn(other);
    // The store itself never opens a memory file that is a link, as in 1.9.0.
    await expect(createChatMemoryStore(memoryOf(other)).list()).rejects.toThrow("is symlink");
    track(".omega/chat-memory.json");
    await expectHeld();
  });

  it.skipIf(process.platform === "win32")(
    "is not used when only a file beside it is a link",
    async () => {
      const chat = createChatMemoryStore(memoryOf(other));
      await chat.put(note("own"));
      const beside = `${memoryOf(other)}.tombstones.json`;
      rmSync(beside, { force: true });
      symlinkSync(`${memoryOf(mine)}.tombstones.json`, beside);
      await updateAfterChatIn(other);
      expect(memoryFileHold(memoryOf(other))).toBeUndefined();
      track(".omega/chat-memory.json.tombstones.json");
      await expectHeld();
      rmSync(beside);
      expect(await contents(chat)).toEqual(["own"]);
    },
  );

  it("is not used through more than one link when git tracks one of them, or cannot tell", async () => {
    symlinkSync(mine, path.join(other, "docs"), LINK);
    share(path.join(other, "docs", ".omega"));
    await updateAfterChatIn(other);
    expect(memoryFileHold(memoryOf(other))).toBeUndefined();
    for (const name of ["docs", ".omega"]) {
      track(name);
      await expectHeld();
      untrack(name);
    }
    writeFileSync(path.join(other, ".git", "index"), "damaged");
    await expectHeld();
  });

  it.skipIf(process.platform === "win32")(
    "is not used when the link only looks as if it stayed in the folder",
    async () => {
      mkdirSync(path.join(mine, "docs"));
      mkdirSync(path.join(other, "links"));
      symlinkSync(path.join(mine, "docs"), path.join(other, "links", "docs"));
      bring("links/docs/../.omega");
      expect(placeOf(other, ".omega")?.place).toBe(path.join(mine, ".omega"));
      await expectHeld();
    },
  );

  it("is not used when the link leads to the Omega home", async () => {
    bring(home);
    expect(memoryFileHold(memoryOf(other))).toBe("came-with-project");
    expect(projectConfigHold(path.join(other, ".omega", "chat.config.json"))).toBe(
      "folder-not-trusted",
    );
  });

  it("is not used where no memory is yet", async () => {
    mkdirSync(path.join(top, "empty"));
    for (const place of ["empty", "gone"]) {
      bring(path.join(top, place));
      const chat = createChatMemoryStore(memoryOf(other));
      await expect(chat.put(note("new"))).rejects.toThrow(MemoryFileHeldError);
      rmSync(path.join(other, ".omega"));
    }
    expect(readdirSync(top).sort()).toEqual(["empty", "home", "mine", "other"]);
    expect(readdirSync(path.join(top, "empty"))).toEqual([]);
  });

  it("is not used with a key in the environment either", async () => {
    vi.stubEnv("OMEGA_MEMORY_FILE_KEY", Buffer.alloc(32, 7).toString("base64"));
    bring();
    await expectHeld();
  });

  it("is not used by a chat that began before the link was there", async () => {
    const chat = createChatMemoryStore(memoryOf(other));
    await chat.put(note("own"));
    expect(await contents(chat)).toEqual(["own"]);
    renameSync(path.join(other, ".omega"), path.join(other, "before"));
    bring();
    await expect(chat.list()).rejects.toThrow(MemoryFileHeldError);
    await expect(chat.put(note("new"))).rejects.toThrow(MemoryFileHeldError);
  });

  it("brings no dream schedule", () => {
    writeFileSync(`${memoryOf(mine)}.dream-schedule.json`, "{}");
    bring();
    expect(dreamScheduleHeld(memoryOf(other))).toBe(true);
    expect(dreamScheduleHeld(memoryOf(mine))).toBe(false);
  });

  it("is used once the folder is trusted, and when the person names it", async () => {
    bring();
    expect(await contents(openMemoryFile(memoryOf(other)))).toEqual([FACT]);
    expect(said).toContain("It is used because you asked for it.");
    recordDirectoryTrustDecision({ workspaceRoot: other, decision: "trusted", sessionId: "test" });
    expect(await contents(createChatMemoryStore(memoryOf(other)))).toEqual([FACT]);
  });

  it("a memory command uses it only when --store names it", async () => {
    await openMemoryFile(path.join(mine, ".omega", "memory.json")).put(note(FACT));
    bring();
    const before = state();
    let printed = "";
    const stdout = { write: (text: string) => ((printed += text), true) };
    const io = { stdin: process.stdin, stdout };
    const here = process.cwd();
    process.chdir(other);
    try {
      const put = ["put", "--kind", "semantic", "--content", "x", "--importance", "0.5"];
      for (const args of [["list"], put]) {
        const refused = memoryCommand(args, io);
        await expect(refused).rejects.toThrow("omega permissions trust-directory trusted");
        await expect(refused).rejects.toThrow("--store ");
      }
      const team = memoryCommand(["team", "tree"], io);
      await expect(team).rejects.toThrow(`\`${withPath("--root", path.join(other, ".omega"))}\``);
      expect(printed).toBe("");
      expect(state()).toEqual(before);
      const file = path.join(other, ".omega", "memory.json");
      expect(await memoryCommand(["list", "--store", file], io)).toBe(0);
      expect(printed).toContain(FACT);
      expect(await memoryCommand(["team", "help"], io)).toBe(0);
      expect(await memoryCommand(["team", "tree", "--root", path.join(other, ".omega")], io)).toBe(
        0,
      );
      untrack();
      await expect(memoryCommand(["list"], io)).rejects.toThrow("--store ");
      await updateAfterChatIn(other);
      printed = "";
      expect(await memoryCommand(["list"], io)).toBe(0);
      expect(printed).toContain(FACT);
    } finally {
      process.chdir(here);
    }
  });

  it("a clear-text one that --store names is read, with one line, and not changed", async () => {
    await new FileMemoryStore(path.join(mine, ".omega", "memory.json"), { encryption: false }).put(
      note(FACT),
    );
    bring();
    const before = state();
    let printed = "";
    const stdout = { write: (text: string) => ((printed += text), true) };
    const io = { stdin: process.stdin, stdout };
    const file = path.join(other, ".omega", "memory.json");
    expect(await memoryCommand(["list", "--store", file], io)).toBe(0);
    expect(printed).toContain(FACT);
    expect(said.match(/Its memory is read, but nothing new is saved in it\./gu)).toHaveLength(1);
    expect(said).not.toContain("not used");
    const put = ["put", "--content", "x", "--importance", "0.5", "--workspace-id", "w"];
    await expect(memoryCommand([...put, "--store", file], io)).rejects.toThrow("read-only");
    expect(state()).toEqual(before);
  });

  it("a clear-text one in a mind that --mind-dir names is read, and not changed", async () => {
    const theirs = path.join(mine, ".omega", "memory.json");
    await new FileMemoryStore(theirs, { encryption: false }).put(note(FACT));
    bring();
    const before = readFileSync(theirs, "utf8");
    const mind = openMind(path.join(other, ".omega"), true)!;
    expect((await mind.memory.list()).map((record) => record.content)).toEqual([FACT]);
    expect(said).toContain("It is used because you asked for it.");
    await expect(mind.memory.put(note("new"))).rejects.toThrow("read-only");
    expect(readFileSync(theirs, "utf8")).toBe(before);
  });

  // Both names side by side need a disk that tells them apart.
  it.runIf(process.platform === "linux")(
    "is not used when git tracks the link in another case and the disk does not tell them apart",
    async () => {
      share();
      await updateAfterChatIn(other);
      symlinkSync(path.join(top, "elsewhere"), path.join(other, ".Omega"));
      track(".Omega");
      expect(memoryFileHold(memoryOf(other))).toBeUndefined();
      vi.stubGlobal("process", Object.create(process, { platform: { value: "darwin" } }));
      expect(memoryFileHold(memoryOf(other))).toBe("came-with-project");
      vi.unstubAllGlobals();
    },
  );
});

describe("a memory behind a link that git does not track, in a folder nobody has trusted", () => {
  it("is used without a word when the person chatted in that folder with an earlier release", async () => {
    share();
    await updateAfterChatIn(other);
    const chat = createChatMemoryStore(memoryOf(other));
    expect(await contents(chat)).toEqual([FACT]);
    git("init", "-q");
    await chat.put(note("new"));
    expect((await contents(createChatMemoryStore(memoryOf(mine)))).sort()).toEqual([FACT, "new"]);
    rmSync(path.join(home, "trajectories"), { recursive: true }); // it was written down
    rmSync(firstStartPath());
    expect(memoryFileHold(memoryOf(other))).toBeUndefined();
    expect(said).toBe("");
  });

  it("waits for trust when the link is a new one that leads elsewhere", async () => {
    share();
    await updateAfterChatIn(other);
    expect(memoryFileHold(memoryOf(other))).toBeUndefined();
    const third = path.join(top, "third");
    mkdirSync(path.join(third, ".omega"), { recursive: true });
    await createChatMemoryStore(memoryOf(third)).put(note("another"));
    rmSync(path.join(other, ".omega"));
    share(path.join(third, ".omega"));
    await expectHeld();
    recordDirectoryTrustDecision({ workspaceRoot: other, decision: "trusted", sessionId: "test" });
    expect(await contents(createChatMemoryStore(memoryOf(other)))).toEqual(["another"]);
  });

  it.each([
    "a plain folder",
    "a folder with its own .git",
    "a folder in a repository of the person",
  ])(
    "waits for trust when the person chatted only in the project it leads to: %s",
    async (kind) => {
      share();
      if (kind.endsWith("own .git")) git("init", "-q");
      if (kind.endsWith("person")) mkdirSync(path.join(top, ".git"));
      await updateAfterChatIn(mine);
      await expectHeld();
      expect(foreignMemoryNotice(memoryOf(other), "not-used")).toContain(
        `is a link to ${memoryOf(mine)}, outside this project. It is not used`,
      );
    },
  );

  it("waits for trust when the link leads to the Omega home, or is the memory file alone", async () => {
    share(home);
    await updateAfterChatIn(mine);
    expect(memoryFileHold(memoryOf(other))).toBe("came-with-project");
    if (process.platform === "win32") return;
    rmSync(path.join(other, ".omega"));
    mkdirSync(path.join(other, ".omega"));
    symlinkSync(memoryOf(mine), memoryOf(other));
    expect(memoryFileHold(memoryOf(other))).toBe("came-with-project");
  });

  it("is used in a git worktree when it leads to the checkout, where the memory is the person's", async () => {
    const at = { cwd: mine, stdio: "ignore" } as const;
    const who = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
    execFileSync("git", ["init", "-q"], at);
    execFileSync("git", [...who, "commit", "-q", "--allow-empty", "-m", "first"], at);
    execFileSync("git", ["worktree", "add", "-q", "--detach", path.join(top, "tree")], at);
    symlinkSync(path.join(mine, ".omega"), path.join(top, "tree", ".omega"), LINK);
    expect(await contents(createChatMemoryStore(memoryOf(path.join(top, "tree"))))).toEqual([FACT]);
  });

  it("is used when the link is in the place of a folder with files that git tracks", async () => {
    git("init", "-q");
    mkdirSync(path.join(other, ".omega"));
    writeFileSync(path.join(other, ".omega", "team-policy.md"), "Be kind.");
    git("add", "-f", ".omega/team-policy.md");
    rmSync(path.join(other, ".omega"), { recursive: true });
    share();
    await updateAfterChatIn(other);
    expect(await contents(createChatMemoryStore(memoryOf(other)))).toEqual([FACT]);
  });

  it("is made where the link leads when no memory is there yet", async () => {
    mkdirSync(path.join(top, "empty"));
    share(path.join(top, "empty"));
    await updateAfterChatIn(other);
    await createChatMemoryStore(memoryOf(other)).put(note("new"));
    expect(readdirSync(path.join(top, "empty"))).toContain("chat-memory.json");
    expect(await contents(createChatMemoryStore(memoryOf(other)))).toEqual(["new"]);
  });
});

describe("a memory that stays in its project", () => {
  it("is used through a link that leads to another folder of the project", async () => {
    mkdirSync(path.join(other, "config"));
    share(path.join(other, "config"));
    const chat = createChatMemoryStore(memoryOf(other));
    await chat.put(note("own"));
    expect(await contents(chat)).toEqual(["own"]);
  });

  it("is used in a project the person reaches through a link", async () => {
    symlinkSync(mine, path.join(top, "short"), LINK);
    expect(await contents(createChatMemoryStore(memoryOf(path.join(top, "short"))))).toEqual([
      FACT,
    ]);
  });

  it("is used from an Omega home that is a link", async () => {
    symlinkSync(home, path.join(top, ".omega"), LINK);
    vi.stubEnv("OMEGA_HOME", path.join(top, ".omega"));
    for (const at of [path.join(top, ".omega"), home])
      expect(memoryFileHold(path.join(at, "memory.json"))).toBeUndefined();
    expect(projectConfigHold(path.join(top, ".omega", "chat.config.json"))).toBeUndefined();
  });
});

it("a link that leads to itself has no place", () => {
  symlinkSync(path.join(other, ".omega"), path.join(other, ".omega"), LINK);
  expect(placeOf(other, ".omega")).toBeUndefined();
  expect(memoryFileHold(memoryOf(other))).toBe("came-with-project");
});

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "a link to a folder that cannot be read is held; a closed .omega/ that is no link gives its error",
  () => {
    const closed = path.join(mine, ".omega");
    share();
    chmodSync(closed, 0o000);
    try {
      expect(placeOf(other, path.join(".omega", "chat-memory.json"))).toBeUndefined();
      expect(memoryFileHold(memoryOf(other))).toBe("came-with-project");
      expect(() => memoryFileHold(memoryOf(mine))).toThrow(/EACCES/u);
    } finally {
      chmodSync(closed, 0o755);
    }
  },
);
