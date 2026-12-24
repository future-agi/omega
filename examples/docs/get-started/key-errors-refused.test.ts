// What a new user sees when the provider refuses the key, or echoes it back: one plain line that names the check and
// never the key, exit code 1, and the vendor's reply with --debug. Each case spawns the example as a user runs it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { HELLO, HINT, PLANTED, REFUSED, run } from "./key-errors-run.ts";

const FAKE = fileURLToPath(new URL("./fake-401-preload.ts", import.meta.url));
const ECHO = fileURLToPath(new URL("./fake-401-echo-preload.ts", import.meta.url));

test("hello.ts with a key the provider refuses: one plain line, exit 1", () => {
  const { stderr, status } = run([HELLO, "anthropic:claude-sonnet-4-6"], { ANTHROPIC_API_KEY: "sk-ant-invalid-walk" }, [FAKE]);
  assert.equal(status, 1);
  assert.equal(stderr, `Anthropic refused the key (401: invalid x-api-key). Set ANTHROPIC_API_KEY to a valid key and run again. See ${REFUSED}. Check it: \`omega provider check anthropic/claude-sonnet-4-6 --live\`. ${HINT}\n`);
  assert.ok(!stderr.includes("sk-ant-invalid-walk"));
});

test("hello.ts --debug with a refused key leads with the vendor's reply, then the frames", () => {
  const { stderr, status } = run([HELLO, "anthropic:claude-sonnet-4-6", "--debug"], { ANTHROPIC_API_KEY: "sk-ant-invalid-walk" }, [FAKE]);
  assert.equal(status, 1);
  const lines = stderr.split("\n");
  assert.match(lines[0]!, /^ModelProviderHttpError: Anthropic refused the key \(401: invalid x-api-key\)\./);
  const cause = lines.findIndex((line) => line.startsWith("Cause: ") && line.includes("invalid x-api-key"));
  const frame = lines.findIndex((line) => line.startsWith("    at "));
  assert.ok(cause > 0 && frame > cause, stderr);
  assert.ok(lines.includes("HTTP status: 401"), stderr);
});

test("hello.ts --debug with a refused key prints no refused: false line", () => {
  const { stderr, status } = run([HELLO, "anthropic:claude-sonnet-4-6", "--debug"], { ANTHROPIC_API_KEY: "sk-ant-invalid-walk" }, [FAKE]);
  assert.equal(status, 1);
  assert.ok(!stderr.split("\n").some((line) => line.startsWith("refused:")), stderr);
});

test("--debug shows the throw site first, then the user's call site, and counts the frames it hides", () => {
  const { stderr, status } = run([HELLO, "anthropic:claude-sonnet-4-6", "--debug"], { ANTHROPIC_API_KEY: "sk-ant-invalid-walk" }, [FAKE]);
  assert.equal(status, 1);
  const lines = stderr.trimEnd().split("\n");
  const stack = lines.indexOf("Stack:");
  assert.ok(stack > 0, stderr);
  assert.match(lines[stack + 1]!, /model-provider-http-error|modelProviderHttpError/, stderr);
  assert.match(lines[stack + 2]!, /examples\/docs\/get-started\/hello\.ts:\d+/, stderr);
  assert.match(lines.at(-1)!, /^\s+\d+ internal frames hidden$/, stderr);
  assert.ok(lines.slice(stack + 1).filter((line) => /^\s+at /.test(line)).length <= 4, stderr);
  assert.ok(!lines.some((line) => /^Cause: Error: /.test(line)), stderr);
});

test("hello.ts --debug with a key the vendor echoes: the key is not in the output, the vendor's reply is", () => {
  const { stderr, status } = run([HELLO, "anthropic:claude-sonnet-4-6", "--debug"], { ANTHROPIC_API_KEY: PLANTED }, [ECHO]);
  assert.equal(status, 1);
  assert.match(stderr, /Anthropic refused the key \(401: invalid x-api-key: \[redacted\]\)\./);
  assert.match(stderr, /\n\s+at /);
  assert.match(stderr, /invalid x-api-key/);
  assert.ok(!stderr.includes(PLANTED), stderr);
});

test("hello.ts with a key the vendor echoes: one plain line without the key", () => {
  const { stderr, status } = run([HELLO, "anthropic:claude-sonnet-4-6"], { ANTHROPIC_API_KEY: PLANTED }, [ECHO]);
  assert.equal(status, 1);
  assert.equal(stderr, `Anthropic refused the key (401: invalid x-api-key: [redacted]). Set ANTHROPIC_API_KEY to a valid key and run again. See ${REFUSED}. Check it: \`omega provider check anthropic/claude-sonnet-4-6 --live\`. ${HINT}\n`);
  assert.ok(!stderr.includes(PLANTED));
});

test("hello.ts with a key the provider refuses: the line names the check after the See link (anthropic)", () => {
  const { stderr, status } = run([HELLO, "anthropic:claude-sonnet-4-6"], { ANTHROPIC_API_KEY: "sk-ant-invalid-walk" }, [FAKE]);
  assert.equal(status, 1);
  assert.equal(
    stderr,
    `Anthropic refused the key (401: invalid x-api-key). Set ANTHROPIC_API_KEY to a valid key and run again. See ${REFUSED}. Check it: \`omega provider check anthropic/claude-sonnet-4-6 --live\`. ${HINT}\n`
  );
  assert.ok(!stderr.includes("sk-ant-invalid-walk"));
});

test("hello.ts with a key the provider refuses: the line names the check (openai, echo preload)", () => {
  const { stderr, status } = run([HELLO, "openai:gpt-6-luna"], { OPENAI_API_KEY: "sk-invalid-walk" }, [ECHO]);
  assert.equal(status, 1);
  assert.match(stderr, /^OpenAI refused the key \(401: .*\)\. Set OPENAI_API_KEY to a valid key and run again\. See .*#the-model-provider-refused-the-key-401-or-403\. Check it: `omega provider check openai\/gpt-6-luna --live`\. Run with --debug for the full error\.\n$/);
  assert.ok(!stderr.includes("sk-invalid-walk"));
});
