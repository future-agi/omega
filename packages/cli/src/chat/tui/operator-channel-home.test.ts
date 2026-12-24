import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createOperatorChannel,
  OPERATOR_CHANNEL_PROTOCOL,
  type OperatorChannel,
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

function send(socketPath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath, () => {
      socket.write(
        `${JSON.stringify({ protocol: OPERATOR_CHANNEL_PROTOCOL, type: "submit", text: "hi" })}\n`,
      );
    });
    socket.setEncoding("utf8");
    let answer = "";
    socket.on("data", (chunk) => {
      answer += String(chunk);
      socket.end();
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

  it.skipIf(process.platform === "win32")("answers where the home can be written", async () => {
    const channel = openChannel(path.join(temporaryFolder(), "home"));
    // The first answer names the file its own client has to make; operator-channel.test.ts has the rest.
    await expect
      .poll(() => send(channel.socketPath).catch(() => ""))
      .toMatch(/"proof":"[0-9a-f]{32}"/);
  });
});
