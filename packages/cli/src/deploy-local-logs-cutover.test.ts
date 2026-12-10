import { afterEach, describe, expect, it, vi } from "vitest";
import { deployCommand } from "./deploy-command.js";

// Synthetic events only: the agent-server stream is replaced, so this checks how the CLI renders a revision switch.
const local = vi.hoisted(() => ({ events: [] as unknown[], hang: false, returned: 0, release: undefined as (() => void) | undefined }));
vi.mock("@omega/agent-server", async () => ({
  ...await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server"),
  localDockerLogs: () => local.hang ? ({ [Symbol.asyncIterator]: () => ({
    // A follow that waits for the next log line: only closing the iterator ends it, as the real reader does.
    next: () => new Promise<IteratorResult<unknown>>((resolve) => { local.release = () => resolve({ done: true, value: undefined }); }),
    return: async () => { local.returned += 1; local.release?.(); return { done: true as const, value: undefined }; }
  }) }) : (async function* () { yield* local.events; })()
}));
afterEach(() => { vi.restoreAllMocks(); local.hang = false; local.returned = 0; local.release = undefined; });

const FLAGS = ["logs", "--local-docker", "--project", "/synthetic/local-cutover", "--name", "sample", "--follow"];
function capture() {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (text: string) => { out.push(text); }, printError: (text: string) => { err.push(text); }, env: {} } };
}

describe("omega deploy logs --local-docker --follow across a redeploy", () => {
  it("prints one line when the follow moves to the next revision, in text and JSON, and with --grep", async () => {
    local.events = [
      { kind: "line", stream: "stdout", line: "2026-11-02T12:00:00Z old" }, { kind: "revision", from: 1, to: 2 },
      { kind: "line", stream: "stdout", line: "2026-11-02T12:00:05Z new" }, { kind: "end", reason: "container stopped" }
    ];
    let run = capture();
    expect(await deployCommand(FLAGS, run.io)).toBe(0);
    expect(run.out).toEqual(["2026-11-02T12:00:00Z old", "--- now following revision 2 ---", "2026-11-02T12:00:05Z new"]);
    run = capture();
    expect(await deployCommand([...FLAGS, "--json"], run.io)).toBe(0);
    expect(run.out.map((text) => JSON.parse(text) as unknown)).toEqual(local.events);
    run = capture();
    expect(await deployCommand([...FLAGS, "--grep", "new"], run.io)).toBe(0);
    expect(run.out).toEqual(["--- now following revision 2 ---", "2026-11-02T12:00:05Z new"]);
  });

  it("--follow --json --grep prints the matching line record and the revision record, and no end record", async () => {
    local.events = [
      { kind: "line", stream: "stdout", line: "2026-11-02T12:00:00Z old" }, { kind: "revision", from: 1, to: 2 },
      { kind: "line", stream: "stdout", line: "2026-11-02T12:00:05Z new" }, { kind: "end", reason: "container stopped" }
    ];
    const run = capture();
    expect(await deployCommand([...FLAGS, "--json", "--grep", "new"], run.io)).toBe(0);
    expect(run.out.map((text) => JSON.parse(text) as unknown)).toEqual([local.events[1], local.events[2]]);
    expect(run.out.some((text) => (JSON.parse(text) as { kind: string }).kind === "end")).toBe(false);
  });

  it("a follow closes its reader on SIGINT or SIGTERM and removes its handlers afterwards", async () => {
    const before = [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];
    for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]] as const) {
      local.hang = true; local.returned = 0;
      const run = capture();
      const done = deployCommand(FLAGS, run.io);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(local.returned, signal).toBe(0);
      process.emit(signal);
      expect(await done, signal).toBe(code);
      expect(local.returned, signal).toBe(1);
      expect([process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")], signal).toEqual(before);
    }
    // A follow that ends on its own leaves no handler behind.
    local.hang = false;
    local.events = [{ kind: "end", reason: "complete" }];
    expect(await deployCommand(FLAGS, capture().io)).toBe(0);
    expect([process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")]).toEqual(before);
  });
});
