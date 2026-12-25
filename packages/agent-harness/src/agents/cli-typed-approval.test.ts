import { PassThrough } from "node:stream";
import { setTimeout as pause } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import type { CreateOmegaAgentOptions } from "./types.js";

const mocks = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock("./create.js", () => ({ createOmegaAgent: mocks.create }));
import { runOmegaAgentsCli } from "./cli.js";

afterEach(() => vi.restoreAllMocks());

/** Runs one task whose agent asks to write a file, with `steps` typed at the question. */
const writeApproved = (...steps: (string | number)[]) => writeApprovedOn(true, ...steps);

async function writeApprovedOn(
  stderrIsTTY: boolean,
  ...steps: (string | number)[]
): Promise<{ approved: unknown; screen: string }> {
  const tty = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => tty });
  const stdout = Object.assign(new PassThrough(), { isTTY: true });
  const stderr = Object.assign(new PassThrough(), { isTTY: stderrIsTTY });
  let screen = "";
  stderr.on("data", (chunk: Buffer) => {
    screen += chunk.toString();
  });
  vi.spyOn(process, "stdin", "get").mockReturnValue(tty as unknown as typeof process.stdin);
  vi.spyOn(process, "stdout", "get").mockReturnValue(stdout as unknown as typeof process.stdout);
  vi.spyOn(process, "stderr", "get").mockReturnValue(stderr as unknown as typeof process.stderr);
  let approved: unknown;
  mocks.create.mockImplementation(async (options: CreateOmegaAgentOptions) => ({
    run: async () => {
      const approve = options.approval as (request: object, context: object) => Promise<boolean>;
      approved = await approve({ toolName: "file_write", arguments: { path: "f.txt" } }, {});
      return { status: "completed", output: "done", persistence: "ephemeral", traceEvents: [] };
    },
    close: async () => {},
  }));
  const run = runOmegaAgentsCli([
    "run",
    "Write f.txt",
    "--model",
    "echo",
    "--workspace",
    "/fixture",
    "--ephemeral",
  ]);
  await expect.poll(() => screen).toContain('Approve file_write {"path":"f.txt"}? [y/N] ');
  for (const step of steps) {
    if (typeof step === "number") await pause(step);
    else tty.write(step);
  }
  await run;
  return { approved, screen };
}

it("approves a write with a typed y", async () => {
  expect((await writeApproved("y\r")).approved).toBe(true);
});

it.each([
  ["in one read", ["y\recho 1\r"]],
  ["30 ms apart", ["y\r", 30, "echo 1\r"]],
  ["slowly, with y as the last line", ["a\rb", 40, "c", 80, "y\r"]],
])("does not approve a write with lines that arrive %s", async (_name, steps) => {
  const { approved, screen } = await writeApproved(...steps, 250, "n\r");
  expect(approved).toBe(false);
  expect(screen).toContain("Pasted input was ignored. Type your answer and press Enter.");
});

it("does not approve a write with slow lines when the question goes to a file", async () => {
  const { approved, screen } = await writeApprovedOn(
    false,
    ...["a\nb", 80, "c", 80, "y\n", 300, "n\n"],
  );
  expect(approved).toBe(false);
  expect(screen).toContain("Pasted input was ignored. Type your answer and press Enter.");
});
