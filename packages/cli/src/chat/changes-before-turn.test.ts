import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ToolResult } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type ChangesBeforeTurn, readChangesBeforeTurn } from "./changes-before-turn.js";
import { createVerifyTreeController } from "./verify-tree.js";

const READS = {
  name: "look",
  annotations: { readOnly: true, provenance: { kind: "local" as const } },
};
const UNKNOWN_TOOL = undefined; // it may change anything

/** A `git` that writes down each command, waits `OMEGA_TEST_GIT_WAIT` seconds before a diff, then runs the real one. */
describe.skipIf(process.platform === "win32")("what a turn asks Git", () => {
  let folder = "";
  let workspace = "";
  let log = "";
  const realGit = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const git = (...args: string[]): void => {
    const name = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"];
    execFileSync(realGit, ["-C", workspace, ...name, ...args], { stdio: "ignore" });
  };
  const started = (): readonly string[] =>
    existsSync(log)
      ? readFileSync(log, "utf8")
          .trim()
          .split("\n")
          .map((call) => call.replace(/^(-[cC] \S+ )+/u, "").split(" ")[0]!)
      : [];
  const turn = async (): Promise<readonly string[]> => {
    rmSync(log, { force: true });
    await readChangesBeforeTurn(workspace).read;
    return started();
  };
  const commitOneFile = (): void => {
    git("init", "--quiet");
    mkdirSync(path.join(workspace, "test"), { recursive: true });
    writeFileSync(path.join(workspace, "test/a.test.js"), "one\n");
    git("add", "-A");
    git("commit", "--quiet", "-m", "fixture");
  };

  /** What the check after a turn says when the turn has written `test/a.test.js`. */
  const factsAfterAnEdit = async (changesBefore: ChangesBeforeTurn): Promise<string> => {
    const edit: ToolResult = {
      id: "1",
      name: "file_write",
      ok: true,
      content: { path: "test/a.test.js" },
    };
    const receipt = await createVerifyTreeController({ initialMode: "fast" }).evaluateTurn({
      workspaceRoot: workspace,
      goal: "Fix it",
      assistantText: "Done.",
      toolResults: [edit],
      filesChanged: ["test/a.test.js"],
      changesBefore,
    });
    return receipt.findings.map(({ fact }) => fact).join();
  };

  beforeEach(() => {
    folder = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-turn-git-")));
    workspace = path.join(folder, "work");
    log = path.join(folder, "log");
    mkdirSync(path.join(folder, "bin"));
    mkdirSync(workspace);
    const wrapper = path.join(folder, "bin/git");
    const wait = 'case "$*" in *numstat*) sleep "${OMEGA_TEST_GIT_WAIT:-0}";; esac';
    writeFileSync(wrapper, `#!/bin/sh\necho "$*" >> '${log}'\n${wait}\nexec '${realGit}' "$@"\n`);
    chmodSync(wrapper, 0o755);
    vi.stubEnv("PATH", `${path.dirname(wrapper)}${path.delimiter}${process.env["PATH"]}`);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(folder, { recursive: true, force: true });
  });

  it("is nothing outside a repository, and is asked again after `git init`", async () => {
    expect(await turn()).toEqual([]);
    commitOneFile();
    expect(await turn()).toContain("diff");
  });

  it("is the project's settings, its nested repositories and one diff a turn, once its prefix is known", async () => {
    commitOneFile();
    expect([...(await turn())].sort()).toEqual(["config", "diff", "ls-files", "rev-parse"]);
    // The first two each time: the turn before may have changed which programs the project names.
    expect(await turn()).toEqual(["config", "ls-files", "diff"]);
  });

  it("holds the first tool that can change files until Git has answered, and no tool that reads", async () => {
    commitOneFile();
    const file = path.join(workspace, "test/a.test.js");
    writeFileSync(file, "changed by the user\n");
    vi.stubEnv("OMEGA_TEST_GIT_WAIT", "0.4");
    const changes = readChangesBeforeTurn(workspace);
    let answered = false;
    void changes.read.then(() => {
      answered = true;
    });
    await changes.toolStarts(READS);
    expect(answered).toBe(false);
    await changes.toolStarts(UNKNOWN_TOOL);
    expect(answered).toBe(true);
    expect(changes.stillAsBefore(file)).toBe(true);
    expect(changes.whyUnknown()).toBeUndefined();
  });

  it("goes on when Git is too slow, and the list of changed files says so", async () => {
    commitOneFile();
    const file = path.join(workspace, "test/a.test.js");
    writeFileSync(file, "changed by the user\n");
    vi.stubEnv("OMEGA_TEST_GIT_WAIT", "2.5");
    const changes = readChangesBeforeTurn(workspace);
    const from = Date.now();
    await changes.toolStarts(UNKNOWN_TOOL);
    expect(Date.now() - from).toBeLessThan(2_200);
    vi.stubEnv("OMEGA_TEST_GIT_WAIT", "0");
    writeFileSync(file, "changed by the turn\n");
    expect(await factsAfterAnEdit(changes)).toContain(
      "(Git could not say whether some were changed before it)",
    );
  });

  it("does not blame Git when too many files were changed already", async () => {
    commitOneFile();
    const many = Array.from({ length: 5_001 }, (_, index) => path.join(workspace, `f${index}.txt`));
    for (const file of many) writeFileSync(file, "one\n");
    git("add", "-A");
    git("commit", "--quiet", "-m", "many");
    for (const file of many) writeFileSync(file, "changed by the user\n");
    const changes = readChangesBeforeTurn(workspace);
    await changes.read;
    await changes.toolStarts(UNKNOWN_TOOL);
    writeFileSync(path.join(workspace, "test/a.test.js"), "changed by the turn\n");
    expect(await factsAfterAnEdit(changes)).toContain(
      "(more than 5,000 files were changed already, so some may have been changed before it)",
    );
  }, 20_000);
});
