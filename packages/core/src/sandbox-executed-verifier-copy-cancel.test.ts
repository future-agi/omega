// @omega/core — cancelling the executed-verifier staging copy MID-TRANSFER, proven at a real
// synchronisation point.
//
// WHY THIS LIVES IN ITS OWN FILE
// The claim under proof is inherently about a moment INSIDE a copy: the attempt must be cancellable
// after file transfer has started and before it has finished, and the half-written staging tree must
// be removed. Observing that moment needs the copy to actually stop there. The only honest way to
// stop it is to intercept the primitive the copy uses (`open` from `node:fs/promises`), and
// `vi.mock` is file-scoped and hoisted — putting it in `sandbox.test.ts` would hand a patched `open`
// to ~5,000 lines of unrelated sandbox tests. One concern, one file.
//
// WHAT THIS REPLACED, AND WHY
// The previous version of this test wrote 800 files and then POLLED the staging directory up to 500
// times at 2 ms intervals, hoping to catch a moment when `0 < copied < 800`. That is sampling a fast
// operation and hoping to land mid-flight: it passes 20/20 on an idle host and fails when the host
// is loaded (a full `pnpm verify` run), because the poller's timers get starved while the copy's I/O
// completions keep draining. It failed exactly that way in the release-candidate verify chain. A
// missed sample was reported as `observedPartialCopy: false` — indistinguishable from the product
// genuinely not copying, which is the real cost: the test could not tell a flake from a regression.
//
// The gate below is a synchronisation point, not a longer sleep. The copy is HELD before the 9th
// destination file is opened, so exactly 8 files are on disk when the assertion runs — a fact, not a
// sample. Everything else is the real thing: the real `DockerSandbox`, the real staging copy, the
// real `AbortController`, the real cancellation path and the real cleanup.

import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DockerSandbox, LocalSandbox } from "./index.js";

/**
 * A one-shot gate over destination-file opens inside the executed-verifier staging copy.
 *
 * `vi.hoisted` is required: `vi.mock` factories are hoisted above imports and run when the mocked
 * module is first pulled in (during this file's own imports), so a plain module-scope `const` would
 * still be in its temporal dead zone. The gate is inert until armed, and arming is scoped to a
 * single test by `afterEach`.
 */
const stagingCopyGate = vi.hoisted(() => {
  let stopBeforeOpen: number | undefined;
  let destinationOpens = 0;
  let announceReached: (() => void) | undefined;
  let failReached: ((error: Error) => void) | undefined;
  let reachedPromise: Promise<void> | undefined;
  let releaseHeld: (() => void) | undefined;
  let heldPromise: Promise<void> | undefined;

  // Matches only files being written INTO a staging workspace. Source reads go through the same
  // `open`, and so does the post-copy verification pass, so the predicate has to be this specific.
  // Separator-normalised because this test drives the win32 code path.
  const isStagedWorkspaceFile = (target: string): boolean => {
    const normalized = target.replace(/\\/gu, "/");
    return normalized.includes("/.omega/tmp/executed-verifier/") && normalized.includes("/workspace/");
  };

  return {
    /** Hold the copy immediately before its `stopBefore`-th destination file is opened. */
    arm(stopBefore: number): void {
      stopBeforeOpen = stopBefore;
      destinationOpens = 0;
      reachedPromise = new Promise<void>((resolve, reject) => {
        announceReached = resolve;
        failReached = reject;
      });
      heldPromise = new Promise<void>((resolve) => {
        releaseHeld = resolve;
      });
    },
    /** Resolves the instant the copy is held. Rejects rather than hanging if staging never got there. */
    async reached(timeoutMs = 10_000): Promise<void> {
      const pending = reachedPromise;
      if (pending === undefined) throw new Error("staging copy gate was not armed");
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          pending,
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => {
              reject(new Error(
                `staging copy never reached destination file #${String(stopBeforeOpen)} within ${String(timeoutMs)}ms ` +
                `(only ${String(destinationOpens)} destination files were opened) — staging failed before the copy, ` +
                `or the copy no longer opens files one at a time`
              ));
            }, timeoutMs);
          })
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    },
    /** Let the held copy proceed (it will then observe the abort). */
    release(): void {
      releaseHeld?.();
    },
    /** Unconditionally disarm and unblock — safe to call twice, never leaves a copy parked. */
    disarm(): void {
      stopBeforeOpen = undefined;
      failReached?.(new Error("staging copy gate was disarmed before it was reached"));
      releaseHeld?.();
      announceReached = undefined;
      failReached = undefined;
      reachedPromise = undefined;
      releaseHeld = undefined;
      heldPromise = undefined;
    },
    async intercept(target: string): Promise<void> {
      if (stopBeforeOpen === undefined || !isStagedWorkspaceFile(target)) return;
      destinationOpens += 1;
      if (destinationOpens === stopBeforeOpen) {
        announceReached?.();
        await heldPromise;
      }
    }
  };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  // Pass-through in every respect except that a staging-destination open can be held. The gate is
  // inert unless a test armed it, so the rest of the module behaves exactly as the real one.
  const open = (async (target: unknown, ...rest: readonly unknown[]) => {
    await stagingCopyGate.intercept(String(target));
    return await (actual.open as unknown as (...args: readonly unknown[]) => Promise<unknown>)(target, ...rest);
  }) as unknown as typeof actual.open;
  return { ...actual, open, default: { ...actual, open } };
});

describe("DockerSandbox executed-verifier staging", () => {
  afterEach(() => {
    stagingCopyGate.disarm();
  });

  it("cancels the Windows staging copy after file transfer has started", async () => {
    const outer = await mkdtemp(path.join(tmpdir(), "omega-sandbox-verifier-win-copy-cancel-"));
    const root = path.join(outer, "source");
    await mkdir(root);

    // Enough files to have an unambiguous "started but not finished" state, and no more: the gate
    // decides where the copy stops, so the count no longer has to be large enough to win a race.
    const fileCount = 24;
    const stagedBeforeCancel = 8;
    const payload = Buffer.alloc(4_096, 0x61);
    for (let index = 0; index < fileCount; index += 1) {
      await writeFile(path.join(root, `file-${String(index).padStart(4, "0")}.bin`), payload);
    }

    stagingCopyGate.arm(stagedBeforeCancel + 1);

    // The fresh source has no containers: staging needs a trusted executable, not a Docker call.
    const sandbox = new DockerSandbox({ mode: "docker", image: "unused:test", root, dockerExecutable: process.execPath });
    const dockerRun = vi.spyOn(LocalSandbox.prototype, "run").mockRejectedValue(new Error("Unexpected Docker invocation during staging"));
    const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
    const controller = new AbortController();
    let attemptPromise: ReturnType<DockerSandbox["beginExecutedVerificationAttempt"]> | undefined;
    Object.defineProperty(process, "platform", { ...platformDescriptor, value: "win32" });
    try {
      attemptPromise = sandbox.beginExecutedVerificationAttempt({ signal: controller.signal });
      const tempRoot = path.join(outer, ".omega", "tmp", "executed-verifier");

      // THE SYNCHRONISATION POINT. The copy is now parked inside `open`, between two files.
      await stagingCopyGate.reached();

      const attempts = await readdir(tempRoot);
      expect(attempts).toHaveLength(1);
      const staged = await readdir(path.join(tempRoot, attempts[0]!, "workspace"));
      // Transfer has demonstrably STARTED and demonstrably NOT finished — an exact count, because
      // the copy is held rather than sampled.
      expect(staged).toHaveLength(stagedBeforeCancel);
      expect(staged.length).toBeLessThan(fileCount);

      // Cancel first, then let the held copy run on: it must observe the abort at its next
      // cancellation check and unwind, rather than finishing the tree.
      controller.abort(new Error("cancel Windows verifier copy"));
      stagingCopyGate.release();

      await expect(attemptPromise).rejects.toThrow("cancel Windows verifier copy");
      // The half-copied staging tree is removed, and the source is untouched by the cancellation.
      expect(await readdir(tempRoot)).toEqual([]);
      expect((await readdir(root)).length).toBe(fileCount);
      expect(dockerRun).not.toHaveBeenCalled();
    } finally {
      stagingCopyGate.disarm();
      controller.abort(new Error("cleanup Windows verifier copy"));
      if (attemptPromise !== undefined) {
        const attempt = await attemptPromise.catch(() => undefined);
        await attempt?.dispose().catch(() => undefined);
      }
      dockerRun.mockRestore();
      Object.defineProperty(process, "platform", platformDescriptor);
      await rm(outer, { recursive: true, force: true });
    }
  }, 15_000);
});
