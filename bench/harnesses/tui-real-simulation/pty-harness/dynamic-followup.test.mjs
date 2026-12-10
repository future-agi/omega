import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DYNAMIC_PROMPT_FAILURE_CLASSES,
  classifyDynamicPromptFailure,
  isTransientDynamicPromptFailure,
  isReplaySafeTransportFailure,
  parseDynamicPromptCommand,
  runDynamicPromptCommand,
  selectAssistantOutput,
  terminalAssistantFailure,
} from "./dynamic-followup.mjs";

test("dynamic command parsing supports an argument vector without shell interpolation", () => {
  assert.deepEqual(parseDynamicPromptCommand('["/usr/bin/node","user-sim.mjs","private.json"]'), {
    command: "/usr/bin/node",
    args: ["user-sim.mjs", "private.json"],
  });
  assert.equal(parseDynamicPromptCommand(""), null);
  assert.throws(() => parseDynamicPromptCommand("[]"), /non-empty JSON string array/);
});

test("assistant extraction selects the completed rendering for the requested turn", () => {
  const timeline = {
    events: [
      { kind: "assistant_output", turn: 1, text: "Please check" },
      { kind: "assistant_output", turn: 1, text: "Please check whether airplane mode is enabled." },
      { kind: "assistant_output", turn: 2, text: "Different turn" },
    ],
  };
  assert.equal(selectAssistantOutput(timeline, 1), "Please check whether airplane mode is enabled.");
});

test("a rendered terminal failure stops dynamic follow-ups", () => {
  assert.equal(
    terminalAssistantFailure("Message failed: provider recovery failed after completed tool results."),
    "assistant-terminal-failure",
  );
  assert.equal(
    terminalAssistantFailure("I saw an earlier error and recovered successfully."),
    undefined,
  );
});

test("transient user-simulator failures are retried with backoff and then succeed", () => {
  const root = mkdtempSync(join(tmpdir(), "omega-dynamic-retry-"));
  try {
    const counterPath = join(root, "attempts");
    // Fails twice with a transient transport shape, then returns a valid receipt.
    const script = [
      "const fs=require('fs');",
      `const p=${JSON.stringify(counterPath)};`,
      "const n=fs.existsSync(p)?Number(fs.readFileSync(p,'utf8')):0;",
      "fs.writeFileSync(p,String(n+1));",
      "if(n<2){console.error('fetch failed: connect ETIMEDOUT 10.0.0.1:443');process.exit(1);}",
      "console.log(JSON.stringify({ok:true,done:false,prompt:'next user turn'}));",
    ].join("");
    const waits = [];
    const output = runDynamicPromptCommand({
      command: process.execPath,
      args: ["-e", script],
      input: { turn: 1, assistantOutput: "answer" },
      cwd: root,
      env: { ...process.env },
      attempts: 3,
      backoffMs: 10,
      wait: (ms) => waits.push(ms),
    });
    assert.equal(output.ok, true);
    assert.equal(output.prompt, "next user turn");
    assert.equal(readFileSync(counterPath, "utf8"), "3");
    // Backoff grew between the two retries.
    assert.deepEqual(waits, [10, 20]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("non-transient user-simulator failures fail fast without retry", () => {
  const root = mkdtempSync(join(tmpdir(), "omega-dynamic-noretry-"));
  try {
    const counterPath = join(root, "attempts");
    const script = [
      "const fs=require('fs');",
      `const p=${JSON.stringify(counterPath)};`,
      "const n=fs.existsSync(p)?Number(fs.readFileSync(p,'utf8')):0;",
      "fs.writeFileSync(p,String(n+1));",
      "console.error('unsupported Tau2 user simulator state');process.exit(1);",
    ].join("");
    assert.throws(() => runDynamicPromptCommand({
      command: process.execPath,
      args: ["-e", script],
      input: {},
      cwd: root,
      env: { ...process.env },
      attempts: 4,
      backoffMs: 1,
      wait: () => {},
    }), /unsupported Tau2 user simulator state/);
    assert.equal(readFileSync(counterPath, "utf8"), "1");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a persistent transient failure exhausts the bounded attempts and surfaces the last error", () => {
  const root = mkdtempSync(join(tmpdir(), "omega-dynamic-exhaust-"));
  try {
    const counterPath = join(root, "attempts");
    const script = [
      "const fs=require('fs');",
      `const p=${JSON.stringify(counterPath)};`,
      "const n=fs.existsSync(p)?Number(fs.readFileSync(p,'utf8')):0;",
      "fs.writeFileSync(p,String(n+1));",
      "console.error('HTTP 503 service unavailable');process.exit(1);",
    ].join("");
    assert.throws(() => runDynamicPromptCommand({
      command: process.execPath,
      args: ["-e", script],
      input: {},
      cwd: root,
      env: { ...process.env },
      attempts: 3,
      backoffMs: 1,
      wait: () => {},
    }), /503/);
    assert.equal(readFileSync(counterPath, "utf8"), "3");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("transient classification matches transport shapes and rejects contract errors", () => {
  assert.equal(isTransientDynamicPromptFailure("fetch failed"), true);
  assert.equal(isTransientDynamicPromptFailure("Tau2 private user tool failed with HTTP 502"), true);
  assert.equal(isTransientDynamicPromptFailure("request timed out after 60000ms"), true);
  assert.equal(isTransientDynamicPromptFailure("socket hang up"), true);
  assert.equal(isTransientDynamicPromptFailure("dynamic prompt command returned an invalid receipt"), false);
  assert.equal(isTransientDynamicPromptFailure("unsupported Tau2 user simulator state"), false);
});

test("a bridge failure carries a projectable CLASS, not just free text", () => {
  // REGRESSION. Five live tau2 attempts are unscored with the single word
  // "dynamic-prompt-failed" and nothing else: the error detail is free text
  // carrying model output, so the public projection correctly drops it, leaving
  // the failure permanently undiagnosable. Every class below is a closed-
  // vocabulary descriptor that survives that projection.
  const transient = Object.assign(new Error("dynamic prompt command failed: fetch failed"), { transient: true });
  assert.equal(classifyDynamicPromptFailure(transient), "transient-exhausted");
  assert.equal(classifyDynamicPromptFailure(new Error("dynamic prompt command failed: socket hang up")), "transient-exhausted");
  assert.equal(classifyDynamicPromptFailure(new Error("dynamic conversation exceeded 32 user turns")), "turn-cap");
  assert.equal(classifyDynamicPromptFailure(new Error("dynamic user ended before the first prompt (done)")), "ended-early");
  assert.equal(classifyDynamicPromptFailure(new Error("dynamic prompt command returned an invalid receipt")), "contract");
  assert.equal(classifyDynamicPromptFailure(new Error("dynamic prompt command returned no follow-up prompt")), "contract");
  assert.equal(classifyDynamicPromptFailure(new Error("spawnSync python ENOENT")), "spawn-failed");
  assert.equal(classifyDynamicPromptFailure(new Error("something nobody has seen")), "unknown");
  for (const value of DYNAMIC_PROMPT_FAILURE_CLASSES) {
    assert.match(value, /^[a-z-]+$/, "classes must be projectable descriptors");
  }
});

test("the spent attempt count rides on the thrown error", () => {
  let calls = 0;
  const options = {
    command: "does-not-matter",
    args: [],
    input: {},
    attempts: 3,
    backoffMs: 0,
    wait: () => {},
    spawn: undefined,
  };
  // Drive the real retry loop through a command that always fails transiently.
  const failing = { ...options, command: process.execPath, args: ["-e", "console.error('fetch failed'); process.exit(1)"] };
  assert.throws(
    () => {
      calls += 1;
      runDynamicPromptCommand(failing);
    },
    (error) => {
      assert.equal(error.attempts, 3, "all three attempts must be recorded");
      assert.equal(classifyDynamicPromptFailure(error), "transient-exhausted");
      return true;
    },
  );
  assert.equal(calls, 1);
});

// MEASURED on the live corpus-10k campaign, tau2-telecom-e20f2a6e…: eight clean
// settled agent turns were discarded whole because the user-simulator's own
// provider call died with a TLS error that the name-enumeration above did not
// list, so the FIRST attempt was the last ("after 1 attempt(s)").
const LIVE_PRE_HEADER_FAILURE =
  "dynamic prompt command failed: Codex request transport failed before response headers " +
  "after 1 attempt(s) (body_bytes=19528 input_items=29 tools=30 instructions_chars=4738): " +
  "TLS record integrity failure cause_name=Error";

test("a transport failure BEFORE response headers is replay-safe and therefore retried", () => {
  assert.equal(isReplaySafeTransportFailure(LIVE_PRE_HEADER_FAILURE), true);
  assert.equal(isTransientDynamicPromptFailure(LIVE_PRE_HEADER_FAILURE), true);
  assert.equal(
    classifyDynamicPromptFailure(new Error(LIVE_PRE_HEADER_FAILURE)),
    "transient-exhausted",
  );
  // The phase, not the name, is what makes it safe: any pre-header transport
  // failure qualifies, including ones nobody has enumerated yet.
  assert.equal(isReplaySafeTransportFailure("request transport failed before response headers: EPROTO"), true);
  // The bare error NAME is not enough: the same TLS/socket names also occur
  // after headers, where a replay would re-run a user turn that already took a
  // side effect. Only the phase clause qualifies.
  assert.equal(isReplaySafeTransportFailure("TLS record integrity failure"), false);
  assert.equal(isReplaySafeTransportFailure("decryption failed or bad record mac"), false);
});

test("a failure reported AFTER headers, and every contract error, still fails on the first attempt", () => {
  assert.equal(isReplaySafeTransportFailure("provider returned a malformed tool call after response headers were received"), false);
  assert.equal(isTransientDynamicPromptFailure("dynamic prompt command returned no follow-up prompt"), false);
  assert.equal(isTransientDynamicPromptFailure("simulated user exceeded 12 user turns"), false);
  assert.equal(isTransientDynamicPromptFailure("dynamic prompt command returned an invalid receipt"), false);
});

test("the real retry loop spends all its attempts on the live pre-header transport failure", () => {
  const script = `console.error(${JSON.stringify(LIVE_PRE_HEADER_FAILURE)}); process.exit(1)`;
  assert.throws(
    () => runDynamicPromptCommand({
      command: process.execPath,
      args: ["-e", script],
      input: {},
      attempts: 3,
      backoffMs: 0,
      wait: () => {},
    }),
    (error) => {
      assert.equal(error.attempts, 3, "eight clean turns must not be lost to one un-retried TLS blip");
      assert.equal(classifyDynamicPromptFailure(error), "transient-exhausted");
      return true;
    },
  );
});
