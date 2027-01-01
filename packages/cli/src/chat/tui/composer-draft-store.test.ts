import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createSessionDraftStash,
  fileComposerDraftStore,
  promptStashTitle,
  tuiComposerDraftFilePath,
} from "./composer-draft-store.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("composer draft persistence", () => {
  it("round-trips text and collapsed paste payloads by session", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-composer-draft-"));
    dirs.push(dir);
    const env = { OMEGA_HOME: dir } as NodeJS.ProcessEnv;
    const first = fileComposerDraftStore(env);
    first.save("session/a", {
      text: "inspect [pasted 8 lines — sent in full]",
      held: "held",
      boundary: "boundary",
      pastes: [{ placeholder: "[pasted 8 lines — sent in full]", payload: "full payload" }],
    });
    expect(fileComposerDraftStore(env).load("session/a")).toEqual({
      text: "inspect [pasted 8 lines — sent in full]",
      held: "held",
      boundary: "boundary",
      pastes: [{ placeholder: "[pasted 8 lines — sent in full]", payload: "full payload" }],
    });
    expect(fileComposerDraftStore(env).load("session/b")).toBeUndefined();
  });

  it("keeps no empty draft, and takes one an earlier version left for none", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-composer-draft-"));
    dirs.push(dir);
    const env = { OMEGA_HOME: dir } as NodeJS.ProcessEnv;
    const store = fileComposerDraftStore(env);
    const file = tuiComposerDraftFilePath("one", env);
    store.save("one", { text: "draft one", pastes: [] });
    store.save("one", { text: "", pastes: [] });
    expect(existsSync(file)).toBe(false);
    writeFileSync(file, '{"text":"","pastes":[]}\n');
    expect(store.load("one")).toBeUndefined();
  });

  it("keeps no draft with a key straight behind a word, and one that is there goes when the box has it", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-composer-draft-"));
    dirs.push(dir);
    const env = { OMEGA_HOME: dir } as NodeJS.ProcessEnv;
    const store = fileComposerDraftStore(env);
    const file = tuiComposerDraftFilePath("one", env);
    const text = `why is that${`sk-ant-${"api03-"}${"aB3dEFgH7jK9sT4uVW2x".repeat(4)}`}`;
    store.save("one", { text: "why is that", pastes: [] });
    store.save("one", { text, pastes: [] });
    expect(existsSync(file)).toBe(false);
    store.save("one", {
      text: "see [pasted 3 lines]",
      pastes: [{ placeholder: "[pasted 3 lines]", payload: text }],
    });
    expect(existsSync(file)).toBe(false);
    writeFileSync(
      file,
      `${JSON.stringify({ text, pastes: [] })}
`,
    );
    expect(store.load("one")?.text).toBe(text);
    expect(existsSync(file)).toBe(false);
  });

  it("uses a private atomic file and clear removes only that session", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-composer-draft-"));
    dirs.push(dir);
    const env = { OMEGA_HOME: dir } as NodeJS.ProcessEnv;
    const store = fileComposerDraftStore(env);
    store.save("one", { text: "draft one", pastes: [] });
    store.save("two", { text: "draft two", pastes: [] });
    const file = tuiComposerDraftFilePath("one", env);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ text: "draft one" });
    store.clear("one");
    expect(store.load("one")).toBeUndefined();
    expect(store.load("two")?.text).toBe("draft two");
  });

  it("ignores corrupt and oversized files", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-composer-draft-"));
    dirs.push(dir);
    const env = { OMEGA_HOME: dir } as NodeJS.ProcessEnv;
    const store = fileComposerDraftStore(env, 20);
    store.save("small", { text: "this is too large", pastes: [] });
    expect(store.load("small")).toBeUndefined();
  });

  it("keys per-session draft stash by sessionId with consume-on-take semantics and Ctrl+S prompt stash stack", () => {
    let clock = 1_700_000_000_000;
    const stash = createSessionDraftStash({ now: () => (clock += 50) });

    stash.stashSession("sess-1", { text: "draft in session 1", cursor: 99, pastes: [] });
    stash.stashSession("sess-2", { text: "draft in session 2", cursor: 5, pastes: [] });

    expect(stash.hasSession("sess-1")).toBe(true);
    expect(stash.peekSession("sess-1")?.cursor).toBe("draft in session 1".length); // clamped

    // Consume-on-take removes entry so stale drafts never shadow fresh typing
    const taken = stash.takeSession("sess-1");
    expect(taken?.text).toBe("draft in session 1");
    expect(stash.hasSession("sess-1")).toBe(false);
    expect(stash.takeSession("sess-1")).toBeUndefined();
    expect(stash.peekSession("sess-2")?.text).toBe("draft in session 2");

    // Prompt stash stack (Ctrl+S stash/pop) with first-nonblank-line titles
    expect(promptStashTitle("\n\n  fix auth race condition \nmore details")).toBe("fix auth race condition");
    const e1 = stash.pushPromptStash({ text: "\nfirst stashed prompt\nline 2", cursor: 4, pastes: [] }, "sess-2");
    const e2 = stash.pushPromptStash({ text: "second stashed prompt", cursor: 6, pastes: [] }, "sess-2");
    expect(e1?.title).toBe("first stashed prompt");
    expect(e2?.title).toBe("second stashed prompt");
    expect(stash.listPromptStash("sess-2").map((e) => e.title)).toEqual([
      "second stashed prompt",
      "first stashed prompt",
    ]);
    expect(stash.popPromptStash("sess-2")?.snapshot.text).toBe("second stashed prompt");
    expect(stash.popPromptStash("sess-2")?.snapshot.text).toBe("\nfirst stashed prompt\nline 2");
    expect(stash.popPromptStash("sess-2")).toBeUndefined();
  });
});
