/**
 * One session name used by several people: each delete takes the session of one of them. Each chat opens its own store on
 * real files; a scripted model, no network.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryMemoryStore, type ModelProvider } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { sessionsCommand } from "../sessions-command.js";

let root: string;
let workspace: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-session-user-")));
  workspace = path.join(root, "ws");
  mkdirSync(workspace);
  mkdirSync(path.join(root, "home"));
  vi.stubEnv("HOME", path.join(root, "home"));
  vi.stubEnv("OMEGA_HOME", path.join(root, "home", ".omega"));
  vi.stubEnv("OMEGA_TELEMETRY", "0");
  vi.stubEnv("OMEGA_CHAT_STATE_DIR", undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});

const provider: ModelProvider = {
  id: "fixture",
  supports: ["text"],
  generate: async () => ({ content: "Noted." }),
  async *stream() {
    yield { kind: "model.stream.completed", response: { content: "Noted." } };
  },
};

const PEOPLE = { ann: "the violet gate", bob: "the green lamp", nobody: "the amber door" } as const;
type Person = keyof typeof PEOPLE;

/** A chat of each of `people`, all with the session name "main". */
async function chats(...people: readonly Person[]): Promise<void> {
  for (const person of people) {
    const user = person === "nobody" ? [] : ["--user", person];
    const code = await chatCommand(["--model", "fixture", "--session", "main", ...user], {
      stdout: { write: () => true },
      isTty: false,
      provider,
      workspace,
      memory: new InMemoryMemoryStore(),
      stdin: (async function* () {
        yield* [PEOPLE[person], "/exit"];
      })(),
    } as never);
    expect(code).toBe(0);
  }
  expect(whoIsLeft()).toEqual([...people].sort());
}

function whoIsLeft(): Person[] {
  const records = path.join(workspace, ".omega", "chat-sessions.v2", "records");
  const saved = readdirSync(records).map((name) => readFileSync(path.join(records, name), "utf8"));
  return (Object.keys(PEOPLE) as Person[]).filter((person) =>
    saved.some((text) => text.includes(PEOPLE[person])),
  );
}

async function remove(...args: readonly string[]): Promise<{ code: number; text: string }> {
  let text = "";
  const out = { write: (chunk: string) => ((text += chunk), true) };
  const code = await sessionsCommand(
    ["rm", "main", "--confirm", "--workspace", workspace, ...args],
    { stdout: out, stderr: out },
  );
  return { code, text };
}

describe("omega sessions rm with one session name for several users", () => {
  it("takes the session of the chat with no user, and with --user that user's", async () => {
    await chats("ann", "bob", "nobody");
    const first = await remove("--json");
    expect(first.code).toBe(0);
    expect(JSON.parse(first.text).sessionDelete.keptForUsers).toEqual(["ann", "bob"]);
    expect(whoIsLeft()).toEqual(["ann", "bob"]);
    expect((await remove("--user", "bob", "--json")).text).toContain('"removed":1');
    expect(whoIsLeft()).toEqual(["ann"]);
    expect((await remove("--user", "bob", "--json")).text).toContain('"reason":"not_found"');
    expect(whoIsLeft()).toEqual(["ann"]);
  });

  it("asks whose when each session names a user, and erases nothing", async () => {
    await chats("ann", "bob");
    const { code, text } = await remove();
    expect([code, text]).toEqual([
      1,
      [
        "session main is saved for 2 users here: ann, bob. Nothing was erased. To erase the session of one of them:",
        `  omega sessions rm main --confirm --user ann --workspace ${workspace}`,
        `  omega sessions rm main --confirm --user bob --workspace ${workspace}`,
        "",
      ].join("\n"),
    ]);
    expect(JSON.parse((await remove("--json")).text)).toMatchObject({
      sessionDelete: {
        ok: false,
        sessionId: "main",
        reason: "ambiguous_user",
        users: ["ann", "bob"],
      },
    });
    expect((await remove("--user", "")).code).toBe(2);
    expect(whoIsLeft()).toEqual(["ann", "bob"]);
  });

  it("needs no --user when one person has the name", async () => {
    await chats("nobody");
    await remove("--json");
    await chats("ann");
    const { code, text } = await remove("--json");
    expect(code).toBe(0);
    expect(whoIsLeft()).toEqual([]);
    // What is left is that person's, not the records of the chats with no user.
    const { stillThere, ...receipt } = JSON.parse(text).sessionDelete;
    expect(receipt).not.toHaveProperty("keptForUsers");
    expect(stillThere.join()).toContain(path.join("trajectories", "users", "ann"));
  });
});
