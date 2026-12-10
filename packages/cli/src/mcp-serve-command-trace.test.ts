import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { McpHttpClient } from "@omega/core";
import { BoundedContextVersionRegistry } from "./bounded-context-versions.js";
import { mcpServeCommand } from "./mcp-serve-command.js";

/**
 * `omega mcp serve` stays up under a desktop client or as an HTTP service, and nothing reads its run
 * traces or context versions, so what it keeps of each run in memory must be bounded. Every
 * `InMemoryTraceSink` and every `OmegaRuntime` built here is recorded, to find the runtime's sink and
 * context-version registry and read their bounds.
 */
const sinks = vi.hoisted(() => [] as Array<{ readonly maxEvents: number | undefined; readonly events: readonly unknown[] }>);
const runtimes = vi.hoisted(() => [] as Array<{ readonly contextVersions: unknown; readonly contextCapture: string }>);
vi.mock("@omega/core", async (importOriginal) => {
  const core = await importOriginal<typeof import("@omega/core")>();
  class RecordedTraceSink extends core.InMemoryTraceSink {
    constructor(...args: ConstructorParameters<typeof core.InMemoryTraceSink>) {
      super(...args);
      sinks.push(this);
    }
  }
  class RecordedRuntime extends core.OmegaRuntime {
    constructor(...args: ConstructorParameters<typeof core.OmegaRuntime>) {
      super(...args);
      runtimes.push(this);
    }
  }
  return { ...core, InMemoryTraceSink: RecordedTraceSink, OmegaRuntime: RecordedRuntime };
});

const dirs: string[] = [];
afterEach(async () => {
  sinks.length = 0;
  runtimes.length = 0;
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("omega mcp serve trace", () => {
  it("keeps the trace and the context versions of its runs in bounded in-memory stores", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-mcp-serve-trace-"));
    dirs.push(dir);
    const spec = path.join(dir, "agent.json");
    await writeFile(spec, JSON.stringify({ id: "helper", name: "Helper", instructions: "Answer.", model: "echo" }));
    const stdout: string[] = [];
    const stop = new AbortController();
    const exit = mcpServeCommand(["--spec", spec, "--http", "--port", "0"], {
      stdout: (text) => stdout.push(text),
      stderr: () => undefined,
      signal: stop.signal
    });
    let url: string | undefined;
    for (let waited = 0; url === undefined && waited < 10_000; waited += 10) {
      url = /http:\/\/127\.0\.0\.1:\d+\/mcp/.exec(stdout.join(""))?.[0];
      if (url === undefined) await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const client = new McpHttpClient({ url: url!, requestTimeoutMs: 10_000 });
    await client.callTool("ask_helper", { input: "one" });
    await client.callTool("ask_helper", { input: "two" });
    stop.abort();
    expect(await exit).toBe(0);

    // The sink the runtime recorded the two runs into.
    const used = sinks.filter((sink) => sink.events.length > 0);
    expect(used).toHaveLength(1);
    expect(used[0]!.maxEvents).toBe(10_000);

    // The runtime still records each run's context version (its trace event and run metadata), in a
    // registry that keeps the newest 1,000 and holds the two runs.
    expect(runtimes).toHaveLength(1);
    expect(runtimes[0]!.contextCapture).toBe("summary");
    const registry = runtimes[0]!.contextVersions;
    expect(registry).toBeInstanceOf(BoundedContextVersionRegistry);
    expect((registry as BoundedContextVersionRegistry).maxRecords).toBe(1_000);
    expect(await (registry as BoundedContextVersionRegistry).list()).toHaveLength(2);
  });
});
