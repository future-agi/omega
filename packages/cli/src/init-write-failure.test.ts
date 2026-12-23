import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { initCommand, initFailureLines } from "./init-command.js";
import { initWriteFailureLines } from "./init-wording.js";

describe("omega init where its folder can't be made or written", () => {
  let root: string;
  beforeEach(async () => {
    root = realpathSync(await mkdtemp(path.join(tmpdir(), "omega-init-refused-")));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });
  const io = { stdout: { write: () => undefined }, stderr: { write: () => undefined } };

  it("says that a file is in the way, for both starters", async () => {
    const target = path.join(root, "taken");
    await writeFile(target, "x\n");
    for (const args of [[target], [target, "--template", "langgraph-python"]]) {
      const error = await initCommand(args, io).catch((failure: unknown) => failure);
      expect((error as NodeJS.ErrnoException).code).toBe("EEXIST"); // a caller still gets the file system's own error
      expect(initFailureLines(error)).toEqual([
        `omega init can't make the folder ${target}: a file with that name is in the way (EEXIST). Choose another name, for example:`,
        "  omega init my-agent",
      ]);
    }
  });

  it("sends a person without permission to their own folder", () => {
    expect(
      initWriteFailureLines("EPERM", "C:\\Windows\\System32", "win32", "C:\\work\\Ada L"),
    ).toEqual([
      "omega init can't write to C:\\Windows\\System32: you don't have permission there (EPERM). Run it in a folder of your own, for example:",
      expect.stringMatching(/^ {2}(?:cd|pushd) "C:\\work\\Ada L"$/u),
      "  omega init my-agent",
    ]);
    expect(initWriteFailureLines("EACCES", "/usr/demo", "linux")?.[1]).toBe(`  cd '${homedir()}'`);
  });

  it("names the characters Windows does not allow in a name, but not the drive's colon", () => {
    expect(initWriteFailureLines("ENOENT", "C:\\work\\what?", "win32")?.[0]).toBe(
      "omega init can't make the folder what?: Windows does not allow < > : \" | ? * in a name. Choose another one, for example:",
    );
    expect(initWriteFailureLines("ENOENT", "C:\\work\\demo", "win32")).toBeUndefined();
    expect(initWriteFailureLines("ENOSPC", "/w/what?", "linux")).toBeUndefined();
  });

  it("two words for a folder: shows how to write a name with a space", async () => {
    await expect(initCommand(["my", "agent"], io)).rejects.toThrow(
      'omega init takes one directory; got "my" and "agent". Nothing was written. If its name has a space, put it in double quotes: omega init "my agent"',
    );
  });
});
