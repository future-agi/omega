/** A project's memory that a link leads out of the project: used in a folder nobody trusted only by the person who shared it that way. */
import { execFileSync } from "node:child_process";
import {
  chmodSync,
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
import type { FileMemoryStore } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChatMemoryStore } from "./chat/chat-memory-policy.js";
import { recordDirectoryTrustDecision } from "./chat/directory-trust.js";
import { createTrajectDbBridge } from "./chat/trajectdb-bridge.js";
import { firstStartPath, noteFirstStart } from "./first-start.js";
import { MemoryFileHeldError } from "./memory-file-problem.js";
import {
  dreamScheduleHeld,
  foreignMemoryNotice,
  foreignMemoryRefusal,
  placeOf,
  projectConfigHold,
} from "./project-data-gate.js";
import { memoryFileHold, openMemoryFile } from "./project-memory-store.js";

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
const wait = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 30));
const share = (from = path.join(mine, ".omega")): void =>
  symlinkSync(from, path.join(other, ".omega"), LINK);
/** A chat turn of the earlier release. */
const chatIn = async (workspace: string): Promise<void> => {
  const turn = { goal: "g", model: "m", workspace, status: "completed" as const };
  await createTrajectDbBridge({ workspaceRoot: workspace, autoDetect: false }).recordTurn(turn);
};
/** The first start of this release on a home the earlier one used. */
const updated = async (): Promise<void> => {
  await wait();
  rmSync(firstStartPath(), { force: true });
  noteFirstStart(process.env, { installedAt: Date.now() + 3_600_000 });
  await wait();
};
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

describe("a memory that a link leads out of a folder nobody has trusted", () => {
  it("is not used, and the line names the place and the way to use it", async () => {
    share();
    await expectHeld();
    for (const line of [
      foreignMemoryNotice(memoryOf(other), "not-used"),
      foreignMemoryRefusal(memoryOf(other)),
    ]) {
      expect(line).toContain(`is a link to ${memoryOf(mine)}, outside this project`);
      expect(line).toContain("omega permissions trust-directory trusted");
    }
    await updated(); // also on a home an earlier release used
    await expectHeld();
  });

  it.skipIf(process.platform === "win32")("is not used when only the file is a link", async () => {
    mkdirSync(path.join(other, ".omega"));
    symlinkSync(memoryOf(mine), memoryOf(other));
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
      await expectHeld();
      rmSync(beside);
      expect(await contents(chat)).toEqual(["own"]);
    },
  );

  it("is not used through more than one link", async () => {
    symlinkSync(mine, path.join(other, "docs"), LINK);
    share(path.join(other, "docs", ".omega"));
    await expectHeld();
  });

  it.skipIf(process.platform === "win32")(
    "is not used when the link only looks as if it stayed in the folder",
    async () => {
      mkdirSync(path.join(mine, "docs"));
      mkdirSync(path.join(other, "links"));
      symlinkSync(path.join(mine, "docs"), path.join(other, "links", "docs"));
      share("links/docs/../.omega");
      expect(placeOf(other, ".omega")?.place).toBe(path.join(mine, ".omega"));
      await expectHeld();
    },
  );

  it("is not used when the link leads to the Omega home", async () => {
    share(home);
    expect(memoryFileHold(memoryOf(other))).toBe("came-with-project");
    expect(projectConfigHold(path.join(other, ".omega", "chat.config.json"))).toBe(
      "folder-not-trusted",
    );
  });

  it("is not used where no memory is yet", async () => {
    mkdirSync(path.join(top, "empty"));
    share(path.join(top, "empty"));
    await expect(createChatMemoryStore(memoryOf(other)).put(note("new"))).rejects.toThrow(
      MemoryFileHeldError,
    );
    expect(readdirSync(path.join(top, "empty"))).toEqual([]);
  });

  it("is not used with a key in the environment either", async () => {
    vi.stubEnv("OMEGA_MEMORY_FILE_KEY", Buffer.alloc(32, 7).toString("base64"));
    share();
    await expectHeld();
  });

  it("is not used by a chat that began before the link was there", async () => {
    const chat = createChatMemoryStore(memoryOf(other));
    await chat.put(note("own"));
    expect(await contents(chat)).toEqual(["own"]);
    renameSync(path.join(other, ".omega"), path.join(other, "before"));
    share();
    await expect(chat.list()).rejects.toThrow(MemoryFileHeldError);
    await expect(chat.put(note("new"))).rejects.toThrow(MemoryFileHeldError);
  });

  it("brings no dream schedule", () => {
    writeFileSync(`${memoryOf(mine)}.dream-schedule.json`, "{}");
    share();
    expect(dreamScheduleHeld(memoryOf(other))).toBe(true);
    expect(dreamScheduleHeld(memoryOf(mine))).toBe(false);
  });

  it("is used once the folder is trusted, and when the person names it", async () => {
    share();
    expect(await contents(openMemoryFile(memoryOf(other)))).toEqual([FACT]);
    expect(said).toContain("It is used because you asked for it.");
    recordDirectoryTrustDecision({ workspaceRoot: other, decision: "trusted", sessionId: "test" });
    expect(await contents(createChatMemoryStore(memoryOf(other)))).toEqual([FACT]);
  });
});

describe("a memory the person shared between folders with a link before this release", () => {
  it("is used on, without a word, also when the first start is long ago", async () => {
    share();
    await wait();
    await chatIn(other);
    await updated();
    const chat = createChatMemoryStore(memoryOf(other));
    expect(await contents(chat)).toEqual([FACT]);
    await chat.put(note("new"));
    rmSync(firstStartPath());
    expect(memoryFileHold(memoryOf(other))).toBeUndefined();
    expect((await contents(createChatMemoryStore(memoryOf(mine)))).sort()).toEqual([FACT, "new"]);
    expect(said).toBe("");
  });

  it("is not another place the link leads to later", async () => {
    share();
    await wait();
    await chatIn(other);
    await updated();
    expect(memoryFileHold(memoryOf(other))).toBeUndefined();
    const third = path.join(top, "third");
    mkdirSync(path.join(third, ".omega"), { recursive: true });
    await createChatMemoryStore(memoryOf(third)).put(note("another"));
    rmSync(path.join(other, ".omega"));
    share(path.join(third, ".omega"));
    expect(memoryFileHold(memoryOf(other))).toBe("came-with-project");
  });

  it.each(["after the last chat there", "after the update", "in a folder never worked in"])(
    "is not one whose link came %s",
    async (when) => {
      if (when === "in a folder never worked in") {
        share();
        await wait();
        await chatIn(mine);
      } else await chatIn(other);
      await wait();
      if (when === "after the last chat there") share();
      await updated();
      if (when === "after the update") share();
      await expectHeld();
    },
  );
});

// git cannot track a junction, and a link on Windows needs a right the person may not have.
describe.skipIf(process.platform === "win32")("a link in a repository, with a chat since", () => {
  const git = (...args: string[]): unknown =>
    execFileSync("git", args, { cwd: other, stdio: "ignore" });
  const linked = async (name: string): Promise<void> => {
    git("init", "-q");
    if (name !== ".omega") mkdirSync(path.join(other, ".omega"));
    symlinkSync(path.join(mine, ".omega", path.relative(".omega", name)), path.join(other, name));
    await wait();
    await chatIn(other);
  };
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([".omega", ".omega/chat-memory.json"])(
    "is the project's when git tracks it: %s",
    async (name) => {
      await linked(name);
      git("add", "-f", name);
      await updated();
      await expectHeld();
      git("rm", "-q", "--cached", name); // nothing was written down
      expect(memoryFileHold(memoryOf(other))).toBeUndefined();
    },
  );

  it("is the project's when git tracks a link further on, or cannot tell", async () => {
    symlinkSync(path.join(mine, ".omega"), path.join(other, "shared"));
    git("init", "-q");
    git("add", "shared");
    share("shared");
    await wait();
    await chatIn(other);
    await updated();
    await expectHeld();
    writeFileSync(path.join(other, ".git", "index"), "damaged");
    await expectHeld();
  });

  // Both names side by side need a disk that tells them apart.
  it.runIf(process.platform === "linux").each([
    [".omega", ".Omega"],
    [".omega/chat-memory.json", ".Omega/chat-memory.json"],
  ])(
    "is the project's when git tracks it in another case and the disk does not tell them apart: %s as %s",
    async (name, tracked) => {
      await linked(name);
      if (name !== ".omega") mkdirSync(path.join(other, ".Omega"));
      symlinkSync(path.join(top, "elsewhere"), path.join(other, tracked));
      git("add", "-f", tracked);
      await updated();
      vi.stubGlobal("process", Object.create(process, { platform: { value: "darwin" } }));
      expect(memoryFileHold(memoryOf(other))).toBe("came-with-project");
    },
  );

  it("is the person's when git does not track it", async () => {
    await linked(".omega");
    writeFileSync(path.join(other, "README.md"), "hello");
    git("add", "README.md");
    await updated();
    expect(await contents(createChatMemoryStore(memoryOf(other)))).toEqual([FACT]);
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
