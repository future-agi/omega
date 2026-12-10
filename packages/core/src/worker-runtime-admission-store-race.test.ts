import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import {
  FileOmegaWorkerRuntimeAdmissionStore,
  LocalSandbox,
  createOmegaWorkerRuntimeAdmission,
  createOmegaWorkerRuntimeContract,
  evaluateOmegaWorkerRuntimeSession,
  runOmegaWorkerRuntimeSession
} from "./index.js";

const io = vi.hoisted(() => ({
  afterRead: undefined as undefined | ((file: string) => Promise<void>),
  beforeMkdir: undefined as undefined | ((directory: string) => Promise<void>)
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    readFile: async (...args: Parameters<typeof actual.readFile>) => {
      const contents = await actual.readFile(...args);
      await io.afterRead?.(String(args[0]));
      return contents;
    },
    mkdir: async (...args: Parameters<typeof actual.mkdir>) => {
      await io.beforeMkdir?.(String(args[0]));
      return actual.mkdir(...args);
    }
  };
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("file worker runtime admission store races", () => {
  it("keeps 30 acknowledged saves while four cold readers poll the same instance", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-admission-read-race-"));
    const filePath = path.join(root, "admissions.json");
    const capturedReaders = deferred();
    const releaseReaders = deferred();
    const returnedReaders = deferred();
    const enteredFlush = deferred();
    const releaseFlush = deferred();
    const pending: Promise<unknown>[] = [];
    let stopped = false;
    try {
      const admission = await createReadyAdmission(root);
      await new FileOmegaWorkerRuntimeAdmissionStore(filePath).save({ id: "seed", admission, source: "poll-race" });
      const store = new FileOmegaWorkerRuntimeAdmissionStore(filePath);
      let reads = 0;
      let holdFlush = false;
      io.afterRead = async (file) => {
        if (file !== filePath) return;
        reads += 1;
        if (reads <= 4) {
          // Capture the old contents before the writer starts, but return them during its flush.
          if (reads === 4) capturedReaders.resolve();
          await releaseReaders.promise;
        } else if (reads === 5) {
          // The writer has read: ignore the lock helper's earlier parent-directory mkdir.
          holdFlush = true;
        }
      };
      io.beforeMkdir = async (directory) => {
        if (directory !== root || !holdFlush) return;
        holdFlush = false;
        enteredFlush.resolve();
        await releaseFlush.promise;
      };
      let returned = 0;
      const pollers = Array.from({ length: 4 }, (_, index) => (async () => {
        const read = () => index < 2 ? store.get("seed") : store.list({ source: "poll-race" });
        await read();
        returned += 1;
        if (returned === 4) returnedReaders.resolve();
        while (!stopped) {
          await yieldTurn();
          if (!stopped) await read();
        }
      })());
      const polling = Promise.all(pollers);
      pending.push(polling);
      await Promise.race([capturedReaders.promise, polling]);
      const acknowledged: string[] = [];
      const writing = (async () => {
        for (let index = 0; index < 30; index += 1) {
          const record = await store.save({ id: `ack-${index}`, admission, source: "poll-race" });
          acknowledged.push(record.id);
        }
      })();
      pending.push(writing);
      await Promise.race([
        enteredFlush.promise,
        polling,
        writing.then(() => { throw new Error("Writer finished without reaching the gated flush"); })
      ]);
      releaseReaders.resolve();
      await Promise.race([returnedReaders.promise, polling]);
      releaseFlush.resolve();
      await writing;
      stopped = true;
      await polling;

      expect(acknowledged).toHaveLength(30);
      await expect(new FileOmegaWorkerRuntimeAdmissionStore(filePath).list({ source: "poll-race" }))
        .resolves.toEqual(expect.arrayContaining(acknowledged.map((id) => expect.objectContaining({ id }))));
    } finally {
      stopped = true;
      releaseReaders.resolve();
      releaseFlush.resolve();
      await Promise.allSettled(pending);
      io.afterRead = undefined;
      io.beforeMkdir = undefined;
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("reloads each writer's snapshot after another warmed instance saves", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-admission-stale-writers-"));
    try {
      const filePath = path.join(root, "admissions.json");
      const admission = await createReadyAdmission(root);
      const first = new FileOmegaWorkerRuntimeAdmissionStore(filePath);
      const second = new FileOmegaWorkerRuntimeAdmissionStore(filePath);
      await Promise.all([first.list(), second.list()]);
      const acknowledged = [
        await first.save({ id: "first", admission }),
        await second.save({ id: "second", admission })
      ];

      await expect(new FileOmegaWorkerRuntimeAdmissionStore(filePath).list())
        .resolves.toEqual(expect.arrayContaining(acknowledged.map(({ id }) => expect.objectContaining({ id }))));
      await expect(first.get("second")).resolves.toMatchObject({ id: "second" });
      await expect(second.get("first")).resolves.toMatchObject({ id: "first" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  it.each([1, 2])("keeps all concurrent saves through %i instance(s)", async (instanceCount) => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-admission-concurrent-writers-"));
    try {
      const filePath = path.join(root, "admissions.json");
      const admission = await createReadyAdmission(root);
      await new FileOmegaWorkerRuntimeAdmissionStore(filePath).save({ id: "seed", admission });
      const stores = Array.from({ length: instanceCount }, () => new FileOmegaWorkerRuntimeAdmissionStore(filePath));
      const ids = Array.from({ length: 30 }, (_, index) => `parallel-${index}`);
      const outcomes = await Promise.all(ids.map(async (id, index) => {
        try {
          const record = await stores[index % stores.length]!.save({ id, admission, source: "parallel" });
          return { id: record.id, status: "fulfilled" as const };
        } catch (error) {
          // Report rejected writes as an assertion failure, never silently count only successes.
          return { id, status: "rejected" as const, error };
        }
      }));
      expect(outcomes.filter(({ status }) => status === "rejected")).toEqual([]);
      expect(outcomes.map(({ id }) => id)).toEqual(ids);
      await expect(new FileOmegaWorkerRuntimeAdmissionStore(filePath).list({ source: "parallel" }))
        .resolves.toEqual(expect.arrayContaining(ids.map((id) => expect.objectContaining({ id }))));
      await expect(new FileOmegaWorkerRuntimeAdmissionStore(filePath).get("seed"))
        .resolves.toMatchObject({ id: "seed" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);
});

async function createReadyAdmission(root: string) {
  const runtimeId = "runtime:admission-race";
  const contract = createOmegaWorkerRuntimeContract({
    runtimeId,
    createdAt: "2026-06-02T00:00:00.000Z",
    name: "Admission Race Worker",
    command: process.execPath,
    args: [
      "-e",
      [
        "console.log('OMEGA_TURN '+JSON.stringify({kind:'progress',content:'task',evidenceRefs:['proof:admission-progress']}));",
        "console.log('OMEGA_EVENT '+JSON.stringify({kind:'artifact',content:{path:'dist/admission-result.txt'},artifactRefs:['artifact:admission-result']}));",
        "console.log('OMEGA_EVENT '+JSON.stringify({kind:'result',content:'done',evidenceRefs:['proof:admission-result']}));"
      ].join("")
    ],
    taskDelivery: "args",
    capabilityRefs: ["code_edit", "test_execution", "shell"]
  });
  const session = await runOmegaWorkerRuntimeSession(contract, {
    task: "prove worker runtime admission",
    sandbox: new LocalSandbox(root),
    sessionId: "runtime-admission-race-session",
    evidenceRefs: ["proof:admission-session"]
  });
  const evaluation = evaluateOmegaWorkerRuntimeSession(session, {
    evalId: `${runtimeId}-eval`,
    minimumScore: 0.9
  });
  return createOmegaWorkerRuntimeAdmission({
    admissionId: `${runtimeId}-admission`,
    generatedAt: "2026-06-02T00:00:10.000Z",
    contract,
    session,
    evaluation
  });
}
