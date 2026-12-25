/** `omega code-worker chat`: a command that writes a long text in single quotes runs, whatever the text is. */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { LocalSandbox } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { codeWorkerChatSandboxPolicy } from "./code-worker-chat-runtime.js";

/** One piece of each kind of text. None holds a single quote, so the whole text is one word of the command line. */
const PIECES = {
  "plain text": `${"x".repeat(63)}\n`,
  JavaScript: `const a = { b: "c", d: [1, 2] }; // e\n`,
  JSON: `  { "name": "a-b", "size": 12, "tags": ["x", "y"], "on": true },\n`,
  Python: `def run(a, b=None):  # note\n    return {"a": a, "b": [b, 1]}\n`,
  "a shell script": `if [ -n "$A" ]; then echo "$(date) $A" | tee -a log; fi\n`,
  Markdown: `- a **word** with [a link](https://h.invalid/x?a=1&b=2) and \`code\`; more.\n`,
};

// Linux takes at most 131,072 bytes in one argument of a program, so a line cannot hold much more than this.
const LONG = 120_000;

describe.skipIf(process.platform === "win32")("a long text in quotes", () => {
  let root = "";
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "omega-code-worker-long-text-"));
  });
  afterEach(() => rm(root, { recursive: true, force: true }));

  it.each(Object.entries(PIECES))(
    "is written to a file: %s",
    async (_kind, piece) => {
      const text = piece.repeat(Math.floor(LONG / piece.length));
      const input = { args: [], sandboxRoot: root } as never;
      const { exitCode } = await new LocalSandbox(codeWorkerChatSandboxPolicy(input)).run({
        command: "bash",
        args: ["-c", `printf '%s' '${text}' > out.txt`],
      });
      expect(exitCode).toBe(0);
      expect((await readFile(path.join(root, "out.txt"), "utf8")) === text).toBe(true);
    },
    30_000,
  );
});
