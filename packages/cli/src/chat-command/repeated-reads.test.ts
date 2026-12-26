/** A model that reads one file again and again until it changes: a script reads as often as it asks to. */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
} from "@omega/core";
import { afterAll, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";

vi.setConfig({ testTimeout: 60_000 });

const scratch = mkdtempSync(path.join(tmpdir(), "omega-repeated-reads-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const REFUSED = "repeated unchanged reads";

/** Reads state.txt until it says ready, at most ten times. The file changes after read number `changesAfter`. */
class WatchingProvider implements ModelProvider {
  readonly id = "fixture-watching";
  readonly supports = ["text"] as const;
  calls = 0;
  /** Whether any request carried the refusal; later requests can leave older tool results out. */
  refused = false;
  constructor(
    private readonly file: string,
    private readonly changesAfter: number,
  ) {}

  async generate(request: ModelRequest): Promise<ModelResponse> {
    const seen = JSON.stringify(request.messages);
    if (!seen.includes("watch the state")) return { content: "VERDICT: CORRECT" };
    this.refused ||= seen.includes(REFUSED);
    if (this.calls === this.changesAfter) writeFileSync(this.file, "all-done\n");
    if (seen.includes("all-done") || this.calls >= 10)
      return { content: `finished after ${this.calls} reads` };
    this.calls += 1;
    return {
      content: "",
      toolCalls: [
        { id: `call-${this.calls}`, name: "file_read", arguments: { path: "state.txt" } },
      ],
    };
  }
}

async function watch(changesAfter: number, args: string[], terminal: boolean, stdin?: string) {
  const workspace = mkdtempSync(path.join(scratch, "ws-"));
  const home = mkdtempSync(path.join(scratch, "home-"));
  const file = path.join(workspace, "state.txt");
  writeFileSync(file, "pending\n");
  const provider = new WatchingProvider(file, changesAfter);
  const chunks: string[] = [];
  const code = await chatCommand(["--yolo", "--trust-directory", "trusted", ...args], {
    stdout: { isTTY: terminal, write: (value: string) => chunks.push(value) > 0 },
    stderr: { write: () => true },
    isTty: terminal,
    ...(terminal ? { stdinIsTty: true } : {}),
    color: false,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: home,
      OMEGA_HOME: path.join(home, ".omega"),
      OMEGA_NO_UPDATE_CHECK: "1",
    },
    workspace,
    memory: new InMemoryMemoryStore(),
    sessionStore: new InMemoryDurableRunStore(),
    provider,
    ...(stdin !== undefined
      ? {
          stdin: (async function* () {
            yield stdin;
          })(),
        }
      : {}),
  });
  return { stdout: chunks.join(""), refused: provider.refused, reads: provider.calls, code };
}

describe("a file that is read again until it changes", () => {
  it.each([
    ["-p", ["-p", "watch the state"], false, undefined],
    ["-p at a terminal", ["-p", "watch the state"], true, undefined],
    ["--lean -p at a terminal", ["--lean", "-p", "watch the state"], true, undefined],
    ["--json", ["--json", "watch the state"], false, undefined],
    ["a pipe", [], false, "watch the state"],
  ] as const)("is read every time by a script (%s)", async (_name, args, terminal, stdin) => {
    for (const changesAfter of [2, 4, 8]) {
      const run = await watch(changesAfter, [...args], terminal, stdin);
      expect(run.reads).toBe(changesAfter + 1);
      expect(run.stdout).toContain(`finished after ${changesAfter + 1} reads`);
      expect(run.refused).toBe(false);
      expect(run.stdout).not.toContain(REFUSED);
      expect(run.code).toBe(0);
    }
  });

  it("is seen changed in a typed chat by the very next read, and an unchanged third read is refused", async () => {
    for (const changesAfter of [2, 4, 5]) {
      const run = await watch(changesAfter, [], true, "watch the state");
      expect(run.reads).toBe(changesAfter + 1);
      expect(run.refused).toBe(changesAfter > 2);
    }
  });
});
