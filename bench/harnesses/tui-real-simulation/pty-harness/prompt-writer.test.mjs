import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createPromptWriter, expectsCollapsedPaste } from "./prompt-writer.mjs";

const here = dirname(fileURLToPath(import.meta.url));

function recordingWriter({ clipboardOk = true, env = {} } = {}) {
  const writes = [];
  const metadata = [];
  const clipboard = [];
  const writePrompt = createPromptWriter({
    writeTerm: (value, meta) => {
      writes.push(value);
      metadata.push(meta);
    },
    copyPromptToClipboard: (text) => {
      clipboard.push(text);
      return clipboardOk;
    },
    process: { env },
  });
  return { writePrompt, writes, metadata, clipboard };
}

test("multiline bracketed fallback writes one raw PTY paste chunk without mode-2004 delimiters", async () => {
  const rig = recordingWriter({ clipboardOk: false });
  const input = "segment-one\nsegment-two";

  await rig.writePrompt(input, "bracketed");

  assert.deepEqual(rig.writes, [input]);
  assert.deepEqual(rig.metadata, [{ phase: "paste", mode: "raw" }]);
  assert.doesNotMatch(rig.writes[0], /\x1b\[20[01]~/u);
});

test("clipboard paste sends Ctrl-V when the clipboard write succeeds", async () => {
  const rig = recordingWriter({ clipboardOk: true });
  const input = "line-one\nline-two";

  await rig.writePrompt(input, undefined, { step: "prompt" });

  assert.deepEqual(rig.writes, ["\x16"]);
  assert.deepEqual(rig.metadata, [{ step: "prompt", phase: "paste", mode: "clipboard", key: "ctrl-v" }]);
  assert.deepEqual(rig.clipboard, [input]);
});

test("short single-line prompts are typed, not pasted", async () => {
  const rig = recordingWriter();
  await rig.writePrompt("hello", undefined, { step: "prompt" });
  assert.deepEqual(rig.writes, ["hello"]);
  assert.deepEqual(rig.metadata, [{ step: "prompt", phase: "type", mode: "typing" }]);
  assert.deepEqual(rig.clipboard, []);
});

test("expectsCollapsedPaste triggers for long or many-line prompts", () => {
  assert.equal(expectsCollapsedPaste("a".repeat(600)), true);
  assert.equal(expectsCollapsedPaste(Array(8).fill("x").join("\n")), true);
  assert.equal(expectsCollapsedPaste("short"), false);
});

test("both drivers import the shared writer and emit no synthetic bracketed-paste delimiters", () => {
  for (const driver of ["run-task.mjs", "run-convo.mjs"]) {
    const source = readFileSync(resolve(here, driver), "utf8");
    assert.match(source, /import \{ createPromptWriter[^}]*\} from "\.\/prompt-writer\.mjs"/u, `${driver} imports the shared writer`);
    assert.match(source, /createPromptWriter\(\{ writeTerm, copyPromptToClipboard \}\)/u, `${driver} instantiates the shared writer`);
    assert.doesNotMatch(source, /\[20[01]~/u, `${driver} emits no mode-2004 delimiters`);
  }
});
