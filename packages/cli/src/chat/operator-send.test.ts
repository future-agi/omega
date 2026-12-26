import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chatSendCommand } from "./operator-send.js";
import { registerLiveSession } from "./live-sessions.js";
import { storableSessionName } from "./session-name.js";
import {
  createOperatorChannel,
  operatorProofFile,
  operatorSocketPath,
} from "./tui/operator-channel.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function capture() {
  let stdout = "";
  let stderr = "";
  return {
    stdout: {
      write(text: string) {
        stdout += text;
      },
    },
    stderr: {
      write(text: string) {
        stderr += text;
      },
    },
    out: () => stdout,
    err: () => stderr,
  };
}

describe("omega chat send", () => {
  it("finds the running chat whose name is saved as a hash", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-chat-send-"));
    roots.push(root);
    const env = { HOME: root, OMEGA_HOME: path.join(root, ".omega") };
    const name = ["sk", "proj-Ab3dEf6hIj9kLm2nOp5qRs8t"].join("-");
    const submitted: string[] = [];
    const channel = createOperatorChannel({
      env,
      sessionId: () => storableSessionName(name),
      submit: (text) => {
        submitted.push(text);
        return { accepted: true, turnId: "turn-1" };
      },
    });
    const live = registerLiveSession({
      sessionId: storableSessionName(name),
      workspace: root,
      surface: "fullscreen",
      env,
      pid: process.pid,
      controlSocket: channel.socketPath,
    });
    try {
      await vi.waitFor(() => expect(existsSync(channel.socketPath)).toBe(true));
      const io = capture();
      await expect(
        chatSendCommand(["--session", name, "hello", "--json"], { ...io, env }),
      ).resolves.toBe(0);
      expect(submitted).toEqual(["hello"]);
      expect(io.out() + io.err()).not.toContain(name);
    } finally {
      live.close();
      channel.close();
    }
  });

  it("submits to the matching live TUI and returns an admission receipt", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-chat-send-"));
    roots.push(root);
    const env = { HOME: root, OMEGA_HOME: path.join(root, ".omega") };
    const submitted: string[] = [];
    const channel = createOperatorChannel({
      env,
      sessionId: () => "chat-session-1",
      submit: (text) => {
        submitted.push(text);
        return { accepted: true, turnId: "chat-session-1:4:receipt" };
      },
    });
    const live = registerLiveSession({
      sessionId: "chat-session-1",
      workspace: root,
      surface: "fullscreen",
      env,
      pid: process.pid,
      controlSocket: channel.socketPath,
    });
    await vi.waitFor(() => expect(existsSync(channel.socketPath)).toBe(true));

    const io = capture();
    await expect(
      chatSendCommand(["--session", "chat-session-1", "hello", "from", "automation", "--json"], {
        ...io,
        env,
      }),
    ).resolves.toBe(0);

    expect(submitted).toEqual(["hello from automation"]);
    expect(JSON.parse(io.out())).toEqual({
      ok: true,
      sessionId: "chat-session-1",
      turnId: "chat-session-1:4:receipt",
    });
    live.close();
    channel.close();
  });

  it("says in one sentence that it does not reach an open chat on Windows", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-chat-send-"));
    roots.push(root);
    const env = { HOME: root, OMEGA_HOME: path.join(root, ".omega") };
    const live = registerLiveSession({
      sessionId: "chat-session-1",
      workspace: root,
      surface: "fullscreen",
      env,
      pid: process.pid,
      controlSocket: path.join(root, "not-there.sock"),
    });
    const host = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...host, value: "win32" });
    try {
      const io = capture();
      const code = await chatSendCommand(["--session", "chat-session-1", "hello"], { ...io, env });
      expect([code, io.out(), io.err()]).toEqual([
        1,
        "",
        "omega chat send: this does not reach an open chat on Windows; start the chat with `--session-messaging` and use `omega sessions message <session-id> --text <message>`\n",
      ]);
    } finally {
      Object.defineProperty(process, "platform", host);
      live.close();
    }
  });

  it("says why where it cannot make the file that the chat asks for", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-chat-send-"));
    roots.push(root);
    const env = { HOME: root, OMEGA_HOME: path.join(root, ".omega") };
    const socketPath = operatorSocketPath(env);
    const live = registerLiveSession({
      sessionId: "chat-session-1",
      workspace: root,
      surface: "fullscreen",
      env,
      controlSocket: socketPath,
    });
    const proof = "a".repeat(32);
    writeFileSync(operatorProofFile(socketPath, proof), "");
    const server = createServer((socket) =>
      socket.write(`${JSON.stringify({ ok: false, proof })}\n`),
    );
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    try {
      const io = capture();
      await expect(
        chatSendCommand(["--session", "chat-session-1", "hello"], { ...io, env }),
      ).resolves.toBe(1);
      expect(io.err()).toContain(
        `takes prompts only from a program that can write in ${path.dirname(socketPath)}`,
      );
    } finally {
      server.close();
      live.close();
    }
  });

  it("refuses an empty prompt before opening a channel", async () => {
    const io = capture();
    await expect(chatSendCommand(["--session", "chat-session-1"], io)).resolves.toBe(2);
    expect(io.err()).toContain("needs a prompt");
  });
});
