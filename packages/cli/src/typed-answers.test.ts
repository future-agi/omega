// The yes-or-no questions of commands outside the chat: a pasted block answers none of them, and the question stays open.
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { setTimeout as pause } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { trustDirectoryCommand } from "./chat/directory-trust-command.js";
import { confirmDroppedSecrets } from "./deploy-local-dropped-secrets.js";
import { hooksCommand } from "./hooks-command.js";
import { hubCommand } from "./hub/hub-command.js";
import { captureIo, makeEntry, tempHub } from "./hub/hub-test-support.js";
import { permissionsCommand } from "./permissions-command.js";
import { setupCommand } from "./setup-command.js";
import { threadsAdminCommand } from "./threads-admin.js";

const IGNORED = "Pasted input was ignored. Type your answer and press Enter.";
let dir: string;
let screen: string;
let input: PassThrough;
let raw: boolean;
let server: Server;
let url: string;
/** What reached the stand-in server, without the reads. */
let writes: string[];
/** How many permission prompts the stand-in server streams. */
let prompts: number;

/** Stand-ins for the process terminal; `isTTY: false` is a pipe in and a file out. */
function streams(isTTY: boolean, outputIsTTY = isTTY): void {
  const setRawMode = (mode: boolean): PassThrough => {
    raw = mode;
    return input;
  };
  input = Object.assign(new PassThrough(), { isTTY, setRawMode });
  const output = Object.assign(new PassThrough(), { isTTY: outputIsTTY, columns: 80, rows: 24 });
  output.on("data", (chunk: Buffer) => {
    screen += chunk.toString();
  });
  vi.spyOn(process, "stdin", "get").mockReturnValue(input as unknown as typeof process.stdin);
  vi.spyOn(process, "stdout", "get").mockReturnValue(output as unknown as typeof process.stdout);
  vi.spyOn(process, "stderr", "get").mockReturnValue(output as unknown as typeof process.stderr);
}

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "omega-typed-answers-"));
  screen = "";
  writes = [];
  prompts = 1;
  vi.stubEnv("OMEGA_HOME", path.join(dir, "home"));
  vi.stubEnv("CI", undefined);
  vi.stubEnv("OMEGA_TOOL_CALL", undefined);
  vi.spyOn(process, "cwd").mockReturnValue(dir);
  server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => (body += chunk.toString()));
    request.on("end", () => {
      if (request.method !== "GET") writes.push(`${request.method} ${request.url} ${body}`);
      if (request.url?.includes("/events/stream") === true) {
        response.writeHead(200, { "content-type": "text/event-stream" });
        for (let id = 0; id < prompts; id += 1) {
          const event = {
            id: `event-${id}`,
            kind: "permission.prompt",
            message: "run",
            metadata: { permissionRequestId: `perm-${id}`, toolName: "shell" },
          };
          response.write(`event: permission.prompt\ndata: ${JSON.stringify(event)}\n\n`);
        }
        response.end();
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          threadId: "t1",
          deletedRunIds: [],
          keptRunIds: [],
          permission: { id: "perm", status: "decided" },
        }),
      );
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
  rmSync(dir, { recursive: true, force: true });
});

interface Command {
  readonly name: string;
  readonly question: string;
  readonly run: () => Promise<unknown>;
  /** What only a yes does. */
  readonly done: () => boolean;
}
const watch = (): Promise<unknown> =>
  permissionsCommand(["watch", "--interactive", "--server", url]);
const commands: Command[] = [
  {
    name: "hooks import",
    question: "Trust these exact commands",
    run: () => {
      const hook = { matcher: "Bash", hooks: [{ type: "command", command: "true" }] };
      writeFileSync(
        path.join(dir, "settings.json"),
        JSON.stringify({ hooks: { PreToolUse: [hook] } }),
      );
      return hooksCommand(["import", "settings.json"], { workspace: dir });
    },
    done: () => existsSync(path.join(dir, ".omega", "hooks.json")),
  },
  {
    name: "permissions trust-directory",
    question: "Trust this directory? [y/N] ",
    run: () => trustDirectoryCommand(["trusted"]),
    done: () => screen.includes("is trusted."),
  },
  {
    name: "permissions watch",
    question: "Approve perm-0? [y/N/s] ",
    run: watch,
    done: () => writes.some((write) => write.includes('"approved":true')),
  },
  {
    name: "threads delete",
    question: "Delete thread t1 and its runs? [y/N] ",
    run: () => {
      const token = path.join(dir, "token");
      writeFileSync(token, "SYNTHETICthreadsToken0000TEST", { mode: 0o600 });
      return threadsAdminCommand(["delete", "t1", "--server", url, "--token-file", token], {});
    },
    done: () => writes.length > 0,
  },
  {
    name: "setup --apply",
    question: "Write project chat config to",
    run: () =>
      setupCommand(
        ["--answers", JSON.stringify({ backend: "echo", model: "echo" }), "--apply", "--check"],
        {
          stdout: {
            write: (text: string) => {
              screen += text;
              return true;
            },
          },
        },
      ),
    done: () => existsSync(path.join(dir, ".omega", "chat.config.json")),
  },
  {
    name: "deploy with a dropped secret",
    question: "Deploy without it? [y/N] ",
    run: async () => {
      const dropped = { revision: 3, names: ["API_KEY"] };
      const code = await confirmDroppedSecrets(
        dropped,
        "demo",
        false,
        {},
        { printError: () => {} },
      );
      if (code === undefined) screen += "GOES AHEAD";
    },
    done: () => screen.includes("GOES AHEAD"),
  },
  {
    name: "hub run",
    question: "Continue? [y/N] ",
    run: async () => {
      const hub = tempHub();
      try {
        makeEntry(hub.hubDir, "their-agent", "agent");
        const spawn = async (): Promise<number> => {
          screen += "ENTRY STARTED";
          return 0;
        };
        const env = { OMEGA_HUB_DIR: hub.hubDir };
        const { io } = captureIo({ env, spawn, isTty: true });
        return await hubCommand(["run", "their-agent"], io);
      } finally {
        hub.cleanup();
      }
    },
    done: () => screen.includes("ENTRY STARTED"),
  },
];

describe.each(commands)("the question of omega $name", ({ question, run, done }) => {
  const open = async (): Promise<{ readonly finished: Promise<unknown> }> => {
    streams(true);
    const finished = run();
    finished.catch(() => undefined);
    await expect.poll(() => screen, { timeout: 10_000 }).toContain(question);
    expect(raw).toBe(true); // the shared reader edits the line at a terminal
    return { finished };
  };
  const type = async (...steps: (string | number)[]): Promise<void> => {
    for (const step of steps) {
      if (typeof step === "number") await pause(step);
      else input.write(step);
    }
  };

  it("takes a typed yes", async () => {
    const { finished } = await open();
    await type("y\r");
    await finished;
    expect(done()).toBe(true);
  });

  it.skipIf(process.platform === "win32")("takes the answer after Ctrl-Z and fg", async () => {
    const { finished } = await open();
    vi.spyOn(process, "kill").mockReturnValue(true); // the shell stops the command here
    await type("\u001a");
    process.emit("SIGCONT");
    await type("y\r");
    await finished;
    expect(done()).toBe(true);
  });

  it.each([
    ["in one read", ["y\recho 1\r"]],
    ["30 ms apart", ["y\r", 30, "echo 1\r"]],
    ["marked as a paste", ["\u001b[200~y\recho 1\r\u001b[201~"]],
  ])("stays open after pasted lines %s, and says so", async (_name, steps) => {
    const { finished } = await open();
    await type(...steps, 250);
    expect(screen).toContain(IGNORED);
    expect(done()).toBe(false);
    await type("n\r");
    await finished;
    expect(done()).toBe(false);
  });
});

describe("omega permissions watch", () => {
  it("ends with one Ctrl-C at a question", async () => {
    prompts = 2;
    streams(true);
    const finished = watch();
    finished.catch(() => undefined);
    await expect.poll(() => screen).toContain("Approve perm-0? [y/N/s] ");
    input.write("\u0003");
    await expect(finished).rejects.toThrow("Aborted with Ctrl+C");
    expect(writes).toEqual([]);
  });

  it("leaves the terminal to its own Ctrl-C between two questions", async () => {
    streams(true);
    const finished = watch();
    await expect.poll(() => screen).toContain("Approve perm-0? [y/N/s] ");
    expect(raw).toBe(true);
    input.write("y\r");
    await expect.poll(() => writes).toHaveLength(1);
    expect(raw).toBe(false);
    await finished;
  });

  it("takes each piped line as an answer", async () => {
    prompts = 2;
    streams(false);
    const finished = watch();
    await expect.poll(() => screen).toContain("Approve perm-0? [y/N/s] ");
    input.write("y\n");
    await expect.poll(() => screen).toContain("Approve perm-1? [y/N/s] ");
    input.write("n\n");
    await expect(finished).resolves.toBe(0);
    expect(writes[0]).toContain('"approved":true');
    expect(writes[1]).toContain('"approved":false');
    expect(screen).not.toContain("\u001b");
  });
});

describe("a question at the terminal that is written to a file", () => {
  const open = async (name: string): Promise<{ command: Command; finished: Promise<unknown> }> => {
    const command = commands.find((each) => each.name === name)!;
    streams(true, false);
    const finished = command.run();
    finished.catch(() => undefined);
    await expect.poll(() => screen, { timeout: 10_000 }).toContain(command.question);
    return { command, finished };
  };

  it.each(["threads delete", "permissions watch", "hooks import"])(
    "holds no terminal codes for omega %s and takes a typed yes",
    async (name) => {
      const { command, finished } = await open(name);
      expect(raw).toBe(false); // the terminal edits the line and ends the command on Ctrl-C
      input.write("y\n");
      await finished;
      expect(command.done()).toBe(true);
      expect(screen).not.toMatch(/[\u001b\u000f]/);
    },
  );

  it.each(["threads delete", "permissions watch", "hooks import"])(
    "takes no yes for omega %s from lines that arrive slowly",
    async (name) => {
      const { command, finished } = await open(name);
      // As a terminal hands them over: whole lines at first, then what has no Enter yet.
      for (const step of ["a\n", 110, "c", 80, "y\n", 300]) {
        if (typeof step === "number") await pause(step);
        else input.write(step);
      }
      expect(command.done()).toBe(false);
      expect(screen).toContain(IGNORED);
      input.write("n\n");
      await finished;
      expect(command.done()).toBe(false);
    },
  );

  it("is a no for omega threads delete at the end of input", async () => {
    const { command, finished } = await open("threads delete");
    input.end();
    await expect(finished).resolves.toBe(2);
    expect(command.done()).toBe(false);
    expect(screen).toContain("not confirmed; nothing was deleted.");
  });

  it("keeps the line editor of omega setup", async () => {
    const { command, finished } = await open("setup --apply");
    expect(raw).toBe(true);
    input.write("\u0003");
    await finished.catch(() => undefined);
    expect(command.done()).toBe(false);
  });
});
