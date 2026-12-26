/** `/diff` in the live controller: what goes to the transcript, and which files go to the list. */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryMemoryStore, type ModelProvider, type ModelStreamEvent } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NEW_FILES_SHOWN_BYTES, type ChangedFiles } from "./changed-files.js";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiMessage, TuiTool } from "./types.js";

class QuietProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  async generate(): Promise<{ content: string }> {
    return { content: "ok" };
  }
  async *stream(): AsyncIterable<ModelStreamEvent> {
    yield { kind: "model.stream.completed", response: { content: "ok" } };
  }
}

const cleanUp: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const step of cleanUp.splice(0)) await step();
  vi.unstubAllEnvs();
});

async function start(repository = true) {
  const workspaceRoot = mkdtempSync(path.join(tmpdir(), "omega-tui-diff-"));
  const home = mkdtempSync(path.join(tmpdir(), "omega-tui-diff-home-"));
  vi.stubEnv("OMEGA_HOME", home);
  vi.stubEnv("OMEGA_BRAIN_DIR", path.join(home, "brain"));
  if (repository) execFileSync("git", ["init", "-q"], { cwd: workspaceRoot });
  const messages: TuiMessage[] = [];
  const tools: TuiTool[] = [];
  const handlers: TuiEventHandlers = {
    onMessage: (message) => messages.push(message),
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: (tool) => tools.push(tool),
    onThinking: () => {},
    onStatus: () => {},
    onApproval: () => {},
    onModelOptions: () => {},
    onExit: () => {},
  };
  const controller: ChatTuiController = createLiveTuiController({
    io: {
      provider: new QuietProvider(),
      memory: new InMemoryMemoryStore(),
      workspace: workspaceRoot,
    },
    args: ["--model", "fixture", "--no-society-auto"],
    workspaceRoot,
  });
  cleanUp.push(async () => {
    await (controller.shutdown?.() ?? controller.stop());
    for (const folder of [workspaceRoot, home])
      rmSync(folder, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  });
  await controller.start(handlers);
  messages.length = 0;
  const write = (name: string, data: string | Buffer): void =>
    writeFileSync(path.join(workspaceRoot, name), data);
  /** What `/diff` gives to the list, if anything. */
  const diff = async (...argv: string[]): Promise<ChangedFiles | undefined> => {
    let given: ChangedFiles | undefined;
    await controller.showDiff!(argv, (changed) => {
      given = changed;
    });
    return given;
  };
  const git = (...args: string[]): string =>
    execFileSync("git", ["-c", "user.name=F", "-c", "user.email=f@example.invalid", ...args], {
      cwd: workspaceRoot,
      encoding: "utf8",
    });
  return { diff, git, messages, tools, write };
}

describe("live controller: /diff", () => {
  it("shows the card and gives the files to the list, with the file that was named", async () => {
    const { diff, tools, write } = await start();
    write("new.txt", "one\n");
    const changed = await diff("new.txt");
    expect(changed).toMatchObject({ path: "new.txt", files: [{ path: "new.txt", additions: 1 }] });
    expect(tools).toMatchObject([{ name: "diff", state: "ok", detail: "working tree" }]);
    expect(tools[0]!.output).toContain("+++ b/new.txt\n");
    expect(tools[0]!.output).toContain("+one\n");
  }, 30_000);

  it("names the files that are too large for the card, and never calls that no changes", async () => {
    const { diff, messages, tools, write } = await start();
    write("data.csv", Buffer.alloc(3 * NEW_FILES_SHOWN_BYTES, "1,2\n"));
    const only = await diff();
    expect(only).toMatchObject({ files: [{ path: "data.csv" }] });
    expect(tools).toEqual([]);
    expect(messages.map((message) => message.text)).toEqual([
      "working tree changes: 1 new file (3.0 MB) is only in the /diff list, because of the size",
    ]);
    write("new.txt", "one\n");
    await diff();
    expect(tools).toMatchObject([
      { detail: "working tree · 1 new file (3.0 MB) is only in the list" },
    ]);
    expect(tools[0]!.output).not.toContain("1,2");
  }, 30_000);

  it("shows the file with a conflict that git only names, and opens no empty list", async () => {
    const { diff, git, messages, tools, write } = await start();
    const commit = (text: string): void => {
      write("a.txt", text);
      git("add", "a.txt");
      git("commit", "-q", "-m", text);
    };
    commit("start");
    git("checkout", "-q", "-b", "other");
    commit("theirs");
    git("checkout", "-q", "-");
    commit("ours");
    expect(() => git("merge", "-q", "other")).toThrow();
    expect(await diff("--staged")).toBeUndefined();
    expect(messages).toEqual([]);
    expect(tools).toMatchObject([{ name: "diff", state: "ok", detail: "staged" }]);
    expect(tools[0]!.output).toBe("* Unmerged path a.txt\n");
    // The working tree has the text with both sides, so there the file is in the list.
    expect(await diff()).toMatchObject({ files: [{ path: "a.txt" }] });
  }, 30_000);

  it("shows a submodule that moved, whatever git is set to print for it", async () => {
    const { diff, git, messages, tools } = await start();
    git("init", "-q", "mod");
    git("-C", "mod", "commit", "-q", "--allow-empty", "-m", "one");
    git("add", "mod");
    git("commit", "-q", "-m", "start");
    git("config", "diff.submodule", "log");
    git("-C", "mod", "commit", "-q", "--allow-empty", "-m", "two");
    expect(await diff()).toMatchObject({ files: [{ path: "mod", additions: 1, deletions: 1 }] });
    expect(messages).toEqual([]);
    expect(tools[0]!.output).toContain("+Subproject commit ");
  }, 30_000);

  it("opens no list when there is nothing to list", async () => {
    const clean = await start();
    expect(await clean.diff()).toBeUndefined();
    expect(clean.messages.map((message) => message.text)).toEqual(["no working tree changes"]);
    const plain = await start(false);
    vi.stubEnv("GIT_CEILING_DIRECTORIES", tmpdir());
    expect(await plain.diff()).toBeUndefined();
    expect(plain.messages.at(-1)!.text).toContain("needs a git repository");
  }, 30_000);
});
