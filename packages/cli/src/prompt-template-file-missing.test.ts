import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { promptCommand, type PromptCommandIo } from "./prompt-command.js";

describe("omega prompt --template-file missing file", () => {
  let tmp = "";
  let savedCwd = "";

  beforeEach(async () => {
    savedCwd = process.cwd();
    tmp = await mkdtemp(path.join(tmpdir(), "omega-prompt-template-missing-"));
    process.chdir(tmp);
  });

  afterEach(async () => {
    if (savedCwd) {
      process.chdir(savedCwd);
    }
    if (tmp) {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("names the missing --template-file as given without ENOENT or an absolute path", async () => {
    const message = await expectPromptError([
      "version",
      "--name",
      "Support triage",
      "--template-file",
      "missing-template.txt",
      "--store",
      path.join(tmp, "prompts.json")
    ]);
    expect(message).toContain("missing-template.txt");
    expect(message).toContain("not found");
    expect(message).not.toContain("ENOENT");
    expect(message).not.toContain(tmp);
    expect(message).not.toContain(process.cwd());
    expect(message).not.toMatch(/(?:^|[\s'"(:])\/[^\s'"]+/);
  });

  it("reports a directory given to --template-file without EISDIR or an absolute path", async () => {
    await mkdir("template-dir");
    const message = await expectPromptError([
      "version",
      "--name",
      "Support triage",
      "--template-file",
      "template-dir",
      "--store",
      path.join(tmp, "prompts.json")
    ]);
    expect(message).toContain("template-dir");
    expect(message).toContain("it is a directory");
    expect(message).not.toContain("EISDIR");
    expect(message).not.toContain(tmp);
    expect(message).not.toContain(process.cwd());
    expect(message).not.toMatch(/(?:^|[\s'"(:])\/[^\s'"]+/);
  });

  it("reads the template from stdin when --template-file is -", async () => {
    const chunks: string[] = [];
    const io: PromptCommandIo = {
      stdout: {
        write(chunk: string): void {
          chunks.push(chunk);
        }
      },
      stdin: stdinOf("Classify {{ticket}}.")
    };
    const code = await promptCommand(
      [
        "version",
        "--name",
        "Support triage",
        "--template-file",
        "-",
        "--store",
        path.join(tmp, "prompts.json"),
        "--json"
      ],
      io
    );
    expect(code).toBe(0);
    const parsed = JSON.parse(chunks.join("")) as { version: { template: string } };
    expect(parsed.version.template).toBe("Classify {{ticket}}.");
  });
});

async function expectPromptError(args: string[]): Promise<string> {
  const io: PromptCommandIo = {
    stdout: {
      write(): void {}
    },
    stdin: stdinOf("")
  };
  try {
    await promptCommand(args, io);
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    return (error as Error).message;
  }
  throw new Error("Expected promptCommand to reject.");
}

async function* stdinOf(text: string): AsyncIterable<Buffer | string> {
  if (text.length > 0) {
    yield text;
  }
}
