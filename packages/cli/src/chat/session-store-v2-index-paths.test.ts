// The v2 session index is derived data under `<workspace>/.omega/`, which a repository can ship. A record file name it
// gives is read only as a plain name inside `records/`: one that leads elsewhere is never opened, renamed or quarantined.
import { execFileSync } from "node:child_process";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import type { AgentSpec, DurableRunRecord } from "@omega/core";
import { chatCommand } from "../chat-command.js";
import { chatSessionMatchesWithOutputs, eraseChatSessions } from "../chat-session-erasure.js";
import {
  CHAT_SESSION_INDEX_PROTOCOL,
  ChatSessionStoreV2,
  chatSessionStoreV2Root,
} from "./session-store-v2.js";

const agent: AgentSpec = {
  id: "omega-chat",
  name: "Omega",
  instructions: "chat",
  model: "fixture",
};
let dir: string;
let legacyPath: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-session-index-paths-"));
  legacyPath = path.join(dir, ".omega", "chat-sessions.json");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** Save one chat with that session id through `store`. */
function createChat(
  chatSessionId: string,
  store = new ChatSessionStoreV2(legacyPath, { notify: () => undefined }),
) {
  return store.create({
    agent,
    input: { input: "", sessionId: chatSessionId },
    metadata: { chatSessionId },
  });
}

async function tamperIndex(entries: readonly Record<string, string>[]): Promise<void> {
  const at = new Date().toISOString();
  await writeFile(
    path.join(chatSessionStoreV2Root(legacyPath), "index.json"),
    JSON.stringify({
      protocol: CHAT_SESSION_INDEX_PROTOCOL,
      updatedAt: at,
      entries: entries.map((entry) => ({ id: "planted", createdAt: at, updatedAt: at, ...entry })),
    }),
  );
}

describe("chat session store v2 index file names", () => {
  it.each([
    ["a parent path", "../../../decoy.txt"],
    ["an absolute path", ""],
    ["a backslash path", "..\\..\\..\\decoy.txt"],
  ])("never touches a file outside the store named by %s", async (_name, planted) => {
    const store = new ChatSessionStoreV2(legacyPath, { notify: () => undefined });
    await store.list();
    const decoy = path.join(dir, "decoy.txt");
    await writeFile(decoy, "not a record\n");
    await tamperIndex([{ file: planted === "" ? decoy : planted, chatSessionId: "predicted-id" }]);
    expect(await store.findBySessionId("predicted-id")).toBeUndefined();
    expect(await readFile(decoy, "utf8")).toBe("not a record\n");
    expect((await readdir(dir)).filter((name) => name.includes(".corrupt-"))).toEqual([]);
  });

  it("rebuilds an index that names a file elsewhere and still finds the real record", async () => {
    const store = new ChatSessionStoreV2(legacyPath, { notify: () => undefined });
    const record = await store.create({
      agent,
      input: { input: "", sessionId: "sess-real" },
      metadata: { chatSessionId: "sess-real" },
    });
    await tamperIndex([{ file: "../../../decoy.txt", chatSessionId: "sess-real" }]);
    expect((await store.findBySessionId("sess-real"))?.id).toBe(record.id);
  });
});

describe("chat session store v2 folders that are symbolic links", () => {
  it.each([["records"], ["store"]])(
    "refuses a store whose %s folder is a link that came with the repository, and reads, renames and chmods nothing there",
    async (which) => {
      const git = (...args: string[]) =>
        execFileSync("git", ["-c", "user.name=a", "-c", "user.email=a@b", ...args], { cwd: dir });
      git("init", "-q");
      await new ChatSessionStoreV2(legacyPath, { notify: () => undefined }).list();
      const root = chatSessionStoreV2Root(legacyPath);
      const outside = path.join(dir, "outside");
      const victims = which === "records" ? outside : path.join(outside, "records");
      await mkdir(victims, { recursive: true });
      await chmod(victims, 0o755);
      await writeFile(path.join(victims, "settings.json"), '{"theme":"dark"}\n');
      const linked = which === "records" ? path.join(root, "records") : root;
      await rm(linked, { recursive: true, force: true });
      await symlink(outside, linked);
      git("add", "-f", linked);
      const refusals = await Promise.all(
        [
          new ChatSessionStoreV2(legacyPath, { notify: () => undefined }).list(),
          new ChatSessionStoreV2(legacyPath, { notify: () => undefined }).findBySessionId(
            "predicted-id",
          ),
        ].map((attempt) =>
          attempt.then(
            () => "",
            (error: Error) => error.message,
          ),
        ),
      );
      for (const message of refusals) {
        expect(message).toMatch(/symbolic link/);
        expect(message).toContain("`omega permissions trust-directory trusted`");
        // An error message reaches crash reports: it names the folder in `.omega`, never a local path.
        expect(message).not.toContain(dir);
      }
      expect(await readdir(victims)).toEqual(["settings.json"]);
      expect(await readFile(path.join(victims, "settings.json"), "utf8")).toBe(
        '{"theme":"dark"}\n',
      );
      expect((await stat(victims)).mode & 0o777).toBe(0o755);
    },
  );

  it.each([["records"], ["store"]])(
    "a script that may not save through the link of its %s folder reads both ways out",
    async (which) => {
      const git = (...args: string[]) => execFileSync("git", args, { cwd: dir });
      git("init", "-q");
      await createChat("sess-old");
      const root = chatSessionStoreV2Root(legacyPath);
      const linked = which === "records" ? path.join(root, "records") : root;
      const moved = path.join(dir, "elsewhere");
      await rename(linked, moved);
      await symlink(moved, linked);
      git("add", "-f", linked);
      let printed = "";
      const write = (text: string) => ((printed += text), true);
      const exitCode = await chatCommand(["--workspace", dir, "--backend", "echo", "-p", "hello"], {
        env: { HOME: dir, OMEGA_HOME: path.join(dir, "home") },
        stdin: (async function* () {})(),
        stdout: { write },
        stderr: { write },
        isTty: false,
      });
      expect(exitCode).toBe(0);
      expect(printed).toContain("Echo: hello");
      expect(printed).toContain(
        `${path.relative(path.dirname(root), linked)} is a symbolic link. Remove it, or run \`omega permissions trust-directory trusted\`.`,
      );
    },
  );

  /** Two chats of an earlier release in a file in `folder`, and `chat-sessions.json` a link to it. */
  async function linkedOlderChats(
    tracked: boolean,
    folder = dir,
  ): Promise<{ moved: string; erased: DurableRunRecord; before: string }> {
    execFileSync("git", ["init", "-q"], { cwd: dir });
    const erased = await createChat("sess-old");
    const moved = path.join(folder, "older-chats.json");
    const before = JSON.stringify([erased, { ...erased, id: "durable_run_kept" }]);
    await writeFile(moved, before);
    await symlink(moved, legacyPath);
    if (tracked) execFileSync("git", ["add", "-f", legacyPath], { cwd: dir });
    await mkdir(path.join(dir, "receipts"));
    return { moved, erased, before };
  }
  const options = { reason: "asked", requestedBy: "the person" };

  it("erases an older chat from the file that the person's own chat-sessions.json link leads to", async () => {
    const { moved, erased } = await linkedOlderChats(false);
    const receipts = await eraseChatSessions(
      legacyPath,
      [erased],
      path.join(dir, "receipts"),
      options,
    );
    expect(receipts[0]?.verified).toBe(true);
    const ids = (JSON.parse(await readFile(moved, "utf8")) as { id: string }[]).map(
      (row) => row.id,
    );
    expect(ids).toEqual(["durable_run_kept"]);
    expect((await lstat(legacyPath)).isSymbolicLink()).toBe(true);
  });

  it.each([
    [
      "`omega sessions rm`",
      (store: ChatSessionStoreV2, id: string) => store.removeSessionRecords([id]),
    ],
    [
      "a chat deleted in the list of chats",
      (store: ChatSessionStoreV2, id: string) => store.deleteRecord(id),
    ],
  ])("removes an older chat there too: %s", async (_way, remove) => {
    const { moved, erased } = await linkedOlderChats(false);
    await remove(new ChatSessionStoreV2(legacyPath, { notify: () => undefined }), erased.id);
    const ids = (JSON.parse(await readFile(moved, "utf8")) as { id: string }[]).map(
      (row) => row.id,
    );
    expect(ids).toEqual(["durable_run_kept"]);
    expect((await lstat(legacyPath)).isSymbolicLink()).toBe(true);
  });

  it("goes on with a chat-sessions.json link that git tracks while it stays in the repository", async () => {
    const { moved, erased } = await linkedOlderChats(true);
    await rm(chatSessionStoreV2Root(legacyPath), { recursive: true }); // the first chat here since the earlier release
    const store = new ChatSessionStoreV2(legacyPath, { notify: () => undefined });
    expect((await store.list()).map((row) => row.id).sort()).toEqual(
      ["durable_run_kept", erased.id].sort(),
    );
    const fresh = await createChat("sess-new", store);
    await store.removeSessionRecords([erased.id]);
    const ids = (JSON.parse(await readFile(moved, "utf8")) as { id: string }[]).map(
      (row) => row.id,
    );
    expect(ids).toEqual(["durable_run_kept"]);
    expect((await store.list()).map((row) => row.id).sort()).toEqual(
      ["durable_run_kept", fresh.id].sort(),
    );
    expect((await lstat(legacyPath)).isSymbolicLink()).toBe(true);
  });

  it("neither copies nor erases the chats behind a chat-sessions.json link that git tracks and that leads elsewhere, and says so", async () => {
    const elsewhere = await mkdtemp(path.join(tmpdir(), "omega-older-chats-"));
    onTestFinished(() => rm(elsewhere, { recursive: true, force: true }));
    const { moved, erased, before } = await linkedOlderChats(true, elsewhere);
    const reason =
      "chat file chat-sessions.json is a symbolic link. Remove it, or run `omega permissions trust-directory trusted`.";
    await expect(
      new ChatSessionStoreV2(legacyPath, { notify: () => undefined }).list(),
    ).rejects.toThrow(reason);
    expect(await chatSessionMatchesWithOutputs(legacyPath, [erased])).toContain(reason);
    await expect(
      eraseChatSessions(legacyPath, [erased], path.join(dir, "receipts"), options),
    ).rejects.toThrow(reason);
    expect(await readdir(path.join(dir, "receipts"))).toEqual([]);
    expect(await readFile(moved, "utf8")).toBe(before);
    expect((await lstat(legacyPath)).isSymbolicLink()).toBe(true);
  });

  it.each([["records"], ["store"], [".omega"]])(
    "opens, lists, saves in and erases from a store whose %s folder is the person's own link, in a repository too",
    async (which) => {
      execFileSync("git", ["init", "-q"], { cwd: dir });
      const kept = await createChat("sess-kept");
      const root = chatSessionStoreV2Root(legacyPath);
      const linked =
        which === "records"
          ? path.join(root, which)
          : which === "store"
            ? root
            : path.dirname(root);
      const moved = path.join(dir, "other-drive");
      await rename(linked, moved);
      await symlink(moved, linked);

      const reopened = new ChatSessionStoreV2(legacyPath, { notify: () => undefined });
      expect((await reopened.findBySessionId("sess-kept"))?.id).toBe(kept.id);
      const added = await createChat("sess-new", reopened);
      expect(new Set((await reopened.list()).map((row) => row.id))).toEqual(
        new Set([kept.id, added.id]),
      );
      expect((await lstat(linked)).isSymbolicLink()).toBe(true);
      await mkdir(path.join(dir, "receipts"));
      const receipts = await eraseChatSessions(legacyPath, [kept], path.join(dir, "receipts"), {
        reason: "asked",
        requestedBy: "the person",
      });
      expect(receipts).toHaveLength(1);
      const names = (await readdir(moved, { recursive: true })).map(String);
      expect(names.filter((name) => name.includes(kept.id))).toEqual([]);
      expect(names.some((name) => name.endsWith(`${added.id}.json`))).toBe(true);
    },
  );
});
