import { describe, expect, it } from "vitest";

import type { ManagedTaskExecutionContext } from "../types.js";
import { createManagedRuntimeSandbox } from "./sandbox-adapter.js";

describe("managed runtime sandbox invocation cancellation", () => {
  it("combines a nested invocation signal into an in-flight managed exec", async () => {
    const nested = new AbortController();
    let observedSignal: AbortSignal | undefined;
    const ctx = {
      workspace: { id: "workspace-1", rootDir: process.cwd() },
      sandbox: {
        exec: async (_workspace: unknown, input: { readonly signal?: AbortSignal }) => {
          observedSignal = input.signal;
          return new Promise<never>((_, reject) => {
            const onAbort = (): void => reject(input.signal?.reason ?? new Error("aborted"));
            if (input.signal?.aborted === true) onAbort();
            else input.signal?.addEventListener("abort", onAbort, { once: true });
          });
        }
      }
    } as unknown as ManagedTaskExecutionContext;
    const sandbox = createManagedRuntimeSandbox(ctx, { signal: nested.signal });

    const running = sandbox.run({ command: "sleep", args: ["60"] });
    nested.abort(new Error("member deadline exceeded"));

    await expect(running).rejects.toThrow("member deadline exceeded");
    expect(observedSignal?.aborted).toBe(true);
    expect(observedSignal?.reason).toBe(nested.signal.reason);
  });

  it("blocks a filesystem mutation when the nested invocation is already aborted", async () => {
    const nested = new AbortController();
    nested.abort(new Error("member canceled"));
    const ctx = {
      workspace: { id: "workspace-1", rootDir: process.cwd() },
      sandbox: {}
    } as unknown as ManagedTaskExecutionContext;
    const sandbox = createManagedRuntimeSandbox(ctx, { signal: nested.signal });

    await expect(sandbox.writeFile("must-not-exist.txt", "blocked")).rejects.toThrow("member canceled");
  });
});
