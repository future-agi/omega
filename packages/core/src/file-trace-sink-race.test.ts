// FileTraceSink writers on one file. The in-process queue is keyed by the path string, so two sinks that
// reach one file through different paths share only the file system, as two processes do; and a sink that has
// only read the file must not write from that read once another sink has added to it.
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { FileTraceSink } from "./file-trace-sink.js";
import { traceEvent } from "./tracing.js";
import type { TraceEvent } from "./types.js";

function events(writer: string, count: number): TraceEvent[] {
  return Array.from({ length: count }, (_, index) =>
    traceEvent("trace_race", "run_race", "memory.recalled", { writer, count: index })
  );
}

function ids(list: readonly TraceEvent[]): string[] {
  return list.map((event) => event.id);
}

/** The ids a fresh sink reads back. A file the writers left unreadable fails the assertions instead of throwing. */
function idsOnDisk(filePath: string): Promise<string[]> {
  return new FileTraceSink(filePath).list().then(ids, (error: unknown) => [`unreadable trace file: ${String(error)}`]);
}

async function inTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-trace-race-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("FileTraceSink writers on one file", () => {
  it("a sink whose first call was list() keeps an event another sink recorded after that read", async () => {
    await inTempDir(async (dir) => {
      const filePath = path.join(dir, "trace.json");
      const reader = new FileTraceSink(filePath);
      const writer = new FileTraceSink(filePath);
      const [seed, fromWriter, fromReader] = events("serial", 3) as [TraceEvent, TraceEvent, TraceEvent];
      await writer.record(seed);
      expect(ids(await reader.list())).toEqual([seed.id]);
      await writer.record(fromWriter);
      await reader.record(fromReader);
      expect(await idsOnDisk(filePath)).toEqual([seed.id, fromWriter.id, fromReader.id]);
    });
  }, 30_000);

  it("list() on a sink that has not written sees what another sink recorded after its last read", async () => {
    await inTempDir(async (dir) => {
      const filePath = path.join(dir, "trace.json");
      const reader = new FileTraceSink(filePath);
      const writer = new FileTraceSink(filePath);
      const [seed, fromWriter] = events("reader", 2) as [TraceEvent, TraceEvent];
      await writer.record(seed);
      expect(ids(await reader.list())).toEqual([seed.id]);
      await writer.record(fromWriter);
      expect(ids(await reader.list())).toEqual([seed.id, fromWriter.id]);
    });
  }, 30_000);

  it("two sinks reaching one file by different paths, as two processes do, keep every acknowledged event", async () => {
    await inTempDir(async (dir) => {
      const real = path.join(dir, "real");
      const alias = path.join(dir, "alias");
      await mkdir(real);
      // Two path strings for one directory: two in-process queues, one file.
      await symlink(real, alias, "junction");
      const filePath = path.join(real, "trace.json");
      const sinks = [new FileTraceSink(filePath), new FileTraceSink(path.join(alias, "trace.json"))];
      const batches = [events("a", 15), events("b", 15)];
      const settled = await Promise.allSettled(
        batches.flatMap((batch, index) => batch.map((event) => sinks[index]!.record(event)))
      );
      const all = batches.flat();
      const acknowledged = all.filter((_, index) => settled[index]!.status === "fulfilled").map((event) => event.id);
      const onDisk = await idsOnDisk(filePath);
      expect(onDisk).toEqual(expect.arrayContaining(acknowledged));
      expect(settled.filter((result) => result.status === "rejected")).toEqual([]);
      expect([...onDisk].sort()).toEqual(ids(all).sort());
    });
  }, 30_000);
});
