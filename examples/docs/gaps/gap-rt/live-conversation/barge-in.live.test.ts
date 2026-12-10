// The live-conversation page's by-hand barge-in command ("Not run by CI"), run as the page writes it,
// in a terminal, on a real model with OpenAI's audio API for speech. The keyless output script
// (barge-in-output.ts) replays recorded replies; this runs the page's own command for real, so the
// model call really is in flight when the supervisor talks over it.
//
//   OMEGA_DOCS_LIVE=1 OPENAI_API_KEY=... node --import tsx --test examples/docs/gaps/gap-rt/live-conversation/barge-in.live.test.ts
//
// OMEGA_DOCS_LIVE_BARGE_IN_MODELS picks the answering models, comma-separated `vendor:model` ids
// (default openai:gpt-4o-mini). Each vendor's key comes from its own variable; a `vertex:` id reads
// the key file OMEGA_VERTEX_CREDS (or GOOGLE_APPLICATION_CREDENTIALS) names. Bills the model vendor
// and OpenAI's audio API: about three model calls and one speech request per model.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { REPO_ROOT, keySkip, runCommandAsync } from "../../../_shared/live-command.ts";

const PAGE = join(REPO_ROOT, "docs/public-docs/integrations/realtime/live-conversation.md");
const MODELS = (process.env.OMEGA_DOCS_LIVE_BARGE_IN_MODELS ?? "openai:gpt-4o-mini").split(",").map((id) => id.trim()).filter(Boolean);

/** The page's "Not run by CI" block: its `NAME=value` prefix and the command after it. */
export function pageCommand(markdown: string): { env: Record<string, string>; argv: string[] } {
  const block = /Not run by CI:\s*\n+```text\n([\s\S]*?)\n```/.exec(markdown)?.[1];
  assert.ok(block, "the page has a 'Not run by CI' text block");
  const words = block.replace(/\\\n/g, " ").trim().split(/\s+/);
  const env: Record<string, string> = {};
  while (words.length > 0 && /^[A-Z][A-Z0-9_]*=/.test(words[0]!)) {
    const [name, ...value] = words.shift()!.split("=");
    env[name!] = value.join("=");
  }
  return { env, argv: words };
}

/** Why a model cannot run here: live runs not asked for, or its vendor's key (or OpenAI's, for speech) is missing. */
function modelSkip(model: string): string | undefined {
  const vendor = model.slice(0, model.indexOf(":"));
  if (vendor === "vertex") {
    const skip = keySkip("OPENAI_API_KEY");
    if (skip !== undefined) return skip;
    return process.env.OMEGA_VERTEX_CREDS || process.env.GOOGLE_APPLICATION_CREDENTIALS ? undefined : "set OMEGA_VERTEX_CREDS to a service-account key file";
  }
  const keyOf: Record<string, string> = { openai: "OPENAI_API_KEY", anthropic: "ANTHROPIC_API_KEY", google: "GEMINI_API_KEY", groq: "GROQ_API_KEY", xai: "XAI_API_KEY", openrouter: "OPENROUTER_API_KEY" };
  const key = keyOf[vendor];
  if (key === undefined) return `no key variable known for ${vendor}: add it to keyOf`;
  return keySkip("OPENAI_API_KEY", key);
}

/**
 * Run argv in a pseudo-terminal, as a reader's shell does: script(1) on macOS and Linux (their flags
 * differ), stdin closed so it does not wait for a keyboard. Returns the transcript with CRs removed.
 */
async function inTerminal(argv: readonly string[], env: Record<string, string>) {
  const quoted = argv.map((word) => `'${word.replace(/'/g, `'\\''`)}'`).join(" ");
  const [command, args] = process.platform === "darwin"
    ? ["/bin/sh", ["-c", `script -q /dev/null ${quoted} < /dev/null`]]
    : ["/bin/sh", ["-c", `script -qec ${JSON.stringify(quoted)} /dev/null < /dev/null`]];
  const run = await runCommandAsync(command, args as string[], { env, timeoutMs: 240_000 });
  return { code: run.code, output: run.stdout.replace(/\r/g, "") };
}

test("the page's command reads its model from OMEGA_LIVE_MODEL and runs barge-in.ts with the workspace loader", () => {
  const { env, argv } = pageCommand(readFileSync(PAGE, "utf8"));
  assert.ok("OMEGA_LIVE_MODEL" in env && "OPENAI_API_KEY" in env, JSON.stringify(Object.keys(env)));
  assert.deepEqual(argv, [
    "node", "--import", "tsx", "--experimental-loader", "./examples/docs/_shared/workspace-resolve.mjs",
    "examples/docs/gaps/gap-rt/live-conversation/barge-in.ts"
  ]);
});

for (const model of MODELS) {
  test(`live on ${model}: the supervisor talks over the answer, the stale answer never reaches the line, the correction is spoken`, { skip: modelSkip(model), timeout: 300_000 }, async () => {
    const { env: pageEnv, argv } = pageCommand(readFileSync(PAGE, "utf8"));
    // The page's placeholders (`...`) are the reader's own keys: keep this process's values for those.
    const env: Record<string, string> = { OMEGA_LIVE_MODEL: model };
    for (const [name, value] of Object.entries(pageEnv)) if (name !== "OMEGA_LIVE_MODEL" && value !== "..." && process.env[name] === undefined) env[name] = value;
    if (model.startsWith("vertex:") && !process.env.OMEGA_VERTEX_CREDS && process.env.GOOGLE_APPLICATION_CREDENTIALS) env.OMEGA_VERTEX_CREDS = process.env.GOOGLE_APPLICATION_CREDENTIALS;
    const { code, output } = await inTerminal(argv, env);
    const line = (prefix: string) => output.split("\n").find((entry) => entry.startsWith(prefix))?.slice(prefix.length).trim();

    assert.equal(code, 0, output);
    // The barge-in stopped the first reply: its speculation was rolled back and session turn 1 is interrupted.
    const events = (line("events:") ?? "").split(", ");
    assert.ok(events.indexOf("barge_in") >= 0 && events.indexOf("barge_in") < events.indexOf("speculation_rolled_back"), `events: ${events.join(", ")}`);
    assert.equal(events.filter((event) => event === "turn_committed").length, 1, "one answer was committed");
    assert.equal(line("turn 1:"), "interrupted");
    assert.equal(line("barge-ins handled:"), "1 of 1");
    // Only the answer to the correction reached the line, and it is what session turn 2 said.
    const onTheLine = line("on the line:") ?? "";
    assert.ok(onTheLine.length > 0 && !onTheLine.includes(" | "), `one answer on the line: ${onTheLine}`);
    assert.equal(line("turn 2:"), onTheLine);
    assert.match(onTheLine, /cancel|refund/i);
    // Both people received it as real audio: OpenAI returns a WAV file far larger than a stand-in's bytes.
    for (const who of ["caller", "supervisor"]) {
      const heard = new RegExp(`^${who} hears \\(audio tts-1, (\\d+) bytes\\): (.+)$`, "m").exec(output);
      assert.ok(heard, `${who} heard the answer`);
      assert.ok(Number(heard[1]) > 5_000, `${who} got real audio (${heard[1]} bytes)`);
      assert.equal(heard[2]!.trim(), onTheLine);
    }
    assert.match(line("latency:") ?? "", /^(PASS|DEGRADE|BREACH)\b/);
  });
}
