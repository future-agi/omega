import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DockerSandbox, LocalSandbox } from "./index.js";

// While the host works with a file of a Docker sandbox, nothing runs in its containers: the running ones are paused, and one that is
// about to start waits. They go on afterwards, whatever the operation did. The Docker CLI is answered here; no container is started.

const original = LocalSandbox.prototype.run;
const originalPath = process.env["PATH"];
let outer = "";
let root = "";
let docker = "";
/** The commands whose container runs now, and those that ended. */
let running: string[] = [];
let ended: string[] = [];
let ends = new Map<string, () => void>();
let failsToRemove = false;
let failsToPause = false;
/** The pauses and the ends of these, with the name of the command. */
let calls: string[] = [];
/** Holds `docker start` between the call and the moment in which the container runs. */
let slowStart: Promise<void> | undefined;
let commands: Promise<unknown>[] = [];

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 150));
async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** `box` with every file operation of the host reported while it runs. */
function watched(box: DockerSandbox, during: () => void | Promise<void>): DockerSandbox {
  const host = box as unknown as { fileSandbox(writes?: boolean): LocalSandbox };
  const make = host.fileSandbox.bind(box);
  host.fileSandbox = (writes) => {
    const files = make(writes);
    const read = files.readFile.bind(files);
    files.readFile = async (target) => {
      await during();
      return read(target);
    };
    return files;
  };
  return box;
}

const sandbox = (): DockerSandbox =>
  new DockerSandbox({ mode: "docker", image: "alpine:3.19", root, network: "none" });
/** Runs `name` in a container that ends with `end(name)`. */
function command(box: DockerSandbox, name: string, signal?: AbortSignal) {
  const run = box.run({ command: "hold", args: [name], ...(signal ? { signal } : {}) });
  commands.push(run.catch(() => undefined));
  return run;
}
const end = (name: string): void => ends.get(name)?.();

function answerDocker(): void {
  /** By ID: its labels, its name for Docker and the name of the command in it. */
  const containers = new Map<
    string,
    {
      readonly labels: Record<string, string>;
      readonly container: string;
      readonly command: string;
      state: "created" | "running" | "paused" | "exited";
    }
  >();
  LocalSandbox.prototype.run = async function (this: LocalSandbox, asked) {
    if (asked.command !== docker) return original.call(this, asked);
    const args = [...(asked.args ?? [])];
    const answer = (exitCode: number, stdout: string, stderr = "") => ({
      exitCode,
      stdout,
      stderr,
      timedOut: false,
      timeoutMs: 5_000,
    });
    if (args[0] === "create") {
      const id = createHash("sha256").update(args.join(" ")).digest("hex");
      const labels: Record<string, string> = {};
      args.forEach((arg, index) => {
        if (arg !== "--label") return;
        const [key, ...value] = args[index + 1]!.split("=");
        labels[key!] = value.join("=");
      });
      containers.set(id, {
        labels,
        container: args[args.indexOf("--name") + 1]!,
        command: args.at(-1)!,
        state: "created",
      });
      return answer(0, `${id}\n`);
    }
    const [id, found] =
      [...containers].find(
        ([key, { container }]) => args.includes(key) || args.includes(container),
      ) ?? [];
    if (args[0] === "container" && args[1] === "inspect") {
      return found === undefined
        ? answer(1, "", "Error: No such container")
        : answer(
            0,
            JSON.stringify([
              id,
              found.labels,
              {
                Running: found.state === "running" || found.state === "paused",
                Paused: found.state === "paused",
              },
            ]),
          );
    }
    if (args[0] === "start") {
      const name = found!.command;
      await slowStart;
      found!.state = "running";
      running.push(name);
      await new Promise<void>((resolve) => ends.set(name, resolve));
      running = running.filter((other) => other !== name);
      ended.push(name);
      found!.state = "exited";
      return answer(0, "ran\n");
    }
    if (args[0] === "pause" && failsToPause) return answer(1, "", "Error: cannot pause");
    if (args[0] === "pause" || args[0] === "unpause") {
      calls.push(`${args[0]} ${found!.command}`);
      found!.state = args[0] === "pause" ? "paused" : "running";
    }
    if (args[0] === "rm" && failsToRemove)
      return answer(1, "", "Error: the daemon does not answer");
    if (args[0] === "rm") containers.delete(id ?? "");
    return answer(0, "");
  };
}

beforeEach(async () => {
  outer = await realpath(await mkdtemp(path.join(tmpdir(), "omega-docker-file-turns-")));
  root = path.join(outer, "root");
  docker = path.join(outer, "docker");
  await writeFile(docker, "#!/bin/sh\nexit 0\n");
  await chmod(docker, 0o755);
  await mkdir(root);
  await writeFile(path.join(root, "a.txt"), "a");
  process.env["PATH"] = `${outer}${path.delimiter}${originalPath ?? ""}`;
  running = [];
  ended = [];
  ends = new Map();
  commands = [];
  failsToRemove = false;
  failsToPause = false;
  calls = [];
  slowStart = undefined;
  answerDocker();
});
afterEach(async () => {
  failsToRemove = false;
  for (const finish of ends.values()) finish();
  await Promise.all(commands);
  LocalSandbox.prototype.run = original;
  process.env["PATH"] = originalPath;
  await rm(outer, { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32")("file operations of a Docker sandbox", () => {
  it("starts the first command of a sandbox at once: the look at its own mount pauses nothing", async () => {
    const one = command(sandbox(), "one");
    await until(() => running.includes("one"), "the first command runs");
    const two = command(sandbox(), "two");
    await until(() => running.includes("two"), "a command runs beside it");
    expect(calls).toEqual([]);
    end("one");
    end("two");
    expect([(await one).exitCode, (await two).exitCode]).toEqual([0, 0]);
  });

  it.each([
    ["readFile", (box: DockerSandbox) => box.readFile("a.txt")],
    ["writeFile", (box: DockerSandbox) => box.writeFile("b.txt", "b")],
    ["copyFile", (box: DockerSandbox) => box.copyFile("a.txt", "c.txt")],
    ["listFiles", (box: DockerSandbox) => box.listFiles(".")],
  ] as const)(
    "%s works beside commands that never end, and pauses each of them meanwhile",
    async (_name, operate) => {
      const box = sandbox();
      const both = [command(box, "one"), command(sandbox(), "two")];
      await until(() => running.length === 2, "both commands run");
      await operate(box);
      expect([...calls].sort()).toEqual(["pause one", "pause two", "unpause one", "unpause two"]);
      expect(calls.slice(0, 2).every((call) => call.startsWith("pause"))).toBe(true);
      end("one");
      end("two");
      expect((await Promise.all(both)).map(({ exitCode }) => exitCode)).toEqual([0, 0]);
    },
  );

  it("asks Docker nothing while no command runs", async () => {
    const box = sandbox();
    expect(await Promise.all([box.readFile("a.txt"), box.readFile("a.txt")])).toEqual(["a", "a"]);
    expect(calls).toEqual([]);
  });

  it("lets the containers go on after an operation that fails", async () => {
    const box = sandbox();
    const one = command(box, "one");
    await until(() => running.includes("one"), "the command runs");
    await expect(box.readFile("missing.txt")).rejects.toThrow();
    expect(calls).toEqual(["pause one", "unpause one"]);
    end("one");
    await one;
  });

  it("shares one pause between operations at the same time", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let reads = 0;
    const box = watched(sandbox(), () => {
      reads += 1;
      return held;
    });
    const one = command(box, "one");
    await until(() => running.includes("one"), "the command runs");
    const both = [box.readFile("a.txt"), box.readFile("a.txt")];
    await until(() => reads === 2, "both operations run");
    expect(calls).toEqual(["pause one"]);
    release();
    expect(await Promise.all(both)).toEqual(["a", "a"]);
    expect(calls).toEqual(["pause one", "unpause one"]);
    end("one");
    await one;
  });

  it("holds back a container that is about to start until the operation has ended, and lets it go before the next one", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const order: string[] = [];
    const box = watched(sandbox(), async () => {
      order.push(`read, with ${running.join() || "nothing"}`);
      await held;
    });
    const first = box.readFile("a.txt");
    await until(() => order.length === 1, "the operation runs");
    const one = command(box, "one");
    await settle();
    expect(running).toEqual([]);
    const second = box.readFile("a.txt");
    await settle();
    expect(order).toEqual(["read, with nothing"]);
    release();
    await Promise.all([first, second]);
    expect(order).toEqual(["read, with nothing", "read, with one"]);
    expect(calls).toEqual(["pause one", "unpause one"]);
    end("one");
    await one;
  });

  it("waits for a container that Docker is starting, and pauses it then", async () => {
    let start!: () => void;
    slowStart = new Promise<void>((resolve) => (start = resolve));
    const box = sandbox();
    const one = command(box, "one");
    await settle();
    let isRead = false;
    const read = box.readFile("a.txt").then(() => (isRead = true));
    await settle();
    expect(isRead).toBe(false);
    start();
    await read;
    expect(calls).toEqual(["pause one", "unpause one"]);
    end("one");
    await one;
  });

  it("gives up a command that is cancelled while it waits to start", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let reads = 0;
    const box = watched(sandbox(), () => {
      reads += 1;
      return held;
    });
    const read = box.readFile("a.txt");
    await until(() => reads === 1, "the operation runs");
    const cancel = new AbortController();
    const one = command(box, "one", cancel.signal);
    await settle();
    cancel.abort();
    await one.then(
      (result) => expect(result).toMatchObject({ exitCode: 130, cancelled: true }),
      (error: unknown) => expect(error).toBeInstanceOf(Error),
    );
    expect(running).toEqual([]);
    release();
    expect(await read).toBe("a");
    expect(await box.readFile("a.txt")).toBe("a");
  });

  it("touches no file when a container cannot be paused, and lets it go on", async () => {
    const box = sandbox();
    const one = command(box, "one");
    await until(() => running.includes("one"), "the command runs");
    failsToPause = true;
    await expect(box.writeFile("b.txt", "b")).rejects.toThrow(/pause/i);
    await expect(readFile(path.join(root, "b.txt"), "utf8")).rejects.toThrow();
    failsToPause = false;
    await box.writeFile("b.txt", "b");
    expect(await readFile(path.join(root, "b.txt"), "utf8")).toBe("b");
    end("one");
    expect((await one).exitCode).toBe(0);
  });

  it("refuses while a container may still run that could not be removed", async () => {
    const box = sandbox();
    failsToRemove = true;
    const one = command(box, "one").catch((error: unknown) => error);
    await until(() => running.includes("one"), "the command runs");
    end("one");
    expect(await one).toBeInstanceOf(Error);
    await expect(box.readFile("a.txt")).rejects.toThrow();
    failsToRemove = false;
    expect(await box.readFile("a.txt")).toBe("a");
  });
});
