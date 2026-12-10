import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DockerCallOptions, DockerResult, DockerRunner } from "./docker-runner.js";
import { localDockerLogs, type LocalLogEvent } from "./local-docker-ops.js";
import * as records from "./local-record.js";

// Synthetic Docker runner only. The runner does not filter, so every dropped line was dropped by localDockerLogs.
type StreamOptions = DockerCallOptions & { readonly onStreamLine?: (stream: "stdout" | "stderr", line: string) => void };
type SinceInput = Parameters<typeof localDockerLogs>[0] & { readonly since?: string };
const NAME = "since-fixture", PREFIX = records.DEFAULT_RESOURCE_PREFIX, ID = "c".repeat(64);
const NAMES = records.localNames(PREFIX, NAME);
const OK: DockerResult = { code: 0, stdout: "", stderr: "" };
let root: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-local-logs-since-"));
  records.writeLocalRecord(root, { schema: records.LOCAL_RECORD_SCHEMA, name: NAME, prefix: PREFIX, port: 43123,
    volume: NAMES.volume, studio: false, current: 1, revisions: [{ revision: 1, image: NAMES.image(1), container: NAMES.container(1),
      createdAt: "2026-11-01T00:00:00Z", status: "live", bundleSha256: "1".repeat(64), contentSha256: "c".repeat(64) }] });
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function fakeDocker(lines: readonly string[]) {
  const calls: string[][] = [];
  const owner = createHash("sha256").update(realpathSync(root)).digest("hex");
  const docker: DockerRunner = async (args, options?: StreamOptions) => {
    calls.push([...args]);
    if (args[0] === "logs") { for (const line of lines) options?.onStreamLine?.("stdout", line); return OK; }
    if (args.includes("{{.State.Running}}")) return { ...OK, stdout: "true" };
    return { ...OK, stdout: JSON.stringify({ id: ID, labels: {
      [records.LABELS.owner]: owner, [records.LABELS.name]: NAME, [records.LABELS.prefix]: PREFIX } }) };
  };
  return { docker, calls };
}
async function collect(options: SinceInput): Promise<LocalLogEvent[]> {
  const events: LocalLogEvent[] = [];
  for await (const event of localDockerLogs(options)) events.push(event);
  return events;
}

describe("localDockerLogs since", () => {
  it("passes the bound to docker logs --since and drops earlier timestamped lines, keeping undated ones", async () => {
    const fake = fakeDocker(["2026-11-02T11:54:59.999999999Z old", "2026-11-02T11:55:00Z boundary",
      "2026-11-02T13:55:00.5+02:00 offset", "[omega: 2 log lines dropped while the reader was slow]"]);
    const events = await collect({ projectRoot: root, name: NAME, since: "2026-11-02T11:55:00.000Z", tail: 3, follow: true, docker: fake.docker });
    expect(events.map((event) => event.kind === "line" ? event.line : event.reason)).toEqual([
      "2026-11-02T11:55:00Z boundary", "2026-11-02T13:55:00.5+02:00 offset", "[omega: 2 log lines dropped while the reader was slow]", "complete"
    ]);
    expect(fake.calls[1]).toEqual(["logs", "--tail", "3", "--follow", "--since", "2026-11-02T11:55:00.000Z", "--timestamps", ID]);
  });

  it("refuses a since that is not an RFC3339 time before Docker runs, and ignores an inherited one", async () => {
    for (const since of ["5m", "", "2026-11-02", "2026-11-02T12:00:00", "yesterday", 5 as unknown as string]) {
      const fake = fakeDocker([]);
      await expect(collect({ projectRoot: root, name: NAME, since, docker: fake.docker }), String(since)).rejects.toThrow(/since/i);
      expect(fake.calls).toEqual([]);
    }
    const fake = fakeDocker(["2020-01-01T00:00:00Z ancient"]);
    const inherited = Object.assign(Object.create({ since: "2026-11-02T11:55:00Z" }), { projectRoot: root, name: NAME, docker: fake.docker }) as SinceInput;
    expect((await collect(inherited)).length).toBe(2);
    expect(fake.calls[1]).toEqual(["logs", "--timestamps", ID]);
  });
});
