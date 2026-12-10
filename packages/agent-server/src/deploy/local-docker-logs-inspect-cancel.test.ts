import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { spawnDocker, type DockerRunner } from "./docker-runner.js";
import { localDockerLogs } from "./local-docker-ops.js";
import { DEFAULT_RESOURCE_PREFIX, LABELS, LOCAL_RECORD_SCHEMA, localNames, writeLocalRecord } from "./local-record.js";

vi.mock("node:child_process", async (importActual) => ({
  ...await importActual<typeof import("node:child_process")>(), spawn: vi.fn()
}));

const NAME = "logs-inspect-cancel-fixture", PREFIX = DEFAULT_RESOURCE_PREFIX;
const NAMES = localNames(PREFIX, NAME), ID = "a".repeat(64);
let root: string;
function childProcess() {
  return Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn(() => true) });
}
async function promptly<T>(promise: Promise<T>): Promise<T> {
  let timer!: ReturnType<typeof setTimeout>;
  try {
    return await Promise.race([promise, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("Log inspection did not settle promptly.")), 2000);
    })]);
  } finally { clearTimeout(timer); }
}
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-logs-inspect-cancel-"));
  writeLocalRecord(root, { schema: LOCAL_RECORD_SCHEMA, name: NAME, prefix: PREFIX, port: 43123,
    volume: NAMES.volume, studio: false, current: 1, revisions: [{ revision: 1, image: NAMES.image(1),
      container: NAMES.container(1), createdAt: "2026-01-02T03:00:00.000Z", status: "live",
      bundleSha256: "b".repeat(64), contentSha256: "c".repeat(64) }] });
});
afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });

it("closing a log stream during container inspection resolves promptly and stops the inspection", async () => {
  async function check(phase: "identity" | "state" | "complete", mode: "return" | "throw" = "return") {
    const calls: { args: readonly string[]; child: ReturnType<typeof childProcess>; signal: AbortSignal | undefined; abortedAtStart: boolean | undefined }[] = [];
    let started!: () => void;
    const ready = new Promise<void>((resolve) => { started = resolve; });
    const docker: DockerRunner = (args, options) => {
      const child = childProcess();
      vi.mocked(spawn).mockReturnValueOnce(child as unknown as ReturnType<typeof spawn>);
      const signal = options !== undefined && Object.hasOwn(options, "signal") ? options.signal : undefined;
      calls.push({ args: [...args], child, signal, abortedAtStart: signal?.aborted });
      const run = spawnDocker("fixture-docker")(args, options);
      const inspecting = args[0] === "container" && args[1] === "inspect";
      const state = args.includes("{{.State.Running}}");
      if (inspecting && (phase === "state" ? state : phase === "identity" && !state)) {
        started();
        return run;
      }
      if (inspecting) child.stdout.emit("data", Buffer.from(state ? "false\n" : JSON.stringify({ id: ID, labels: {
        [LABELS.owner]: createHash("sha256").update(realpathSync(root)).digest("hex"),
        [LABELS.name]: NAME, [LABELS.prefix]: PREFIX
      } })));
      child.emit("close", 0, null);
      return run;
    };
    const iterator = localDockerLogs({ projectRoot: root, name: NAME, docker, follow: true })[Symbol.asyncIterator]();
    const next = iterator.next();
    // Observe rejections immediately, including the queued throw, without hiding them from assertions.
    const observedNext = Promise.allSettled([next]);
    if (phase === "complete") {
      expect(await promptly(next)).toEqual({ done: false, value: { kind: "end", reason: "container stopped" } });
      expect((await promptly(iterator.next())).done).toBe(true);
      expect(calls).toHaveLength(3);
      for (const call of calls) expect(call.child.kill).not.toHaveBeenCalled();
    } else {
      let closing: ReturnType<NonNullable<typeof iterator.return>> | undefined;
      try {
        await promptly(ready);
        const inspection = calls.at(-1)!;
        expect(inspection.args.slice(0, 2)).toEqual(["container", "inspect"]);
        expect(inspection.args.at(-1)).toBe(phase === "identity" ? NAMES.container(1) : ID);
        const error = new Error("consumer stopped during inspection");
        closing = mode === "return" ? iterator.return!(undefined) : iterator.throw!(error);
        const settled = Promise.allSettled([next, closing]);
        // No child close event: the signal must kill and settle a silent inspection itself.
        expect(inspection.child.kill).toHaveBeenCalledWith("SIGTERM");
        expect(inspection.child.kill).toHaveBeenCalledTimes(1);
        expect(await promptly(settled)).toEqual([
          { status: "fulfilled", value: { done: true, value: undefined } },
          mode === "return" ? { status: "fulfilled", value: { done: true, value: undefined } } : { status: "rejected", reason: error }
        ]);
        expect(calls).toHaveLength(phase === "identity" ? 1 : 3);
        for (const call of calls.slice(0, -1)) expect(call.child.kill).not.toHaveBeenCalled();
      } finally {
        // Release the fake inspection on RED too, rather than leaving a pending iterator behind.
        calls.at(-1)?.child.emit("close", 1, null);
        await promptly(observedNext);
        if (closing !== undefined) await promptly(Promise.allSettled([closing]));
        await promptly(iterator.return!(undefined));
      }
    }
    expect(calls[0]!.signal).toBeInstanceOf(AbortSignal);
    for (const call of calls) {
      expect(call.signal).toBe(calls[0]!.signal);
      expect(call.abortedAtStart).toBe(false);
      expect(call.signal?.aborted).toBe(true);
    }
  }
  for (const phase of ["identity", "state"] as const) {
    for (const mode of ["return", "throw"] as const) await check(phase, mode);
  }
  await check("complete");
});
