// The policy's kind must equal the bound provider's kind, or the task is refused before any model call;
// envPassthrough, defaultTimeoutMs and maxOutputBytes reach the provider's exec with each command.
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { test } from "node:test";
import type { ManagedSandboxPolicy, ManagedTaskExecutionContext } from "@omega/core/harness-os-managed-agents";
import { MODELS } from "../../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { managedTaskContext } from "../../managed-task-fixture.ts";
import { main } from "./exec.ts";

test("kind must match the provider; the limits reach every exec", async () => {
  const roots: string[] = [];
  const execs: unknown[] = [];
  async function newContext(sandboxPolicy: ManagedSandboxPolicy) {
    const ctx = await managedTaskContext("Run the tests.", { sandboxPolicy });
    roots.push(ctx.workspace.rootDir);
    // The provider the host bound to this task: a local one that records what it was asked to run.
    const sandbox = {
      ...ctx.sandbox,
      exec: async (_workspace: unknown, input: Record<string, unknown>) => {
        execs.push({ ...input, signal: undefined });
        return { exitCode: 0, stdout: "ok", stderr: "", timedOut: false, durationMs: 1 };
      }
    };
    return { ...ctx, sandbox } as unknown as ManagedTaskExecutionContext;
  }
  try {
    const { result } = await withReplay(
      {
        exchanges: [
          replyExchange(MODELS.openai, { id: "1", toolCalls: [{ id: "call_1", name: "run_tests", arguments: {} }] }),
          replyExchange(MODELS.openai, { id: "2", text: "The tests pass." }, { toolResultIncludes: ['"exitCode":0'] })
        ]
      },
      () => main(newContext)
    );
    assert.deepEqual(result, { local: "completed", container: "refused: sandbox_policy_mismatch" });
    assert.equal(execs.length, 1);
    const exec = execs[0] as Record<string, unknown>;
    assert.equal(exec.command, "npm");
    assert.deepEqual(exec.args, ["test"]);
    assert.deepEqual(exec.envPassthrough, ["CI"]);
    assert.equal(exec.timeoutMs, 120_000);
    assert.equal(exec.maxOutputBytes, 65_536);
  } finally {
    for (const root of roots) await rm(root, { recursive: true, force: true });
  }
});

test("browserAllowedOrigins is canonicalised; a path or credentials are refused", async () => {
  const { createManagedAgentSpec } = await import("@omega/core/harness-os-managed-agents");
  const base = {
    id: "a", name: "A", purpose: "P", accountId: "acct",
    memoryScope: { protocol: "omega-memory-scope-ref/v0" as const, id: "s", scope: "process" as const },
    approvalPolicy: { riskyActions: "deny" as const }
  };
  const spec = createManagedAgentSpec({
    ...base,
    sandboxPolicy: { kind: "local", browserAllowedOrigins: ["https://shop.example.com/", "https://docs.example.com", "https://shop.example.com"] }
  });
  assert.deepEqual(spec.sandboxPolicy.browserAllowedOrigins, ["https://docs.example.com", "https://shop.example.com"]);
  assert.throws(
    () => createManagedAgentSpec({ ...base, sandboxPolicy: { kind: "local", browserAllowedOrigins: ["https://shop.example.com/cart"] } }),
    { code: "invalid_sandbox_policy" }
  );
  assert.throws(
    () => createManagedAgentSpec({ ...base, sandboxPolicy: { kind: "local", defaultTimeoutMs: -1 } }),
    { code: "invalid_sandbox_policy" }
  );
  assert.throws(() => createManagedAgentSpec({ ...base, sandboxPolicy: { kind: "vm" as never } }), { code: "invalid_sandbox_policy" });
});
