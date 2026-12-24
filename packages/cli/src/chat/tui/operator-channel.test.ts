import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createConnection, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createOperatorChannel,
  OPERATOR_CHANNEL_MAX_TEXT_BYTES,
  OPERATOR_CHANNEL_PROTOCOL,
  operatorProofFile,
  type OperatorChannel,
  type OperatorChannelResponse,
} from "./operator-channel.js";

const open: OperatorChannel[] = [];
const folders: string[] = [];

afterEach(() => {
  for (const channel of open.splice(0)) channel.close();
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function temporaryFolder(): string {
  const folder = mkdtempSync(path.join(tmpdir(), "omega-op-"));
  folders.push(folder);
  return folder;
}

function openChannel(home: string): OperatorChannel {
  const channel = createOperatorChannel({
    env: { OMEGA_HOME: home },
    sessionId: () => "s-1",
    submit: () => ({ accepted: true }),
  });
  open.push(channel);
  return channel;
}

/** Sends one prompt as the real client does, with the file the chat asks for, and gives every answer. */
function send(socketPath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let shown = false;
    const socket = createConnection(socketPath, () => {
      socket.write(
        `${JSON.stringify({ protocol: OPERATOR_CHANNEL_PROTOCOL, type: "submit", text: "hi" })}\n`,
      );
    });
    socket.setEncoding("utf8");
    let answer = "";
    socket.on("data", (chunk) => {
      answer += String(chunk);
      if (shown || !answer.includes("\n")) return;
      shown = true;
      const { proof } = JSON.parse(answer) as OperatorChannelResponse;
      writeFileSync(operatorProofFile(socketPath, proof ?? "none"), "");
      socket.write("\n");
    });
    socket.on("end", () => resolve(answer));
    socket.on("error", reject);
  });
}

// The full screen opens this channel at every start, so a throw here ends the chat before it is shown.
describe("the operator channel in a home that cannot be written", () => {
  it("does not stop the chat when a file is in the place of the home", async () => {
    const home = path.join(temporaryFolder(), "home");
    writeFileSync(home, "");
    const channel = openChannel(home);
    await expect(send(channel.socketPath)).rejects.toThrow();
    expect(() => channel.close()).not.toThrow();
    expect(statSync(home).isFile()).toBe(true);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "does not stop the chat when the home is read-only, and leaves nothing in it",
    async () => {
      const home = path.join(temporaryFolder(), "home");
      mkdirSync(home, { mode: 0o500 });
      const channel = openChannel(home);
      await expect(send(channel.socketPath)).rejects.toThrow();
      expect(() => channel.close()).not.toThrow();
      expect(readdirSync(home)).toEqual([]);
    },
  );

  it.skipIf(process.platform === "win32")("takes text where the home can be written", async () => {
    const channel = openChannel(path.join(temporaryFolder(), "home"));
    await expect.poll(() => send(channel.socketPath).catch(() => "")).toContain('"ok":true');
  });
});
let base: string;
let channel: OperatorChannel;
let prompts: string[];
let refusal: string | undefined;
const sockets: Socket[] = [];

/** A client that says what it likes: `next` is the chat's next answer, or undefined once it hung up. */
function connect(): {
  readonly socket: Socket;
  readonly send: (line: string) => void;
  readonly next: () => Promise<OperatorChannelResponse | undefined>;
} {
  const socket = createConnection(channel.socketPath);
  sockets.push(socket);
  let buffer = "";
  let ended = false;
  let wake = (): void => undefined;
  socket.setEncoding("utf8");
  socket.on("data", (data) => ((buffer += String(data)), wake()));
  socket.on("error", () => undefined);
  socket.on("close", () => ((ended = true), wake()));
  return {
    socket,
    send: (line) => void socket.write(`${line}\n`),
    next: async () => {
      while (!buffer.includes("\n") && !ended)
        await new Promise<void>((resolve) => (wake = resolve));
      const end = buffer.indexOf("\n");
      if (end < 0) return undefined;
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      return JSON.parse(line) as OperatorChannelResponse;
    },
  };
}

const submit = (text: string): string =>
  JSON.stringify({ protocol: OPERATOR_CHANNEL_PROTOCOL, type: "submit", text, requestId: "r1" });
const NOT_ACCEPTED = { protocol: OPERATOR_CHANNEL_PROTOCOL, ok: false, error: "not accepted" };
/** Files beside the socket that this test or a client made for the chat. */
const proofs = (): string[] =>
  readdirSync(path.dirname(channel.socketPath)).filter((name) => /\.sock\../.test(name));

async function challenged(line: string) {
  const client = connect();
  client.send(line);
  const first = await client.next();
  return { ...client, first, file: operatorProofFile(channel.socketPath, first?.proof ?? "none") };
}

// Windows has no socket file, so the chat opens no such channel there.
describe.skipIf(process.platform === "win32")("the chat's operator channel", () => {
  beforeEach(async () => {
    base = mkdtempSync("/tmp/omega-op-"); // short: a socket path holds about 100 characters
    prompts = [];
    refusal = undefined;
    channel = createOperatorChannel({
      env: { OMEGA_HOME: path.join(base, "home") },
      sessionId: () => "s1",
      submit: (text) => (prompts.push(text), { accepted: true, turnId: "t1" }),
      refusal: () => refusal,
    });
    await vi.waitFor(() => expect(existsSync(channel.socketPath)).toBe(true));
  });
  afterEach(() => {
    for (const socket of sockets.splice(0)) socket.destroy();
    channel.close();
    rmSync(base, { recursive: true, force: true });
  });

  it("takes a prompt after the client made the file, and removes the file", async () => {
    const client = await challenged(submit("hello"));
    expect(client.first).toEqual({
      ...NOT_ACCEPTED,
      proof: expect.stringMatching(/^[0-9a-f]{32}$/),
    });
    expect(prompts).toEqual([]);
    writeFileSync(client.file, "", { flag: "wx", mode: 0o600 });
    client.send("");
    await expect(client.next()).resolves.toEqual({
      protocol: OPERATOR_CHANNEL_PROTOCOL,
      ok: true,
      sessionId: "s1",
      requestId: "r1",
      turnId: "t1",
    });
    expect(prompts).toEqual(["hello"]);
    expect(proofs()).toEqual([]);
  });

  it.each([
    ["no file", () => undefined],
    ["a directory", (file: string) => void mkdirSync(file)],
    ["a link to a file", (file: string) => symlinkSync(path.join(base, "own"), file)],
    ["a second name of a file", (file: string) => linkSync(path.join(base, "own"), file)],
  ])("with %s it says only that it did not accept", async (_what, make) => {
    writeFileSync(path.join(base, "own"), "");
    const client = await challenged(submit("hello"));
    make(client.file);
    client.send("");
    await expect(client.next()).resolves.toEqual(NOT_ACCEPTED);
    await expect(client.next()).resolves.toBeUndefined();
    expect(prompts).toEqual([]);
    expect(existsSync(path.join(base, "own"))).toBe(true);
  });

  it("a name is good for its own connection, once", async () => {
    const one = await challenged(submit("one"));
    const two = await challenged(submit("two"));
    expect(one.file).not.toBe(two.file);
    writeFileSync(one.file, "");
    two.send("");
    await expect(two.next()).resolves.toEqual(NOT_ACCEPTED);
    one.send("");
    one.send(submit("again"));
    await expect(one.next()).resolves.toMatchObject({ ok: true });
    await expect(one.next()).resolves.toBeUndefined();
    expect(prompts).toEqual(["one"]);
  });

  it("tells what is wrong with a request only after the file is there", async () => {
    for (const [line, error] of [
      ["{", "operator request is not valid JSON"],
      ["[]", "operator request must be an object"],
      [submit(" "), "operator prompt must not be empty"],
      ["x".repeat(OPERATOR_CHANNEL_MAX_TEXT_BYTES + 9000), "operator request is too large"],
    ] as const) {
      const without = await challenged(line);
      expect(without.first).toEqual({ ...NOT_ACCEPTED, proof: expect.any(String) });
      without.send("");
      await expect(without.next()).resolves.toEqual(NOT_ACCEPTED);
      const client = await challenged(line);
      writeFileSync(client.file, "");
      client.send("");
      await expect(client.next()).resolves.toMatchObject({ ok: false, error });
    }
    expect(prompts).toEqual([]);
  });

  it("a refusal keeps the prompt out, and its reason is told only after the file is there", async () => {
    refusal = "start the chat in a project folder";
    const without = await challenged(submit("one"));
    without.send("");
    await expect(without.next()).resolves.toEqual(NOT_ACCEPTED);
    const client = await challenged(submit("two"));
    writeFileSync(client.file, "");
    client.send("");
    await expect(client.next()).resolves.toMatchObject({ ok: false, error: refusal });
    expect(prompts).toEqual([]);
  });

  it("removes the file of a client that hung up", async () => {
    const client = await challenged(submit("hello"));
    writeFileSync(client.file, "");
    expect(proofs()).toHaveLength(1);
    client.socket.destroy();
    await vi.waitFor(() => expect(proofs()).toEqual([]));
    expect(prompts).toEqual([]);
  });

  it("hangs up after a few seconds, with or without a request, and removes the file", async () => {
    const silent = connect();
    const client = await challenged(submit("hello"));
    writeFileSync(client.file, "");
    const started = Date.now();
    await expect(Promise.all([silent.next(), client.next()])).resolves.toEqual([
      undefined,
      undefined,
    ]);
    expect(Date.now() - started).toBeLessThan(9_000);
    await vi.waitFor(() => expect(proofs()).toEqual([]));
    expect(prompts).toEqual([]);
  }, 15_000);

  it("holds eight connections and closes the ninth, then takes one again", async () => {
    const held = await Promise.all(
      Array.from({ length: 8 }, async (_, index) => await challenged(submit(`p${index}`))),
    );
    expect(held.every((client) => client.first?.proof !== undefined)).toBe(true);
    expect((await challenged(submit("ninth"))).first).toBeUndefined();
    held[0]!.socket.destroy();
    await vi.waitFor(async () =>
      expect((await challenged(submit("next"))).first?.proof).toBeDefined(),
    );
    expect(prompts).toEqual([]);
  });
});
