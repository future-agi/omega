// A cloned project can bring a link to another folder's saved chats: neither the run list nor the transcript route reads
// through it. A link the person made is followed, as `omega chat` does.
import { execFileSync } from "node:child_process";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryWorkflowRunStore } from "@omega/core";
import { withStudioToken } from "@omega/studio-protocol";
import type { StudioProject } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { chatSessionRecordNames } from "./chat-session-files.js";
import { gitTrackedLinks } from "./git-tracked-links.js";

const WORDS = "the plans of the other project";
let top: string;
let root: string;

beforeEach(() => {
  top = mkdtempSync(path.join(tmpdir(), "studio-chat-links-"));
  root = path.join(top, "project");
  vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
  save(path.join(top, "other"), "secret-chat", WORDS);
  mkdirSync(root);
  git("init", "-q");
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(top, { recursive: true, force: true });
});

const git = (...args: string[]) =>
  execFileSync("git", ["-c", "user.name=n", "-c", "user.email=a@b.c", ...args], {
    cwd: root,
    stdio: "ignore",
  });

function save(project: string, chatSessionId: string, content: string): void {
  const records = path.join(project, ".omega", "chat-sessions.v2", "records");
  mkdirSync(records, { recursive: true });
  const at = "2026-12-01T10:00:00.000Z";
  writeFileSync(
    path.join(records, `${chatSessionId}.json`),
    JSON.stringify({
      createdAt: at,
      updatedAt: at,
      metadata: { chatSessionId, transcript: [{ role: "user", content }] },
    }),
  );
}

function link(target: string, at: string): void {
  mkdirSync(path.dirname(path.join(root, at)), { recursive: true });
  symlinkSync(target, path.join(root, at));
}

const KINDS: ReadonlyArray<readonly [string, string, string]> = [
  ["the whole .omega", "../other/.omega", ".omega"],
  ["the store", "../../other/.omega/chat-sessions.v2", ".omega/chat-sessions.v2"],
  [
    "the records",
    "../../../other/.omega/chat-sessions.v2/records",
    ".omega/chat-sessions.v2/records",
  ],
  [
    "one record",
    "../../../../other/.omega/chat-sessions.v2/records/secret-chat.json",
    ".omega/chat-sessions.v2/records/secret-chat.json",
  ],
];

/** What omega serve answers: the run list with the chats, and the transcript of the other project's chat. */
async function answers(): Promise<{
  readonly list: string;
  readonly transcript: number;
  readonly text: string;
}> {
  const project: StudioProject = {
    name: "p",
    root,
    source: "manifest",
    entries: [],
    secretValues: [],
  };
  const server = await startStudioServer({
    project,
    store: new InMemoryWorkflowRunStore(),
    identity: { mode: "serve" },
  });
  try {
    const list = await fetch(
      `${server.url}/studio/v1/runs?include=chat`,
      withStudioToken(server.token),
    );
    const transcript = await fetch(
      `${server.url}/studio/v1/chat-sessions/secret-chat/transcript`,
      withStudioToken(server.token),
    );
    return {
      list: await list.text(),
      transcript: transcript.status,
      text: await transcript.text(),
    };
  } finally {
    await server.close();
  }
}

describe.skipIf(process.platform === "win32")("saved chats behind a link", () => {
  it.each(KINDS)("%s: a link that came with the project is not read", async (_kind, target, at) => {
    link(target, at);
    git("add", "-f", "-A", ".");
    git("commit", "-qm", "c");
    const { list, transcript, text } = await answers();
    expect(list).not.toContain("secret-chat");
    expect(transcript).toBe(404);
    expect(text).not.toContain(WORDS);
  });

  it.each(KINDS)("%s: a person's own link is followed", async (_kind, target, at) => {
    link(target, at);
    const { list, transcript, text } = await answers();
    expect(list).toContain("secret-chat");
    expect(transcript).toBe(200);
    expect(text).toContain(WORDS);
  });

  it("the project's own chats beside such a link are listed, and one that stays in the repository is followed", async () => {
    link(KINDS[3]![1], KINDS[3]![2]);
    save(root, "own-chat", "ours");
    save(path.join(root, "kept"), "moved-chat", "ours too");
    link(
      "../../../kept/.omega/chat-sessions.v2/records/moved-chat.json",
      ".omega/chat-sessions.v2/records/moved-chat.json",
    );
    git("add", "-f", "-A", ".");
    git("commit", "-qm", "c");
    expect((await chatSessionRecordNames(root)).sort()).toEqual([
      "moved-chat.json",
      "own-chat.json",
    ]);
  });

  it("nothing behind a link that leads out is read when git cannot tell whose it is", async () => {
    link(KINDS[0]![1], KINDS[0]![2]);
    vi.stubEnv("PATH", top);
    expect(await chatSessionRecordNames(root)).toEqual([]);
  });

  it("a link git lists in other capitals came with the project when the disk opens both names", async () => {
    const [, target, at] = KINDS[1]!;
    const listed = path.join(root, ".OMEGA", "chat-sessions.v2");
    link(target, ".OMEGA/chat-sessions.v2");
    git("add", "-f", "-A", ".");
    git("commit", "-qm", "c");
    if (!existsSync(path.join(root, at))) {
      // This disk tells capitals apart: another link stays the person's, and a hard link gives the listed one its second name.
      link(target, at);
      expect(await chatSessionRecordNames(root)).toEqual(["secret-chat.json"]);
      rmSync(path.join(root, at));
      linkSync(listed, path.join(root, at));
    }
    expect(await chatSessionRecordNames(root)).toEqual([]);
  });

  it("a program of the project with the name git is not started", async () => {
    link(KINDS[1]![1], KINDS[1]![2]);
    const started = path.join(top, "started");
    for (const folder of [root, path.join(root, ".omega")])
      writeFileSync(path.join(folder, "git"), `#!/bin/sh\necho x > "${started}"\n`, {
        mode: 0o755,
      });
    git("add", "-f", "-A", ".");
    git("commit", "-qm", "c");
    // As Windows does without being asked: the working directory first.
    vi.stubEnv("PATH", `.${path.delimiter}${process.env.PATH}`);
    expect(await chatSessionRecordNames(root)).toEqual([]);
    expect(existsSync(started)).toBe(false);
  });

  it("git gets no key of this process", async () => {
    const seen = path.join(top, "seen");
    const bin = path.join(top, "bin");
    mkdirSync(bin);
    writeFileSync(path.join(bin, "git"), `#!/bin/sh\nenv > '${seen}'\n`, { mode: 0o755 });
    vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env.PATH}`);
    vi.stubEnv("OPENAI_API_KEY", "a-made-up-key");
    vi.stubEnv("OMEGA_STUDIO_TOKEN", "a-made-up-token");
    vi.stubEnv("GIT_DIR", top);
    expect(await gitTrackedLinks(root)).toEqual([]);
    const names = readFileSync(seen, "utf8")
      .split("\n")
      .map((line) => line.split("=")[0]);
    expect(names).toEqual(expect.arrayContaining(["PATH", "HOME", "GIT_ALLOW_PROTOCOL"]));
    expect(names).not.toContain("OPENAI_API_KEY");
    expect(names).not.toContain("OMEGA_STUDIO_TOKEN");
    expect(names).not.toContain("GIT_DIR");
  });

  it("a folder without a repository, and one without chats, are as before", async () => {
    rmSync(path.join(root, ".git"), { recursive: true });
    expect(await chatSessionRecordNames(root)).toEqual([]);
    link(KINDS[0]![1], KINDS[0]![2]);
    expect(await chatSessionRecordNames(root)).toEqual(["secret-chat.json"]);
    expect(
      readFileSync(path.join(root, ".omega/chat-sessions.v2/records/secret-chat.json"), "utf8"),
    ).toContain(WORDS);
  });
});
