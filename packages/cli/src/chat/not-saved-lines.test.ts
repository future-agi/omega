import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { chatCommand } from "../chat-command.js";
import { MemoryFileHeldError, type MemoryFileHeldUntil } from "../memory-file-problem.js";
import { foreignMemoryRefusal } from "../project-data-gate.js";
import { renderSuccessfulTurnOutput } from "./turn-output.js";

const scratch = mkdtempSync(path.join(tmpdir(), "omega-not-saved-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** One turn with a failed memory write for each of `errors` in that scope, printed to a script or to a terminal. */
function turn(errors: Readonly<Record<string, string>>, io: { oneShot?: boolean; tty?: boolean }) {
  let stdout = "";
  let stderr = "";
  renderSuccessfulTurnOutput({
    isTty: io.tty === true,
    json: false,
    turnRich: false,
    turnLiveStream: false,
    streamed: "",
    turn: 1,
    line: "hello",
    events: [],
    content: "ok",
    run: { id: "r", traceId: "t", messages: [], toolResults: [] },
    toolCalls: [],
    attempt: 1,
    sessionCost: { priced: false, usd: 0 },
    traceEvents: Object.entries(errors).map(([scope, error]) => ({
      kind: "memory.write.failed",
      data: { scope, error },
    })),
    io: {
      ...(io.oneShot === true ? { oneShot: true } : {}),
      isTty: io.tty === true,
      stdout: { isTTY: io.tty === true, write: (text: string) => ((stdout += text), true) },
      stderr: { write: (text: string) => ((stderr += text), true) },
    },
  } as unknown as Parameters<typeof renderSuccessfulTurnOutput>[0]);
  return { stdout, stderr };
}

const UNTIL: readonly MemoryFileHeldUntil[] = [
  "trusted",
  "trusted-came-with-project",
  "chat-restart",
  "next-start-tracked",
  "next-start-git-cannot-tell",
];
const HELD_TEXTS = [
  ...UNTIL.map((until) => new MemoryFileHeldError(until).message),
  foreignMemoryRefusal(path.join(scratch, "chat-memory.json"), { HOME: scratch }),
];

describe("a turn that was not saved in the memory", () => {
  it.each(HELD_TEXTS)("a script gets the line about a held file on stderr: %s", (error) => {
    for (const io of [{}, { oneShot: true }]) {
      const { stdout, stderr } = turn({ workspace: error, session: error }, io);
      expect(stdout).not.toContain("not saved");
      expect(stderr).toBe(
        "  not saved to project memory: the memory file is held\n  not saved to session memory: the memory file is held\n",
      );
    }
  });

  it("a failed write stays on stdout, where 1.9.0 printed it", () => {
    const { stdout, stderr } = turn({ workspace: "ENOSPC", session: "ENOSPC" }, {});
    expect(stdout).toContain(
      "  not saved to project memory: write failed\n  not saved to session memory: write failed\n",
    );
    expect(stderr).toBe("");
  });

  it("a terminal shows both", () => {
    const { stdout, stderr } = turn(
      { workspace: HELD_TEXTS[0]!, session: "ENOSPC" },
      { tty: true },
    );
    expect(stdout).toContain("not saved to project memory: the memory file is held");
    expect(stdout).toContain("not saved to session memory: write failed");
    expect(stderr).toBe("");
  });
});

describe("the reason why a turn was not saved", () => {
  /** What a script reads on stdout and stderr after one failed write with this error. */
  const failed = (error: string) => turn({ workspace: error }, {});

  it.each(["blockchain", "released", "busybox"])(
    "a held file is held, also in a folder called %s",
    (name) => {
      const file = path.join(scratch, name, "chat-memory.json");
      const { stdout, stderr } = failed(foreignMemoryRefusal(file, { HOME: scratch }));
      expect(stdout).not.toContain("not saved");
      expect(stderr).toBe("  not saved to project memory: the memory file is held\n");
    },
  );

  it.each([
    ["EACCES: permission denied, open '/work/blockchain/chat-memory.json'", "write failed"],
    ["ENOSPC: no space left on device, open '/work/a/chat-memory.json.lock'", "write failed"],
    ["EBUSY: resource busy or locked, rename '/work/a' -> '/work/b'", "the project is busy"],
    ["Timed out after 5000 ms waiting for the memory file lock", "the project is busy"],
    ["Timed out waiting for the memory dispatch lease", "the project is busy"],
  ])("%s: %s", (error, reason) => {
    expect(failed(error).stdout).toContain(`  not saved to project memory: ${reason}\n`);
  });
});

it("a script is told on stderr that the list of plugins cannot be read", async () => {
  const home = path.join(scratch, "home");
  const workspace = path.join(scratch, "work");
  mkdirSync(home);
  mkdirSync(workspace);
  writeFileSync(path.join(home, "plugins.json"), "{");
  let stdout = "";
  let stderr = "";
  const exitCode = await chatCommand(["--workspace", workspace, "--backend", "echo"], {
    env: { HOME: scratch, OMEGA_HOME: home },
    stdin: (async function* () {
      yield "hello there";
    })(),
    stdout: { write: (text: string) => ((stdout += text), true) },
    stderr: { write: (text: string) => ((stderr += text), true) },
    isTty: false,
  });
  expect(exitCode).toBe(0);
  expect(stdout).toContain("Echo: hello there");
  expect(stdout).not.toContain("plugin registry");
  expect(stderr).toContain("plugin registry: unreadable");
});
