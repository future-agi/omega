import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { redactSecretsInText } from "@omega/core";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { fileComposerDraftStore, tuiComposerDraftFilePath } from "./composer-draft-store.js";
import { maskSecretsWith } from "./form-command.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// The rules that the chat uses.
beforeAll(() => maskSecretsWith(redactSecretsInText));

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

  it("writes no word with the shape of a key, and all the other words", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-composer-draft-"));
    dirs.push(dir);
    const env = { OMEGA_HOME: dir } as NodeJS.ProcessEnv;
    const store = fileComposerDraftStore(env);
    const key = ["sk", "fake", "745ddb889cd777e9"].join("-");
    const others = "see https://example.com/a and packages/cli/src/index.ts at 0f8fad5";
    let text = "";
    // One letter at a time, as someone types it, and as a card hands it over.
    for (const letter of `use ${key}`) {
      text += letter;
      store.save("one", { text, pastes: [] });
      expect(readFileSync(tuiComposerDraftFilePath("one", env), "utf8")).not.toContain("745");
    }
    store.save("one", { text: "why is sk-learn", pastes: [] });
    expect(store.load("one")?.text).toBe("why is sk-learn");
    store.save("one", {
      text: `${key} ${others}`,
      held: `before ${key}`,
      boundary: `before ${key}`,
      pastes: [{ placeholder: "[pasted 2 lines]", payload: `first ${key}\nsecond` }],
    });
    expect(readFileSync(tuiComposerDraftFilePath("one", env), "utf8")).not.toContain("745d");
    expect(store.load("one")).toEqual({
      text: `[key left out] ${others}`,
      held: "before [key left out]",
      boundary: "before [key left out]",
      pastes: [{ placeholder: "[pasted 2 lines]", payload: "first [key left out]\nsecond" }],
    });
  });

  it.each([
    "0f8fad5bd9cb469fa16570867728950e12345678",
    "0f8fad5b-d9cb-469f-a165-70867728950e",
    "packages/cli/src/chat/tui/App.form-command-unmarked.test.tsx",
    "https://github.com/example/repo/commit/0f8fad5bd9cb469fa16570867728950e12345678?diff=split",
    "sha256:0f8fad5bd9cb469fa16570867728950e0f8fad5bd9cb469fa16570867728950e",
    "nginx@sha256:0f8fad5bd9cb469fa16570867728950e0f8fad5bd9cb469fa16570867728950e",
    "correcthorsebatterystaplecorrecthorse",
  ])("writes %s, alone and in a sentence", (word) => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-composer-draft-"));
    dirs.push(dir);
    const store = fileComposerDraftStore({ OMEGA_HOME: dir } as NodeJS.ProcessEnv);
    for (const text of [word, `look at ${word} please`, `${word}\nnext`]) {
      store.save("one", { text, pastes: [] });
      expect(store.load("one")?.text).toBe(text);
    }
  });

  it.each(["hf-transformers", "fw-monitoring", "gho-something", "r8-converter2"])(
    "keeps the name %s at the end, and leaves out a key there",
    (name) => {
      const dir = mkdtempSync(path.join(tmpdir(), "omega-composer-draft-"));
      dirs.push(dir);
      const store = fileComposerDraftStore({ OMEGA_HOME: dir } as NodeJS.ProcessEnv);
      store.save("one", { text: `use ${name}`, pastes: [] });
      expect(store.load("one")?.text).toBe(`use ${name}`);
      store.save("one", { text: `use ${name.replace("-", "_")}`, pastes: [] });
      expect(store.load("one")?.text).toBe("use [key left out]");
    },
  );

  it("holds nothing when a key was all there was, or its beginning", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-composer-draft-"));
    dirs.push(dir);
    const store = fileComposerDraftStore({ OMEGA_HOME: dir } as NodeJS.ProcessEnv);
    const key = ["sk", "fake", "745ddb889cd777e9"].join("-");
    for (const text of [key, `${key}\n`, key.slice(0, 12)]) {
      store.save("one", { text, pastes: [] });
      expect(store.load("one")?.text).toBe("");
    }
  });

  it("leaves out only the key of an address", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-composer-draft-"));
    dirs.push(dir);
    const store = fileComposerDraftStore({ OMEGA_HOME: dir } as NodeJS.ProcessEnv);
    const key = ["sk", "fake", "745ddb889cd777e9"].join("-");
    store.save("one", { text: `open https://example.com/a?id=7&k=${key} now`, pastes: [] });
    expect(store.load("one")?.text).toBe("open https://example.com/a?id=7&k=[key left out] now");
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
});
