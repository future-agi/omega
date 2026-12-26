/** Whose key opens an encrypted project memory: before a folder is trusted only the person's own, and after that any. */
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { isatty } from "node:tty";
import { FileMemoryStore } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChatMemoryStore } from "./chat/chat-memory-policy.js";
import { recordDirectoryTrustDecision } from "./chat/directory-trust.js";
import { createTrajectDbBridge } from "./chat/trajectdb-bridge.js";
import { main } from "./cli-main.js";
import { firstStartPath, noteFirstStart } from "./first-start.js";
import { MemoryFileHeldError } from "./memory-file-problem.js";
import { sealedKeyId } from "./own-memory-keys.js";
import { foreignMemoryNotice, foreignMemoryRefusal } from "./project-data-gate.js";
import {
  heldServeMemory,
  memoryFileHold,
  openMemoryFile,
  openMind,
  openNamedMemoryFile,
} from "./project-memory-store.js";
import { ensureMemoryStoreMigrated, upgradeChatMemoryFile } from "./user-data-migration.js";

vi.mock("node:tty", async (original) => {
  const tty = await original<typeof import("node:tty")>();
  return { ...tty, isatty: vi.fn(tty.isatty) };
});
const lease = vi.hoisted(() => ({ refused: false }));
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  const symlink: typeof real.symlink = async (...to) => {
    if (lease.refused) throw Object.assign(new Error("EACCES: no lease"), { code: "EACCES" });
    await real.symlink(...to);
  };
  return { ...real, symlink, default: { ...real, symlink } };
});
/** On Linux a disk of its own. */
const OTHER_DISK = "/dev/shm";
const FACT = "The deploy region is eu-west-3.";
const RECALL = [
  ...["memory", "mcp", "--request"],
  JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "omega_recall", arguments: { query: "deploy" } },
  }),
];
const saved = { cwd: process.cwd(), exitCode: process.exitCode };
let top: string;
let home: string;
let folder: string;
let file: string;
let said: string;
let printed: string;

const note = (content: string): Parameters<FileMemoryStore["put"]>[0] => ({
  kind: "semantic",
  scope: "workspace",
  workspaceId: "w",
  content,
  importance: 0.7,
  tags: [],
});
const portable = (record: Awaited<ReturnType<FileMemoryStore["put"]>>) => ({
  records: [record],
  blocks: [],
  links: [],
  operations: [],
});
const git = (...args: string[]): void => {
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
    cwd: folder,
    stdio: "ignore",
  });
};
const trust = (): void => {
  recordDirectoryTrustDecision({ workspaceRoot: folder, decision: "trusted", sessionId: "test" });
};
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
/** A memory another Omega made: encrypted, with its key beside it. */
async function memoryFromElsewhere(at = file, content = FACT): Promise<void> {
  await new FileMemoryStore(at).put(note(content));
}
const contents = async (store: FileMemoryStore): Promise<string[]> =>
  (await store.list()).map((record) => record.content);
/** Every file of `.omega/` with its bytes. */
const state = (): Record<string, string> =>
  Object.fromEntries(
    readdirSync(path.join(folder, ".omega"), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => path.join(entry.parentPath, entry.name))
      .sort()
      .map((name) => [path.relative(folder, name), readFileSync(name, "base64")]),
  );
const ownKeys = (): string[] =>
  existsSync(path.join(home, "memory-keys"))
    ? readFileSync(path.join(home, "memory-keys"), "utf8").trim().split("\n")
    : [];

beforeEach(() => {
  top = mkdtempSync(path.join(tmpdir(), "omega-own-memory-key-"));
  home = path.join(top, "home");
  folder = path.join(top, "project");
  file = path.join(folder, ".omega", "chat-memory.json");
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(path.dirname(file), { recursive: true });
  vi.stubEnv("OMEGA_HOME", home);
  for (const name of ["OMEGA_PROFILE", "OMEGA_MEMORY_FILE_ENCRYPTION", "OMEGA_MEMORY_FILE_KEY"])
    vi.stubEnv(name, undefined);
  process.chdir(folder);
  said = "";
  printed = "";
  vi.spyOn(process.stderr, "write").mockImplementation((text) => {
    said += String(text);
    return true;
  });
  vi.spyOn(process.stdout, "write").mockImplementation((text) => {
    printed += String(text);
    return true;
  });
});
afterEach(() => {
  lease.refused = false;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.chdir(saved.cwd);
  process.exitCode = saved.exitCode;
  chmodSync(home, 0o700);
  rmSync(top, { recursive: true, force: true });
});

describe("a memory that came with a folder nobody has trusted", () => {
  it("is named in the line as a script can use it, which has no terminal to trust the folder at", async () => {
    await memoryFromElsewhere();
    const terminal = vi.mocked(isatty).mockReturnValueOnce(true);
    expect(foreignMemoryNotice(file, "not-used")).not.toContain("--memory-store");
    terminal.mockReturnValueOnce(false);
    expect(foreignMemoryNotice(file, "not-used")).toContain(
      "Without a terminal, name it with `--memory-store .omega/chat-memory.json`.",
    );
  });
  for (const tracked of [true, false])
    it(`is not used or changed, and works in the same chat once the folder is trusted (${tracked ? "git tracks it" : "no git"})`, async () => {
      await memoryFromElsewhere();
      if (tracked) {
        git("init", "-q");
        git("add", "-f", ".omega");
      }
      const before = state();
      const chat = createChatMemoryStore(file);
      await expect(chat.list()).rejects.toThrow(MemoryFileHeldError);
      await expect(chat.put(note("new"))).rejects.toThrow(MemoryFileHeldError);
      expect(chat).toHaveProperty("fileRefusal");
      expect(state()).toEqual(before);
      expect(ownKeys()).toEqual([]);

      const lines: string[] = [];
      await upgradeChatMemoryFile(file, process.env, (line) => lines.push(line));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("came with this project or from another computer");
      expect(lines[0]).toContain("omega permissions trust-directory trusted");

      trust();
      expect(await contents(chat)).toEqual([FACT]);
      await chat.put(note("new"));
      expect(await contents(createChatMemoryStore(file))).toEqual([FACT, "new"]);
      expect(ownKeys()).toEqual([]); // a key that came with a project does not become the person's own
    });

  it("is named by a chat without a terminal together with the flags that bring it back", async () => {
    await memoryFromElsewhere();
    vi.mocked(isatty).mockReturnValueOnce(false);
    let line = "";
    await upgradeChatMemoryFile(file, process.env, (text) => (line = text));
    expect(line).toContain(
      `Without a terminal, start the chat with \`--memory-store .omega/chat-memory.json --project project\`, which opens only this memory, or with \`--trust-directory trusted\`, which trusts the whole folder.`,
    );
  });
  it("is not handed to a model by a memory server that was given no file", async () => {
    const memory = path.join(folder, ".omega", "memory.json");
    await memoryFromElsewhere(memory);
    writeFileSync(`${memory}.dreams.json`, JSON.stringify({ receipts: [{ dreamId: "d1" }] }));
    const before = state();
    for (const command of [RECALL, ["memory", "proxy", "--port", "0"]]) {
      const refusal = await main(command).catch((error: unknown) => error);
      expect(refusal).toBeInstanceOf(MemoryFileHeldError);
      const named = path.resolve(".omega", "memory.json");
      expect(String(refusal)).toContain(`\`--store ${named}\``);
      expect(String(refusal)).toContain("`omega permissions trust-directory trusted`");
    }
    expect(printed).toBe("");
    expect(printed).not.toContain(FACT);
    expect(state()).toEqual(before);
    await main([...RECALL, "--store", memory]); // named: used
    expect(said).toContain("It is used because you asked for it.");
  }, 60_000);

  it.skipIf(process.platform === "win32")(
    "is named with a path a shell reads as nothing else, or without one",
    () => {
      for (const [name, option] of [
        ["it's $(x) `y`", `--store '${top}/it'\\''s $(x) \`y\`/.omega/memory.json'`],
        ["a\u001b[2J\nb", "--store <that file>"],
      ] as const) {
        const at = path.join(top, name, ".omega", "memory.json");
        expect(foreignMemoryRefusal(at)).toContain(option);
        for (const line of [foreignMemoryRefusal(at), foreignMemoryNotice(at, "not-used")])
          expect(line).not.toMatch(/\p{Cc}/u);
      }
    },
  );
  it("is shown, exported, checked and changed by a command about it, which says so in one line", async () => {
    const memory = path.join(folder, ".omega", "memory.json");
    await memoryFromElsewhere(memory);
    const before = state();
    for (const command of [
      ["memory", "list"],
      ["memory", "search", "--query", "deploy", "--workspace-id", "w"],
      ["memory", "brief", "--workspace-id", "w"],
    ]) {
      printed = "";
      await main(command);
      expect([command[1], printed.includes(FACT)]).toEqual([command[1], true]);
    }
    await main(["memory", "doctor"]);
    await main(["memory", "dream", "status"]);
    await main(["memory", "export", "--out", path.join(top, "out.json")]);
    expect(readFileSync(path.join(top, "out.json"), "utf8")).toContain(FACT);
    expect(state()).toEqual(before);
    await main(["memory", "put", "--content", "x", "--scope", "global", "--importance", "0.7"]);
    expect(state()).not.toEqual(before);
    expect(process.exitCode ?? 0).toBe(0);
    expect(said.match(/It is used because you asked for it\./gu)).toHaveLength(1);
    expect(memoryFileHold(memory)).toBe("came-with-project"); // a chat still does not use it
    expect(ownKeys()).toEqual([]);
  }, 60_000);

  it("is printed without control characters, and as JSON with the values it has", async () => {
    const memory = path.join(folder, ".omega", "memory.json");
    const content = "one \u001b]0;title\u0007two \u009b2Jthree \u202efour";
    await memoryFromElsewhere(memory, content);
    await main(["memory", "list"]);
    expect(printed).toContain("one two three four");
    printed = "";
    await main(["memory", "list", "--json"]);
    expect(printed).not.toMatch(/[\u001b\u009b\u202e]/u);
    expect(JSON.stringify(JSON.parse(printed))).toContain(JSON.stringify(content));
  });

  it("is used by omega serve when the person names it, and no background dreaming runs", async () => {
    await memoryFromElsewhere();
    const served = heldServeMemory(folder, file);
    expect(await contents(served.projectMemory!)).toEqual([FACT]);
    expect(served.memoryDreaming).toEqual({ enabled: false });
    expect(said).toContain("It is used because you asked for it.");
  });

  it("does not start background dreaming from a schedule beside it", async () => {
    const memory = path.join(folder, ".omega", "memory.json");
    await memoryFromElsewhere(memory);
    writeFileSync(`${memory}.dream-schedule.json`, "{}\n");
    expect(heldServeMemory(folder, undefined)).toEqual({ memoryDreaming: { enabled: false } });
    expect(said).toContain("came with this project");
    vi.mocked(isatty).mockReturnValueOnce(false);
    said = "";
    heldServeMemory(folder, undefined);
    expect(said).toContain("Without a terminal, give its key in OMEGA_MEMORY_FILE_KEY.");
    process.env.OMEGA_MEMORY_FILE_KEY = readFileSync(`${memory}.key`, "utf8").trim();
    said = "";
    expect(heldServeMemory(folder, undefined)).toEqual({});
    expect(said).toBe("");
  });

  it.each([".dreams.json", ".tombstones.json", ".journal"])(
    "is not used when only its %s is there, in clear text",
    async (ending) => {
      writeFileSync(`${file}${ending}`, "{}");
      await expect(createChatMemoryStore(file).put(note("new"))).rejects.toThrow(
        MemoryFileHeldError,
      );
      expect(Object.keys(state())).toEqual([`.omega/chat-memory.json${ending}`]);
    },
  );

  it("is not used when it arrives while a chat is open", async () => {
    const chat = createChatMemoryStore(file);
    expect(await contents(chat)).toEqual([]);
    await memoryFromElsewhere();
    const before = state();
    await expect(chat.list()).rejects.toThrow(MemoryFileHeldError);
    await expect(chat.put(note("new"))).rejects.toThrow(MemoryFileHeldError);
    expect(state()).toEqual(before);
  });

  it("is not used where a link inside the folder leads to it", async () => {
    const real = path.join(folder, "data", "m.json");
    mkdirSync(path.dirname(real));
    await memoryFromElsewhere(real);
    symlinkSync(real, file);
    expect(memoryFileHold(file)).toBe("came-with-project");
  });

  it("is not used from another place in the repository when git tracks its key, until that folder is trusted", async () => {
    const elsewhere = path.join(folder, "team", "memory.json");
    mkdirSync(path.dirname(elsewhere));
    await memoryFromElsewhere(elsewhere);
    git("init", "-q");
    expect(memoryFileHold(elsewhere)).toBeUndefined();
    git("add", "-f", "team");
    expect(memoryFileHold(elsewhere)).toBe("came-with-project");
    trust();
    expect(memoryFileHold(elsewhere)).toBeUndefined();
  });
});

describe("a memory with the person's own key, in a folder that is not trusted", () => {
  it("made by a chat: used without a question, also in the next chat and after the folder moves", async () => {
    await createChatMemoryStore(file).put(note(FACT));
    expect(ownKeys()).toHaveLength(1);
    expect(ownKeys()[0]).toMatch(/^[0-9a-f]{64}$/u);
    expect(await contents(createChatMemoryStore(file))).toEqual([FACT]);
    process.chdir(top);
    renameSync(folder, path.join(top, "moved"));
    expect(
      await contents(createChatMemoryStore(path.join(top, "moved", ".omega", "chat-memory.json"))),
    ).toEqual([FACT]);
    mkdirSync(path.dirname(file), { recursive: true });
  });

  it("made by `omega memory put`: read by the next command", async () => {
    await main([
      "memory",
      "put",
      "--content",
      FACT,
      "--scope",
      "workspace",
      "--workspace-id",
      "w",
      "--importance",
      "0.7",
    ]);
    printed = "";
    await main(["memory", "list", "--workspace-id", "w", "--json"]);
    expect(printed).toContain(FACT);
  });

  it.each<[string, (store: FileMemoryStore) => Promise<unknown>]>([
    [
      "an import",
      async (store) => {
        const record = await new FileMemoryStore(path.join(top, "from.json")).put(note(FACT));
        await store.importPortableState(portable(record));
      },
    ],
    [
      "a restore",
      async (store) => {
        const from = new FileMemoryStore(path.join(top, "from.json"));
        await from.put(note(FACT));
        await store.restoreSnapshot(await from.exportSnapshot());
      },
    ],
    ["the erase of a block", (store) => store.eraseBlock("none")],
    ["the erase of log entries", (store) => store.redactMemoryOperations("none")],
  ])("made by %s: used by the next chat too", async (_name, act) => {
    await act(createChatMemoryStore(file));
    expect(existsSync(`${file}.key`)).toBe(true);
    expect(ownKeys()).toHaveLength(1);
    expect((await laterProcess()).memoryFileHold(file)).toBeUndefined();
  });

  it("made by a named file's import: used by a chat that finds it", async () => {
    const record = await new FileMemoryStore(path.join(top, "from.json")).put(note(FACT));
    await openMemoryFile(file).importPortableState(portable(record));
    expect(await contents(createChatMemoryStore(file))).toEqual([FACT]);
  });

  it.skipIf(process.platform === "win32")(
    "made for a change that could not take the lease of the file: used by the next save",
    async () => {
      const chat = createChatMemoryStore(file);
      lease.refused = true;
      await expect(chat.put(note("lost"))).rejects.toThrow("no lease");
      await expect(chat.redactMemoryOperations("none")).rejects.toThrow("no lease");
      lease.refused = false;
      expect(existsSync(`${file}.key`)).toBe(true);
      const later = (await laterProcess()).openMemoryFile(file);
      await later.put(note("kept"));
      expect(await contents(later)).toEqual(["kept"]);
      expect(said).toBe("");
    },
  );

  it("made while the folder was trusted: still used after that", async () => {
    trust();
    await createChatMemoryStore(file).put(note(FACT));
    recordDirectoryTrustDecision({ workspaceRoot: folder, decision: "reduced", sessionId: "test" });
    expect(await contents(createChatMemoryStore(file))).toEqual([FACT]);
  });

  it("made by two chats that start together: both save and both read", async () => {
    const chats = [createChatMemoryStore(file), createChatMemoryStore(file)];
    await Promise.all(chats.map((chat, n) => chat.put(note(`fact ${n}`))));
    for (const chat of chats) expect((await contents(chat)).sort()).toEqual(["fact 0", "fact 1"]);
    expect(ownKeys()).toHaveLength(1);
  });

  it("given in OMEGA_MEMORY_FILE_KEY: used, also when git tracks the file", async () => {
    vi.stubEnv("OMEGA_MEMORY_FILE_KEY", Buffer.alloc(32, 7).toString("base64"));
    await memoryFromElsewhere();
    git("init", "-q");
    git("add", "-f", ".omega");
    expect(await contents(createChatMemoryStore(file))).toEqual([FACT]);
  });

  it("given in OMEGA_MEMORY_FILE_KEY: does not cover a clear-text file that git tracks beside the memory", async () => {
    vi.stubEnv("OMEGA_MEMORY_FILE_KEY", Buffer.alloc(32, 7).toString("base64"));
    await memoryFromElsewhere();
    git("init", "-q");
    for (const [ending, sealed] of [
      [".dreams.json", '{\n  "omegaDreamReceiptsEncrypted": 1\n}'],
      [".tombstones.json", '{"omegaMemoryEncrypted":1}'],
      [".dreams.json.undo/d1.undo.enc", '{"omegaDreamReceiptsEncrypted":1}'],
    ] as const) {
      const beside = `${file}${ending}`;
      mkdirSync(path.dirname(beside), { recursive: true });
      writeFileSync(beside, sealed);
      git("add", "-f", path.relative(folder, beside));
      expect([ending, memoryFileHold(file)]).toEqual([ending, undefined]);
      for (const other of ["{}", ` ${sealed}`, sealed.slice(0, -1)]) {
        writeFileSync(beside, other); // the last two only begin as a sealed one does
        expect([ending, other, memoryFileHold(file)]).toEqual([ending, other, "came-with-project"]);
      }
      git("rm", "-q", "-f", path.relative(folder, beside));
    }
    writeFileSync(`${file}.dreams.json`, "{}"); // git does not have it: an earlier release wrote it so
    expect(memoryFileHold(file)).toBeUndefined();
  });

  it("does not cover another key that takes its place", async () => {
    await createChatMemoryStore(file).put(note("mine"));
    rmSync(file);
    rmSync(`${file}.key`);
    await memoryFromElsewhere();
    expect(memoryFileHold(file)).toBe("came-with-project");
  });

  it("does not cover a key git tracks, or a file git tracks beside the memory", async () => {
    await createChatMemoryStore(file).put(note(FACT));
    git("init", "-q");
    git("add", "-f", ".omega/chat-memory.json");
    expect(memoryFileHold(file)).toBeUndefined(); // the file alone: only this key could have sealed it
    writeFileSync(`${file}.dreams.json`, "{}");
    git("add", "-f", ".omega/chat-memory.json.dreams.json");
    expect(memoryFileHold(file)).toBe("came-with-project");
    git("rm", "-q", "--cached", ".omega/chat-memory.json.dreams.json");
    git("add", "-f", ".omega/chat-memory.json.key");
    expect(memoryFileHold(file)).toBe("came-with-project");
  });

  it("is used when git cannot answer, because Omega wrote it down", async () => {
    await createChatMemoryStore(file).put(note(FACT));
    mkdirSync(path.join(folder, ".git")); // git finds no repository in it
    expect(memoryFileHold(file)).toBeUndefined();
  });
});
/** What Omega would find when it starts again: nothing of what this process remembers. */
async function laterProcess(): Promise<typeof import("./project-memory-store.js")> {
  vi.resetModules();
  return import("./project-memory-store.js");
}
describe.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "on an Omega home that cannot be written",
  () => {
    beforeEach(() => chmodSync(home, 0o500));
    afterEach(() => chmodSync(home, 0o700));
    it("a chat goes on with the memory it made, and a later one waits for the trust of the folder", async () => {
      const chat = createChatMemoryStore(file);
      for (const fact of ["one", "two", "three"]) await chat.put(note(fact));
      expect(await contents(chat)).toHaveLength(3);
      const later = await laterProcess();
      expect(later.memoryFileHold(file)).toBe("came-with-project");
      const line = foreignMemoryNotice(file, "not-used");
      expect(line).toContain("To use it, name it with `--memory-store .omega/chat-memory.json`.");
      expect(line).not.toContain("trust"); // the answer could not be saved
      chmodSync(home, 0o700);
      trust();
      expect(await contents(createChatMemoryStore(file))).toHaveLength(3);
    });
    it.each([0o500, 0o000])(
      "a memory the person names works, also in the next command, and the line does not say whose it is (mode %d)",
      async (mode) => {
        chmodSync(home, mode);
        const first = openMemoryFile(file, { graph: true });
        for (const fact of ["one", "two", "three"]) await first.put(note(fact));
        expect(await contents(first)).toHaveLength(3);
        const next = (await laterProcess()).openMemoryFile(file, { graph: true });
        await next.put(note("four"));
        expect(await contents(next)).toHaveLength(4);
        expect(said).toContain("cannot tell whether the memory in");
        expect(said).not.toContain("came with this project");
      },
    );
  },
);
describe("whether the Omega home can be written", () => {
  /** A process of its own, with the write tried as on Windows. */
  const tried = async (): Promise<() => boolean> => {
    vi.resetModules();
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    const { ownMemoryKeysCanBeNoted } = await import("./own-memory-keys.js");
    return () => ownMemoryKeysCanBeNoted(process.env);
  };
  it("is tried once, and nothing of the trial stays", async () => {
    expect((await tried())()).toBe(true);
    expect(readdirSync(home)).toEqual([]);
    writeFileSync(path.join(home, "memory-keys"), "one\n");
    expect((await tried())()).toBe(true);
    expect(ownKeys()).toEqual(["one"]);
    vi.stubEnv("OMEGA_HOME", path.join(home, "not", "there"));
    expect((await tried())()).toBe(true);
    expect(readdirSync(home)).toEqual(["memory-keys"]);
  });
  it("is no when the list is a folder, or a file is in the way of the home", async () => {
    mkdirSync(path.join(home, "memory-keys"));
    const can = await tried();
    expect(can()).toBe(false);
    rmSync(path.join(home, "memory-keys"), { recursive: true });
    expect(can()).toBe(false); // not tried again
    writeFileSync(path.join(home, "file"), "");
    vi.stubEnv("OMEGA_HOME", path.join(home, "file"));
    expect((await tried())()).toBe(false);
  });
});
describe("a workspace that cannot be opened", () => {
  it("has no project memory when it is a file, and a chat goes on", async () => {
    const notes = path.join(top, "notes.txt");
    writeFileSync(notes, "text");
    for (const workspace of [notes, path.join(notes, "below")]) {
      const none = path.join(workspace, ".omega", "chat-memory.json");
      await upgradeChatMemoryFile(none, process.env, () => undefined);
      await expect(createChatMemoryStore(none).put(note("one"))).rejects.toThrow();
    }
    expect(ownKeys()).toEqual([]);
    expect(readFileSync(notes, "utf8")).toBe("text");
  });

  describe.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "for its rights",
    () => {
      afterEach(() => {
        chmodSync(folder, 0o755);
        chmodSync(path.dirname(file), 0o755);
      });

      it("has none to the end of the chat, also when the folder opens right after the start", async () => {
        await memoryFromElsewhere();
        const before = state();
        process.chdir(top);
        chmodSync(folder, 0o000);
        await upgradeChatMemoryFile(file, process.env, () => undefined);
        const chat = createChatMemoryStore(file);
        chmodSync(folder, 0o755); // before the first read
        await expect(chat.list()).rejects.toThrow(/has no project memory/u);
        await expect(chat.put(note("one"))).rejects.toThrow(/has no project memory/u);
        recordDirectoryTrustDecision({
          workspaceRoot: folder,
          decision: "trusted",
          sessionId: "s1",
        });
        const lines: string[] = [];
        await upgradeChatMemoryFile(file, process.env, (line) => lines.push(line));
        await expect(createChatMemoryStore(file).list()).rejects.toThrow(/has no project memory/u);
        await expect(chat.put(note("two"))).rejects.toThrow(/has no project memory/u);
        expect(lines).toEqual([]);
        expect(state()).toEqual(before);
        expect(ownKeys()).toEqual([]);
      });

      it("a folder that opens between the start and the decision, or closes after it, uses nothing without trust", async () => {
        await memoryFromElsewhere();
        const before = state();
        process.chdir(top);
        const chat = createChatMemoryStore(file); // open at the decision
        for (const mode of [0o000, 0o755, 0o000, 0o755]) {
          chmodSync(folder, mode);
          await expect(chat.list()).rejects.toThrow();
          await expect(chat.put(note("one"))).rejects.toThrow();
        }
        await expect(chat.list()).rejects.toThrow(MemoryFileHeldError);
        expect(state()).toEqual(before);
        expect(ownKeys()).toEqual([]);
      });

      it("is not the case when only .omega/ in it is closed: that stays an error", async () => {
        await memoryFromElsewhere();
        chmodSync(path.dirname(file), 0o000);
        expect(() => memoryFileHold(file)).toThrow(/EACCES/u);
      });
    },
  );
});

describe.skipIf(process.platform === "win32")("a key from before this release", () => {
  const updated = async (): Promise<void> => {
    await wait(30);
    rmSync(firstStartPath(), { force: true }); // the earlier release wrote none
    noteFirstStart(process.env, { installedAt: Date.now() + 3_600_000 });
    await wait(30);
  };

  /** The line that a chat of the earlier release left in the Omega home. */
  const chatted = async (workspace = folder): Promise<void> => {
    const turn = { goal: "g", model: "m", workspace, status: "completed" as const };
    const earlier = createTrajectDbBridge({ workspaceRoot: folder, autoDetect: false });
    await earlier.recordTurn(turn);
  };

  it("is taken as the person's own, once and without a word", async () => {
    await memoryFromElsewhere();
    await chatted();
    await updated();
    expect(await contents(createChatMemoryStore(file))).toEqual([FACT]);
    expect(ownKeys()).toHaveLength(1);
    expect(said).toBe("");
    rmSync(firstStartPath());
    expect(memoryFileHold(file)).toBeUndefined();
  });

  it.each(["through a link to it", "in a second folder that has its `.omega` as a link"])(
    "is when the person chatted there %s",
    async (way) => {
      await memoryFromElsewhere();
      const other = path.join(top, "other");
      const isLink = way === "through a link to it";
      if (!isLink) mkdirSync(other);
      symlinkSync(
        isLink ? folder : path.join(folder, ".omega"),
        isLink ? other : path.join(other, ".omega"),
        "junction",
      );
      await wait(30);
      await chatted(other);
      await updated();
      const opened = path.join(isLink ? folder : other, ".omega", path.basename(file));
      expect(memoryFileHold(opened)).toBeUndefined();
      expect(ownKeys()).not.toEqual([]);
    },
  );

  it("is not in a folder where the person did not work, however old it is: it can have come between the update and the first start", async () => {
    await memoryFromElsewhere();
    await updated();
    expect(memoryFileHold(file)).toBe("came-with-project");
    expect(ownKeys()).toEqual([]);
  });

  it("is not when it came later, whatever time the archive gave it", async () => {
    const elsewhere = path.join(top, "archive");
    mkdirSync(elsewhere);
    await memoryFromElsewhere(path.join(elsewhere, "chat-memory.json"));
    await chatted();
    await updated();
    cpSync(elsewhere, path.dirname(file), { recursive: true });
    for (const name of [file, `${file}.key`]) utimesSync(name, new Date(0), new Date(0));
    expect(memoryFileHold(file)).toBe("came-with-project");
  });

  it.skipIf(!existsSync(OTHER_DISK) || statSync(OTHER_DISK).dev === statSync(tmpdir()).dev)(
    "is on another disk only when the person worked in that project before",
    async () => {
      const disk = mkdtempSync(path.join(OTHER_DISK, "omega-own-memory-key-"));
      try {
        const at = (project: string): string => path.join(disk, project, ".omega", "memory.json");
        for (const project of ["worked-in", "attached"]) {
          mkdirSync(path.dirname(at(project)), { recursive: true });
          await memoryFromElsewhere(at(project));
        }
        const turn = { goal: "g", model: "m", workspace: path.join(disk, "worked-in") };
        const store = { workspaceRoot: turn.workspace, autoDetect: false };
        await createTrajectDbBridge(store).recordTurn({ ...turn, status: "completed" });
        await updated();
        expect(memoryFileHold(at("attached"))).toBe("came-with-project");
        expect(ownKeys()).toEqual([]);
        // A turn of this release in that project does not change the answer.
        turn.workspace = path.join(disk, "attached");
        await createTrajectDbBridge(store).recordTurn({ ...turn, status: "completed" });
        expect(memoryFileHold(at("attached"))).toBe("came-with-project");
        expect(memoryFileHold(at("worked-in"))).toBeUndefined();
        expect(ownKeys()).toHaveLength(1);
      } finally {
        rmSync(disk, { recursive: true, force: true });
      }
    },
  );
  it("is not on an Omega home that is new", async () => {
    await memoryFromElsewhere();
    await wait(30);
    noteFirstStart(process.env, { installedAt: Date.now() - 3_600_000 });
    expect(memoryFileHold(file)).toBe("came-with-project");
  });

  it.each(["its own key", "a memory that came with the folder"])(
    "is not on a home this release made in the run that met %s",
    async (met) => {
      rmSync(home, { recursive: true });
      noteFirstStart(); // the run starts without a home
      if (met === "its own key") await createChatMemoryStore(file).put(note(FACT));
      else {
        await memoryFromElsewhere();
        mkdirSync(home); // by something else in this run
        expect(memoryFileHold(file)).toBe("came-with-project");
      }
      expect(JSON.parse(readFileSync(firstStartPath(), "utf8"))).toMatchObject({
        earlierHome: false,
      });
    },
  );
  it("is not when git tracks it, or cannot say", async () => {
    await memoryFromElsewhere();
    await updated();
    mkdirSync(path.join(folder, ".git"));
    expect(memoryFileHold(file)).toBe("came-with-project");
    rmSync(path.join(folder, ".git"), { recursive: true });
    git("init", "-q");
    git("add", "-f", ".omega/chat-memory.json.key");
    expect(memoryFileHold(file)).toBe("came-with-project");
    expect(ownKeys()).toEqual([]);
  });
  it.each(["tracks it", "cannot say"])(
    "is when git %s and the person worked in this very folder with that release",
    async (answer) => {
      await memoryFromElsewhere();
      await chatted();
      await updated();
      if (answer === "tracks it") {
        git("init", "-q");
        git("add", "-f", ".omega");
      } else mkdirSync(path.join(folder, ".git"));
      const copy = path.join(top, "copy");
      cpSync(folder, copy, { recursive: true });
      expect(memoryFileHold(path.join(copy, ".omega", path.basename(file)))).toBe(
        "came-with-project",
      );
      expect(await contents(createChatMemoryStore(file))).toEqual([FACT]);
      expect(said).toBe("");
      // It is written down for this folder: git may write the file again, and the copy still waits.
      rmSync(firstStartPath());
      writeFileSync(`${file}.key`, readFileSync(`${file}.key`));
      expect(memoryFileHold(file)).toBeUndefined();
      expect(memoryFileHold(path.join(copy, ".omega", path.basename(file)))).toBe(
        "came-with-project",
      );
      // Another key in its place is not that one.
      await memoryFromElsewhere(path.join(top, "other.json"));
      cpSync(path.join(top, "other.json.key"), `${file}.key`);
      expect(memoryFileHold(file)).toBe("came-with-project");
    },
  );
  it("is not when git tracks it and the first line of work there is from this release", async () => {
    await memoryFromElsewhere();
    await updated();
    git("init", "-q");
    git("add", "-f", ".omega");
    const turn = { goal: "g", model: "m", workspace: folder, status: "completed" as const };
    await createTrajectDbBridge({ workspaceRoot: folder, autoDetect: false }).recordTurn(turn);
    expect(memoryFileHold(file)).toBe("came-with-project");
    expect(ownKeys()).toEqual([]);
  });
});

describe.skipIf(process.platform === "win32")("a key file that other users can read", () => {
  const told = async (named = false): Promise<string[]> => {
    const lines: string[] = [];
    await upgradeChatMemoryFile(file, process.env, (text) => lines.push(text), named);
    return lines;
  };
  it("is named by a chat with the command that repairs it", async () => {
    await createChatMemoryStore(file).put(note(FACT));
    expect(await told()).toEqual([]);
    chmodSync(`${file}.key`, 0o644);
    const line = `The memory in .omega/chat-memory.json is not used, and nothing is saved in it, because other users of this computer can read its key file. Run \`chmod 600 .omega/chat-memory.json.key\` and start again.`;
    expect(await told()).toEqual([line]);
    vi.stubEnv("OMEGA_MEMORY_FILE_KEY", readFileSync(`${file}.key`, "utf8").trim());
    expect(await told()).toEqual([]); // the file is not needed then
    vi.stubEnv("OMEGA_MEMORY_FILE_KEY", "");
    chmodSync(`${file}.key`, 0o600);
    expect(await told()).toEqual([]);
    expect(await contents(createChatMemoryStore(file))).toEqual([FACT]);
  });
  it("is named once by a chat that answers one question, with the same exit code", async () => {
    await createChatMemoryStore(file).put(note(FACT));
    const ask = async (): Promise<number> => {
      said = "";
      await main(["chat", "--no-tui", "--backend", "echo", "hello"]);
      return said.split("chmod 600").length - 1;
    };
    expect(await ask()).toBe(0);
    const code = process.exitCode;
    chmodSync(`${file}.key`, 0o644);
    expect(await ask()).toBe(1);
    expect(process.exitCode).toBe(code);
    expect(printed).not.toContain("chmod 600");
  }, 60_000);
  it("waits its turn in a folder nobody has trusted, unless the person named the memory", async () => {
    await memoryFromElsewhere();
    chmodSync(`${file}.key`, 0o644);
    const [held] = await told();
    expect(held).toContain("came with this project");
    const [open, ...more] = await told(true);
    expect(open).toContain("chmod 600");
    expect(more).toEqual([]);
  });
  it("is named once by omega serve, omega web and omega code-worker", async () => {
    const memory = path.join(folder, ".omega", "memory.json");
    await createChatMemoryStore(memory).put(note(FACT));
    chmodSync(`${memory}.key`, 0o644);
    const count = (): number => said.split("chmod 600").length - 1;
    expect(openMind(path.dirname(memory), false)).toBeDefined();
    expect(count()).toBe(1);
    const other = path.join(folder, ".omega", "other.json");
    await memoryFromElsewhere(other);
    chmodSync(`${other}.key`, 0o644);
    heldServeMemory(folder, other);
    expect(count()).toBe(2);
    expect(said).not.toContain("It is used because you asked for it.");
  });
});

it("a clear-text memory that Omega encrypts has the person's own key", async () => {
  await new FileMemoryStore(file, { encryption: false, readLog: false }).put(note(FACT));
  trust();
  await upgradeChatMemoryFile(file, process.env, () => undefined);
  recordDirectoryTrustDecision({ workspaceRoot: folder, decision: "reduced", sessionId: "test" });
  expect(await contents(openMemoryFile(file))).toEqual([FACT]);
});
it("a dream schedule that git tracks starts no background dreaming over the person's own memory", async () => {
  const memory = path.join(folder, ".omega", "memory.json");
  await openMemoryFile(memory).put(note(FACT));
  writeFileSync(`${memory}.dream-schedule.json`, "{}\n");
  expect(heldServeMemory(folder, undefined)).toEqual({});
  expect(heldServeMemory(folder, memory).memoryDreaming).toBeUndefined();
  git("init", "-q");
  git("add", "-f", ".omega/memory.json.dream-schedule.json");
  expect(said).toBe("");
  expect(heldServeMemory(folder, undefined)).toEqual({ memoryDreaming: { enabled: false } });
  const served = heldServeMemory(folder, memory);
  expect(served.memoryDreaming).toEqual({ enabled: false });
  expect(await contents(served.projectMemory!)).toEqual([FACT]);
  expect(said).toContain("The dream schedule");
  expect(said).toContain("omega permissions trust-directory trusted");
  trust();
  expect(heldServeMemory(folder, undefined)).toEqual({});
});
describe("the mind of omega web and omega code-worker", () => {
  it("that came with the folder is not used until the folder is trusted", async () => {
    const mind = path.join(folder, ".omega", "mind");
    await memoryFromElsewhere(path.join(mind, "memory.json"));
    const before = state();
    expect(openMind(mind, false)).toBeUndefined();
    expect(said).toContain("came with this project");
    expect(state()).toEqual(before);
    const recalled = async (named: boolean): Promise<string[]> =>
      (await openMind(mind, named)!.memory.list()).map((record) => record.content);
    expect(await recalled(true)).toEqual([FACT]); // --mind-dir names it
    expect(said).toContain("It is used because you asked for it.");
    trust();
    expect(await recalled(false)).toEqual([FACT]);
  });
  it("that Omega made there is used again without a word", async () => {
    const mind = path.join(folder, ".omega", "mind");
    await openMind(mind, false)!.memory.put(note(FACT));
    const [record] = await openMind(mind, false)!.memory.list();
    expect(record!.content).toBe(FACT);
    expect(record!.metadata?.provenance).toMatchObject({ source: "unified-mind" });
    expect(said).toBe("");
  });
});

describe.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "a memory that cannot be opened",
  () => {
    const omega = (): string => path.dirname(file);
    afterEach(() => {
      if (lstatSync(omega()).isDirectory()) chmodSync(omega(), 0o755);
    });
    /** What keeps the memory closed, the words for it, and the way back. */
    const closed: Readonly<Record<string, readonly [() => void, string, () => void]>> = {
      "a closed folder": [
        () => chmodSync(omega(), 0o000),
        "permission denied.",
        () => chmodSync(omega(), 0o755),
      ],
      "a file in the place of the folder": [
        () => {
          renameSync(omega(), path.join(top, "aside"));
          writeFileSync(omega(), "text");
        },
        "a file is in the place of the folder.",
        () => {
          rmSync(omega());
          renameSync(path.join(top, "aside"), omega());
        },
      ],
      "a folder that is a link to itself": [
        () => {
          renameSync(omega(), path.join(top, "aside"));
          symlinkSync(".omega", omega());
        },
        "its links lead in a circle.",
        () => {
          rmSync(omega());
          renameSync(path.join(top, "aside"), omega());
        },
      ],
      "a key that may not be read": [
        () => chmodSync(`${file}.key`, 0o000),
        "permission denied for its key chat-memory.json.key.",
        () => chmodSync(`${file}.key`, 0o600),
      ],
      "a memory file that may not be read": [
        () => chmodSync(file, 0o000),
        "permission denied.",
        () => chmodSync(file, 0o600),
      ],
    };
    it.each(
      Object.keys(closed).flatMap((name) => [
        [name, true],
        [name, false],
      ]),
    )(
      "is not used to the end of the chat, and one line says why: %s (trusted folder: %s)",
      async (name, trusted) => {
        await memoryFromElsewhere();
        if (trusted) trust();
        const before = state();
        const [close, why, open] = closed[name as string]!;
        close();
        const lines: string[] = [];
        const say = (line: string): number => lines.push(line);
        await ensureMemoryStoreMigrated(file, { notice: say });
        const chat = createChatMemoryStore(file);
        await upgradeChatMemoryFile(file, process.env, say);
        expect(lines).toEqual([
          `[omega] The memory in ${path.dirname(file)} cannot be opened: ${why} The memory is not used: nothing is read from it or saved in it.`,
        ]);
        for (const opened of [false, true]) {
          if (opened) open();
          await expect(chat.list()).rejects.toThrow(/has no project memory/u);
          await expect(chat.put(note("one"))).rejects.toThrow(/has no project memory/u);
          await expect(createChatMemoryStore(file).put(note("two"))).rejects.toThrow();
        }
        expect(state()).toEqual(before); // the same key, the same sealed memory, and no file more
        expect(ownKeys()).toEqual([]);
      },
    );

    it("gets no new key when only the key is left and may not be read", async () => {
      await memoryFromElsewhere();
      trust();
      rmSync(file);
      const key = readFileSync(`${file}.key`, "utf8");
      chmodSync(`${file}.key`, 0o000);
      await expect(createChatMemoryStore(file).put(note("one"))).rejects.toThrow();
      await expect(openMemoryFile(file).put(note("one"))).rejects.toThrow(/EACCES/u);
      chmodSync(`${file}.key`, 0o600);
      expect(readFileSync(`${file}.key`, "utf8")).toBe(key);
      expect(existsSync(file)).toBe(false);
    });

    it("is not used either when its key is in the Omega home and may not be read there", async () => {
      await memoryFromElsewhere();
      trust();
      const key = path.join(home, "memory-store-keys", `${sealedKeyId(file)}.key`);
      mkdirSync(path.dirname(key), { mode: 0o700 });
      renameSync(`${file}.key`, key);
      const before = state();
      chmodSync(key, 0o000);
      const lines: string[] = [];
      await ensureMemoryStoreMigrated(file, { notice: (line) => lines.push(line) });
      const chat = createChatMemoryStore(file);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain(`cannot be opened: permission denied for its key ${key}.`);
      chmodSync(key, 0o600);
      await expect(chat.put(note("one"))).rejects.toThrow(/has no project memory/u);
      expect(state()).toEqual(before);
      expect(readdirSync(path.dirname(key))).toEqual([path.basename(key)]);
    });

    it.each(["the folder of the home keys is closed", "a folder has the name of the key"])(
      "says that its key cannot be read, never that it is missing, when %s",
      async (name) => {
        await memoryFromElsewhere();
        trust();
        const key = path.join(home, "memory-store-keys", `${sealedKeyId(file)}.key`);
        const keys = path.dirname(key);
        mkdirSync(keys, { mode: 0o700 });
        const isClosed = name.includes("closed");
        if (isClosed) renameSync(`${file}.key`, key);
        else {
          rmSync(`${file}.key`);
          mkdirSync(key);
        }
        const before = state();
        const lines: string[] = [];
        if (isClosed) chmodSync(keys, 0o000);
        await upgradeChatMemoryFile(file, process.env, (line) => lines.push(line));
        openNamedMemoryFile(file);
        await expect(openMemoryFile(file).list()).rejects.toThrow(isClosed ? /EACCES/u : /./u);
        chmodSync(keys, 0o700);
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain(
          isClosed
            ? `cannot be opened: its key could not be read, because the folder ${keys} cannot be opened (permission denied). Check who owns that folder and its permissions. The memory is not used`
            : `cannot be opened: a folder is in the place of its key ${key}. The memory is not used`,
        );
        expect(said).toBe(`[omega] ${lines[0]}\n`);
        expect(`${lines[0]}${said}`).not.toContain("missing");
        expect(state()).toEqual(before);
        expect(readdirSync(keys)).toEqual([path.basename(key)]);
      },
    );

    it("is not the case when the environment has the key", async () => {
      await memoryFromElsewhere();
      vi.stubEnv("OMEGA_MEMORY_FILE_KEY", readFileSync(`${file}.key`, "utf8").trim());
      chmodSync(`${file}.key`, 0o000);
      const lines: string[] = [];
      await ensureMemoryStoreMigrated(file, { notice: (line) => lines.push(line) });
      expect(await contents(createChatMemoryStore(file))).toEqual([FACT]);
      expect(lines).toEqual([]);
    });

    it.each(Object.keys(closed))(
      "is not used by a run, a server or a mind, and gives a command about it the system's error: %s",
      async (name) => {
        const memory = path.join(omega(), "memory.json");
        for (const at of [file, memory]) await memoryFromElsewhere(at);
        const before = state();
        const [close, why, open] = closed[name]!;
        close();
        if (name.includes("key")) chmodSync(`${memory}.key`, 0o000);
        if (name.includes("memory file")) chmodSync(memory, 0o000);
        const run = openNamedMemoryFile(file);
        const { projectMemory, memoryDreaming } = heldServeMemory(folder, file);
        expect(memoryDreaming).toEqual({ enabled: false });
        const isFolder = !/place of the folder|link/u.test(name);
        const mind = isFolder ? [openMind(omega(), true)!.memory] : [];
        if (!isFolder) expect(() => openMind(omega(), true)).toThrow(/EEXIST|ELOOP/u); // a mind makes its folder
        expect(openMind(omega(), false)).toBeUndefined();
        expect(said.split(`cannot be opened: ${why.slice(0, 15)}`)).toHaveLength(5);
        await expect(openMemoryFile(file).list()).rejects.toThrow(
          /^(EACCES|ENOTDIR)|parent is symlink/u,
        );
        await expect(openMemoryFile(file).put(note("x"))).rejects.toThrow();
        const model = openMemoryFile(file, undefined, false);
        open();
        for (const at of [memory, `${memory}.key`]) chmodSync(at, 0o600);
        for (const store of [run, projectMemory!, ...mind, model]) {
          await expect(store.list()).rejects.toThrow(/has no project memory/u);
          await expect(store.put(note("x"))).rejects.toThrow(/has no project memory/u);
        }
        expect(state()).toEqual(before);
      },
    );

    it("does not stop a chat or a list when the name of the file fits and the name of its key does not", async () => {
      const long = path.join(folder, "m".repeat(253)); // a name has at most 255 characters
      const line = `[omega] The memory in ${folder} cannot be opened: the name is too long for its key ${path.basename(long)}.key. The memory is not used: nothing is read from it or saved in it.`;
      const chat = ["chat", "--backend", "echo", "--model", "echo", "--memory-store", long];
      await main([...chat, "-p", "say it"]);
      expect(process.exitCode ?? 0).toBe(0);
      expect(printed).toContain("say it");
      expect(said.split(line)).toHaveLength(2);
      const run = openNamedMemoryFile(long);
      await expect(run.put(note("one"))).rejects.toThrow(/has no project memory/u);
      await main(["memory", "list", "--store", long, "--json"]);
      expect(process.exitCode ?? 0).toBe(0);
      expect(printed).toContain('"count": 0');
      expect(readdirSync(folder).filter((name) => name.startsWith("mmm"))).toEqual([]);
    }, 60_000);

    it("does not stop a prompt in a script", async () => {
      closed["a file in the place of the folder"]![0](); // Omega opens a closed folder of its own again
      const chat = ["chat", "--backend", "echo", "--model", "echo", "-p", "say it"];
      await main(chat);
      expect(process.exitCode ?? 0).toBe(0);
      expect(printed).toContain("say it");
      expect(
        said.split(`${path.join("project", ".omega")} cannot be opened: a file is in`),
      ).toHaveLength(2);
    }, 60_000);
  },
);
