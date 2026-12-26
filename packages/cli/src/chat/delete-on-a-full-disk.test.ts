/**
 * `/delete confirm` where the disk has no room: what is deleted makes the room, and the chat says what is gone only when it is
 * gone. The disk is a pretended one: it counts what is free, and a write that does not fit leaves a part of itself, as a real one does.
 */
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentSpec, Message } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CHAT_SESSION_METADATA_KEY,
  CHAT_TRANSCRIPT_METADATA_KEY,
  persistTranscript,
  restoreTranscript,
} from "./session-controls.js";
import { createSessionLifecycleSlashCommands } from "./session-lifecycle-surface.js";
import { ChatSessionStoreV2 } from "./session-store-v2.js";
import { persistToolOutputArtifact, writeToolOutputFile } from "./tui/tool-output-artifacts.js";

const disk = vi.hoisted(() => ({
  /** Bytes that are free; undefined for a disk with room. */
  free: undefined as number | undefined,
  /** What every write below the store fails with. */
  refuses: undefined as string | undefined,
  /** The name of a file that another program holds, as on Windows. */
  held: undefined as string | undefined,
  /** Somebody else takes what becomes free. */
  staysFull: false,
}));
const failure = (code: string): Error => Object.assign(new Error(`${code}: pretended`), { code });

vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const sizeOf = async (file: string): Promise<number> =>
    (await real.stat(file).catch(() => undefined))?.size ?? 0;
  const writeFile = async (file: string, text: string, options: object): Promise<void> => {
    if (disk.refuses !== undefined) throw failure(disk.refuses);
    if (disk.free !== undefined && text.length > disk.free) {
      await real.writeFile(file, text.slice(0, disk.free), options);
      disk.free = 0;
      throw failure("ENOSPC");
    }
    await real.writeFile(file, text, options);
    if (disk.free !== undefined) disk.free -= text.length;
  };
  const remove = async (file: string, options?: object): Promise<void> => {
    if (disk.refuses !== undefined) throw failure(disk.refuses);
    if (disk.held !== undefined && path.basename(file) === disk.held) throw failure("EBUSY");
    const size = await sizeOf(file);
    await real.rm(file, options);
    if (disk.free !== undefined && !disk.staysFull) disk.free += size;
  };
  return { ...real, default: real, writeFile, rm: remove };
});
/** The lock of the store holds a file of its own. */
vi.mock("@omega/core", async (importOriginal) => {
  const real = await importOriginal<typeof import("@omega/core")>();
  return {
    ...real,
    withFileStoreLock: <T>(file: string, name: string, work: () => Promise<T>): Promise<T> =>
      disk.free !== undefined && disk.free < 200
        ? Promise.reject(failure("ENOSPC"))
        : real.withFileStoreLock(file, name, work),
  };
});

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "omega-delete-full-"));
});
afterEach(async () => {
  Object.assign(disk, { free: undefined, refuses: undefined, held: undefined, staysFull: false });
  await rm(root, { recursive: true, force: true });
});

const SAID = "the boat is called Quokka";
const AGENT = {
  id: "omega-chat",
  name: "Omega",
  instructions: "",
  tools: [],
} as unknown as AgentSpec;

async function savedChat({ outputs = 0 } = {}) {
  const store = new ChatSessionStoreV2(path.join(root, "chat-sessions.json"), {
    notify: () => undefined,
  });
  const history: Message[] = [
    { role: "user", content: SAID },
    { role: "assistant", content: "Good name." },
  ];
  const record = await store.create({
    agent: AGENT,
    input: { input: "", sessionId: "mine", workspaceId: "project-a" },
    metadata: {
      [CHAT_SESSION_METADATA_KEY]: "mine",
      [CHAT_TRANSCRIPT_METADATA_KEY]: [],
      projectId: "project-a",
    },
  });
  await persistTranscript(store, record.id, history);
  for (let n = 0; n < outputs; n += 1) {
    const written = writeToolOutputFile(
      path.join(root, "chat-sessions.v2", "tool-output"),
      "mine",
      `call-${n}`,
      `${SAID}\n`.repeat(1_000),
    )!;
    await persistToolOutputArtifact(store, record.id, {
      artifactId: written.artifactId,
      name: "terminal_exec",
      state: "ok",
      outputPath: written.outputPath,
    });
  }
  let said = "";
  const [remove] = createSessionLifecycleSlashCommands({
    io: {
      stdout: {
        write: (text: string) => {
          said += text;
          return true;
        },
      },
    },
    json: false,
    sessionStore: store,
    agent: AGENT,
    sessionId: "mine",
    projectId: "project-a",
    workspaceRoot: root,
    sessionRecordId: record.id,
    history,
    afterArchive: async () => undefined,
    afterDelete: async () => undefined,
    afterResume: async () => undefined,
  }).filter((command) => command.match?.("/delete confirm") === true);
  const run = async (line = "/delete confirm"): Promise<string> => {
    said = "";
    await remove!.run(line, {});
    return said;
  };
  /** The files below the store that hold what was said, or a part of a file that did not fit. */
  const left = async (): Promise<string[]> => {
    const files = await readdir(path.join(root, "chat-sessions.v2"), {
      recursive: true,
      withFileTypes: true,
    });
    const found: string[] = [];
    for (const file of files.filter((entry) => entry.isFile())) {
      const text = await readFile(path.join(file.parentPath, file.name), "utf8");
      if (text.includes(SAID) || file.name.endsWith(".tmp")) found.push(file.name);
    }
    return found;
  };
  const saved = async () => {
    const now = await store.get(record.id);
    return now === undefined ? undefined : restoreTranscript(now).map(({ content }) => content);
  };
  return { store, record, history, run, left, saved };
}

describe("/delete confirm on a full disk", () => {
  it.each([
    ["with long outputs beside the chat", 3],
    ["with the messages alone", 0],
  ])("deletes %s, and notes it in the room that this makes", async (_, outputs) => {
    const { store, record, history, run, left, saved } = await savedChat({ outputs });
    expect(await left()).not.toEqual([]);
    disk.free = 0;
    const said = await run();
    expect(said).toContain("Deleted the stored transcript of session mine: 2 messages removed");
    expect(said).not.toMatch(/could not/u);
    expect(await left()).toEqual([]);
    expect(await saved()).toEqual([]);
    expect((await store.get(record.id))?.metadata?.["deletedAt"]).toEqual(expect.any(String));
    expect(history).toEqual([]);
  });

  it("says that it could not note the deletion, and saves the next message once there is room", async () => {
    const { run, left, saved, store, record, history } = await savedChat({ outputs: 1 });
    Object.assign(disk, { free: 0, staysFull: true });
    const said = await run();
    expect(said).toContain("Deleted the stored transcript");
    expect(said).toContain("The disk is full, so the deletion could not be noted");
    expect(said).not.toContain("could not all be removed");
    expect(await left()).toEqual([]);
    expect(await saved()).toBeUndefined();
    Object.assign(disk, { free: undefined, staysFull: false });
    history.push({ role: "user", content: "a new beginning" });
    expect(await persistTranscript(store, record.id, history)).toEqual({ saved: true });
    expect(await saved()).toEqual(["a new beginning"]);
  });

  it("keeps the chat whole when a file beside it cannot be removed, and says so", async () => {
    const { run, left, saved, history } = await savedChat();
    Object.assign(disk, { free: 0, held: "index.json" });
    expect(await run()).toMatch(/^\n {2}Not deleted: .* \(EBUSY\)\. Its messages are still in /u);
    expect([(await saved())?.length, history.length]).toEqual([2, 2]);
    disk.held = undefined;
    expect(await run()).toContain("Deleted the stored transcript");
    expect(await left()).toEqual([]);
  });

  it("says that nothing is deleted when the store cannot be changed, and deletes it later", async () => {
    const { run, saved, history } = await savedChat({ outputs: 1 });
    disk.refuses = "EACCES";
    const said = await run();
    expect(said).toMatch(
      /^\n {2}Not deleted: the saved chat could not be changed \(EACCES\)\. Its messages are still in .*durable_run.*\.json, and in this window\. \/delete confirm tries again\.\n$/u,
    );
    expect(JSON.parse(await run("/delete confirm --json"))).toEqual({
      delete: {
        ok: false,
        transcriptCleared: false,
        transcriptNotRemoved: "EACCES",
        removedMessages: 0,
        sessionId: "mine",
        memoryPreserved: true,
      },
    });
    expect(history).toHaveLength(2);
    disk.refuses = undefined;
    expect(await saved()).toHaveLength(2);
    // The window still has them, and saves them as before.
    expect(await run()).toContain("2 messages removed from the durable record");
    expect(await saved()).toEqual([]);
  });
});

it("leaves no part of a file that did not fit", async () => {
  const { store, record, history, left } = await savedChat();
  const before = await left();
  disk.free = 300;
  history.push({ role: "user", content: `${SAID} and a very long tail`.repeat(50) });
  expect(await persistTranscript(store, record.id, history)).toMatchObject({
    saved: false,
    isDiskFull: true,
    code: "ENOSPC",
  });
  expect(await left()).toEqual(before);
});
