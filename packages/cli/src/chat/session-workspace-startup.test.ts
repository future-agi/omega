import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type AgentSpec,
  type DurableRunStore,
} from "@omega/core";
import { chatCommand } from "../chat-command.js";
import { chatFullscreenIgnoredNotice, chatLaunchError } from "../chat-command/tui-routing.js";
import { resolveLearningEnabled } from "./learning-workflow.js";
import { resolveChatUserId, resolveProjectId } from "./agent-runtime.js";
import { goOnCommand, rememberLaunch } from "./go-on-command.js";
import {
  createForkedSession,
  findChatSessionRecord,
  openChatSessionStore,
  persistSessionTitle,
  persistTranscriptToRecord,
  resolveSessionRecord,
  resolveSessionStorePath,
  restoreSessionTitle,
} from "./session-controls.js";
import { ChatSessionStoreV2, chatSessionStoreV2Root } from "./session-store-v2.js";
import { chatSessionNotSavedNotice, createChatSessionRuntime } from "./session-runtime.js";

const agent: AgentSpec = {
  id: "omega-chat",
  name: "Omega",
  instructions: "chat",
  model: "fixture",
};

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "omega-session-startup-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("chat launch values", () => {
  it("refuses a --workspace that does not exist instead of creating it", () => {
    const missing = path.join(dir, "does-not-exist", "deep");
    const refusal = chatLaunchError(["--workspace", missing], {});
    expect(refusal?.exitCode).toBe(1);
    expect(refusal?.message).toBe(
      `omega chat did not start: --workspace ${missing} does not exist. Create the folder first, or pick an existing one.\n`,
    );
    expect(readdirSync(dir)).toEqual([]);
  });

  it("refuses a --workspace that is a file, and accepts an existing folder", () => {
    const file = path.join(dir, "notes.txt");
    writeFileSync(file, "x");
    expect(chatLaunchError(["--workspace", file], {})?.message).toBe(
      `omega chat did not start: --workspace ${file} is not a folder.\n`,
    );
    expect(chatLaunchError(["--workspace", dir], {})).toBeUndefined();
  });

  it("refuses --learning values other than on or off", () => {
    expect(chatLaunchError(["--learning", "bogus"], {})?.message).toBe(
      'omega chat did not start: --learning takes on or off, not "bogus".\n',
    );
    expect(chatLaunchError(["--learning", "off"], {})).toBeUndefined();
    expect(chatLaunchError(["--learning", "ON"], {})).toBeUndefined();
    expect(resolveLearningEnabled(["--learning", "off"])).toBe(false);
    expect(resolveLearningEnabled(["--learning", "on"])).toBe(true);
  });

  it("says --fullscreen is ignored when chat runs in line mode", () => {
    expect(chatFullscreenIgnoredNotice(["--no-tui", "--fullscreen"])).toContain(
      "--fullscreen is ignored in line mode",
    );
    expect(chatFullscreenIgnoredNotice(["--no-tui"])).toBeUndefined();
  });
});

describe("the exit line's resume command", () => {
  it("reopens a --project --user session with the printed command", async () => {
    const launch = ["--project", "acme", "--user", "dana", "--session", "s1"];
    const store = openChatSessionStore(launch, dir, { notify: () => undefined });
    const record = await resolveSessionRecord(
      store,
      agent,
      "s1",
      resolveProjectId(launch, dir),
      resolveChatUserId(launch),
    );
    await persistSessionTitle(store, record.id, "first turn");
    rememberLaunch(launch, {});
    const resume = goOnCommand({ session: "s1" }).command.split(" ").slice(2);
    const reopened = await resolveSessionRecord(
      openChatSessionStore(resume, dir, { notify: () => undefined }),
      agent,
      "s1",
      resolveProjectId(resume, dir),
      resolveChatUserId(resume),
    );
    expect(reopened?.id).toBe(record.id);
  });
});

describe("session records", () => {
  it("writes no record for a session that ends before its first write", async () => {
    const store = openChatSessionStore([], dir, { notify: () => undefined });
    const record = await resolveSessionRecord(store, agent, "chat-empty", "proj");
    expect(record.id).not.toMatch(/^chat-ephemeral-/);
    const recordsDir = path.join(
      chatSessionStoreV2Root(resolveSessionStorePath([], dir)),
      "records",
    );
    expect(readdirSync(recordsDir)).toEqual([]);
    expect((await store.list()).map((listed) => listed.id)).toEqual([record.id]);
    expect((await store.get(record.id))?.id).toBe(record.id);
  });

  it("leaves no record on disk after a line-mode launch that ends before any turn", async () => {
    const workspace = path.join(dir, "ws");
    const home = path.join(dir, "home");
    mkdirSync(workspace);
    mkdirSync(home);
    const env = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: home,
      OMEGA_HOME: path.join(home, ".omega"),
      OMEGA_NO_UPDATE_CHECK: "1",
      OMEGA_NO_SLEEP_INHIBITOR: "1",
    };
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    const chunks: string[] = [];
    try {
      const code = await chatCommand(["--no-tui", "--backend", "echo", "--session", "chat-zero"], {
        stdout: { write: (value: string) => (chunks.push(value), true) },
        stdin: (async function* () {
          yield "/exit";
        })(),
        isTty: false,
        color: false,
        env,
        workspace,
        memory: new InMemoryMemoryStore(),
      });
      expect(code, chunks.join("")).toBe(0);
    } finally {
      vi.unstubAllEnvs();
    }
    const recordsDir = path.join(
      chatSessionStoreV2Root(resolveSessionStorePath([], workspace)),
      "records",
    );
    const files = existsSync(recordsDir)
      ? readdirSync(recordsDir).filter((name) => name.endsWith(".json"))
      : [];
    expect(files).toEqual([]);
  }, 60_000);

  it("merges an unwritten record into the one another process wrote for the same session", async () => {
    const store = openChatSessionStore([], dir, { notify: () => undefined });
    const pending = await resolveSessionRecord(store, agent, "foo", "proj");
    // Another process, which cannot see this one's unwritten record, starts the same session first.
    const other = await store.create({
      agent,
      input: pending.input,
      metadata: pending.metadata ?? {},
    });
    await persistSessionTitle(store, pending.id, "from A");
    const recordsDir = path.join(
      chatSessionStoreV2Root(resolveSessionStorePath([], dir)),
      "records",
    );
    expect(readdirSync(recordsDir).filter((name) => name.endsWith(".json"))).toHaveLength(1);
    const merged = findChatSessionRecord(await store.list(), "foo", "proj");
    expect(merged?.id).toBe(other.id);
    expect(restoreSessionTitle(merged!)).toBe("from A");
    expect((await store.get(pending.id))?.id).toBe(other.id);
    await persistSessionTitle(store, pending.id, "again");
    expect(restoreSessionTitle((await store.get(other.id))!)).toBe("again");
  });

  it("saves, checks and clears a transcript under the chat's own id after its record merged into another process's", async () => {
    const store = openChatSessionStore([], dir, { notify: () => undefined }) as ChatSessionStoreV2;
    const pending = await resolveSessionRecord(store, agent, "foo", "proj");
    const other = await store.create({
      agent,
      input: pending.input,
      metadata: pending.metadata ?? {},
    });
    const rows = [
      { role: "user" as const, content: "hello" },
      { role: "assistant" as const, content: "hi" },
    ];
    expect((await persistTranscriptToRecord(store, pending.id, rows)).saved).toBe(true);
    expect((await store.get(other.id))?.metadata?.["transcript"]).toHaveLength(2);

    // Every call that takes the chat's id finds the record it was merged into.
    expect(store.chatFile(pending.id).file).toBe(store.chatFile(other.id).file);
    const mark = await store.fileMark(pending.id);
    expect(mark).not.toBe("");
    expect(mark).toBe(await store.fileMark(other.id));
    await store.update(pending.id, { metadata: { probe: "kept" } });
    expect(await store.holdsMetadata(pending.id, { probe: "kept" })).toBe(true);
    await expect(store.removeToolOutputs(pending.id)).resolves.toBeUndefined();
    expect(await store.erasedAt(pending.id)).toBeUndefined();

    const emptied = await store.clearWithoutRoom(pending.id, "2026-01-01T00:00:00.000Z");
    expect(emptied?.id).toBe(other.id);
    expect(emptied?.metadata?.["transcript"]).toEqual([]);
    expect(existsSync(store.chatFile(other.id).file)).toBe(false);
  });

  it("keeps a separate record when the other process's session belongs to another user", async () => {
    const store = openChatSessionStore([], dir, { notify: () => undefined });
    const pending = await resolveSessionRecord(store, agent, "foo", "proj", "dana");
    await store.create({
      agent,
      input: pending.input,
      metadata: { ...pending.metadata, userId: "eve" },
    });
    await persistSessionTitle(store, pending.id, "dana's");
    const recordsDir = path.join(
      chatSessionStoreV2Root(resolveSessionStorePath([], dir)),
      "records",
    );
    expect(readdirSync(recordsDir).filter((name) => name.endsWith(".json"))).toHaveLength(2);
    expect(findChatSessionRecord(await store.list(), "foo", "proj", "dana")?.id).toBe(pending.id);
  });

  it("says upfront when the session store cannot be written", async () => {
    const failing: DurableRunStore = Object.assign(new InMemoryDurableRunStore(), {
      create: async () => {
        throw new Error("EACCES: permission denied, mkdir '.omega'");
      },
    });
    const record = await resolveSessionRecord(failing, agent, "chat-ro", "proj");
    expect(chatSessionNotSavedNotice(record.id)).toBe(
      "▲ This session will not be saved: the session store could not be written (is the folder read-only?).",
    );
    expect(chatSessionNotSavedNotice("durable_run_1")).toBeUndefined();
  });

  it("hands the store's quarantine notice to the caller instead of stderr", async () => {
    const recordsDir = path.join(
      chatSessionStoreV2Root(resolveSessionStorePath([], dir)),
      "records",
    );
    mkdirSync(recordsDir, { recursive: true });
    writeFileSync(
      path.join(recordsDir, "durable_run_broken.json"),
      '{"id": "durable_run_broken", "meta',
    );
    const notices: string[] = [];
    await createChatSessionRuntime({
      args: ["--session", "chat-broken"],
      workspaceRoot: dir,
      io: {},
      agent,
      rsiEnabled: false,
      storeNotify: (line) => notices.push(line),
    });
    expect(notices.join("\n")).toContain("quarantined to durable_run_broken.json.corrupt-");
  });

  it("keeps the session title on /fork", async () => {
    const store = new InMemoryDurableRunStore();
    const base = await resolveSessionRecord(store, agent, "chat-base", "proj");
    await persistSessionTitle(store, base.id, "release notes");
    const fork = await createForkedSession(store, agent, "chat-base", "proj", [], "chat-fork");
    expect(fork.ok).toBe(true);
    expect(restoreSessionTitle((await store.get(fork.durableRunId!))!)).toBe("release notes");
  });
});
