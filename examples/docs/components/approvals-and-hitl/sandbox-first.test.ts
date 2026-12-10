// sandbox-first.ts: the sandbox's verdict comes before a person, and a refused line never spawns.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { LocalSandbox } from "@omega/core";
import { withReplay } from "@omega/core/testing";
import { RECORDED } from "./sandbox-first-output.ts";
import { main, sandboxFirst } from "./sandbox-first.ts";

test("an approving person lets the unresolved line through; the denylisted one is still refused", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "omega-docs-sandbox-first-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { result } = await withReplay({ exchanges: RECORDED }, () => main(root, async () => true));
  assert.deepEqual(result.toolResults[0]!.content, { exitCode: 0, stdout: "hello\n" });
  assert.equal((result.toolResults[1]!.content as { refusedBy: string }).refusedBy, "sandbox_policy");
  assert.equal(result.toolResults[2]!.ok, true, "the person approved the eval line, so it ran");
});

test("inspectCommand spawns nothing: a refusal comes back as text, with nothing unresolved", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "omega-docs-sandbox-first-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sandbox = new LocalSandbox({ mode: "local", root, commandDenylist: ["curl"] });
  assert.deepEqual(await sandbox.inspectCommand({ command: "bash", args: ["-c", "true | curl x"] }), {
    refusal: "Sandbox command is denied by policy: curl",
    unresolved: []
  });
  const handler = sandboxFirst(sandbox, async () => {
    throw new Error("a person must not be asked about a line the sandbox refuses");
  });
  const decision = await handler(
    { id: "a1", toolName: "run_shell", callId: "c1", arguments: { line: "curl x" }, reason: "r" },
    {} as never
  );
  assert.equal(decision.approved, false);
});
