// What `omega memory erase` does with the records of past turns (trajectories), beyond `--user <id> --transcripts`: a plain
// `--user` erase takes them too, a project or session erase with `--transcripts` takes those of its sessions, and the last line
// names the copies on a TrajectDB server. Evidence class: deterministic fixtures through the public CLI entry (memoryCommand),
// with trajectories and sessions written by the chat's own bridge and session store in temp folders. No model, no network: the
// server is a stub transport. Synthetic data only.
import { existsSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileMemoryStore, type AgentSpec } from "@omega/core";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { memoryCommand, type MemoryCommandIo } from "./memory-command.js";
import { sessionsCommand } from "./sessions-command.js";
import {
  CHAT_SESSION_METADATA_KEY,
  CHAT_TRANSCRIPT_METADATA_KEY,
  persistTranscript,
  resolveSessionRecord,
} from "./chat/session-controls.js";
import { fileSessionHandoffStore } from "./chat/session-handoff.js";
import { storableSessionName } from "./chat/session-name.js";
import { anotherChatNotice, registerLiveSession } from "./chat/live-sessions.js";
import { ChatSessionStoreV2 } from "./chat/session-store-v2.js";
import { createChatShare } from "./chat/share-surface.js";
import { tuiComposerDraftFilePath } from "./chat/tui/composer-draft-store.js";
import { eraseTurnRecords } from "./chat/trajectory-erasure.js";
import {
  createTrajectDbBridge,
  defaultTrajectDbStorePath,
  trajectoryUserId,
  type TrajectDbRemoteTransport,
} from "./chat/trajectdb-bridge.js";

const AGENT: AgentSpec = {
  id: "omega-chat",
  name: "Omega Chat",
  instructions: "Chat.",
  model: "fixture",
};
const DOCS = "(docs: https://docs.futureagi.com/docs/omega/how-to/memory/erase-a-users-data)";
const at = (address: string): string =>
  `any copies of past turns sent to the TrajectDB server at ${address}, which only whoever runs that server can remove`;
const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

let home = "",
  folder = "",
  omega = "";
beforeEach(async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-erase-past-turns-")));
  dirs.push(root);
  [home, folder] = [path.join(root, "home"), path.join(root, "shop")];
  omega = path.join(folder, ".omega");
  await Promise.all([mkdir(home, { recursive: true }), mkdir(omega, { recursive: true })]);
  vi.stubEnv("OMEGA_HOME", home);
  for (const name of ["OMEGA_TRAJECTDB_URL", "TRAJECTDB_URL", "OMEGA_PROFILE"])
    vi.stubEnv(name, undefined);
  vi.stubEnv("OMEGA_TRAJECTDB_AUTODETECT", "0");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

const sent = (): TrajectDbRemoteTransport =>
  ({
    ping: async () => true,
    ingest: async () => undefined,
    search: async () => [],
  }) as unknown as TrajectDbRemoteTransport;

/** One turn, recorded as the chat records it. */
async function turn(
  goal: string,
  sessionId: string,
  userId?: string,
  options: { readonly workspace?: string; readonly url?: string; readonly project?: string } = {},
): Promise<void> {
  const workspaceRoot = options.workspace ?? folder;
  const bridge = createTrajectDbBridge({
    workspaceRoot,
    env: process.env,
    ...(userId !== undefined ? { userId } : {}),
    ...(options.project !== undefined ? { projectId: options.project } : {}),
    ...(options.url !== undefined ? { url: options.url, transport: sent() } : {}),
  });
  await bridge.recordTurn({
    goal,
    workspace: workspaceRoot,
    sessionId,
    model: "fixture",
    toolsUsed: ["read_file"],
    filesChanged: [],
    verifyVerdict: "none",
    status: "completed",
    tokens: 1,
    costUsd: 0,
    durationMs: 1,
  } as unknown as Parameters<typeof bridge.recordTurn>[0]);
}

async function remember(ownerId: string, orgId?: string): Promise<void> {
  await new FileMemoryStore(path.join(omega, "chat-memory.json")).put({
    scope: "user",
    ownerId,
    content: `SYNTH record of ${ownerId}`,
    tags: [],
    importance: 0.5,
    metadata: {},
    ...(orgId !== undefined ? { orgId } : {}),
  } as Parameters<FileMemoryStore["put"]>[0]);
}

async function session(sessionId: string, userId?: string, project = "shop"): Promise<void> {
  const store = new ChatSessionStoreV2(path.join(omega, "chat-sessions.json"), {
    notify: () => undefined,
  });
  const record = await resolveSessionRecord(store, AGENT, sessionId, project, userId);
  await persistTranscript(store, record.id, [
    { role: "user", content: `SYNTH ${project} ${sessionId} ${userId}` },
    { role: "assistant", content: "Noted." },
  ]);
}

/** Every trajectory left in the home, as `goal`, also in a file that a replacement left. */
async function left(): Promise<string[]> {
  const root = path.join(home, "trajectories"),
    names = await readdir(root, { recursive: true }).catch(() => [] as string[]);
  const texts = await Promise.all(
    names
      .filter((name) => /\.jsonl(?:\.|$)/u.test(name))
      .map((name) => readFile(path.join(root, name), "utf8").catch(() => "")),
  );
  return texts
    .join("")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => (JSON.parse(line) as { goal: string }).goal)
    .sort();
}

async function erase(
  ...args: string[]
): Promise<{ code: number; stdout: string; stderr: string; last: string }> {
  const out: string[] = [];
  let stderr = "";
  const io: MemoryCommandIo = {
    stdout: { write: (chunk: string) => out.push(chunk) },
    stdin: (async function* () {})(),
  };
  const spy = vi
    .spyOn(process.stderr, "write")
    .mockImplementation((chunk: string | Uint8Array) => ((stderr += String(chunk)), true));
  try {
    const code = await memoryCommand(
      [
        "erase",
        ...args,
        "--store",
        path.join(omega, "chat-memory.json"),
        "--receipt-dir",
        path.join(omega, "receipts"),
        ...(args.includes("--transcripts")
          ? ["--session-store", path.join(omega, "chat-sessions.json")]
          : []),
      ],
      io,
    );
    const stdout = out.join("");
    return { code, stdout, stderr, last: stdout.trimEnd().split("\n").at(-1) ?? "" };
  } finally {
    spy.mockRestore();
  }
}

describe("omega memory erase and the records of past turns", () => {
  it("a plain --user erase lists them in --dry-run and erases them; another user's stay", async () => {
    await remember("dana");
    await turn("dana one", "s1", "dana");
    await turn("dana two", "s2", "dana");
    await turn("lee one", "s1", "lee");
    await turn("nobody", "s1");
    const preview = await erase("--user", "dana", "--dry-run");
    expect([preview.code, preview.stdout]).toEqual([
      0,
      expect.stringContaining("  2 trajectories (records of past turns)\n"),
    ]);
    expect(await left()).toHaveLength(4);
    const result = await erase("--user", "dana");
    expect([result.code, result.stdout]).toEqual([
      0,
      expect.stringContaining("  2 trajectories (records of past turns) erased\n"),
    ]);
    expect(result.last).toBe(`not erased here: memory blocks and chat transcripts ${DOCS}`);
    expect(await left()).toEqual(["lee one", "nobody"]);
    // The next chat of the user opens an empty history, so the rows are not copied back from the shared file.
    expect(
      createTrajectDbBridge({ workspaceRoot: folder, env: process.env, userId: "dana" }).listRecent(
        25,
      ),
    ).toEqual([]);
    expect((await erase("--user", "dana")).code).toBe(1);
  });

  it("a user without such records gets the answer of earlier releases", async () => {
    await remember("dana");
    const result = await erase("--user", "dana", "--json");
    expect(result.code).toBe(0);
    expect(
      Object.keys(JSON.parse(result.stdout) as object).filter((key) => key.startsWith("traject")),
    ).toEqual([]);
  });

  it("with --org-id they stay, and the last line counts them", async () => {
    await remember("dana", "org-a");
    await turn("dana one", "s1", "dana");
    const result = await erase("--user", "dana", "--org-id", "org-a");
    expect([result.code, result.last]).toEqual([
      0,
      `not erased here: memory blocks, chat transcripts and 1 trajectory (records of past turns) of this user, which name no organization ${DOCS}`,
    ]);
    expect(await left()).toEqual(["dana one"]);
  });

  it("a file that cannot be read does not stop a plain erase: the rest goes, the file is named, exit 3", async () => {
    await remember("dana");
    await turn("dana one", "s1", "dana");
    await mkdir(path.join(omega, "trajectories.jsonl"));
    const preview = await erase("--user", "dana", "--dry-run");
    expect([preview.code, preview.stdout]).toEqual([
      0,
      expect.stringMatching(/trajectories\.jsonl cannot be read \(EISDIR\)/u),
    ]);
    const result = await erase("--user", "dana");
    expect([result.code, result.stdout]).toEqual([
      3,
      expect.stringMatching(/trajectories\.jsonl could not be erased \(EISDIR\)/u),
    ]);
    expect(result.last).toContain("records of past turns");
    expect(await left()).toEqual([]);
    expect(await new FileMemoryStore(path.join(omega, "chat-memory.json")).list()).toEqual([]);
  });

  it("a project erase with --transcripts takes those of its sessions, not those of another folder, session or user", async () => {
    await session("s1");
    await session("s2", "lee");
    await turn("mine", "s1");
    await turn("lee mine", "s2", "lee");
    await turn("other folder", "s1", undefined, {
      workspace: path.join(path.dirname(folder), "elsewhere"),
    });
    await turn("other session", "s9");
    await turn("same session name, other user", "s1", "dana");
    const result = await erase("--workspace-id", "shop", "--transcripts", "--blocks");
    expect([result.code, result.stdout]).toEqual([
      0,
      expect.stringContaining("  2 trajectories (records of past turns) erased\n"),
    ]);
    expect(await left()).toEqual([
      "other folder",
      "other session",
      "same session name, other user",
    ]);
  });

  it("--sessions with --transcripts takes those of the named session only", async () => {
    await session("s1");
    await session("s2");
    await turn("one", "s1");
    await turn("two", "s2");
    const result = await erase("--sessions", "s1", "--transcripts", "--blocks");
    expect([result.code, result.last]).toEqual([0, "not erased here: nothing"]);
    expect(await left()).toEqual(["two"]);
  });

  it("a server that is set is named by its address only, and the exit status stays 0", async () => {
    await remember("dana");
    vi.stubEnv("OMEGA_TRAJECTDB_URL", "https://traces.example.com:8443/tenant-key?token=secret");
    const result = await erase("--user", "dana", "--blocks", "--transcripts");
    expect([result.code, result.last]).toEqual([
      0,
      `not erased here: ${at("https://traces.example.com:8443")} ${DOCS}`,
    ]);
    await remember("dana");
    const json = await erase("--user", "dana", "--json");
    expect(JSON.parse(json.stdout)).toMatchObject({
      trajectoryServers: ["https://traces.example.com:8443"],
    });
    expect(result.stdout + json.stdout).not.toMatch(/secret|tenant-key/u);
    // A chat sends nothing to an address with a password in it, so there is no copy to name.
    vi.stubEnv("OMEGA_TRAJECTDB_URL", "https://key:secret@traces.example.com");
    await remember("dana");
    expect((await erase("--user", "dana", "--blocks", "--transcripts")).last).toBe(
      "not erased here: nothing",
    );
  });

  it("a server that a chat sent a turn to is named later too, when no setting names it any more", async () => {
    await remember("dana");
    await turn("dana one", "s1", "dana", { url: "http://127.0.0.1:18090" });
    const note = path.join(
      path.dirname(defaultTrajectDbStorePath(process.env, "dana")),
      "trajectory-servers.json",
    );
    expect(JSON.parse(await readFile(note, "utf8"))).toEqual({
      servers: ["http://127.0.0.1:18090"],
    });
    for (let round = 0; round < 2; round++) {
      const result = await erase("--user", "dana", "--blocks", "--transcripts");
      expect([result.code, result.last]).toEqual([
        0,
        `not erased here: ${at("http://127.0.0.1:18090")} ${DOCS}`,
      ]);
      await remember("dana");
    }
    await writeFile(
      note,
      JSON.stringify({ servers: ["javascript:alert(1)", 7, "http://a.example/\u001b[31m"] }),
    );
    expect((await erase("--user", "dana", "--blocks", "--transcripts")).last).toBe(
      `not erased here: ${at("http://a.example")} ${DOCS}`,
    );
    await remember("dana");
    const servers = [1, 2, 3, 4, 5].map((n) => `http://s${n}.example`);
    await writeFile(note, JSON.stringify({ servers }));
    const many = await erase("--user", "dana", "--json");
    expect(JSON.parse(many.stdout)).toMatchObject({ trajectoryServers: servers });
    await remember("dana");
    expect((await erase("--user", "dana")).last).toContain(
      "TrajectDB servers at http://s1.example, http://s2.example, http://s3.example and 2 more (--json names them), which only whoever runs those servers can remove",
    );
  });

  it("shared pages and handed-over tasks of the erased sessions stay, and the last line counts them", async () => {
    await session("s1", "dana");
    await session("s2", "lee");
    const messages = [{ role: "user" as const, content: "SYNTH shared" }];
    for (const sessionId of ["s1", "s2"]) {
      createChatShare({ sessionId, workspace: folder, messages });
      fileSessionHandoffStore(folder).append({
        sessionId,
        projectId: "shop",
        instruction: "SYNTH later",
        target: "daemon",
        transcriptDigest: "SYNTH digest",
        turns: 1,
      });
    }
    const result = await erase("--user", "dana", "--blocks", "--transcripts");
    expect([result.code, result.last]).toEqual([
      0,
      `not erased here: 1 shared page of a session with an erased id (/share revoke <id> in the chat removes one) and 1 task handed over from one with /offload or /cloud (.omega/handoff-runs.json) ${DOCS}`,
    ]);
    await session("s1", "dana");
    await writeFile(path.join(omega, "handoff-runs.json"), "{");
    expect((await erase("--user", "dana", "--blocks", "--transcripts")).last).toContain(
      "handoff-runs.json cannot be read",
    );
  });

  it("a --store file that does not exist ends with 1 and erases nothing", async () => {
    await turn("dana one", "s1", "dana");
    for (const more of [[], ["--dry-run"], ["--json"], ["--blocks"], ["--transcripts"]]) {
      const result = await erase("--user", "dana", ...more);
      expect([more, result.code]).toEqual([more, 1]);
      expect(result.stdout + result.stderr).toContain("Check the selector and --store");
      expect(result.stdout + result.stderr).toContain(
        "Not erased: 1 trajectory (records of past turns) of this user.",
      );
    }
    expect(await left()).toEqual(["dana one"]);
  });

  it("without a --store file, --transcripts still erases a saved session that matches", async () => {
    await session("s1", "dana");
    await turn("dana one", "s1", "dana");
    expect((await erase("--user", "dana", "--transcripts")).code).toBe(0);
    expect(await left()).toEqual([]);
  });

  it("a store with no record of the user: only past turns go, exit 0, and the answer says to check --store", async () => {
    await remember("lee");
    await turn("dana one", "s1", "dana");
    const preview = await erase("--user", "dana", "--dry-run", "--json");
    const hint = expect.stringContaining("check the selector and --store") as unknown;
    expect(JSON.parse(preview.stdout)).toMatchObject({ matched: 0, trajectoriesMatched: 1, hint });
    const result = await erase("--user", "dana");
    expect([result.code, result.stdout]).toEqual([0, hint]);
    expect(await left()).toEqual([]);
  });

  it("--json names the file it could not erase from, also in --dry-run", async () => {
    await remember("dana");
    const file = path.join(omega, "trajectories.jsonl");
    await mkdir(file);
    const failed = { trajectoryFilesFailed: [{ file, code: "EISDIR" }] };
    const preview = await erase("--user", "dana", "--dry-run", "--json");
    expect([preview.code, JSON.parse(preview.stdout)]).toEqual([
      0,
      expect.objectContaining(failed),
    ]);
    const result = await erase("--user", "dana", "--json");
    expect([result.code, JSON.parse(result.stdout)]).toEqual([3, expect.objectContaining(failed)]);
  });

  it("keeps the turns when another project of the folder has a session with the same id and user", async () => {
    for (const user of [undefined, "dana"]) {
      await session("s1", user, "a");
      await session("s1", user, "b");
      await session("s2", user, "a");
      await turn(`of a or b, ${user}`, "s1", user);
      await turn(`of a, ${user}`, "s2", user);
    }
    const result = await erase("--workspace-id", "a", "--blocks", "--transcripts");
    expect([result.code, await left()]).toEqual([0, ["of a or b, dana", "of a or b, undefined"]]);
    expect(result.last).toContain(
      "2 trajectories (records of past turns) of the erased chat sessions",
    );
    // The other project's session goes too: now nobody else can have them.
    expect((await erase("--workspace-id", "b", "--blocks", "--transcripts")).last).toBe(
      "not erased here: nothing",
    );
    expect(await left()).toEqual([]);
  });

  it("takes the turns of its project when another project of the folder has a session of that name", async () => {
    const elsewhere = path.join(home, "elsewhere");
    for (const user of [undefined, "dana"]) {
      await session("s1", user, "a");
      await session("s1", user, "b");
      await turn(`of a, ${user}`, "s1", user, { project: "a" });
      await turn(`of b, ${user}`, "s1", user, { project: "b" });
    }
    // Folders of one name share a project id: the folder has to match too, and the row that stays is counted.
    await turn("another folder", "s1", undefined, { project: "a", workspace: elsewhere });
    const result = await erase("--workspace-id", "a", "--blocks", "--transcripts");
    expect([result.code, await left()]).toEqual([
      0,
      ["another folder", "of b, dana", "of b, undefined"],
    ]);
    expect(result.last).toContain("not erased here: 1 trajectory (records of past turns)");
  });

  it("does not take the turns of another project when only this one has a saved session of that name", async () => {
    await session("s1", "dana", "a");
    await turn("of a", "s1", "dana", { project: "a" });
    await turn("of b", "s1", "dana", { project: "b" });
    const result = await erase("--workspace-id", "a", "--blocks", "--transcripts");
    expect([result.last, await left()]).toEqual(["not erased here: nothing", ["of b"]]);
  });

  it("counts the turns of a user whose name looks like a key, and keeps what such a user may have", async () => {
    const user = ["sk", "u1234567890abcdefghij"].join("-");
    await session("s1", user, "a");
    await session("s2", "dana", "a");
    await session("s2", user, "b");
    await turn("masked user", "s1", user, { project: "a" });
    await turn("masked user of b", "s1", user, { project: "b" });
    await turn("an older one", "s2", "dana");
    const result = await erase("--workspace-id", "a", "--blocks", "--transcripts");
    expect([result.code, await left()]).toEqual([
      0,
      ["an older one", "masked user", "masked user of b"],
    ]);
    expect(result.last).toContain(
      "2 trajectories (records of past turns) of the erased chat sessions",
    );
  });

  it("keeps older turns while a chat of that name is open in the folder, and takes those of its project", async () => {
    await session("s1", undefined, "a");
    await turn("no project", "s1");
    await turn("of a", "s1", undefined, { project: "a" });
    // The parent process stands in for a window of another project, with a session store of its own.
    const window = registerLiveSession({
      sessionId: "s1",
      workspace: folder,
      surface: "line",
      env: process.env,
      pid: process.ppid,
    });
    const result = await erase("--workspace-id", "a", "--blocks", "--transcripts");
    window.close();
    expect([result.code, await left()]).toEqual([0, ["no project"]]);
    expect(result.last).toContain(
      "1 trajectory (records of past turns) of the erased chat sessions",
    );
  });

  it.each(["the folder", "an entry"])(
    "keeps older turns when the list of open chats cannot be read (%s), names it, exit 3",
    async (what) => {
      const live = path.join(home, "live-sessions");
      // A file in place of the folder, or an entry of a running process that is no entry: neither says which chats are open.
      const file = what === "the folder" ? live : path.join(live, `${process.ppid}.json`);
      if (what !== "the folder") await mkdir(live);
      await writeFile(file, "SYNTH");
      const code = what === "the folder" ? "ENOTDIR" : "INVALID";
      await session("s1", undefined, "a");
      await turn("no project", "s1");
      await turn("of a", "s1", undefined, { project: "a" });
      const args = ["--workspace-id", "a", "--blocks", "--transcripts"];
      const words = `1 trajectory (records of past turns), which may be an open chat's: the list of open chats in ${file} cannot be read (${code})`;
      const preview = await erase(...args, "--dry-run");
      expect([preview.code, preview.stdout]).toEqual([
        0,
        expect.stringContaining(`  not in the erase: ${words}\n`),
      ]);
      const result = await erase(...args);
      expect([result.code, await left()]).toEqual([3, ["no project"]]);
      expect(result.stdout).toContain(`  not erased: ${words}\n`);
      expect(result.last).toContain(
        "1 trajectory (records of past turns) of the erased chat sessions",
      );
    },
  );

  it("keeps older turns for an open chat that cannot be read also after the open chats were listed and a chat was started", async () => {
    const live = path.join(home, "live-sessions");
    await mkdir(live);
    await writeFile(path.join(live, `${process.ppid}.json`), "SYNTH");
    await session("s1", undefined, "a");
    await turn("no project", "s1");
    const quiet = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    try {
      expect(await sessionsCommand(["live"])).toBe(0);
    } finally {
      quiet.mockRestore();
    }
    expect(anotherChatNotice(folder)).toBeUndefined(); // each chat asks this when it starts
    const result = await erase("--workspace-id", "a", "--blocks", "--transcripts");
    expect([result.code, await left()]).toEqual([3, ["no project"]]);
  });

  it("an entry of its own process that cannot be read is no other chat's", async () => {
    const live = path.join(home, "live-sessions");
    await mkdir(live);
    await writeFile(path.join(live, `${process.pid}.json`), "SYNTH");
    await session("s1", undefined, "a");
    await turn("no project", "s1");
    const result = await erase("--workspace-id", "a", "--blocks", "--transcripts");
    expect([result.code, await left()]).toEqual([0, []]);
  });

  it("--json names a list of open chats that cannot be read, when a turn stays for it", async () => {
    const live = path.join(home, "live-sessions");
    await writeFile(live, "SYNTH");
    for (const name of ["s1", "s2"]) await session(name, undefined, "a");
    await turn("no project", "s1");
    await turn("of a", "s2", undefined, { project: "a" });
    const args = ["--blocks", "--transcripts", "--json"];
    const kept = await erase(...args, "--sessions", "s1");
    expect([kept.code, JSON.parse(kept.stdout)]).toEqual([
      3,
      expect.objectContaining({
        openChatsUnread: { file: live, code: "ENOTDIR", trajectories: 1 },
      }),
    ]);
    // The turn of s2 names its project, so nothing stays and the list does not matter.
    const gone = await erase(...args, "--sessions", "s2");
    expect([gone.code, JSON.parse(gone.stdout).openChatsUnread, await left()]).toEqual([
      0,
      undefined,
      ["no project"],
    ]);
  });

  it("counts the turns of a session whose project name an earlier version saved masked", async () => {
    await session("s1", undefined, "[redacted]");
    await turn("of a", "s1", undefined, { project: "a" });
    const result = await erase("--sessions", "s1", "--blocks", "--transcripts");
    expect([result.code, await left()]).toEqual([0, ["of a"]]);
    expect(result.last).toContain(
      "1 trajectory (records of past turns) of the erased chat sessions",
    );
  });

  it("counts the turns of another project when the erase names the session and no project", async () => {
    await session("s1", undefined, "a");
    await turn("of a", "s1", undefined, { project: "a" });
    await turn("of b", "s1", undefined, { project: "b" });
    const result = await erase("--sessions", "s1", "--blocks", "--transcripts");
    expect([result.code, await left()]).toEqual([0, ["of b"]]);
    expect(result.last).toContain(
      "1 trajectory (records of past turns) of the erased chat sessions",
    );
  });

  it.each([
    ["names no project", undefined, undefined],
    ["names two projects", "a", "c"],
  ])(
    "a saved session that %s: turns that name one stay and are counted",
    async (_, inMetadata, inInput) => {
      const store = new ChatSessionStoreV2(path.join(omega, "chat-sessions.json"), {
        notify: () => undefined,
      });
      await store.create({
        agent: AGENT,
        input: {
          input: "",
          sessionId: "s1",
          ...(inInput !== undefined ? { workspaceId: inInput } : {}),
        },
        metadata: {
          [CHAT_SESSION_METADATA_KEY]: "s1",
          [CHAT_TRANSCRIPT_METADATA_KEY]: [],
          ...(inMetadata !== undefined ? { projectId: inMetadata } : {}),
        },
      });
      await turn("no project", "s1");
      await turn("of a", "s1", undefined, { project: "a" });
      await turn("of b", "s1", undefined, { project: "b" });
      const result = await erase("--sessions", "s1", "--blocks", "--transcripts");
      expect([result.code, await left()]).toEqual([0, ["of a", "of b"]]);
      expect(result.last).toContain(
        "2 trajectories (records of past turns) of the erased chat sessions",
      );
    },
  );

  it("--org-id with no matching record says that the past turns stay", async () => {
    await remember("lee");
    await turn("dana one", "s1", "dana");
    const result = await erase("--user", "dana", "--org-id", "org-a");
    expect([result.code, result.stderr]).toEqual([
      1,
      expect.stringContaining("Not erased: 1 trajectory"),
    ]);
  });

  it("a damaged share index and a session id that looks like a key do not hide what stays", async () => {
    const id = ["sk", "s1234567890abcdefghij"].join("-");
    await session(id, "dana");
    createChatShare({
      sessionId: id,
      workspace: folder,
      messages: [{ role: "user", content: "SYNTH" }],
    });
    expect((await erase("--user", "dana", "--blocks", "--transcripts")).last).toContain(
      "1 shared page",
    );
    // As this release saves it: under a hash of the id. The page is still there, so it is counted again.
    await session(storableSessionName(id), "dana");
    expect((await erase("--user", "dana", "--blocks", "--transcripts")).last).toContain(
      "1 shared page",
    );
    // A chat without --user, saved by an earlier release: its past turns have the masked id too.
    await session(id);
    await turn("SYNTH masked", id);
    expect((await erase("--workspace-id", "shop", "--blocks", "--transcripts")).last).toContain(
      "1 trajectory (records of past turns) of the erased chat sessions",
    );
    await session("s1", "dana");
    await writeFile(path.join(omega, "shares", "index.json"), "{");
    expect((await erase("--user", "dana", "--blocks", "--transcripts")).last).toContain(
      "index.json cannot be read",
    );
  });
});

const OF_ERASED = "(records of past turns) of the erased chat sessions";

describe.runIf(process.getuid?.() !== 0 && process.platform !== "win32")(
  "the past turns that a refused omega memory erase leaves",
  () => {
    const note = (): string => path.join(omega, "deleted-turn-records.json");
    const project = ["--workspace-id", "shop", "--transcripts", "--blocks"];
    /** Whether the files of past turns can be changed: a folder that is only read takes no new file. */
    async function changeable(isSo: boolean): Promise<void> {
      const root = path.join(home, "trajectories");
      for (const folder of [root, path.join(root, "users")])
        if (existsSync(folder)) await chmod(folder, isSo ? 0o700 : 0o500);
    }
    /** A project erase while they cannot: the sessions go, their turns stay. */
    async function refused(): Promise<void> {
      await changeable(false);
      const result = await erase(...project);
      await changeable(true);
      expect(result.code).toBe(3);
      expect(result.stdout).toMatch(/could not be erased \(EACCES\): run this erase again when/u);
      expect(result.last).toContain(OF_ERASED);
    }
    const open = (sessionId: string) =>
      registerLiveSession({
        sessionId,
        workspace: folder,
        surface: "line",
        env: process.env,
        pid: process.ppid,
      });
    const mine = { project: "shop" };

    it.each([undefined, "lee"])(
      "the same erase names them until it can take them (user %s)",
      async (user) => {
        await session("s1", user);
        await turn("mine", "s1", user, mine);
        await turn("mine, names no project", "s1", user);
        await turn("other session", "s2", user, mine);
        await turn("other project", "s1", user, { project: "bakery" });
        await turn("other user", "s1", "dana", mine);
        await refused();
        expect((await readFile(note(), "utf8")).includes("lee")).toBe(false);
        await changeable(false);
        const again = await erase(...project);
        const json = await erase(...project, "--json");
        await changeable(true);
        expect([again.code, again.last]).toEqual([
          3,
          expect.stringContaining(`2 trajectories ${OF_ERASED}`),
        ]);
        expect([json.code, JSON.parse(json.stdout)]).toEqual([
          3,
          expect.objectContaining({ trajectoriesErased: 0, trajectoriesLeft: 2 }),
        ]);
        const preview = await erase(...project, "--dry-run");
        expect([preview.code, preview.stdout]).toEqual([
          0,
          expect.stringContaining("  2 trajectories (records of past turns)\n"),
        ]);
        expect(existsSync(note())).toBe(true);
        const done = await erase(...project);
        expect([done.code, done.stdout]).toEqual([
          0,
          expect.stringContaining("  2 trajectories (records of past turns) erased\n"),
        ]);
        expect(await left()).toEqual(["other project", "other session", "other user"]);
        expect(existsSync(note())).toBe(false);
        expect((await erase(...project)).code).toBe(1);
      },
    );

    it("a later erase of other sessions of the project takes them too", async () => {
      await session("s1", "lee");
      await turn("mine", "s1", "lee", mine);
      await refused();
      await session("s2");
      await turn("later", "s2", undefined, mine);
      const result = await erase(...project);
      expect([result.code, result.last]).toEqual([0, "not erased here: nothing"]);
      expect(await left()).toEqual([]);
    });

    it("only an erase that would take the session takes them", async () => {
      await session("s1");
      await session("s1", "lee", "bakery");
      await session("s2");
      await turn("mine", "s1", undefined, mine);
      await turn("of s2", "s2", undefined, mine);
      await turn("of lee", "s1", "lee", { project: "bakery" });
      await refused();
      await changeable(false);
      expect((await erase("--workspace-id", "bakery", "--transcripts")).code).toBe(3);
      await changeable(true);
      const all = await left();
      for (const other of [
        ["--workspace-id", "garden"],
        ["--sessions", "s3"],
        ["--sessions", "s2", "--user", "dana", "--workspace-id", "garden"],
        ["--user", "dana"],
      ])
        expect([other, (await erase(...other, "--transcripts")).code]).toEqual([other, 1]);
      expect(await left()).toEqual(all);
      // --sessions takes the sessions of no user, and with --user those of that user.
      expect((await erase("--sessions", "s1", "--transcripts")).code).toBe(0);
      expect(await left()).toEqual(["of lee", "of s2"]);
      expect((await erase("--user", "lee", "--transcripts")).code).toBe(0);
      expect(await left()).toEqual(["of s2"]);
      expect(await readFile(note(), "utf8")).not.toContain("s1");
      expect((await erase(...project)).code).toBe(0);
      expect([await left(), existsSync(note())]).toEqual([[], false]);
    });

    it("they stay, and are named, while a chat of that name is open in the folder", async () => {
      await session("s1");
      await turn("mine", "s1", undefined, mine);
      await refused();
      const window = open("s1");
      const kept = await erase(...project);
      window.close();
      expect(kept.code).toBe(1);
      expect(kept.stdout + kept.stderr).toContain(`Not erased: 1 trajectory ${OF_ERASED}.`);
      expect(await left()).toEqual(["mine"]);
      expect((await erase(...project)).code).toBe(0);
      expect(await left()).toEqual([]);
    });

    it("they stay when the list of open chats cannot be read, exit 3", async () => {
      await session("s1");
      await turn("mine", "s1", undefined, mine);
      await refused();
      await session("s2");
      await writeFile(path.join(home, "live-sessions"), "SYNTH");
      const result = await erase(...project);
      expect([result.code, await left()]).toEqual([3, ["mine"]]);
      expect(result.stdout).toContain("1 trajectory (records of past turns), which may be an open");
      expect(existsSync(note())).toBe(true);
    });

    it("they stay when a chat store that the erase leaves has a session of that name", async () => {
      await session("s1");
      await turn("mine", "s1", undefined, mine);
      await refused();
      const store = new ChatSessionStoreV2(path.join(omega, "own.json"), {
        notify: () => undefined,
      });
      await resolveSessionRecord(store, AGENT, "s1", "shop", undefined);
      expect((await erase(...project)).code).toBe(1);
      expect(await left()).toEqual(["mine"]);
    });

    it("a file that cannot be read stops an erase of them alone, and is named", async () => {
      await session("s1", "lee");
      await turn("mine", "s1", "lee", mine);
      await refused();
      const users = path.join(home, "trajectories", "users"),
        file = path.join(users, (await readdir(users)).find((name) => name.endsWith(".jsonl"))!);
      await chmod(file, 0o000);
      const alone = await erase(...project);
      await session("s2");
      const withOther = await erase(...project);
      await chmod(file, 0o600);
      expect(alone.code).toBe(1);
      expect(alone.stdout + alone.stderr).toContain(`cannot be read (EACCES). Nothing was erased.`);
      expect([withOther.code, withOther.stdout]).toEqual([
        3,
        expect.stringContaining(`${file} could not be erased (EACCES)`),
      ]);
      expect((await erase(...project)).code).toBe(0);
      expect(await left()).toEqual([]);
    });

    it("/delete --all and the erase find what the other one left", async () => {
      const deleted = (sessionIds: string[], all: boolean) =>
        eraseTurnRecords(sessionIds, {
          file: path.join(home, "trajectories", "trajectories.jsonl"),
          workspaceRoot: folder,
          userId: "lee",
          projectId: "shop",
          env: process.env,
          all,
          otherSessions: new Set(),
        });
      await session("s1", "lee");
      await turn("mine", "s1", "lee", mine);
      await refused();
      expect(deleted([], true)).toEqual({ turnRecordsErased: 1 });
      expect([await left(), existsSync(note())]).toEqual([[], false]);

      await turn("by delete", "s1", "lee", mine);
      await changeable(false);
      expect(deleted(["s1"], false)).toMatchObject({
        turnRecordsErased: 0,
        turnRecordsKept: "EACCES",
      });
      await changeable(true);
      expect((await erase(...project)).code).toBe(0);
      expect([await left(), existsSync(note())]).toEqual([[], false]);
    });

    it("counts them, and takes none, for a session whose long name rows have cut", async () => {
      const long = `s-${"long name ".repeat(20)}end`;
      await session(long);
      await turn("mine", long, undefined, mine);
      await turn("of a name with the same start", `${long} too`, undefined, mine);
      const first = await erase(...project);
      expect([first.code, first.last]).toEqual([
        0,
        expect.stringContaining(`2 trajectories ${OF_ERASED}`),
      ]);
      for (const selection of [project, ["--sessions", long, "--transcripts"]]) {
        const again = await erase(...selection);
        expect(again.code).toBe(1);
        expect(again.stdout + again.stderr).toContain(`Not erased: 2 trajectories ${OF_ERASED}.`);
      }
      expect(await left()).toHaveLength(2);
    });
  },
);

describe("omega memory erase and what a replacement that did not end left beside a file of past turns", () => {
  const LEFT = ".0f8fad5b-d9cb-469f-a165-70867728950e.old";
  const project = ["--workspace-id", "shop", "--transcripts", "--blocks"];
  /** The file of a user's past turns gets the name of a leftover, as when the new one never got the name. */
  async function moveAside(userId: string): Promise<string> {
    const file = defaultTrajectDbStorePath(process.env, userId);
    await rename(file, `${file}${LEFT}`);
    return `${file}${LEFT}`;
  }

  it("--user takes the rows there too and counts each once; another user's stay", async () => {
    await remember("dana");
    await turn("dana one", "s1", "dana");
    await turn("lee one", "s1", "lee");
    await writeFile(
      path.join(omega, "trajectories.jsonl"),
      await readFile(defaultTrajectDbStorePath(process.env, "lee"), "utf8"),
    );
    await writeFile(
      path.join(omega, `trajectories.jsonl${LEFT}`),
      `${await readFile(defaultTrajectDbStorePath(process.env, "lee"), "utf8")}${await readFile(defaultTrajectDbStorePath(process.env, "dana"), "utf8")}`,
    );
    const file = await moveAside("dana");
    await writeFile(`${file}.new`, await readFile(file, "utf8"));
    const preview = await erase("--user", "dana", "--dry-run");
    expect(preview.stdout).toContain("  2 trajectories (records of past turns)\n");
    const result = await erase("--user", "dana");
    expect([result.code, result.stdout]).toEqual([
      0,
      expect.stringContaining("  2 trajectories (records of past turns) erased\n"),
    ]);
    expect(await left()).toEqual(["lee one"]);
    expect((await readdir(omega)).filter((name) => name.startsWith("trajectories"))).toEqual([
      "trajectories.jsonl",
    ]);
  });

  it.runIf(process.getuid?.() !== 0 && process.platform !== "win32")(
    "a leftover that cannot be read is named, exit 3, and a later erase takes its rows",
    async () => {
      await session("s1", "lee");
      await turn("mine", "s1", "lee", { project: "shop" });
      await turn("other project", "s1", "lee", { project: "bakery" });
      const file = await moveAside("lee");
      await chmod(file, 0o000);
      const refused = await erase(...project);
      expect([refused.code, refused.stdout]).toEqual([
        3,
        expect.stringContaining(`${file} could not be erased (EACCES)`),
      ]);
      expect(refused.last).toContain(`the records of past turns in ${file}`);
      await session("s2");
      const json = await erase(...project, "--json");
      expect([json.code, JSON.parse(json.stdout)]).toEqual([
        3,
        expect.objectContaining({ trajectoryFilesFailed: [{ file, code: "EACCES" }] }),
      ]);
      await chmod(file, 0o600);
      const done = await erase(...project);
      expect([done.code, done.stdout]).toEqual([
        0,
        expect.stringContaining("  1 trajectory (records of past turns) erased\n"),
      ]);
      expect(await left()).toEqual(["other project"]);
    },
  );
});

describe("omega memory erase and what it cannot tell or does not take", () => {
  const project = ["--workspace-id", "shop", "--transcripts", "--blocks"];
  const typed = (): string => path.join(home, "chat-input-history.jsonl");
  const type = (text: string): Promise<void> =>
    writeFile(typed(), `${JSON.stringify({ at: new Date().toISOString(), text })}\n`, {
      flag: "a",
    });

  it.each([
    ["the erased chat", '{"sessionId":"s1",', 3, "is damaged and still names what was erased"],
    ["another chat", '{"sessionId":"s2",', 0, "is damaged, and nobody can tell whose it is"],
    ["no chat", "{", 0, "is damaged, and nobody can tell whose it is"],
  ])(
    "names a damaged line of past turns by its number: one that names %s",
    async (_, start, code, words) => {
      await turn("stays", "s9", undefined, { workspace: path.join(home, "elsewhere") });
      await session("s1");
      await turn("mine", "s1");
      const file = defaultTrajectDbStorePath(process.env),
        line = `${start}"goal":"SYNTH the end of this line is lo`;
      await writeFile(file, `${line}\n`, { flag: "a" });
      const result = await erase(...project);
      expect([result.code, result.stdout]).toEqual([
        code,
        expect.stringContaining(`  past turns: line 2 of ${file} ${words}: look at it`),
      ]);
      expect(result.last).toContain("not erased here: a damaged line in the records of past turns");
      const text = await readFile(file, "utf8");
      expect(text.split("\n")[1]).toBe(line);
      expect(text).not.toContain("mine");
    },
  );

  it("does not fail the erase of one user for a damaged line that names another", async () => {
    await remember("dana");
    await remember("rosa");
    const file = defaultTrajectDbStorePath(process.env);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(
      file,
      `{"goal":"SYNTH lo\n{"userId":"${trajectoryUserId("dana")}","goal":"lo\n`,
    );
    const failed = { file, code: "damaged line", lines: [1, 2] };
    for (const [user, code, found] of [
      ["rosa", 0, failed],
      ["dana", 3, { ...failed, mayBeErased: [2] }],
    ] as const) {
      const result = await erase("--user", user, "--json");
      expect([result.code, JSON.parse(result.stdout)]).toEqual([
        code,
        expect.objectContaining({ erased: 1, verified: 1, trajectoryFilesFailed: [found] }),
      ]);
    }
  });

  it("leaves no damaged line in the prompt history when it erases a chat", async () => {
    await session("s1");
    await writeFile(typed(), '{"text":"SYNTH the end of this line is lo\n');
    const result = await erase(...project);
    expect([result.code, result.last]).toEqual([0, "not erased here: nothing"]);
    expect(await readFile(typed(), "utf8")).toBe("");
  });

  it.skipIf(process.platform === "win32")(
    "ends when the project brings links to something that is no file, and names them",
    async () => {
      await session("s1");
      await symlink("/dev/null", path.join(omega, "trajectories.jsonl"));
      for (const name of ["deleted-turn-records.json", "trajectory-servers.json"])
        await symlink("/dev/null", path.join(omega, name));
      const result = await erase(...project);
      expect([result.code, result.stdout]).toEqual([
        3,
        expect.stringContaining("past turns in /dev/null could not be erased (not a file)"),
      ]);
    },
  );

  it("names the prompt history when a line there holds an erased record, or names no chat", async () => {
    await remember("dana");
    await type("/remember SYNTH record of dana, please");
    const alone = await erase("--user", "dana");
    expect([alone.code, alone.last]).toEqual([
      0,
      expect.stringContaining(
        `typed prompts in ${typed()} that hold erased text (/history prompts`,
      ),
    ]);
    await session("s1");
    await rm(typed());
    await type("!echo SYNTH a shell line");
    const may = await erase(...project);
    expect([may.code, may.last]).toEqual([
      0,
      expect.stringContaining(`typed prompts in ${typed()} that may be from what was erased`),
    ]);
    await session("s2");
    await type("!echo SYNTH another one");
    const json = JSON.parse((await erase(...project, "--json")).stdout) as object;
    expect(json).toMatchObject({ promptsUnclear: 1, promptsLeftIn: typed() }); // the first one is older than s2
    expect(json).not.toHaveProperty("promptsLeft");
  });

  it("names an unsent message that is kept under the name of an erased session", async () => {
    await session("s1");
    const file = tuiComposerDraftFilePath("s1", process.env);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, '{"text":"SYNTH not sent","pastes":[]}');
    const result = await erase(...project);
    expect([result.code, result.last]).toEqual([
      0,
      expect.stringContaining(
        `an unsent message of a session of this name, maybe of another chat (delete ${file})`,
      ),
    ]);
  });
});

describe("omega memory erase without --store and the records of past turns", () => {
  const before = process.cwd();
  afterEach(() => process.chdir(before));

  /** The command as a person types it in the project folder. */
  async function plain(
    ...args: string[]
  ): Promise<{ code: number; stdout: string; stderr: string }> {
    let stdout = "",
      stderr = "";
    const spy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation((chunk: string | Uint8Array) => ((stderr += String(chunk)), true));
    try {
      const code = await memoryCommand(["erase", ...args], {
        stdout: { write: (chunk: string) => (stdout += chunk) },
        stdin: (async function* () {})(),
      });
      return { code, stdout, stderr };
    } finally {
      spy.mockRestore();
    }
  }
  const put = (file: string, ownerId: string): Promise<unknown> =>
    new FileMemoryStore(file).put({
      scope: "user",
      ownerId,
      content: `SYNTH record of ${ownerId}`,
      tags: [],
      importance: 0.5,
      metadata: {},
    } as Parameters<FileMemoryStore["put"]>[0]);

  it("takes the turns beside each default store; a missing store does not stop it, but all of them missing does", async () => {
    const state = path.join(folder, "state");
    await mkdir(state);
    vi.stubEnv("OMEGA_CHAT_STATE_DIR", state);
    process.chdir(folder);
    await turn("dana at home", "s1", "dana");
    await turn("lee at home", "s1", "lee");
    const users = path.join(home, "trajectories", "users");
    const rows = await Promise.all(
      (await readdir(users))
        .filter((name) => name.endsWith(".jsonl"))
        .map((name) => readFile(path.join(users, name), "utf8")),
    );
    const beside = [omega, state].map((dir) => path.join(dir, "trajectories.jsonl"));
    for (const file of beside) await writeFile(file, rows.join(""));

    const none = await plain("--user", "dana");
    expect([none.code, none.stderr]).toEqual([
      1,
      expect.stringContaining("Not erased: 3 trajectories (records of past turns) of this user."),
    ]);
    expect(await left()).toEqual(["dana at home", "lee at home"]);

    await put(path.join(omega, "memory.json"), "dana");
    await put(path.join(state, "chat-memory.json"), "lee");
    const result = await plain("--user", "dana");
    expect([result.code, result.stdout]).toEqual([
      0,
      expect.stringContaining("  3 trajectories (records of past turns) erased\n"),
    ]);
    expect(await left()).toEqual(["lee at home"]);
    for (const file of beside) {
      const text = await readFile(file, "utf8");
      expect([text.includes("dana at home"), text.includes("lee at home")]).toEqual([false, true]);
    }
  });
});
