import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createCorePersonalTools } from "../../../personal-tools.js";
import type { ToolExecutionContext } from "../../../types.js";
import type { ManagedTaskExecutionContext } from "../types.js";
import { createManagedRuntimeSandbox } from "./sandbox-adapter.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), "omega-managed-byte-read-"));
  roots.push(root);
  const operations: string[] = [];
  const context = {
    workspace: { id: "bounded-read-workspace", rootDir: root },
    sandbox: {
      kind: "local",
      async withHostWorkspaceOperation<T>(_workspace: unknown, operation: () => Promise<T>): Promise<T> {
        operations.push("fence-enter");
        try { return await operation(); }
        finally { operations.push("fence-exit"); }
      }
    }
  } as unknown as ManagedTaskExecutionContext;
  return { root, operations, context };
}

describe("managed runtime bounded byte reads", () => {
  it("lets the real file_read tool read a local managed workspace", async () => {
    const { root, context } = await fixture();
    await writeFile(path.join(root, "source.txt"), "console PENDING\n");
    const sandbox = createManagedRuntimeSandbox(context);
    const tool = createCorePersonalTools().find(candidate => candidate.name === "file_read")!;
    const result = await tool.execute({ path: "source.txt" }, { sandbox } as ToolExecutionContext);
    expect(result).toMatchObject({ content: "console PENDING\n" });
  });

  it("preserves bytes and the requested I/O bound inside the broker and workspace fence", async () => {
    const { root, context, operations } = await fixture();
    await writeFile(path.join(root, "bytes.bin"), Buffer.from([0xff, 0x00, 0x81, 0x42]));
    const sandbox = createManagedRuntimeSandbox(context, {
      broker: async effect => { operations.push(`${effect.kind}:${effect.detail}`); }
    });
    const bytes = await sandbox.readFileBytes!("bytes.bin", 3);
    expect([...bytes]).toEqual([0xff, 0x00, 0x81]);
    expect(operations).toEqual(["fs-read:bytes.bin", "fence-enter", "fence-exit"]);
  });

  it("does not enter the workspace when the broker denies or the invocation aborts during authorization", async () => {
    const { context, operations } = await fixture();
    const denied = createManagedRuntimeSandbox(context, { broker: async () => { throw new Error("read denied"); } });
    await expect(denied.readFileBytes!("source.txt", 10)).rejects.toThrow("read denied");
    const nested = new AbortController();
    const canceled = createManagedRuntimeSandbox(context, {
      signal: nested.signal,
      broker: async () => { nested.abort(new Error("member canceled")); }
    });
    await expect(canceled.readFileBytes!("source.txt", 10)).rejects.toThrow("member canceled");
    expect(operations).toEqual([]);
  });

  it("retains the realpath guard and fails closed for non-host-visible workspaces", async () => {
    const { root, context } = await fixture();
    const outside = await fixture();
    await writeFile(path.join(outside.root, "private.txt"), "outside");
    await symlink(path.join(outside.root, "private.txt"), path.join(root, "escape.txt"));
    const sandbox = createManagedRuntimeSandbox(context);
    await expect(sandbox.readFileBytes!("escape.txt", 10)).rejects.toThrow(/outside|escap/i);
    const remote = createManagedRuntimeSandbox({ ...context, sandbox: { kind: "container" } } as ManagedTaskExecutionContext);
    await expect(remote.readFileBytes!("source.txt", 10)).rejects.toMatchObject({ code: "filesystem_unsupported" });
  });
});
