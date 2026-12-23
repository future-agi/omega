// What `omega memory erase` does with the shared brain: a remembered fact and what a society learned are copied there
// with the session and no person. A copy goes only when its session and its words both match what the erase removes; what else
// may be the person's is named. Evidence class: deterministic fixtures through the public CLI entry (memoryCommand), with brain
// entries written by the brain's own `contribute`. No model, no network. Synthetic data only.
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileMemoryStore, type AgentSpec } from "@omega/core";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { memoryCommand, type MemoryCommandIo } from "./memory-command.js";
import { persistTranscript, resolveSessionRecord } from "./chat/session-controls.js";
import { ChatSessionStoreV2 } from "./chat/session-store-v2.js";
import { openSocietyBrain } from "./society/brain-store.js";

const AGENT: AgentSpec = {
  id: "omega-chat",
  name: "Omega Chat",
  instructions: "Chat.",
  model: "fixture",
};
const FACT = "SYNTH the dog is called Biscuit.";
const ASKED = "Plan a trip for the boat Wobblefish";
const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

let home = "",
  folder = "",
  omega = "",
  shared = "";
beforeEach(async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-erase-brain-")));
  dirs.push(root);
  [home, folder] = [path.join(root, "home"), path.join(root, "shop")];
  omega = path.join(folder, ".omega");
  shared = path.join(home, "brain", "insights-brain.json");
  await Promise.all([mkdir(home, { recursive: true }), mkdir(omega, { recursive: true })]);
  vi.stubEnv("OMEGA_HOME", home);
  for (const name of ["OMEGA_TRAJECTDB_URL", "TRAJECTDB_URL", "OMEGA_PROFILE", "OMEGA_BRAIN_DIR"])
    vi.stubEnv(name, undefined);
  vi.stubEnv("OMEGA_TRAJECTDB_AUTODETECT", "0");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** A fact as `remember` stores it: in the project's memory, and in the brain. `old`: the copy names no memory, as before 1.11. */
async function remember(
  content: string,
  sessionId: string,
  options: { readonly args?: string[]; readonly old?: boolean } = {},
): Promise<void> {
  const { id } = await new FileMemoryStore(path.join(omega, "chat-memory.json")).put({
    scope: "workspace",
    workspaceId: "shop",
    content,
    tags: ["user-fact"],
    importance: 0.9,
    metadata: { origin: "assistant-remember-tool", sessionId },
  } as Parameters<FileMemoryStore["put"]>[0]);
  await learn(
    {
      goal: "user-stated fact",
      insight: content,
      source: "assistant-remember-tool",
      sessionId,
      ...(options.old === true ? {} : { memoryId: id }),
    },
    options.args,
  );
}

async function learn(
  entry: {
    readonly goal: string;
    readonly insight: string;
    readonly source: "assistant-remember-tool" | "elastic-society-chat";
    readonly sessionId?: string;
    readonly memoryId?: string;
    readonly checked?: boolean;
  },
  args: string[] = [],
): Promise<void> {
  const written = await openSocietyBrain(args, {
    workspaceRoot: folder,
    env: process.env,
  }).contribute({
    goal: entry.goal,
    artifact: entry.insight,
    insight: entry.insight,
    executionVerified: entry.checked === true,
    provenance: {
      source: entry.source,
      ...(entry.sessionId !== undefined ? { sessionId: entry.sessionId } : {}),
      ...(entry.memoryId !== undefined ? { memoryId: entry.memoryId } : {}),
    },
  });
  expect(written).toEqual({ written: true });
}

/** What a society turn leaves: the message inside the goal, and cut in the text. */
const societyTurn = (message: string, sessionId: string) =>
  learn({
    goal: `Root task: ${message}\nPlanning context:\n- planning intent`,
    insight: `For a request like "Root task: ${message.slice(0, 20)}…", a prior society produced: ok`,
    source: "elastic-society-chat",
    sessionId,
  });

async function session(sessionId: string, message: string, userId?: string): Promise<void> {
  const store = new ChatSessionStoreV2(path.join(omega, "chat-sessions.json"), {
    notify: () => undefined,
  });
  const record = await resolveSessionRecord(store, AGENT, sessionId, "shop", userId);
  await persistTranscript(store, record.id, [
    { role: "user", content: message },
    { role: "assistant", content: "Noted." },
  ]);
}

async function kept(file = shared): Promise<string[]> {
  const { entries } = JSON.parse(await readFile(file, "utf8")) as {
    entries: { record: { content: string } }[];
  };
  return entries.map(({ record }) => record.content).sort();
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

describe("omega memory erase and the shared brain", () => {
  it("erases the copy of an erased fact, and --dry-run counts it and writes nothing", async () => {
    await remember(FACT, "s1");
    const before = await readFile(shared, "utf8");
    const preview = await erase("--workspace-id", "shop", "--dry-run");
    expect([preview.code, preview.stdout]).toEqual([
      0,
      expect.stringContaining("  1 entry of the shared brain\n"),
    ]);
    expect(await readFile(shared, "utf8")).toBe(before);
    const result = await erase("--workspace-id", "shop", "--transcripts", "--blocks");
    expect(result.stdout).toContain("  1 entry of the shared brain erased\n");
    expect([result.code, result.last]).toEqual([0, "not erased here: nothing"]);
    expect(await readFile(shared, "utf8")).not.toContain("Biscuit");
    await remember(FACT, "s1", { old: true });
    expect((await erase("--workspace-id", "shop", "--transcripts", "--blocks")).last).toBe(
      "not erased here: nothing",
    );
    expect(await kept()).toEqual([]);
  });

  it("keeps another project's words in a session of the same name, and names the entry", async () => {
    await remember(FACT, "s1");
    await learn({
      goal: "user-stated fact",
      insight: "SYNTH a parrot lives in the office.",
      source: "assistant-remember-tool",
      sessionId: "s1",
    });
    const result = await erase("--workspace-id", "shop");
    expect(await kept()).toEqual(["SYNTH a parrot lives in the office."]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("1 erased, 1 verified (memory records) · ");
    expect(result.last).toContain(
      `1 entry of the shared brain that names a session with an erased id (in ${shared}; delete that file to remove all of them)`,
    );
  });

  it("keeps the same words of another session and says nothing about them", async () => {
    await remember(FACT, "s1");
    await learn({
      goal: "user-stated fact",
      insight: FACT,
      source: "assistant-remember-tool",
      sessionId: "s2",
    });
    const result = await erase("--workspace-id", "shop", "--transcripts", "--blocks");
    expect(await kept()).toEqual([FACT]);
    expect(result.last).toBe("not erased here: nothing");
  });

  it("erases what a society learned from a message of an erased session, also of a --user chat of an earlier release", async () => {
    await session("s1", ASKED, "dana");
    await session("s2", "Book a table for four people", "lee");
    await societyTurn(ASKED, "s1");
    await societyTurn("Book a table for four people", "s2");
    const result = await erase("--user", "dana", "--transcripts", "--blocks");
    expect([result.code, result.last]).toEqual([0, "not erased here: nothing"]);
    expect(await kept()).toEqual([expect.stringContaining("Book a table")]);
  });

  it("does not take a short message for part of another goal", async () => {
    await session("s1", "yes");
    await societyTurn("Say yes to the offer", "s1");
    const result = await erase("--workspace-id", "shop", "--transcripts", "--blocks");
    expect(await kept()).toHaveLength(1);
    expect(result.last).toContain(
      "1 entry of the shared brain that names a session with an erased id",
    );
  });

  it("finds a copy whose key was masked when it was saved", async () => {
    vi.stubEnv("OPENAI_API_KEY", "sk-synthetic-not-a-key-0123456789abcdef");
    const fact = "SYNTH my key is sk-synthetic-not-a-key-0123456789abcdef, and the dog is Biscuit.";
    await session("s1", fact);
    await learn({
      goal: "user-stated fact",
      insight: fact,
      source: "assistant-remember-tool",
      sessionId: "s1",
    });
    expect(await kept()).not.toEqual([fact]);
    const result = await erase("--workspace-id", "shop", "--transcripts", "--blocks");
    expect(result.last).toBe("not erased here: nothing");
    expect(await kept()).toEqual([]);
  });

  it("names an entry of an earlier release whose session id was masked", async () => {
    const id = ["sk", "s1234567890abcdefghij"].join("-");
    await session(id, ASKED);
    await societyTurn(ASKED, id);
    expect(await readFile(shared, "utf8")).not.toContain(id);
    const result = await erase("--workspace-id", "shop", "--transcripts", "--blocks");
    expect(result.last).toContain(
      "1 entry of the shared brain that names a session with an erased id",
    );
    expect(await kept()).toHaveLength(1);
  });

  it("names an entry with the same words and no session, and answers under a hash, with exit 0 and in --json", async () => {
    await remember(FACT, "s1");
    await learn({ goal: "user-stated fact", insight: FACT, source: "assistant-remember-tool" });
    await learn({
      goal: "What is 2 + 2?",
      insight: "It is 4.",
      source: "elastic-society-chat",
      checked: true,
    });
    const result = await erase("--workspace-id", "shop", "--json");
    const hashed = path.join(home, "brain", "verified-tree.json");
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      brainEntriesMatched: 1,
      brainEntriesErased: 1,
      brainEntriesLeft: { ofSessions: 0, sameWords: 1, nameless: 1, files: [shared, hashed] },
    });
  });

  it("does not write to a damaged file or through a link: exit 3, and the file is named", async () => {
    for (const kind of ["damaged", "link"] as const) {
      await rm(path.dirname(shared), { recursive: true, force: true });
      await remember(FACT, "s1");
      const away = path.join(home, `${kind}.json`);
      if (kind === "damaged")
        await writeFile(shared, (await readFile(shared, "utf8")).slice(0, -10));
      else {
        await rename(shared, away);
        await symlink(away, shared);
      }
      const before = await readFile(shared, "utf8");
      const result = await erase("--workspace-id", "shop");
      expect(result.code).toBe(3);
      expect(result.last).toEqual(
        expect.stringContaining(
          `the shared brain in ${shared}, which cannot be read or changed (${kind === "damaged" ? "damaged" : "ELOOP"})`,
        ),
      );
      expect(result.stdout).toContain("1 erased, 0 verified (memory records) · ");
      expect(await readFile(shared, "utf8")).toBe(before);
    }
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "exits 3 when the file cannot be changed",
    async () => {
      await session("s1", ASKED);
      await societyTurn(ASKED, "s1");
      await chmod(path.dirname(shared), 0o500);
      try {
        const result = await erase("--workspace-id", "shop", "--transcripts", "--json");
        expect(result.code).toBe(3);
        expect(JSON.parse(result.stdout)).toMatchObject({
          sessionsErased: 1,
          brainEntriesMatched: 1,
          brainEntriesErased: 0,
          brainFilesFailed: [{ file: shared, code: "EACCES" }],
        });
      } finally {
        await chmod(path.dirname(shared), 0o700);
      }
    },
  );

  it.skipIf(process.getuid?.() === 0)(
    "counts nothing as erased in a brain file that cannot be read afterwards",
    async () => {
      const society = await import("./society/brain-store.js");
      vi.doMock("./society/brain-store.js", () => ({
        ...society,
        eraseBrainNotes: async (found: Parameters<typeof society.eraseBrainNotes>[0]) => {
          const failed = await society.eraseBrainNotes(found);
          await chmod(shared, 0o000);
          return failed;
        },
      }));
      await remember(FACT, "s1");
      try {
        const result = await erase("--workspace-id", "shop", "--transcripts");
        expect(result.code).toBe(3);
        expect(result.stdout).not.toMatch(/of the shared brain erased/u);
        expect(result.stdout).toContain("the shared brain in ");
        expect(result.stdout).toContain("which cannot be read or changed (EACCES)");
      } finally {
        vi.doUnmock("./society/brain-store.js");
        await chmod(shared, 0o600);
      }
      expect(await kept()).toEqual([]);
    },
  );

  it("looks in the project's --solo brain and in OMEGA_BRAIN_DIR", async () => {
    const mine = path.join(home, "mine");
    vi.spyOn(process, "cwd").mockReturnValue(folder);
    await remember("SYNTH the cat is called Pepper.", "s1", { args: ["--solo"] });
    vi.stubEnv("OMEGA_BRAIN_DIR", mine);
    await remember("SYNTH the fish is called Bubbles.", "s1");
    const result = await erase("--workspace-id", "shop", "--transcripts", "--blocks");
    expect(result.stdout).toContain("  2 entries of the shared brain erased\n");
    for (const file of [
      path.join(mine, "insights-brain.json"),
      path.join(omega, "brain-solo", "insights-brain.json"),
    ])
      expect(await kept(file)).toEqual([]);
  });

  it("makes no brain where there is none", async () => {
    await new FileMemoryStore(path.join(omega, "chat-memory.json")).put({
      scope: "user",
      ownerId: "dana",
      content: FACT,
      tags: [],
      importance: 0.5,
      metadata: {},
    } as Parameters<FileMemoryStore["put"]>[0]);
    expect((await erase("--user", "dana")).code).toBe(0);
    expect(existsSync(path.join(home, "brain"))).toBe(false);
  });

  it("a chat that was open before the erase does not write the entry back", async () => {
    await remember(FACT, "s1");
    const open = openSocietyBrain([], { workspaceRoot: folder, env: process.env });
    expect((await open.recall({ text: "dog called" })).insights).toEqual([FACT]);
    await erase("--workspace-id", "shop");
    await open.contribute({
      goal: "tea",
      artifact: "tea",
      insight: "SYNTH tea at four.",
      executionVerified: false,
      provenance: { source: "society-chat", sessionId: "s1" },
    });
    expect(await kept()).toEqual(["SYNTH tea at four."]);
  });

  it("names the entries of a session given with --sessions when the records are gone already", async () => {
    await learn({
      goal: "user-stated fact",
      insight: FACT,
      source: "assistant-remember-tool",
      sessionId: "s1",
    });
    await new FileMemoryStore(path.join(omega, "chat-memory.json")).put({
      scope: "user",
      ownerId: "lee",
      content: "SYNTH",
      tags: [],
      importance: 0.5,
      metadata: {},
    } as Parameters<FileMemoryStore["put"]>[0]);
    const result = await erase("--sessions", "s1");
    expect([result.code, result.stderr]).toEqual([
      1,
      expect.stringContaining(
        "Not erased: 1 entry of the shared brain that names a session with an erased id",
      ),
    ]);
    expect(await kept()).toEqual([FACT]);
  });
});
