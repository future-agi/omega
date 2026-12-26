import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type AgentSpec,
  DurableRunController,
  type DurableRunRecord,
  type DurableRunStore,
  DurableRunWorker,
  type ModelProvider,
  OmegaRuntime,
  ProviderRegistry,
} from "@omega/core";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { durableRunStoreFromPath } from "./run-stores.js";
import { passOverUnservedRuns, unservedRunLines, workerCommandFor } from "./worker-pass-over.js";

const REAL = "gpt-6.3-astra";
const spec = (model: string): AgentSpec => ({
  id: `agent-${model.replace(/[^\w.:-]/gu, "_")}`,
  name: "Agent",
  instructions: "Answer.",
  model,
  tools: [],
  skills: [],
});

/** Queues one run per model, in this order. */
async function queue(store: DurableRunStore, models: readonly string[]): Promise<string[]> {
  const controller = new DurableRunController({
    runtime: new OmegaRuntime({ providers: new ProviderRegistry() }),
    store,
  });
  const ids: string[] = [];
  for (const model of models)
    ids.push((await controller.submit(spec(model), { input: "hi" }, {})).id);
  return ids;
}
const statuses = async (store: DurableRunStore) => {
  const byId = new Map((await store.list()).map((run) => [run.id, run.status]));
  return (ids: readonly string[]) => ids.map((id) => byId.get(id));
};

describe("omega worker and a queued run it has no provider for", { timeout: 60_000 }, () => {
  let tmp: string;
  let store: string;
  let exitCode: typeof process.exitCode;

  beforeAll(async () => {
    await import("./index.js");
  }, 60_000);
  beforeEach(async () => {
    tmp = await mkdtemp(path.join(tmpdir(), "omega-worker-pass-over-"));
    store = path.join(tmp, "runs.json");
    exitCode = process.exitCode;
  });
  afterEach(async () => {
    process.exitCode = exitCode;
    await rm(tmp, { recursive: true, force: true });
  });

  async function worker(...args: string[]) {
    let stdout = "";
    let stderr = "";
    const out = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      stdout += String(chunk);
      return true;
    });
    const err = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      stderr += String(chunk);
      return true;
    });
    process.exitCode = undefined;
    try {
      const { main } = await import("./index.js");
      await main(["worker", "--run-store", store, "--poll-ms", "50", ...args]);
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
    return { code: Number(process.exitCode ?? 0), stdout, stderr };
  }

  it("leaves it queued, exits 2, and says once on stderr what is missing and the command for it", async () => {
    const ids = await queue(await durableRunStoreFromPath(store), [REAL]);
    const seen = await worker();
    expect(seen.code).toBe(2);
    expect(seen.stdout).toContain("Dispatched: 0");
    expect(seen.stdout).toContain(
      `Exit 2: 1 queued run waits for a worker with a provider for its model: ${ids[0]}`,
    );
    expect(seen.stderr).toBe(
      `omega worker: queued run ${ids[0]} needs model '${REAL}', and this worker has no provider for it (it serves echo). The run stays queued.\n` +
        `To run it: omega worker --run-store ${store} --poll-ms 50 --provider <kind> --model ${REAL}\n` +
        "Set --provider to the provider that serves the model. For your own endpoint, use --provider chat-completions --base-url <url>, with its key in OMEGA_MODEL_API_KEY.\n",
    );
    expect((await statuses(await durableRunStoreFromPath(store)))(ids)).toEqual(["queued"]);

    const json = await worker("--json");
    expect(json.code).toBe(2);
    expect(JSON.parse(json.stdout).exit).toMatchObject({
      code: 2,
      failedRunIds: [],
      waitingRunIds: ids,
    });
  });

  it("does the runs behind it, and --watch with --max-runs ends once only such runs are left", async () => {
    const ids = await queue(await durableRunStoreFromPath(store), [REAL, "echo", REAL]);
    const once = await worker();
    expect(once.code).toBe(2);
    expect((await statuses(await durableRunStoreFromPath(store)))(ids)).toEqual([
      "queued",
      "succeeded",
      "queued",
    ]);

    const watch = await worker("--watch", "--max-runs", "2");
    expect(watch.code).toBe(2);
    expect(watch.stderr.match(/this worker has no provider/g)).toHaveLength(1);
    expect(watch.stderr).toContain("2 queued runs need");
    expect((await statuses(await durableRunStoreFromPath(store)))(ids)).toEqual([
      "queued",
      "succeeded",
      "queued",
    ]);
  });

  it("says nothing about a run beyond --max-runs, and exits 0 as before", async () => {
    await queue(await durableRunStoreFromPath(store), ["echo", REAL]);
    const seen = await worker();
    expect([seen.code, seen.stderr]).toEqual([0, ""]);
    expect(seen.stdout).toContain("Exit 0: Drained 1 run; none failed.");
  });

  it("the take-over command for a dead worker's run names a provider when this worker has none for it", async () => {
    const runs = await durableRunStoreFromPath(store);
    const [id] = await queue(runs, [REAL]);
    const old = new Date(Date.now() - 120_000).toISOString();
    await runs.update(id!, {
      status: "running",
      startedAt: old,
      updatedAt: old,
    } as Partial<DurableRunRecord>);
    const seen = await worker();
    expect(seen.code).toBe(0);
    expect(seen.stdout).toContain(
      `--recover-stale-after-ms 15000 --provider <kind> --model ${REAL}`,
    );
    const taken = await worker("--recover-stale-after-ms", "1");
    expect(taken.code).toBe(2);
    expect((await statuses(await durableRunStoreFromPath(store)))([id!])).toEqual(["queued"]);
  });
});

describe("a model name that a shell could read as something else", { timeout: 60_000 }, () => {
  for (const model of [
    "$(touch x)",
    "a`touch x`",
    "a;touch x",
    "a b",
    "-x",
    "openai:$(touch x)",
    "openai:-x",
    "a\nomega worker",
  ])
    it(`stands in no command: ${JSON.stringify(model)}`, () => {
      expect(workerCommandFor(model, [])).toBeUndefined();
      const [says, next] = unservedRunLines({ runIds: ["r1"], model, serves: ["echo"], argv: [] });
      expect(says).toContain(`queued run r1 needs model '${model.replace("\n", "\\u000a")}'`);
      expect(next).toBe(
        "To run it, start omega worker with a provider for that model. Its name cannot stand in a command as it is, so none is shown.",
      );
    });

  it("is not in the command that takes a dead worker's run over either", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-worker-name-"));
    const file = path.join(tmp, "runs.json");
    const model = "$(touch x)";
    const code = process.exitCode;
    let said = "";
    const spies = (["stdout", "stderr"] as const).map((stream) =>
      vi.spyOn(process[stream], "write").mockImplementation((chunk) => {
        said += String(chunk);
        return true;
      }),
    );
    try {
      const runs = await durableRunStoreFromPath(file);
      const [id] = await queue(runs, [model]);
      const old = new Date(Date.now() - 120_000).toISOString();
      await runs.update(id!, {
        status: "running",
        startedAt: old,
        updatedAt: old,
      } as Partial<DurableRunRecord>);
      const { main } = await import("./index.js");
      await main(["worker", "--run-store", file]);
      expect(said).toContain(
        `to take it over: omega worker --run-store ${file} --recover-stale-after-ms 15000\n`,
      );
      expect(said).not.toContain("touch");
      said = "";
      await main(["worker", "--run-store", file, "--recover-stale-after-ms", "1"]);
      expect(said).toContain(`queued run ${id} needs model '${model}'`);
      expect(said.split("\n").filter((line) => line.includes("touch"))).toHaveLength(1);
      expect((await statuses(await durableRunStoreFromPath(file)))([id!])).toEqual(["queued"]);
    } finally {
      for (const spy of spies) spy.mockRestore();
      process.exitCode = code;
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

describe("two workers beside each other", () => {
  for (const file of ["runs.json", "runs.sqlite"]) {
    it(`each does the runs it has a provider for, and nothing runs twice (${file})`, async () => {
      const tmp = await mkdtemp(path.join(tmpdir(), "omega-worker-two-"));
      try {
        const models = Array.from({ length: 12 }, (_, index) => (index % 2 === 0 ? REAL : "echo"));
        const ids = await queue(await durableRunStoreFromPath(path.join(tmp, file)), models);
        const calls: string[] = [];
        const start = async (model: string) => {
          const provider: ModelProvider = {
            id: model,
            supports: ["text"],
            generate: async (request) => {
              calls.push(
                `${model}:${request.agent?.id ?? "?"}:${JSON.stringify(request.messages).length > 0}`,
              );
              await new Promise((resolve) => setTimeout(resolve, 15));
              return { content: [{ type: "text", text: "done" }] };
            },
          };
          const runs = await durableRunStoreFromPath(path.join(tmp, file));
          const controller = new DurableRunController({
            runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(provider) }),
            store: runs,
          });
          const runner = new DurableRunWorker({
            controller,
            pollIntervalMs: 50,
            idleTimeoutMs: 1_500,
            concurrency: 2,
          });
          const passed = passOverUnservedRuns({
            store: runs,
            controller,
            worker: runner,
            serves: [model],
            argv: [],
            writeErr: () => undefined,
          });
          const result = await runner.run();
          return { result, waiting: await passed.stillWaiting() };
        };
        const [echo, real] = await Promise.all([start("echo"), start(REAL)]);
        expect(echo.result.runs.every((run) => run.agent.model === "echo")).toBe(true);
        expect(real.result.runs.every((run) => run.agent.model === REAL)).toBe(true);
        expect([echo.result.dispatched, real.result.dispatched, calls.length]).toEqual([6, 6, 12]);
        expect([...echo.waiting, ...real.waiting]).toEqual([]);
        expect(
          (await statuses(await durableRunStoreFromPath(path.join(tmp, file))))(ids).every(
            (status) => status === "succeeded",
          ),
        ).toBe(true);
      } finally {
        await rm(tmp, { recursive: true, force: true });
      }
    }, 30_000);
  }
});

describe("a run that comes while the worker watches", () => {
  it("is named once when it has waited, and one that another worker takes is not", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-worker-later-"));
    try {
      const file = path.join(tmp, "runs.json"),
        store = await durableRunStoreFromPath(file);
      const [first] = await queue(store, [REAL]);
      const controller = new DurableRunController({
        runtime: new OmegaRuntime({ providers: new ProviderRegistry() }),
        store,
      });
      let said = "";
      passOverUnservedRuns({
        store,
        controller,
        worker: new DurableRunWorker({ controller, pollIntervalMs: 50 }),
        serves: ["echo"],
        argv: [],
        writeErr: (text) => {
          said += text;
        },
        nameAfterMs: 40,
      });
      await store.list("queued");
      expect(said).toMatch(
        `omega worker: queued run ${first} needs model '${REAL}', and this worker has no provider for it`,
      );
      said = "";
      const [taken, waits] = await queue(await durableRunStoreFromPath(file), [REAL, REAL]);
      await store.list("queued");
      expect(said).toBe("");
      await (await durableRunStoreFromPath(file)).update(taken!, {
        status: "running",
      } as Partial<DurableRunRecord>);
      await new Promise((resolve) => setTimeout(resolve, 60));
      await store.list("queued");
      await store.list("queued");
      expect(said).toBe(
        `omega worker: queued run ${waits} needs model '${REAL}', too. It stays queued.\n`,
      );
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

describe("the command for a run this worker has no provider for", () => {
  it("names the provider of a vendor:model id and registers the whole id", () => {
    expect(
      workerCommandFor("openai:gpt-6-luna", [
        "--run-store",
        "my runs.json",
        "--backend",
        "x",
        "--watch",
        "--json",
      ]),
    ).toBe(
      "omega worker --run-store 'my runs.json' --watch --provider openai --model gpt-6-luna --provider-id openai:gpt-6-luna",
    );
  });
  it("keeps a real provider and changes its model; a model tag is not a vendor", () => {
    expect(
      workerCommandFor("qwen3:8b", [
        "--provider",
        "chat-completions",
        "--base-url",
        "http://127.0.0.1:1/v1",
        "--model",
        "a",
        "--provider-id",
        "a",
      ]),
    ).toBe(
      "omega worker --provider chat-completions --base-url http://127.0.0.1:1/v1 --model qwen3:8b",
    );
    expect(workerCommandFor("a", ["--provider", "echo", "--model", "b"])).toBe(
      "omega worker --provider <kind> --model a",
    );
  });
  it("asks for a worker without a provider when the run names the built-in echo model", () => {
    const argv = [
      "--provider",
      "chat-completions",
      "--base-url",
      "http://127.0.0.1:1/v1",
      "--model",
      "a",
      "--watch",
    ];
    expect(workerCommandFor("echo", argv)).toBe("omega worker --watch");
    expect(unservedRunLines({ runIds: ["r1"], model: "echo", serves: ["a"], argv })).toHaveLength(
      2,
    );
  });
  it("says that --backend is not read", () => {
    const lines = unservedRunLines({
      runIds: ["r1"],
      model: "a",
      serves: ["echo"],
      argv: ["--backend", "openai"],
    });
    expect(lines.at(-1)).toBe(
      "omega worker does not read --backend: --provider names its provider.",
    );
  });
});
