/**
 * An `.omega` that is itself a link. One that git tracks and that leads out of the repository came with a project and shows Omega another project's
 * chats and memory: nothing is read or saved through it until the folder is trusted. Every other link is followed.
 */
import { execFileSync } from "node:child_process";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type AgentSpec, FileMemoryStore } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "./chat-command.js";
import { chatSessionMatchesWithOutputs } from "./chat-session-erasure.js";
import { recordDirectoryTrustDecision } from "./chat/directory-trust.js";
import { ChatSessionStoreV2 } from "./chat/session-store-v2.js";
import { createTrajectDbBridge } from "./chat/trajectdb-bridge.js";
import { firstStartPath, noteFirstStart } from "./first-start.js";
import { memoryCommand } from "./memory-command.js";
import { foreignMemoryNotice, memoryEncryptionHold, withPath } from "./project-data-gate.js";
import { memoryFileHold, openMemoryFile } from "./project-memory-store.js";

const agent: AgentSpec = {
  id: "omega-chat",
  name: "Omega",
  instructions: "chat",
  model: "fixture",
};
const REASON =
  "chat folder .omega is a symbolic link. Remove it, or run `omega permissions trust-directory trusted`.";
let top: string;
let folder: string;

const chats = (project: string): string => path.join(project, ".omega", "chat-sessions.json");
const memory = (project: string): string => path.join(project, ".omega", "chat-memory.json");
const openChats = (project: string): ChatSessionStoreV2 =>
  new ChatSessionStoreV2(chats(project), { notify: () => undefined });
const git = (...args: string[]): Buffer =>
  execFileSync("git", args, { cwd: folder, stdio: ["ignore", "pipe", "ignore"] });

async function fill(project: string): Promise<void> {
  await openChats(project).create({
    agent,
    input: { input: "", sessionId: "sess-old" },
    metadata: { chatSessionId: "sess-old" },
  });
  await remember(openMemoryFile(memory(project)));
}
function remember(store: FileMemoryStore): Promise<unknown> {
  return store.put({
    kind: "semantic",
    scope: "workspace",
    workspaceId: "w",
    content: "The deploy region is eu-west-3.",
    importance: 0.7,
    tags: [],
  });
}
/** Every name below `directory` with its rights and its text. */
function everything(directory: string): string[] {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .map((entry) => path.join(entry.parentPath, entry.name))
    .sort()
    .map((file) => {
      const info = lstatSync(file);
      return `${file} ${info.mode} ${info.isFile() ? readFileSync(file, "utf8") : ""}`;
    });
}
/** `.omega` of the project becomes a link to `target`, by a relative path as a repository would bring it. */
function link(target: string, tracked: boolean): void {
  symlinkSync(path.relative(folder, target), path.join(folder, ".omega"), "dir");
  if (tracked) git("add", "-f", ".omega");
}
/** One prompt of a script in the project, with the offline echo. */
async function script(): Promise<{ exitCode: number; printed: string }> {
  let printed = "";
  const write = (text: string) => ((printed += text), true);
  vi.spyOn(process.stderr, "write").mockImplementation((text) => write(String(text)));
  const exitCode = await chatCommand(
    ["--workspace", folder, "--backend", "echo", "-p", "which deploy region?"],
    { stdin: (async function* () {})(), stdout: { write }, stderr: { write }, isTty: false },
  );
  return { exitCode, printed };
}
const wait = (): Promise<unknown> => new Promise((resolve) => setTimeout(resolve, 30));
/** The person chats in `project` with an earlier release, and then starts this one for the first time. */
async function updateAfterChatIn(project: string): Promise<void> {
  await wait();
  const earlier = createTrajectDbBridge({ workspaceRoot: project, autoDetect: false });
  await earlier.recordTurn({ goal: "g", model: "m", workspace: project, status: "completed" });
  await wait();
  rmSync(firstStartPath(), { force: true });
  noteFirstStart(process.env, { installedAt: Date.now() + 3_600_000 });
  await wait();
}
/** The chats and the memory behind the link are used: an old chat is found, a new one is saved, the memory is open. */
async function expectFollowed(): Promise<void> {
  const store = openChats(folder);
  expect(await store.findBySessionId("sess-old")).toBeDefined();
  await store.create({
    agent,
    input: { input: "", sessionId: "sess-new" },
    metadata: { chatSessionId: "sess-new" },
  });
  expect(await store.list()).toHaveLength(2);
  expect(memoryFileHold(memory(folder))).toBeUndefined();
}

beforeEach(() => {
  top = mkdtempSync(path.join(tmpdir(), "omega-link-"));
  folder = path.join(top, "project");
  mkdirSync(folder);
  git("init", "-q");
  vi.stubEnv("OMEGA_HOME", path.join(top, "home", ".omega"));
  vi.stubEnv("OMEGA_PROFILE", undefined);
  vi.stubEnv("OMEGA_MEMORY_FILE_KEY", undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(top, { recursive: true, force: true });
});

describe("an .omega that git tracks as a link out of the repository", () => {
  for (const [where, holder] of [
    ["another project", "other"],
    ["the Omega home", "home"],
  ] as const)
    it(`to ${where}: its chats are neither read nor changed, and its memory counts as come with the project`, async () => {
      const other = path.join(top, holder);
      await fill(other);
      link(path.join(other, ".omega"), true);
      const before = everything(path.join(other, ".omega"));

      const store = openChats(folder);
      for (const attempt of [
        store.list(),
        store.findBySessionId("sess-old"),
        store.create({ agent, input: { input: "" }, metadata: { chatSessionId: "sess-new" } }),
      ])
        await expect(attempt).rejects.toThrow(REASON);
      expect(await chatSessionMatchesWithOutputs(chats(folder), [])).toContain(REASON);

      expect(memoryFileHold(memory(folder))).toBe("came-with-project");
      expect(foreignMemoryNotice(memory(folder), "not-used")).toContain(
        "until you trust the folder",
      );
      expect(() => openMemoryFile(memory(folder), undefined, false)).toThrow(
        "came with this project",
      );
      expect(everything(path.join(other, ".omega"))).toEqual(before);

      vi.stubEnv("OMEGA_MEMORY_FILE_KEY", "ab".repeat(32));
      expect(memoryFileHold(memory(folder))).toBe("came-with-project");
    });

  for (const [what, make] of [
    ["", () => path.join(top, "other", ".omega")],
    [
      " over a second link",
      () => {
        symlinkSync(path.join("..", "other"), path.join(folder, "state"), "dir");
        return path.join(folder, "state", ".omega");
      },
    ],
    [" when that is a circle", () => path.join(folder, ".omega")],
  ] as const)
    it(`to a folder that is not there yet${what}: nothing is made`, async () => {
      mkdirSync(path.join(top, "other"));
      link(make(), true);
      const { exitCode, printed } = await script();
      expect(exitCode).toBe(0);
      expect(printed).toContain("Echo: which deploy region?");
      expect(printed).toContain(REASON);
      expect(memoryFileHold(memory(folder))).toBe("came-with-project");
      expect(readdirSync(path.join(top, "other"))).toEqual([]);
    });

  it("counts as one when git tracks only a link on the way", async () => {
    await fill(path.join(top, "other"));
    symlinkSync(path.join("..", "other"), path.join(folder, "state"), "dir");
    link(path.join(folder, "state", ".omega"), false);
    await updateAfterChatIn(folder);
    await expectFollowed();
    git("add", "-f", "state");
    await expect(openChats(folder).list()).rejects.toThrow(REASON);
  });

  it("counts as one also when git cannot answer", async () => {
    await fill(path.join(top, "other"));
    link(path.join(top, "other", ".omega"), true);
    writeFileSync(path.join(folder, ".git", "index"), "no index");
    await expect(openChats(folder).list()).rejects.toThrow(REASON);
  });

  it("a clear-text memory behind it is not read either", async () => {
    const other = path.join(top, "other");
    mkdirSync(path.join(other, ".omega"), { recursive: true });
    await remember(new FileMemoryStore(memory(other), { encryption: false }));
    link(path.join(other, ".omega"), true);
    expect(memoryEncryptionHold(memory(folder))).toBe("came-with-project");
    expect(memoryFileHold(memory(folder))).toBe("came-with-project");
  });

  it("a script answers, and prints why the chat is not saved and both ways out", async () => {
    const other = path.join(top, "other");
    await fill(other);
    link(path.join(other, ".omega"), true);
    const { exitCode, printed } = await script();
    expect(exitCode).toBe(0);
    expect(printed).toContain("Echo: which deploy region?");
    expect(printed).toContain(REASON);
    expect(printed).not.toContain("eu-west-3");
  });

  it("a memory command does not use what is behind it, unless --store names the file", async () => {
    const other = path.join(top, "other");
    const file = path.join(folder, ".omega", "memory.json");
    mkdirSync(path.join(other, ".omega"), { recursive: true });
    await remember(openMemoryFile(path.join(other, ".omega", "memory.json")));
    link(path.join(other, ".omega"), true);
    const before = everything(path.join(other, ".omega"));
    let printed = "";
    const stdout = { write: (text: string) => ((printed += text), true) };
    const io = { stdin: process.stdin, stdout };
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const here = process.cwd();
    process.chdir(folder);
    try {
      const put = ["put", "--kind", "semantic", "--content", "x", "--importance", "0.5"];
      for (const args of [["list"], put, ["erase", "--all", "--yes"]]) {
        const refusal = memoryCommand(args, io);
        await expect(refusal).rejects.toThrow("omega permissions trust-directory trusted");
        await expect(refusal).rejects.toThrow("--store ");
      }
      const team = memoryCommand(["team", "tree"], io);
      await expect(team).rejects.toThrow(`\`${withPath("--root", path.join(folder, ".omega"))}\``);
      await expect(team).rejects.toThrow("omega permissions trust-directory trusted");
      expect(printed).toBe("");
      expect(everything(path.join(other, ".omega"))).toEqual(before);
      expect(await memoryCommand(["list", "--store", file], io)).toBe(0);
      expect(printed).toContain("eu-west-3");
      // What the person names is theirs to use, and the way out in the refusal works.
      expect(await memoryCommand(["team", "help"], io)).toBe(0);
      expect(await memoryCommand(["team", "tree", "--root", path.join(folder, ".omega")], io)).toBe(
        0,
      );
      const log = path.join(folder, ".omega", "memory-service", "events.jsonl");
      mkdirSync(path.dirname(log), { recursive: true });
      writeFileSync(log, "");
      expect(await memoryCommand(["event-log", "verify", log], io)).toBe(0);
      recordDirectoryTrustDecision({ workspaceRoot: folder, decision: "trusted", sessionId: "t" });
      printed = "";
      expect(await memoryCommand(["list"], io)).toBe(0);
      expect(printed).toContain("eu-west-3");
    } finally {
      process.chdir(here);
    }
  });

  it("a clear-text memory behind it that --store names is read, with one line, and not changed", async () => {
    const other = path.join(top, "other");
    const file = path.join(folder, ".omega", "memory.json");
    mkdirSync(path.join(other, ".omega"), { recursive: true });
    const plain = path.join(other, ".omega", "memory.json");
    await remember(new FileMemoryStore(plain, { encryption: false }));
    link(path.join(other, ".omega"), true);
    const before = everything(path.join(other, ".omega"));
    let printed = "";
    let said = "";
    vi.spyOn(process.stderr, "write").mockImplementation((text) => ((said += String(text)), true));
    const stdout = { write: (text: string) => ((printed += text), true) };
    const io = { stdin: process.stdin, stdout };
    expect(await memoryCommand(["list", "--store", file], io)).toBe(0);
    expect(printed).toContain("eu-west-3");
    expect(said).toContain("It is used because you asked for it");
    expect(said).not.toContain("not used");
    const put = ["put", "--content", "x", "--importance", "0.5", "--workspace-id", "p"];
    await expect(memoryCommand([...put, "--store", file], io)).rejects.toThrow("read-only");
    expect(everything(path.join(other, ".omega"))).toEqual(before);
  });

  it("is followed once the folder is trusted", async () => {
    await fill(path.join(top, "other"));
    link(path.join(top, "other", ".omega"), true);
    recordDirectoryTrustDecision({ workspaceRoot: folder, decision: "trusted", sessionId: "test" });
    await expectFollowed();
  });
});

describe("any other .omega that is a link is followed", () => {
  it("one the person made, which git does not track", async () => {
    await fill(folder);
    renameSync(path.join(folder, ".omega"), path.join(top, "other-drive"));
    link(path.join(top, "other-drive"), false);
    await updateAfterChatIn(folder);
    await expectFollowed();
    rmSync(path.join(top, "home", ".omega", "trajectories"), { recursive: true });
    rmSync(firstStartPath()); // it was written down
    expect(memoryFileHold(memory(folder))).toBeUndefined();
  });

  it.each(["plain", "with its own .git", "in a repository of the person", "to the Omega home"])(
    "but the memory behind one that is not known to be the person's waits for trust (%s)",
    async (kind) => {
      const isHome = kind.endsWith("home");
      const holder = isHome ? path.join(top, "home") : path.join(top, "other");
      mkdirSync(holder, { recursive: true });
      await fill(holder);
      if (!kind.startsWith("with")) rmSync(path.join(folder, ".git"), { recursive: true });
      if (kind.startsWith("in")) mkdirSync(path.join(top, ".git"));
      link(path.join(holder, ".omega"), false);
      await updateAfterChatIn(holder);
      const before = readFileSync(memory(holder), "utf8");
      expect(memoryFileHold(memory(folder))).toBe("came-with-project");
      expect(foreignMemoryNotice(memory(folder), "not-used")).toMatch(
        /is a link to .*chat-memory\.json, outside this project\. It is not used.*trust-directory trusted` \(run it in .*project\)/u,
      );
      expect((await script()).printed).toContain("outside this project");
      expect(readFileSync(memory(holder), "utf8")).toBe(before);
      recordDirectoryTrustDecision({ workspaceRoot: folder, decision: "trusted", sessionId: "t" });
      expect(memoryFileHold(memory(folder))).toBeUndefined();
    },
  );

  it("one in a git worktree that leads to its checkout", async () => {
    await fill(folder);
    git(
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.com",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "first",
    );
    const tree = path.join(top, "tree");
    git("worktree", "add", "-q", "--detach", tree);
    symlinkSync(path.join(folder, ".omega"), path.join(tree, ".omega"), "junction");
    expect(memoryFileHold(memory(tree))).toBeUndefined();
  });

  // Git never makes a junction of Windows; elsewhere the second case is a link with an absolute path.
  for (const kind of ["dir", "junction"] as const)
    it(`one the person put in the place of a folder with files that git tracks (${kind})`, async () => {
      await fill(folder);
      writeFileSync(path.join(folder, ".omega", "team-policy.md"), "Be kind.");
      git("add", "-f", ".omega/team-policy.md");
      renameSync(path.join(folder, ".omega"), path.join(top, "other-drive"));
      symlinkSync(path.join(top, "other-drive"), path.join(folder, ".omega"), kind);
      await updateAfterChatIn(folder);
      await expectFollowed();
    });

  it("one that git tracks and that stays in the repository", async () => {
    await fill(folder);
    renameSync(path.join(folder, ".omega"), path.join(folder, "state"));
    link(path.join(folder, "state"), true);
    await expectFollowed();
  });

  it("one that git tracks and that leads to a folder of the repository that is not there yet", async () => {
    link(path.join(folder, "state"), true);
    expect((await script()).printed).not.toContain(REASON);
    expect(memoryFileHold(memory(folder))).toBeUndefined();
  });

  it("the Omega home itself, kept in a repository with the person's other settings", async () => {
    vi.stubEnv("OMEGA_HOME", path.join(folder, ".omega"));
    await fill(folder);
    writeFileSync(path.join(folder, ".profile"), "");
    renameSync(path.join(folder, ".omega"), path.join(top, "settings"));
    link(path.join(top, "settings"), true);
    await expectFollowed();
  });
});
