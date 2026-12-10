import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createMemoryEventLog } from "@omega/core";
import { createMemoryScopeRef } from "@omega/memory";

// This is the file the operations page includes, not a reimplementation of its four lines.
const example = fileURLToPath(new URL("../../../docs/examples/memory-event-log-verify.mjs", import.meta.url));
const preload = new URL("../_shared/preload.ts", import.meta.url).href;
// Resolve from this test, before using an owned temporary cwd; do not create a module/cwd shim.
const tsx = import.meta.resolve("tsx");
const tornTail = '{"protocol":"omega-memory-event';
const texts = ["synthetic first observation", "synthetic second observation"];

async function runCanonicalExample(cwd: string): Promise<string> {
  // Use the existing preload unchanged. The enclosing docs:snippets runner has already scrubbed
  // model keys; this child inherits that environment and reinstalls the network/sign-in guards.
  // A separate process also owns the example's module-local log, including on an import failure.
  const child = spawn(process.execPath, ["--import", tsx, "--import", preload, example], {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 30_000,
    killSignal: "SIGKILL"
  });
  let stdout = "";
  let stderr = "";
  let spawnError: Error | undefined;
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
  child.once("error", (error) => { spawnError = error; });
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  try {
    await closed;
    assert.equal(spawnError, undefined, spawnError?.message);
    assert.equal(child.signalCode, null, `example was signalled\n${stdout}\n${stderr}`);
    assert.equal(child.exitCode, 0, `example failed\n${stdout}\n${stderr}`);
    return stdout;
  } finally {
    // Kill only this owned child if still running, and wait for stdio/process teardown before
    // removing its working directory. No parent cwd or console/output hook is ever changed.
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed;
  }
}

for (const torn of [false, true]) {
  test(`operations example verifies a ${torn ? "torn-tail" : "valid"} working copy without changing evidence`, async () => {
    assert.equal(
      (globalThis as Record<symbol, unknown>)[Symbol.for("omega.docs.snippetRunner")],
      true,
      "run with docs:snippets so workspace resolution and the offline preload are installed"
    );
    const root = mkdtempSync(join(tmpdir(), "omega-docs-operations-event-log-"));
    try {
      const original = join(root, "original.jsonl");
      const scope = createMemoryScopeRef({ id: "user:snippet-fixture", scope: "user", userId: "snippet-fixture" });
      const seed = createMemoryEventLog({ filePath: original, vectorCache: false });
      try {
        for (const text of texts) {
          seed.append({ kind: "observe", scope, producer: { id: "docs-snippet-test", source: "user" }, content: { text } });
        }
        assert.deepEqual(seed.verifyChain(), { ok: true, checkedEvents: 2 });
      } finally {
        seed.close?.();
      }
      const originalBytes = readFileSync(original);
      assert.equal(originalBytes.toString("utf8").trimEnd().split("\n").length, 2);

      // Preserve both the valid original and the evidence copy (including its partial tail).
      // Only working/events.jsonl is ever opened by the canonical example.
      const evidence = join(root, "evidence.jsonl");
      copyFileSync(original, evidence);
      if (torn) appendFileSync(evidence, tornTail);
      const evidenceBytes = readFileSync(evidence);
      assert.deepEqual(evidenceBytes, torn ? Buffer.concat([originalBytes, Buffer.from(tornTail)]) : originalBytes);
      const working = join(root, "working");
      mkdirSync(working);
      const workingFile = join(working, "events.jsonl");
      copyFileSync(evidence, workingFile);
      assert.deepEqual(readFileSync(workingFile), evidenceBytes);

      // Capture the actual console output without replacing any store/report/verification API.
      const output = await runCanonicalExample(working);
      assert.match(output, /\bloadedEvents: 2\b/);
      // Opening never writes: a torn tail is reported (`tornTail`), and only the first append cuts it.
      assert.match(output, /\btruncatedTornTail: false\b/);
      assert.match(output, torn ? /\btornTail: true\b/ : /\btornTail: false\b/);
      if (torn) {
        assert.match(output, /\bline: 3\b/);
        assert.match(output, /\bcode: 'torn_trailing'/);
        assert.match(output, /un-terminated trailing line \(partial write\)/);
      } else {
        assert.match(output, /\bquarantined: \[\]/);
      }
      assert.equal(output.trimEnd().split("\n").at(-1), "{ ok: true, checkedEvents: 2 }");
      assert.deepEqual(readFileSync(original), originalBytes, "the valid original is unchanged");
      assert.deepEqual(readFileSync(evidence), evidenceBytes, "the evidence, including any torn tail, is unchanged");
      assert.deepEqual(readFileSync(workingFile), evidenceBytes, "opening never writes: the working copy keeps any torn tail");

      const hydrated = createMemoryEventLog({ filePath: workingFile, vectorCache: false });
      try {
        assert.deepEqual(hydrated.list().map((event) => event.content?.text), texts);
        assert.deepEqual(hydrated.list().map((event) => event.seq), [0, 1]);
        assert.equal(hydrated.loadReport()?.loadedEvents, 2);
        assert.deepEqual(hydrated.loadReport()?.quarantined.map((line) => line.code), torn ? ["torn_trailing"] : []);
        assert.equal(hydrated.loadReport()?.tornTail, torn);
        assert.equal(hydrated.loadReport()?.truncatedTornTail, false, "no append has cut the tail");
        assert.deepEqual(hydrated.verifyChain(), { ok: true, checkedEvents: 2 });
      } finally {
        hydrated.close?.();
      }
      assert.deepEqual(readFileSync(workingFile), evidenceBytes, "a reopen does not rewrite evidence bytes");
      assert.deepEqual(readFileSync(original), originalBytes);
      assert.deepEqual(readFileSync(evidence), evidenceBytes);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}
