import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { DurableRunStore } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryFileHeldError } from "../memory-file-problem.js";
import { foreignMemoryRefusal } from "../project-data-gate.js";
import {
  memoryWriteFailureReason,
  noteSessionStoreUnavailable,
  saveFailureReason,
  sessionNotSavedNotice,
} from "./save-failure.js";
import {
  cleanSessionSaveFixtures,
  openWindow,
  printed,
  runLineChat,
  ScriptedModel,
  sessionWorkspace,
} from "./session-save-fixture.test-helper.js";
import { ChatSessionStoreV2 } from "./session-store-v2.js";

afterEach(cleanSessionSaveFixtures);

/** A folder where `.omega` cannot be created. A file in its place fails for every user, root included. */
function unwritableWorkspace(): string {
  const workspace = sessionWorkspace();
  writeFileSync(path.join(workspace, ".omega"), "not a folder");
  return workspace;
}

describe("a folder the chat cannot save in", () => {
  it("names the cause, the code and the path", () => {
    expect(
      saveFailureReason(Object.assign(new Error("x"), { code: "EACCES", path: "/work/.omega" })),
    ).toBe("permission denied (EACCES) at /work/.omega");
    expect(saveFailureReason("EROFS: read-only file system, mkdir '/work/.omega'")).toBe(
      "read-only file system (EROFS) at /work/.omega",
    );
    expect(saveFailureReason(new Error("boom"))).toBe("write failed");
    expect(saveFailureReason(Object.assign(new Error("x"), { code: "MEMORY_SCOPE" }))).toBe(
      "write failed",
    );
    const events = (error: string) => [{ data: { scope: "session", error } }];
    expect(memoryWriteFailureReason(events("Timed out acquiring memory lock"))).toBe(
      "the project is busy",
    );
    expect(
      memoryWriteFailureReason(
        events("EACCES: permission denied, mkdir '/work/.omega/x.lock.stage'"),
      ),
    ).toBe("permission denied (EACCES) at /work/.omega");
  });

  it("names a folder of the chat store that is a link, and what helps", () => {
    const notice = (error: unknown): string | undefined => {
      const store = {} as DurableRunStore;
      noteSessionStoreUnavailable(store, "record", error);
      return sessionNotSavedNotice(store);
    };
    const refused =
      "chat folder chat-sessions.v2 is a symbolic link. Remove it, or run `omega permissions trust-directory trusted`.";
    for (const error of [new Error(refused), refused])
      expect(notice(error)).toBe(
        "This chat will not be saved and cannot be resumed: the chat folder chat-sessions.v2 is a symbolic link that may have come with this project. Remove the link, or trust the folder with `omega permissions trust-directory trusted`, and start again.",
      );
    const outputs = path.join("chat-sessions.v2", "tool-output");
    const error = new Error(`chat session store folder ${outputs} is a symbolic link; refusing`);
    expect(notice(error)).toContain(
      `${outputs} is a symbolic link that may have come with this project. Remove the link and start again.`,
    );
  });

  it.skipIf(process.platform === "win32")("names an older chat file that is a link", async () => {
    const top = mkdtempSync(path.join(tmpdir(), "omega-linked-chat-file-"));
    const folder = path.join(top, "project");
    mkdirSync(folder);
    vi.stubEnv("OMEGA_HOME", path.join(top, "home"));
    try {
      const git = (...args: string[]) =>
        execFileSync("git", args, { cwd: folder, stdio: "ignore" });
      git("init");
      mkdirSync(path.join(folder, ".omega"));
      writeFileSync(path.join(top, "older.json"), "[]");
      const file = path.join(folder, ".omega", "chat-sessions.json");
      symlinkSync(path.join(top, "older.json"), file);
      git("add", "-A");
      const refused = await new ChatSessionStoreV2(file, { notify: () => undefined }).list().then(
        () => undefined,
        (error: unknown) => error,
      );
      const store = {} as DurableRunStore;
      noteSessionStoreUnavailable(store, "record", refused);
      expect(sessionNotSavedNotice(store)).toBe(
        "This chat will not be saved and cannot be resumed: the chat file chat-sessions.json is a symbolic link that may have come with this project. Remove the link, or trust the folder with `omega permissions trust-directory trusted`, and start again.",
      );
    } finally {
      vi.unstubAllEnvs();
      rmSync(top, { recursive: true, force: true });
    }
  });

  it("the name of a folder does not make a held memory a busy project", () => {
    const folder = "/work/blockchain";
    const env = { HOME: "/work/home" };
    for (const error of [
      foreignMemoryRefusal(`${folder}/.omega/chat-memory.json`, env),
      new MemoryFileHeldError("trusted-came-with-project").message,
    ])
      expect(memoryWriteFailureReason([{ data: { scope: "workspace", error } }])).toBe(
        "the memory file is held",
      );
  });

  it("a script reads once on stderr, before the first turn, that nothing will be saved, where and how to fix it", async () => {
    const workspace = unwritableWorkspace();
    let err = "";
    let errBeforeReply = "";
    const stderr = { write: (text: string) => ((err += text), true) };
    const { out } = await runLineChat(
      workspace,
      new ScriptedModel(() => {
        errBeforeReply = err;
        return "hello";
      }),
      ["hi", "/exit"],
      [],
      undefined,
      { stderr },
    );
    const omega = path.join(workspace, ".omega");
    expect(errBeforeReply).toMatch(
      /This chat will not be saved and cannot be resumed: [^\n]+\(E[A-Z]+\) at /u,
    );
    expect(errBeforeReply).toContain(
      `. Move it away: \`mv ${omega} ${omega}.old\`, or restart with --session-store <file> in a folder`,
    );
    expect(out).not.toContain("resume later with /resume");
    expect(out).toMatch(/not saved to session transcript: [^\n]+\(E[A-Z]+\) at /u);
    // A script reads stdout as 1.9.0 wrote it.
    expect(err).toBe(errBeforeReply);
    expect(out).not.toContain("This chat will not be saved");
    expect(out).not.toContain("session saved");
    expect(out).not.toContain("session not saved");
  });

  it("a new chat there answers too, and says at the end that it was not saved", async () => {
    let err = "";
    let answers = 0;
    const stderr = { write: (text: string) => ((err += text), true) };
    const { out } = await runLineChat(
      unwritableWorkspace(),
      new ScriptedModel(() => `answer ${++answers}`),
      ["hi", "/new", "again", "/exit"],
      [],
      undefined,
      { stderr },
    );
    expect(out.match(/answer \d/gu)).toHaveLength(2);
    expect(out).toContain("Not saved durably");
    expect(out).not.toContain("session saved");
    expect(err).toMatch(/session not saved — .+\(E[A-Z]+\)/u);
  });

  it("--json --events reports it on the event stream before the run ends", async () => {
    const { out } = await runLineChat(
      unwritableWorkspace(),
      new ScriptedModel(() => "hello"),
      ["hi"],
      ["--json", "--events"],
    );
    const events = out
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { type: string; code?: string; message?: string });
    const warnings = events.filter((event) => event.type === "run.warning");
    expect(warnings).toEqual([
      expect.objectContaining({
        code: "session_not_saved",
        message: expect.stringContaining("--session-store"),
      }),
    ]);
    expect(events.at(-1)?.type).toBe("run.finished");
  });

  it("--events stays free of warnings when the session is saved", async () => {
    const { out } = await runLineChat(
      sessionWorkspace(),
      new ScriptedModel(() => "hello"),
      ["hi"],
      ["--json", "--events"],
    );
    expect(out).toContain("run.finished");
    expect(out).not.toContain("run.warning");
  });

  it("--continue says the saved sessions could not be opened, not that there are none", async () => {
    const { out } = await runLineChat(
      unwritableWorkspace(),
      new ScriptedModel(() => "hello"),
      ["hi"],
      ["--continue"],
    );
    expect(out).toMatch(/saved sessions in this project could not be opened \([^\n]+\(E[A-Z]+\)/u);
    expect(out).not.toContain("no saved sessions in this project yet");
  });

  it("the full-screen chat says it at launch", async () => {
    const window = await openWindow(unwritableWorkspace(), new ScriptedModel(() => "hello"));
    expect(printed(window.seen)).toContain("This chat will not be saved and cannot be resumed:");
  });

  it.skipIf(process.getuid?.() === 0)(
    "a read-only folder reads as a permission problem",
    async () => {
      const workspace = path.join(sessionWorkspace(), "locked");
      mkdirSync(workspace);
      chmodSync(workspace, 0o555);
      try {
        const { out } = await runLineChat(workspace, new ScriptedModel(() => "hello"), [
          "hi",
          "/exit",
        ]);
        expect(out).toContain(`permission denied (EACCES) at ${path.join(workspace, ".omega")}`);
      } finally {
        chmodSync(workspace, 0o755);
      }
    },
  );
});
